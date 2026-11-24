# ADR-0017 — Requête de visibilité globale exacte

## Statut

**Décision adoptée le 23 novembre 2026 par l’utilisateur.** Elle remplace, pour
les requêtes de visibilité, le contrat `viewOf()` en snapshot N-1 synchrone retenu
par l’[ADR-0016](ADR-0016-proposition-criteres-gpu-poc.md) et par la révision 1 de
l’[ADR-0015](ADR-0015-contexte-gpu-independant-sensor-manager.md). Le snapshot
N-1 reste le contrat du **maillage V** et du rendu des volumes ; il n’est plus
celui des requêtes. Cette ADR enregistrait initialement la décision et préparait
l’implémentation sans modifier `src/` ni les specs e2e. Par accord explicite
postérieur de l’utilisateur, le lot d’implémentation a été étendu à `src/`,
`prototype/`, `scripts/` et `tests/e2e/` ; ce périmètre historique ne s’applique
donc plus au code livré. Aucun push, aucun merge ni changement du `README.md`
racine. Aucune assertion e2e dépendante du timing ou du contenu de la première
frame n’a été ajoutée.

## Contexte

L’intégration du lot 4 a branché le pipeline GPU 3D Tiles dans `viewOf()` par un
snapshot N-1. Le maillage V interroge exactement les directions de la grille,
mais une requête `viewOf(target)` interroge une direction arbitraire. Le lecteur
du snapshot choisit alors la cellule de grille la plus proche
(`nearestGridCell`, `src/core/SensorManager.js:766`) et met sa distance à
l’échelle avec `maxT / tMaxGrid`. Une sonde à GPU exact sur les rayons de grille,
avec 484 cibles autour d’un proxy de 5 m, a produit 88 faux positifs de
classification et 180 écarts de distance supérieurs à 1 mm. Le critère ADR-0015
de zéro désaccord hit/null est donc respecté sur l’oracle de rayons, mais pas sur
la surface publique de requête.

La variante `Promise` éprouvée dans le POC
(`scripts/poc-view-contracts.mjs:389`) attendait seulement la publication d’un
snapshot et réutilisait la même grille. Le constat « pas d’avantage clair » ne
s’applique pas à une requête qui calculerait ses propres rayons. L’utilisateur a
décidé de privilégier la précision et a précisé la sémantique attendue :

- pour un point, le test est le faisceau origine senseur → point, non coupé par
  un occulteur, avec contrôle de `zMin`/`zMax` ;
- pour une entité, on considère ses facettes et on déclare l’objet vu dès
  qu’une facette est en vue directe, sans calculer de pourcentage d’immersion ;
- la visibilité doit être déterminée par **rasterisation depuis l’origine du
  senseur**, et non par un échantillonnage de la grille V ;
- le résultat est la **liste des senseurs suivis par le manager**, avec distance
  et angles dans le repère NED local de la cible.

## Décision

### 1. API publique

`SensorManager.prototype.viewOf(target, options = {})` remplace
`DetailedSensor.prototype.viewOf()` dans l’API publique. Il retourne :

```ts
SensorManager.prototype.viewOf(
  target: Entity | Primitive | Cartesian3,
  options?: {
    time?: JulianDate;
    ellipsoid?: Ellipsoid;
    targetId?: string;
    includeOccludedVolume?: boolean;
  },
): Promise<SensorView[]>
```

`SensorView` est :

```ts
{
  sensor: DetailedSensor;
  distance: number;          // mètres, cible -> origine du senseur
  azimuth: number;           // radians [0, 2π), 0 = nord, sens horaire, NED cible
  elevation: number;         // radians [-π/2, π/2], positif vers le haut, NED cible
  occluded: boolean;         // false dans la liste par défaut
  hit: {                     // null si aucune facette n’est vue
    facet: number;
    point: Cartesian3;
    beamDistance: number;
  } | null;
}
```

La liste contient uniquement les senseurs suivis par le manager qui voient la
cible. Elle est triée par `distance` croissante. Les senseurs `show: false`,
ceux dont la cible est hors du motif ou hors de `[zMin, zMax]`, et ceux dont
toutes les facettes sont occultées sont exclus. `includeOccludedVolume: true`
conserve ces derniers avec `occluded: true` et `hit: null`. Si la cible coïncide
avec l’origine d’un senseur, `distance` vaut `0` et les angles sont fixés à `0`
par convention.

La primitive ponctuelle est conservée en interne sous un nom privé. La méthode
publique `DetailedSensor.viewOf()` est retirée ; les 34 assertions de specs, le
bouton `Query cible` du prototype, les specs e2e et les deux bancs qui
l’appellent sont migrés vers `await manager.viewOf(...)`.

### 2. Repère NED local de la cible

L’utilitaire Cesium existant est réutilisé :
`Cesium.Transforms.northEastDownToFixedFrame(origin, ellipsoid, result)`. Aucune
conversion NED maison n’est introduite.

Le vecteur `d = sensor.origin - targetPos` est ramené dans ce repère par la
transformation inverse rigide. Composantes : `x` = nord, `y` = est, `z` = bas.
Alors :

- `distance = |d|` ;
- `azimuth = atan2(d.y, d.x)`, normalisé dans `[0, 2π)` ;
- `elevation = atan2(-d.z, hypot(d.x, d.y))`.

L’ellipsoïde passé à `northEastDownToFixedFrame` est celui des options, sinon
`Ellipsoid.WGS84`. Le manager ne conserve pas d’ellipsoïde propre.

### 3. Test de visibilité par rasterisation

Pour un point, le test se réduit au faisceau exact origine → point : motif,
`zMin`/`zMax`, ellipsoïde, terrain, tuiles 3D et occulteurs d’entités, avec
exclusion de la cible elle-même via `targetId`.

Pour une entité :

1. extraire les facettes de la cible à l’instant `options.time` ;
2. rasteriser ces facettes depuis `sensor.origin` dans une fenêtre de **256 × 256**
   pixels, centrée sur la cible ;
3. pour chaque pixel, former le rayon origine → point de la facette ;
4. appliquer le motif et `[zMin, zMax]` au **point d’intersection**, pas seulement
   à la position résolue de l’entité ;
5. tester les occulteurs avant ce point ;
6. déclarer le senseur visible dès qu’un pixel est accepté et arrêter le test des
   autres facettes.

La résolution de 256 × 256 est une valeur interne, non une option publique. Elle
est figée avant toute lecture de campagne et archivée avec les métriques. Toute
modification nécessite une révision de cette ADR, jamais un ajustement après
lecture des résultats.

La première implémentation est **CPU**, en réutilisant `_firstHitInfo()` comme
oracle exact : elle évite de réintroduire `float32` dans un critère de précision
et permet de traiter la requête par tranches dans la Promise. Une rasterisation
GPU reste possible, mais nécessitera une ADR distincte et une nouvelle
qualification.

### 4. Périmètre des facettes

`entityToOccluder()` fournit déjà des triangles monde pour `wall`, `polygon`,
`corridor` et `polylineVolume` ; `RayShapes.segmentTriangles()` sait les tester.
Ces formes sont donc supportées telles quelles.

Les formes `box`, `ellipsoid`, `cylinder` et `plane` sont aujourd’hui
analytiques : leur conversion en facettes, ou la définition explicite de leur
surface analytique comme « facette », doit être précisée dans le lot
d’implémentation avant tout test. Les entités `model` restent approchées par la
boîte englobante du glTF ; cette limite de précision est documentée et
archivée, elle n’est pas masquée par la rasterisation.

Le niveau d’immersion d’une cible dans le volume d’un senseur est **hors
périmètre**. Il fera l’objet d’une méthode publique distincte et d’une ADR
dédiée.

## Effets sur les décisions antérieures

- ADR-0015 révision 1 : le contrat `viewOf()` en snapshot N-1 synchrone est
  remplacé pour les requêtes. La définition révisée de `d_cpu` et la tolérance
  `1e-3 m` restent inchangées et s’appliquent au rayon exact de la requête.
- ADR-0016 : la décision de figer `ViewOf` en snapshot N-1 est remplacée. La
  `Promise` est retenue pour un motif de précision, non de gain de performance.
- ADR-0005 : la requête globale est réintroduite, mais sur `SensorManager` et
  avec des angles NED en plus de la distance.
- Le snapshot N-1, le double tampon et l’empreinte GPU du lot 5 restent en place
  pour `update()` / `getMesh()` / `getMeshVersion()`. Aucun changement du chemin
  de rendu n’est décidé ici.
- La porte G3 est réouverte. Les portes G4 et G5 restent fermées jusqu’à la
  nouvelle référence visuelle et la nouvelle qualification de la requête.

## Conséquences

- Lot d’implémentation réalisé : requête globale asynchrone, extraction des
  facettes, rasterisation CPU par tranches, conversion NED via Cesium, migration
  des appelants.
- Aucune assertion e2e de timing ni de contenu de première frame n’est ajoutée.
- Le critère visuel automatique et la revue humaine restent conservés.
- Aucun push ni merge sans accord explicite distinct.

## Risques

- Le coût d’une requête passe d’un rayon à 65 536 pixels par senseur. À 500
  senseurs, la Promise doit répartir le travail sur plusieurs frames ; le gain
  mesuré sur le maillage V ne peut pas être transposé à la requête.
- La visibilité « au moins une facette » dépend de la résolution de
  rasterisation. Une facette plus petite qu’un pixel peut être manquée ; la
  valeur 256 × 256 est donc un critère de précision assumé, pas une garantie
  mathématique continue.
- Les modèles glTF restent limités à leur boîte englobante : une facette réelle
  peut être déclarée visible alors que la boîte est vue, ou inversement.
- Le retrait de `DetailedSensor.viewOf()` est une rupture d’API publique ; elle
  doit être annoncée dans le journal et dans la documentation d’API.

## Hors périmètre

- Aucune modification de `src/` par cette ADR.
- Aucune méthode publique d’immersion, aucune option publique de résolution.
- Aucune rasterisation GPU, aucun changement du chemin de rendu V.
- Aucun changement de CZML ni de `README.md` racine. Les specs e2e ont été
  migrées vers l’API asynchrone, sans assertion de timing ni de première frame.

## Références

- [ADR-0005 — Requête de visibilité `getSensorsSeeing`](ADR-0005-visibility-query.md)
- [ADR-0015 — Contexte GPU propriété du `SensorManager`](ADR-0015-contexte-gpu-independant-sensor-manager.md)
- [ADR-0016 — Critères d’adoption du pipeline GPU](ADR-0016-proposition-criteres-gpu-poc.md)
- [Dossier d’implémentation](../technical/poc-gpu-implementation-dossier.md)
- [Variantes `ViewOf`](../performance/poc-view-variants.md)
- [Contrats de publication `ViewOf`](../performance/poc-view-contracts.md)
- [Requête de visibilité](../queries/visibility-query.md)
