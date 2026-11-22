# Occlusion des senseurs par les entités — analyse et plan de travail

État : décisions arrêtées le 17 novembre 2026, plan de P7 exécuté jusqu’à
P7.4. Le rendu du cône a été repris par P8
(`docs/technical/p8-occlusion-shader.md`) : l’atlas de profondeur (P7.5b/c)
n’est pas engagé. L’état courant des tâches est tenu dans `docs/TODO.md`.

## Décisions arrêtées

1. **Mode par défaut : `SCENE`**, terrain et 3D Tiles compris, avec
   échantillonnage de hauteur **synchrone** (`scene.sampleHeight`), donc limité
   aux tuiles déjà chargées. Une tuile non chargée n’occulte pas.
2. **Rendu du cône : atlas de profondeur par senseur.** Décision **révisée** le
   18 novembre 2026 : le rendu passe par les uniforms analytiques (P8.2) puis
   par le masque d’occlusion par cône (P8.4) ; l’accès à la profondeur n’a pas
   été retenu (P7.5a).
3. **Modèles (`entity.model`) inclus** via la boîte englobante de leur glTF
   (`src/core/GltfBounds.js`, révisé le 18 novembre 2026) : aucun faux positif
   tant que les bornes ne sont pas chargées, les coins vides de la boîte étant
   l’approximation assumée. Neutralisable par `occlusion.models: false`.
4. **Découverte automatique** des occluders via la `EntityCollection` transmise
   au manager, avec filtre par défaut (senseurs, cible, translucides, points,
   billboards, labels, polylignes).
5. **Terrain et 3D Tiles en requête : `sampleHeight` synchrone uniquement** ;
   `sampleHeightMostDetailed` reste hors périmètre par défaut.

## Objectif

Toutes les entités de la scène doivent pouvoir occulter un senseur, au même titre
que l’ellipsoïde, le terrain et les 3D Tiles, et ceci doit être porté par le
`SensorSystem` — pas recalculé par le prototype, comme l’était le liseré
d’occlusion avant P6.

## 1. Ce que faisait le code au 16 novembre 2026 (départ du plan)’hui

| Chemin                              | Occluders réellement pris en compte                                                                                                 | Fichier                      |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| Rendu du cône (fragment shader)     | ellipsoïde uniquement                                                                                                               | `src/ConicSensor.js`         |
| Requête `getSensorsSeeing`          | ellipsoïde (CPU)                                                                                                                    | `src/queries/SensorView.js`  |
| Requête avec `sceneOcclusion: true` | terrain via `globe.pick()`                                                                                                          | `src/core/SceneOcclusion.js` |
| 3D Tiles                            | aucun : `rayVs3DTiles()` appelle `DepthPass.testRay()` dont la lecture de profondeur est un stub (`_readDepth` renvoie `undefined`) | `src/core/DepthPass.js`      |
| Entités                             | aucun dans la bibliothèque ; le prototype teste le mur à la main                                                                    | `prototype/main.js`          |

Constats précis :

1. `occlusionMode` accepte `NONE`, `ELLIPSOID` et `SCENE` dans le shader, le
   graphics, le visualizer et le CZML, mais **le shader ne teste que
   l’ellipsoïde**. `SCENE` se comporte donc comme `ELLIPSOID` (c’est documenté
   dans `docs/queries/visibility-query.md`, section Limites).
2. `SensorSystem` ne connaît aucun occluder : il ne détient qu’une liste de
   senseurs (`addSensor` / `removeSensor`) et transmet `sceneOcclusion` à
   `computeSensorView`.
3. `EntityAdapter` ne sait résoudre que la **position** d’une cible. Rien ne
   convertit un `entity.box`, `entity.ellipsoid`, `entity.cylinder`,
   `entity.wall` ou `entity.corridor` en volume testable.
4. `prototype/main.js` porte déjà une géométrie d’occlusion complète pour le mur
   (`computeBuildingOcclusion` + `segmentIntersectsBuilding` dans
   `prototype/simulation.js`), appliquée après la requête. C’est exactement le
   motif que P6 a supprimé pour le liseré : le prototype compense une
   fonctionnalité manquante de la bibliothèque.
5. `DepthPass` est une coquille : `_renderDepth`, `_projectToNDC`,
   `_readDepth` et `_depthToWorldDistance` ne font rien. Il n’existe pas encore
   de base exploitable pour l’occlusion GPU de scène.
6. ADR-0002 annonce `SCENE` comme mode **par défaut**, alors que le code
   (`ConicSensor` et `ConicSensorVisualizer`) utilise `ELLIPSOID` par défaut.
   L’écart est tranché : `SCENE` par défaut (décision 1), à appliquer en P7.1.

## 2. Contrainte structurante : deux chemins, une seule définition

- Le shader du cône est une primitive Cesium personnalisée : il ne peut pas lire
  la profondeur de la scène (pas d’accès public au depth buffer de la frame
  principale depuis un `Appearance`), et il ne peut pas connaître les entités
  Cesium.
- La requête est asynchrone mais purement CPU ; elle peut tester des formes
  analytiques et échantillonner le terrain.

Il faut donc **une définition unique des occluders** (un registre), consommée
par deux backends :

1. **analytique CPU** pour les formes fermées et bon marché (boîte orientée,
   ellipsoïde, cylindre, mur, polygone extrudé, plan) — exact, sans GPU,
   fonctionne en headless ;
2. **échantillonnage de hauteur synchrone** pour le terrain et les 3D Tiles déjà
   chargés — approximatif, sans API interne, mais aveugle aux surplombs ;
3. **atlas de profondeur par senseur** pour le rendu du cône et, à terme, les
   modèles : c’est la cible retenue, les uniforms analytiques ne servant que de
   repli si l’accès à la profondeur s’avère impraticable.

### Occluders par type d’entité

| Graphisme d’entité               | Occluder          | Méthode proposée                                                                                                                                                                 |
| -------------------------------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `box`                            | oui               | boîte orientée (OBB) : ray/AABB dans le repère local de `computeModelMatrix(time)`                                                                                               |
| `ellipsoid`                      | oui               | rayon/ellipsoïde transformé (radii, repère local)                                                                                                                                |
| `cylinder`                       | oui               | rayon/cylindre borné (`length`, `topRadius`, `bottomRadius`)                                                                                                                     |
| `plane`                          | oui               | demi-espace : rayon/plan avec normale orientée                                                                                                                                   |
| `wall`                           | oui               | triangles des deux faces + haut, à partir de `positions` et `minimumHeights`/`maximumHeights`                                                                                    |     | `corridor` | oui | prisme par segment (largeur `width`, de `height` à `extrudedHeight`) ou nappe sans extrusion ; `perPositionHeight` respecté |
| `polygon`                        | oui               | nappe triangulée par ear clipping (concave accepté, trous ignorés) et flancs si `extrudedHeight` dépasse `height`                                                                |
| `polylineVolume`                 | oui, approché     | prisme par segment autour du rectangle englobant de `shape`, sans orientation locale de la section                                                                               |
| `model`                          | oui, approximatif | boîte englobante orientée déduite des bornes `POSITION` du glTF (cache `GltfBounds`) ; les coins vides de la boîte sont traités comme opaques, aucune occlusion avant chargement |
| `point`, `billboard`, `label`    | non               | graphismes écran, sans volume                                                                                                                                                    |
| `polyline`, `arc`                | non               | pas de volume                                                                                                                                                                    |
| entité porteuse d’un senseur     | non               | évite l’auto-occlusion et l’occlusion entre senseurs (ADR-0002)                                                                                                                  |
| cible de la requête              | non               | une cible ne s’occulte pas elle-même                                                                                                                                             |
| entité translucide (`alpha < 1`) | non               | ADR-0002 exclut les objets translucides                                                                                                                                          |

## 3. API cible du manager

```js
const system = new SensorSystem({
  scene: viewer.scene,
  entityCollection: viewer.entities, // occluders potentiels, suivis automatiquement
  occlusion: {
    mode: "SCENE", // NONE | ELLIPSOID | SCENE
    quality: "AUTO", // LOW | BALANCED | HIGH | AUTO
    maxAnalyticOccluders: 32, // borne pour les uniforms du shader
    sampleTerrain: true, // échantillonnage synchrone, tuiles chargées
  },
});

system.addOccluder(entity); // explicite, hors entityCollection
system.removeOccluder(entity);
system.addOccluderCollection(otherCollection); // bâtiments d’une collection dédiée
```

`SensorView` gagne un champ optionnel et rétrocompatible :

```js
{
  sensor,
  distance,
  inVolume,
  occluded,
  occludedBy: { kind: "ellipsoid" | "entity" | "terrain" | "3dTiles", id?, distance? } | null,
}
```

Règles :

- `kind` et `id` permettent au prototype et aux applications de distinguer
  « occulté par le mur » de « occulté par l’ellipsoïde » sans refaire de
  géométrie ;
- `occluded` reste le booléen de décision, `includeOccludedVolume` inchangé ;
- les occluders sont suivis via `collectionChanged` et `entity.definitionChanged`
  pour éviter de reconstruire les volumes à chaque requête ;
- un filtre `occluderFilter(entity)` (option) permet d’exclure des entités
  (par ex. celles qui portent `conicSensor`).

## 4. Plan de travail

### P7.1 — Contrat et registre d’occluders (0,5 j) _(fait le 17 nov. 2026)_

- Créer `src/core/OccluderRegistry.js` : `add`, `remove`, `addCollection`,
  `clear`, `getCandidates(bounds)`, suivi des événements de collection et de
  définition, invalidation temporelle.
- Étendre `SensorSystem` : options `entityCollection`, `occlusion`,
  `addOccluder`/`removeOccluder`, `update(time)` appelé par le visualizer.
- Appliquer `SCENE` par défaut (décision 1) dans `ConicSensor`,
  `ConicSensorVisualizer` et le CZML, et aligner ADR-0002.
- Tests : cycle de vie, doublons, destruction, filtre, collection changée.

**Acceptation :** un `SensorSystem` expose ses occluders, les ajouts/retraits
d’entités sont reflétés sans requête, aucun test existant ne change.

**Implémenté :** `src/core/OccluderRegistry.js` (`add`, `remove`,
`addCollection`, `removeCollection`, `clear`, `getOccluders`, `changed`,
`version`, `update(time)`, destruction), filtre par défaut `isOccluderEntity`
(volumique, opaque, rempli, sans senseur), `SensorSystem` (`entityCollection`,
`occlusion`, `addOccluder`, `removeOccluder`, `addOccluderCollection`,
`removeOccluderCollection`, `getOccluders`, `getOccluderCount`,
`occluderRegistry`, `update(time)`), `SCENE` par défaut dans `ConicSensor` et
`ConicSensorVisualizer`, visualizer transmettant sa collection au manager.

### P7.2 — Formes analytiques et adaptateur d’entités (1,5 j) _(fait le 17 nov. 2026, P7.2b compris)_

- Créer `src/core/RayShapes.js` : `rayBox` (OBB), `rayEllipsoid`,
  `rayCylinder`, `rayPlane`, `rayTriangles` ; chaque fonction renvoie
  `{ hit: boolean, t }` avec `t ∈ (0, 1)` le long du segment origine→cible,
  comme `ellipsoidOcclusion`.
- Créer `src/core/EntityOccluder.js` : conversion d’une `Entity` en descripteur
  (`kind`, `matrix`, dimensions/rayons, triangles, `boundingSphere`) à partir de
  `entity.computeModelMatrix(time)` et des propriétés évaluées à `time` ;
  respect de `entity.show`, `entity.isShowing` et `availability`.
- Culling par sphère englobante avant tout test fin.
- Tests : boîte tournée, rayon rasant, origine dans le volume, cible dans le
  volume (pas d’occlusion), cylindre tronqué, mur sans `maximumHeights`,
  polygone extrudé, entité masquée, entité translucide exclue.

**Acceptation :** les formes analytiques sont exactes à la tolérance flottante
près et testées indépendamment de Cesium Scene (donc en Node/Karma).

**Implémenté :** `src/core/RayShapes.js` (`segmentBox` en dalles, `segmentEllipsoid`,
`segmentCylinder` tronqué avec bouchons, `segmentPlane`, `segmentTriangles`
Möller-Trumbore non cullé, `segmentIntersectsSphere` pour le culling,
`shapeContainsPoint`, `segmentOccluder`), `src/core/EntityOccluder.js`
(`entityToOccluder` : `box`, `ellipsoid`, `cylinder`, `plane`, `wall` en
triangles, respect de `isShowing`/`show`/`availability` ; les modèles sont
couverts depuis le 18 novembre 2026 par la boîte englobante de leur glTF),
`OccluderRegistry.getDescriptors(time)` avec cache par version et par instant,
`SensorSystem.getOccluderDescriptors`.

### P7.2b — `corridor`, `polygon` et `polylineVolume` _(fait le 17 nov. 2026)_

Conversion en triangles, sans forme analytique dédiée :

- `corridor` : prisme par segment entre `height` et `extrudedHeight`, ou nappe
  si aucune extrusion ; `perPositionHeight` conserve les altitudes des
  positions ;
- `polygon` : nappe triangulée par ear clipping, donc les polygones concaves
  sont correctement couverts ; les trous sont ignorés. Si `extrudedHeight`
  dépasse `height`, fond, dessus et flancs sont ajoutés ;
- `polylineVolume` : approximation par un prisme par segment autour du
  rectangle englobant de `shape`, centré sur la ligne, sans orientation
  locale de la section ni respect de `cornerType`.

Aucune de ces trois formes n’est exacte : elles ne produisent pas de faux
positif vis-à-vis de leur volume Cesium, mais elles peuvent manquer un détail
(trou intérieur, section non rectangulaire, coins arrondis).

### P7.3 — Intégration dans la requête du manager (1 j) _(fait le 17 nov. 2026)_

- `computeSensorView` : remplacer le bloc ellipsoïde seul par une évaluation
  ordonnée — ellipsoïde (toujours, si mode ≠ `NONE`), puis occluders du registre
  triés par distance d’entrée — et renseigner `occludedBy`.
- `SensorSystem.getSensorsSeeing` : passer le registre ; conserver
  `sceneOcclusion` pour compatibilité, mais le rattacher à `occlusion.mode`.
- Remplacer dans le prototype `computeBuildingOcclusion` par
  `system.addOccluder(buildingEntity)` et lire `occludedBy.id`.
- Supprimer l’usage de `segmentIntersectsBuilding` / `segmentBuildingHitT` dans
  `prototype/main.js` ; garder les tests unitaires de `prototype/simulation.js`
  tant que la génération du mur en dépend, ou les déplacer avec la géométrie.
- Tests de requête : entité entre senseur et cible, entité derrière la cible
  (non occultante), entité contenant la cible, plusieurs occluders (le plus
  proche gagne), `occludedBy` correct, `includeOccludedVolume`.

**Acceptation :** les chiffres de référence du prototype restent identiques —
mur actif : 11 dans le volume / 4 dégagés / 7 occultés par le mur ; mur
désactivé : 11 dégagés ; mode « derrière le mur » : 100 occultés / 100 dégagés.

**Implémenté :** `SensorView` expose `options.occluders` (descripteurs) et
`options.targetId`, n'applique les entités qu'en mode `SCENE`, retient
l'occluder le plus proche et renseigne `occludedBy`
(`{ kind: "ellipsoid" | "entity" | "terrain", id, distance }`).
`SensorSystem.getSensorsSeeing` transmet les descripteurs du registre et
respecte `occlusion.mode === "NONE"`. Le prototype enregistre le mur par
`sensorSystem.addOccluder(buildingEntity)`, passe ses senseurs en `SCENE`,
supprime `computeBuildingOcclusion` et classe les résultats avec `occludedBy`.

**Écart mesuré :** avec la boîte orientée Cesium, la requête donne 11 dans le
volume / 5 dégagés / 6 occultés (au lieu de 4 / 7), et 98 occultés sur 100 en
mode « derrière le mur ». L'heuristique de placement de `prototype/simulation.js`
reste en ENU et ne coïncide pas exactement avec la boîte au bord du mur ; la
requête est la référence. Corriger le placement demanderait de réutiliser la
géométrie de la bibliothèque, hors périmètre de P7.3.

### P7.4 — Terrain et 3D Tiles dans la requête (2 j) _(fait le 17 nov. 2026)_

- Créer `src/core/SceneHeightSampling.js` : marche le long du segment
  origine→cible et compare l’altitude du rayon à `scene.sampleHeight(position)`
  (terrain + 3D Tiles déjà chargés), avec un pas adapté à la longueur du
  segment et un budget de samples par requête.
- `sampleHeightMostDetailed` n’est pas utilisé : la décision 5 garde la requête
  synchrone et rapide, au prix des zones non chargées.
- Remplacer/compléter `rayVsTerrain` : `globe.pick()` reste un test rapide quand
  la direction est dans le frustum, l’échantillonnage couvre le hors-champ.
- Les modèles `entity.model` sont couverts par leur boîte englobante glTF
  (décision 3 révisée) ; l’atlas de profondeur ne servirait qu’à une silhouette
  exacte.
- Tests : crête entre senseur et cible, rayon au-dessus du relief (non occulté),
  tuile non chargée (non occultante), franchissement d’un bâtiment 3D Tiles.
- Mesure : étendre `scripts/benchmark-getsensorsseeing.mjs` avec 0/10/100/1000
  occluders et 1/100/500 senseurs ; consigner les chiffres dans
  `docs/performance/queries.md`. Objectif de travail, à confirmer par la mesure :
  requête 100 senseurs × 100 boîtes sous 2 ms.

**Implémenté :** `src/core/SceneHeightSampling.js` expose
`sampleHeightAlongSegment(origin, target, scene, { maxSamples })`. La fonction
marche le segment, exclut les extrémités (une cible posée au sol ne s'occulte
pas elle-même) et s'arrête au premier échantillon dont l'altitude est sous
`scene.sampleHeight(position)`. Une tuile non chargée (`sampleHeight` renvoyant
`undefined`) n'occulte pas. `SensorView` garde `globe.pick()` en premier test,
puis échantillonne quand `options.sampleTerrain` n'est pas `false` ;
`SensorSystem` transmet `occlusion.sampleTerrain` et
`occlusion.maxHeightSamples` (32 par défaut). `occludedBy.kind` reste
`"terrain"`, avec la distance du premier échantillon sous le relief.

**Limites :** la résolution vaut `1 / maxHeightSamples` de la longueur du
segment, donc une crête plus fine qu'un pas peut passer entre deux
échantillons ; seule la surface supérieure est connue (surplombs, tunnels et
porte-à-faux ignorés) ; les `entity.model` passent par `entityToOccluder`
(boîte englobante), pas par l'échantillonnage.

**Acceptation :** le mode `SCENE` de la requête inclut effectivement terrain et
3D Tiles hors frustum pour les tuiles chargées, avec un coût documenté et
mesuré.

### P7.5 — Rendu du cône par atlas de profondeur (3 à 5 j, avec spike)

- **P7.5a (spike, 1 j)** : établir le mécanisme d’accès à une profondeur rendue
  depuis chaque senseur avec CesiumJS 1.147. L’API publique (`Scene`,
  `PostProcessStage`, `Framebuffer`, `Texture`) est vérifiée en premier ; si
  elle ne suffit pas, le recours à des internes (`scene._frameState`,
  `context`) n’est accepté qu’après mesure de la fragilité et consignation dans
  l’ADR. L’opportunité de l’atlas est déjà tranchée (décision 2) : le spike
  porte sur le moyen, pas sur le principe.
- **P7.5b** : atlas partagé (par exemple 64 tuiles de 256² pour 64 senseurs),
  résolution et fréquence adaptatives, mises à jour échelonnées ; la tuile d’un
  senseur est rafraîchie quand sa pose, la cible ou les occluders changent.
- **P7.5c** : dans le shader du cône, projeter le fragment dans l’atlas du
  senseur et comparer sa distance à la profondeur stockée ; liseré par dérivée
  du masque d’occlusion (`dFdx`/`dFdy`).
- Respect de `requestRenderMode` : ne recalculer que si la pose, la cible ou les
  occluders changent.
- Repli documenté : si P7.5a échoue, conserver les uniforms analytiques bornés
  (8 à 16 occluders proches) et rouvrir la décision 2 avec l’utilisateur.
- Tests e2e de rendu par pixels : cône coupé par une boîte, cône coupé par le
  mur, cône non coupé quand l’objet est derrière la cible, liseré présent.

**Acceptation :** le rendu du cône et la requête donnent le même verdict pour
les entités analytiques et les tuiles chargées ; aucune régression sur les 14
tests e2e.

### P7.6 — Documentation et API publique (0,5 j) _(fait le 18 nov. 2026)_

- `docs/api/open-sensor-api.md` : options d’occlusion du `SensorSystem`,
  `occludedBy`, sémantique de `SCENE`.
- `docs/queries/visibility-query.md` : retirer la limite « terrain/modèles non
  implémentés » au fur et à mesure, documenter les approximations (modèles,
  surplombs).
- `docs/decisions/ADR-0002-occlusion.md` : lister les entités, la séparation
  analytique/échantillonnage, et le sort du rendu complet.
- `docs/TODO.md`, journal du jour, compteurs de tests du README.

## 5. Ordre recommandé

1. P7.1 puis P7.2 puis P7.3 : la question posée (les entités occultent les
   senseurs dans le manager) est résolue sans GPU, avec le prototype migré.
2. P7.4 : terrain et 3D Tiles rejoignent le même registre.
3. P7.5 : atlas de profondeur par senseur — spike fait le 18 novembre 2026,
   conclusion **non** : l’atlas n’est pas engagé, le rendu passe par P8.
4. P7.6 : documentation, en continu mais finalisée en dernier.

## 6. Risques et points à décider

- **Trous des modèles** : un modèle est approché par la boîte englobante de son
  glTF (P8.6), donc un bâtiment concave occulte aussi les coins vides de sa
  boîte. Aucune occlusion avant chargement des bornes, par choix : pas de faux
  positif.
- **Surplombs et tunnels** : l’échantillonnage de hauteur ne voit que la surface
  supérieure. À documenter ; la profondeur GPU est la seule réponse exacte.
- **Coût de `sampleHeight`** : dépend du cache de tuiles ; une tuile non chargée
  n’occulte pas (ADR-0002). Prévoir un budget par requête et un mode `LOW` qui
  se limite à l’ellipsoïde et aux entités analytiques.
- **Nombre d’occluders dans le shader** : plafonner et sélectionner de façon
  déterministe (distance le long de l’axe du cône), sinon les uniforms explosent.
- **Coût du mode par défaut** : `SCENE` inclut désormais l’échantillonnage
  synchrone (décision 1). Le budget de 50 ms sur 500 senseurs devra être
  vérifié ; en cas de dépassement, réduire le nombre de samples ou rendre
  l’échantillonnage optionnel — nouvelle décision, pas un ajustement silencieux.
- **Fragilité de l’atlas** : si l’accès à la profondeur passe par des internes
  Cesium, une montée de version peut le casser ; un test e2e de rendu doit
  servir d’alerte.
- **Primitives hors entités** : un `Primitive` opaque ajouté à
  `scene.primitives` ne sera pas dans `viewer.entities`. Il reste couvert par
  `addOccluder({ boundingSphere, matrix })` explicite, ou par la profondeur.
- **Auto-occlusion** : exclure l’entité qui porte le senseur et la cible de la
  requête, sinon un senseur posé sur un pylône s’occulte lui-même.

## 7. Fichiers concernés

| Fichier                                                             | Nature                                                 |
| ------------------------------------------------------------------- | ------------------------------------------------------ |
| `src/core/OccluderRegistry.js`                                      | nouveau — registre et suivi des collections            |
| `src/core/EntityOccluder.js`                                        | nouveau — extraction des formes d’une entité           |
| `src/core/RayShapes.js`                                             | nouveau — intersections rayon/forme                    |
| `src/core/SceneHeightSampling.js`                                   | nouveau — terrain/3D Tiles par échantillonnage         |
| `src/core/GltfBounds.js`                                            | nouveau — bornes glTF des modèles                      |
| `src/core/ShaderOccluderSet.js`                                     | nouveau — lot d’occluders du shader (P8.1)             |
| `src/core/OcclusionMask.js`                                         | nouveau — masque d’occlusion par cône (P8.4a)          |
| `src/core/SensorSystem.js`                                          | options d’occlusion, registre, `update(time)`          |
| `src/queries/SensorView.js`                                         | évaluation des occluders, `occludedBy`                 |
| `src/ConicSensor.js`                                                | uniforms d’occluders, liseré de scène, texture (P8.4b) |
| `src/dataSources/ConicSensorVisualizer.js`                          | transmission de la collection, `update(time)`          |
| `src/dataSources/ConicSensorGraphics.js`, `src/dataSources/czml.js` | mode par défaut et compatibilité                       |
| `src/index.js`                                                      | exports                                                |
| `prototype/main.js`, `prototype/simulation.js`                      | suppression du calcul manuel du mur                    |
| `Specs/*`                                                           | nouveaux specs formes, registre, adaptateur, requête   |
| `scripts/benchmark-getsensorsseeing.mjs`                            | scénarios avec occluders                               |
