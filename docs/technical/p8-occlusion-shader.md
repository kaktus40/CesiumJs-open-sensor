# Occlusion de scène dans le shader du cône — feuille de route P8

> **Document historique (21 novembre 2026).** Les cases encore ouvertes ci-dessous
> décrivent l'ancienne architecture : masque CPU `OcclusionMask`, atlas de
> profondeur et variante de shader par cône ont été retirés avec la surface
> legacy. Le rendu repose désormais sur la carte d'horizon, les samplers
> `TerrainOcclusion` / `Tiles3DOcclusion` et les volumes détaillés. Ces cases ne
> constituent plus un plan d'action : les tâches encore pertinentes sont
> reformulées dans [le TODO](../TODO.md), notamment la mesure du coût d'horizon,
> la validation avec de vrais 3D Tiles et le raffinement des modèles concaves.

État : feuille de route arrêtée le 18 novembre 2026. **P8.1, P8.2 et P8.4**
implémentés le même jour ; P8.3 à P8.6 ouverts. Décisions A et B retenues ;
l’atlas de profondeur (P7.5b/c) reste hors périmètre. **P8.6 livré pour les
modèles 3D** le 18 novembre 2026 ; les 3D Tiles attendent le masque B. **P8.4a
livré** le même jour : masque CPU à deux passes, index du bloqueur compris ; la
texture et le GLSL restent en P8.4b. Les fichiers cités dans ces jalons
(`src/ConicSensor.js`, `src/core/OcclusionMask.js`) appartiennent à l'ancienne
architecture et ont été supprimés avec la surface legacy.

## Objectif

Le fragment shader du cône ne teste aujourd’hui que l’ellipsoïde
(`czm_ellipsoidInverseRadii`). Le mur est donc invisible pour lui : il masque le
cône uniquement par le depth buffer, et le liseré n’est jamais coupé au bord
d’un occluder. Objectif : que le rendu teste **l’ellipsoïde et tous les
occluders de la scène** avec la même définition que la requête, et que le
liseré devienne la frontière du volume réellement bloqué.

## Décisions

1. **Option A d’abord** — uniforms analytiques bornés, testés par fragment :
   boîte orientée, cylindre, ellipsoïde, plan. Capacité shader
   `SHADER_OCCLUDER_CAPACITY` = 8 emplacements, plafond par senseur
   `maxShaderOccluders` (8 par défaut).
2. **Option B ensuite** — masque d’occlusion par cône (grille
   azimut × élévation : distance du premier bloqueur **et index de ce
   bloqueur**, affinée en seconde passe), utilisé comme bascule automatique
   au-delà du plafond ou en `quality: "HIGH"`.
3. **Une seule définition des occluders** : `OccluderRegistry.getDescriptors()`,
   déjà consommée par `getSensorsSeeing`. Aucune géométrie dupliquée dans le
   prototype ni dans le visualizer.
4. **Le liseré devient la frontière du masque** : la distance du premier
   bloqueur est le minimum entre l’ellipsoïde et les occluders, et le contour
   est tracé là où elle traverse 1 à l’échelle du pixel. `SensorTrace` reste un
   outil de diagnostic hors rendu.
5. **Le shader ne décide jamais de l’API** : `getSensorsSeeing` reste la source
   de vérité ; le rendu ne fait que l’illustrer.
6. **Triangles, modèles et 3D Tiles** : `triangles` (corridor, polygon,
   polylineVolume) ne sont pas testables en uniforms ; ils sont ignorés par A
   (pas de faux positif) alors que la requête les teste. `model` entre dans A
   sous forme de boîte englobante orientée, déduite des bornes `POSITION` de son
   glTF (`src/core/GltfBounds.js`) : le modèle occulte donc la requête **et** le
   rendu, au prix des coins vides de la boîte. Terrain et 3D Tiles occultent la
   requête par échantillonnage de hauteur (`scene.sampleHeight`) ; leur
   découpage dans le rendu exige le masque B (P8.6).
7. **Le masque porte l’index du bloqueur**, pas seulement une distance. Un
   texel vaut 0 pour « dégagé » et `k + 1` sinon (occluders d’abord,
   échantillonneurs ensuite). Côté CPU, l’index identifie la silhouette qui coupe
   le cône ; côté GPU (P8.4b), il permet de tester **analytiquement le seul
   candidat** avec les fonctions déjà écrites en P8.2, donc d’obtenir un contour
   exact pour les formes analytiques au lieu d’une distance quantifiée. Le champ
   ne coûte rien à l’encodage : l’ajouter après coup obligerait à refaire le
   masque et la texture.
8. **Deux passes : grossière, puis raffinée au contour.** Une grille
   uniformément fine coûte cher sur tout le cône alors que seule la frontière a
   besoin de précision. La passe 1 échantillonne la grille complète ; la passe 2
   sous-divise **uniquement les cellules de frontière** (état bloqué/dégagé
   différent d’un voisin, ou deux voisins bloqués séparés de plus de
   `boundaryDistanceRatio` = 15 % de la portée, cas d’une silhouette devant une
   autre). Surcoût borné par `maxRefinedRatio` (25 % des cellules).
   Une **« hitbox » par entité est écartée** : ce serait une troisième vérité
   à côté du glTF et des géométries Cesium, qui dérive et peut contredire la
   requête. La passe 2 ne raffine que des distances déjà obtenues par la même
   définition, et ne peut donc que **retirer** de l’occlusion, jamais
   l’élargir — condition de non-divergence entre liseré et requête.

## Architecture cible

```text
EntityCollection / addOccluder
  → OccluderRegistry          (version, changed, getDescriptors)
    → SensorSystem            (options occlusion.shaderOccluders, maxShaderOccluders)
      → ShaderOccluderSet     (nouveau : culling + encodage + cache par version)
        → ConicSensor         (uniforms A / texture B, mise à jour en place)
          → fragment shader   (discard + liseré)
```

Un lot d’occluders est calculé **par senseur**, pas globalement : le culling
dépend de l’apex et de l’axe du cône. Le lot n’est recalculé que si la version du
registre, l’instant d’évaluation ou la matrice du senseur changent.

## Contrats

### Repère et précision

Le shader travaille en `v_positionEC` (relatif à l’œil). Les matrices
d’occluders et l’apex sont passés en **repère relatif au senseur** (translation
retirée côté CPU en float64) pour éviter la perte de précision ECEF en
float32. La direction du rayon est reconstruite par
`p = (czm_inverseView * vec4(v_positionEC, 1.0)).xyz - u_sensorOriginWC`.
Marge de tolérance : 1 m, soit 0,5 % de l’épaisseur du mur de 200 m.

### Uniforms de l’option A

```glsl
uniform int  u_occluderCount;            // 0 = aucun occluder analytique
uniform mat4 u_occluderWorldToLocal[8];  // rotation monde -> repère local
uniform vec3 u_occluderOriginLocal[8];   // apex dans le repère local, en float64
uniform vec3 u_occluderMinimum[8];       // boîte
uniform vec3 u_occluderMaximum[8];       // boîte
uniform vec4 u_occluderParams[8];        // x rayon haut, y rayon bas, z longueur, w type
```

Le type est porté par `u_occluderParams[].w` (0 boîte, 1 cylindre, 2 ellipsoïde,
3 plan), ce qui évite un tableau d’`int` et un second encodage.

Le test par fragment est le portage exact de `src/core/RayShapes.js` : dalles
pour la boîte, quadrique pour le cylindre et l’ellipsoïde, demi-espace orienté
pour le plan. Un fragment est éliminé si un occluder renvoie
`0 < t < 1 - 1e-4`.

### Option B — masque d’occlusion

- Grille par défaut : 64 azimuts × 16 élévations, soit 1 024 rayons par cône
  (passe 1).
- Par cellule : distance du premier bloqueur, **index du bloqueur**, et
  distance quantifiée. Trois tableaux parallèles (`Float32Array`,
  `Uint8Array`, `Uint8Array`).
- Bloqueurs : descripteurs `OccluderRegistry` testés par `segmentOccluder`,
  plus des **échantillonneurs injectés** `(apex, direction, portée) =>
distance | null` pour le terrain et les 3D Tiles (`sampleHeight`). Le module
  ne dépend pas de Cesium hors `Cartesian3` : il reste testable en Node.
- Raffinement (passe 2) : sous-division ×4 des seules cellules de frontière,
  soit 16 sous-rayons par cellule. Résultat dans `mask.refinement`
  (`azimuth`, `elevation`, `distance`, `index`, `cells`, `truncated`). Précision
  de contour divisée par le facteur pour +20 à 30 % de rayons.
- Encodage : 0 = dégagé, 1 à 255 pour la distance répartie sur la portée
  (la valeur 1 n’est donc jamais confondue avec « dégagé »).
- Upload : `Uint8Array` des distances dans une `Cesium.Texture` par senseur,
  filtrage `LINEAR` pour la distance, `NEAREST` pour l’index (on ne peut pas
  interpoler un identifiant) ; pas de mipmap.
- Échantillonnage : direction du fragment exprimée dans le repère du cône
  (`pointMC`), puis `atan(y, x)` et `acos(dot(axis, dir))` → UV.
- Recalcul : événement `changed` du registre, déplacement du senseur,
  changement d’instant ; throttle à une reconstruction par frame au maximum.

## Phases

### P8.1 — Lot d’occluders côté CPU

- [x] Créer `src/core/ShaderOccluderSet.js` : à partir des descripteurs et du
      cône (apex, axe, demi-angle, portée), produire un lot borné.
- [x] Culling : sphère englobante de l’occluder ∩ cône élargi ; tri par distance
      à l’apex ; plafond `maxShaderOccluders`.
- [x] Encodage sans allocation par frame : `Float32Array` réutilisé, `kind`,
      `minimum`, `maximum`, `radii`, `inverseMatrix`.
- [x] Invalidation : `occluderRegistry.version`, `update(time)`, `setModelMatrix`.
- [x] Tests : culling, tri, plafond, descripteurs `triangles` écartés, lot vide.

### P8.2 — Option A dans `ConicSensor`

- [x] Options `shaderOccluders` (bool), `maxShaderOccluders`, `occluderSet`.
- [x] Uniforms du lot, mis à jour sans `_buildPrimitive()`.
- [x] GLSL : `firstHitEllipsoid`, `firstHitBox`, `firstHitCylinder`,
      `firstHitPlane`, `firstHitOccluders` ; `discard` et liseré par dérivée.
- [x] `occlusionMode` conservé : `NONE` désactive tout, `ELLIPSOID` reproduit le
      comportement actuel à l’identique, `SCENE` ajoute les occluders du lot.
- [x] Tests unitaires : uniformes, invalidation, absence de reconstruction.
- [x] Tests e2e : cône derrière le mur absent en pixels, liseré visible devant.

### P8.3 — Intégration `SensorSystem` / visualizer / CZML

- [x] `SensorSystem` : `occlusion.shaderOccluders` (valeurs `AUTO`, `OFF`,
      `FORCE`), `occlusion.maxShaderOccluders`, `getOcclusionMask(sensor)` et
      descripteurs transmis au visualizer. _(fait le 18 novembre 2026)_
- [x] `ConicSensorVisualizer` : pousser le lot par senseur quand la version
      change ; ne rien faire sinon. _(fait le 18 novembre 2026)_
- [x] CZML : extension `openSensor_occlusion` (`shaderOccluders`,
      `maxShaderOccluders`, `maskSampleTerrain`, …) appliquée au `SensorSystem`
      du visualizer, même si le paquet arrive après sa création. →
      `src/dataSources/czml.js`, `src/dataSources/ConicSensorVisualizer.js`,
      `SensorSystem.setOcclusionOptions`, `Specs/CzmlSpec.js`,
      `Specs/ConicSensorVisualizerSpec.js`, `Specs/SensorSystemSpec.js`.
- [x] API : `docs/api/open-sensor-api.md`, schéma
      `docs/api/czml-schema.md`, limites dans
      `docs/queries/visibility-query.md`. _(fait le 19 novembre 2026)_

### P8.4a — Option B, masque CPU _(livré le 18 novembre 2026)_

- [x] Créer `src/core/OcclusionMask.js` : grille azimut × élévation, distance
      du premier bloqueur, **index du bloqueur**, quantification 8 bits.
- [x] Échantillonneurs injectés pour terrain et 3D Tiles, sans dépendance
      Cesium au-delà de `Cartesian3` (testable en Node).
- [x] Passe 2 : raffinement adaptatif des cellules de frontière (détection par
      changement d’état ou saut de distance), facteur 4, plafond
      `maxRefinedRatio`.
- [x] Tests : grille vide, cône invalide, premier bloqueur et index,
      quantification, échantillonneurs, raffinement, plafond, lecture d’une
      direction. → `Specs/OcclusionMaskSpec.js`.

### P8.4b — Option B, texture et GLSL _(volume livré le 18 novembre 2026)_

- [x] Texture par senseur : RGBA (rouge = distance quantifiée, vert = index du
      bloqueur), filtrage `NEAREST` — un index ne s’interpole pas — et
      `flipY: false` pour que la ligne 0 soit celle de l’axe du cône.
      `Texture.copyFrom` réécrit la grille en place ; seule une taille
      différente recrée la texture. Transmission par `appearance.uniforms`
      validée par `tests/e2e/mask-texture.spec.js` (valeurs relues exactement,
      `copyFrom` et remplacement d’uniform visibles au rendu suivant).
- [x] Shader : azimut et élévation calculés avec **la même base** que la passe
      CPU (`u_maskAxis`, `u_maskEast`, `u_maskNorth`), UV au centre de cellule,
      `discard` si `distance_masque / distance_fragment < 1`, liseré partagé
      avec l’option A (`isOnBoundary`).
- [x] Le sampler n’est compilé que si le senseur reçoit `options.context`
      (`scene.context`) : sans contexte, le shader reste celui de l’option A.
      Cesium exige que **tous** les uniforms actifs figurent dans
      `appearance.uniforms` (un sampler manquant fait échouer le rendu), d’où
      une texture 1×1 neutre tant qu’aucun masque n’est fourni.
- [x] Gestion mémoire : `clearOcclusionMask()` désactive sans détruire (le
      sampler doit rester lié), `destroy()` libère la texture.
- [x] Tests : masque synthétique sur un mur invisible → le cône perd 69 % de
      ses pixels, puis revient identique après `clearOcclusionMask`
      (`tests/e2e/mask-occlusion.spec.js`).
- [x] Bascule automatique : `occlusion.shaderOccluders` (`AUTO` bascule dès
      que les candidats dépassent `maxShaderOccluders`, `OFF` ne l’utilise
      jamais et prime sur un appel forcé, `FORCE` l’impose) ;
      `occlusion.quality: "HIGH"` force le masque. Le visualizer transmet
      `scene.context` et ne régénère le masque que si la version du registre,
      la portée, le demi-angle ou la matrice du senseur changent.
- [x] Contour exact : le masque est construit sur **le lot culled**, donc son
      index `k + 1` désigne `u_occluder*[k]` et le shader teste analytiquement
      le seul candidat (`occluderHitAt`). Hors du lot (terrain, 3D Tiles), la
      distance quantifiée reste la seule lecture disponible.
- [ ] Erreur angulaire < 1 texel et coût CPU de génération (100 cônes ×
      1 024 rayons) ; en attendant, le masque n’est régénéré que sur
      changement.

### P8.6 — Modèles 3D et 3D Tiles dans le rendu

- [x] Modèles : bornes glTF (`GltfBounds.parseGltfBounds`, cache non bloquant)
      converties en boîte orientée par `entityToOccluder`, puis transmises au
      shader par le lot A existant, sans nouveau code GLSL.
- [x] Invalidation : l’arrivée des bornes incrémente `OccluderRegistry.version`,
      sinon un modèle chargé n’occulterait qu’au prochain changement d’entité.
- [x] Filtre : `model` fait partie des occluders, neutralisable par
      `occlusion.models: false` ; base des URI relatives via
      `occlusion.modelBaseUrl`.
- [ ] 3D Tiles et terrain dans le rendu : le masque B échantillonne
      `scene.sampleHeight` par direction de cône (`options.samplers`, déjà
      supporté par `OcclusionMask`) ; la texture et la comparaison par
      fragment restent en P8.4b.
- [ ] Prototype : ajouter un modèle glTF puis un `Cesium3DTileset` pour valider
      visuellement le cône découpé par un bâtiment.
- [ ] Limite à mesurer : un modèle non parallélépipédique occulte aussi les
      coins vides de sa boîte. Après un hit de la boîte, la requête pourrait
      re-tester les **triangles du glTF** (un rayon par cible et par hit, sans
      impact GPU) ; chiffrer l’écart sur un modèle concave du prototype.

### P8.5 — Validation, mesures, documentation

- [ ] `scripts/benchmark-shader-occlusion.mjs` : temps de préparation CPU
      (culling A, masque B) pour 1, 100 et 500 cônes, 1 et 8 occluders.
- [ ] Prototype : mur opaque + 2–3 boîtes d’essai, bascule A/B, captures.
- [ ] Documentation : ce document, `docs/TODO.md`, `docs/README.md`, ADR-0002.
- [ ] Validation visuelle humaine sous Chrome/Firefox graphiques.

## Critères d’acceptation

1. Depuis le côté senseur, aucun fragment de cône ni de liseré n’apparaît
   derrière un mur opaque (assertion pixel e2e).
2. Le liseré est coupé net au bord du mur (150 km × 500 m à 1,2 km).
3. `NONE` ne teste rien ; `ELLIPSOID` produit exactement le rendu actuel.
4. Préparation CPU < 5 ms par frame pour 100 cônes et 8 occluders (hors GPU).
   Mesuré le 18 novembre 2026 : 3,98 ms en grille 32 × 8 contre 15,9 ms en
   64 × 16 ; la résolution du masque suit donc `quality`.
5. Aucune régression : `npm test`, `npm run lint` et `npm run test:e2e` verts.

## Risques et parades

| Risque                                      | Impact                    | Parade                                                                                     |
| ------------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------ |
| Tableaux d’uniformes `mat4[32]` mal inférés | A non démarrable          | packer en `Float32Array` et alimenter `gl.uniformMatrix4fv` ; sinon texture 1D de matrices |
| Précision float32 en ECEF                   | occlusion fantôme         | repère relatif au senseur, marge de 1 m, tests à 25 km                                     |
| Coût par fragment (N tests)                 | fps                       | culling par sphère, plafond `maxShaderOccluders` (8), bascule automatique B                |
| Masque B crénelé                            | qualité du liseré         | filtrage linéaire, contour par dérivée, résolution 64 × 16 mini                            |
| Mur translucide                             | liseré visible au travers | mur opaque requis ; documenter la contrainte                                               |
| Mesures GPU sous SwiftShader                | chiffres trompeurs        | benchmark CPU seulement en CI, profil manuel sur GPU                                       |

## Dépendances et ordre

```text
P8.1 ──► P8.2 ──► P8.3 ──► P8.4a ──► P8.4b ──► P8.5
                            P8.6 ─────────────┘
```

P8.1 et P8.2 sont livrables et testables sans P7.5. P8.4a (masque CPU) est
indépendant du rendu et déjà testé ; P8.4b (texture, GLSL) ne démarre qu’après
validation du rendu A sur le prototype. P8.6 est partiellement livré : les
modèles 3D n’ont plus besoin de l’atlas de profondeur, leur boîte englobante
suffit ; P7.5b/c restent ouverts pour une silhouette exacte, et les 3D Tiles
passent par le masque B.

## Estimations

| Phase | Contenu                          | Charge |
| ----- | -------------------------------- | ------ |
| P8.1  | lot, culling, encodage, tests    | 1 j    |
| P8.2  | shader A, liseré, uniformes      | 2 j    |
| P8.3  | manager, visualizer, CZML, docs  | 1 j    |
| P8.4a | masque CPU, index, raffinement   | 1 j    |
| P8.4b | texture, GLSL, bascule           | 1 j    |
| P8.6  | modèles 3D (livré), 3D Tiles B   | 1,5 j  |
| P8.5  | benchmark, prototype, validation | 1 j    |

Total indicatif : 8,5 jours ouvrés, hors validation visuelle humaine.
