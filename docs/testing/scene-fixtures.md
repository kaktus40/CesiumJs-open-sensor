# Scènes de test

## Principe

La suite active compte 208 tests unitaires (`npm test`) et 35 tests e2e
(`npm run test:e2e`). Les scènes sont séparées en deux catégories :

1. scènes déterministes sans réseau ;
2. scènes d’intégration terrain / 3D Tiles avec fournisseur externe contrôlé.

## Scènes déterministes

Elles doivent fonctionner sans token et sans accès réseau :

- ellipsoïde Cesium ;
- entités opaques créées localement (`box`, `ellipsoid`, `cylinder`, …) ;
- entités translucides qui ne doivent pas occulter ;
- 1, 100 et 500 senseurs, avec `DetailedSensorGraphics` et
  `DetailedSensorVisualizer` ou via `Specs/fixtures/benchmark-500.czml` ;
- poses et portées issues de la fixture CZML générée avec `openSensor_sensor` ;
- `SensorManager` avec les booléens `ellipsoid`, `terrain` et `tiles3D` désactivés
  sauf besoin explicite.

Elles servent aux tests unitaires visuels, aux tests de cycle de vie et aux
benchmarks reproductibles.

## Scènes terrain

Le terrain réel doit être fourni par une configuration d’intégration, jamais
codé dans les tests unitaires. La configuration doit fournir :

- URL du terrain ;
- token hors dépôt si nécessaire ;
- coordonnées de la zone de test ;
- niveau de détail et dimensions du champ échantillonné ;
- état attendu lorsque les tuiles sont en chargement.

Le champ de hauteur alimente `createMaxPyramid()` puis
`buildTerrainHorizonMap()`. Le sampler injecté par `sensor.setTerrainSampler()`
doit être accompagné de `manager.setTerrainOcclusion(true)` et, au changement
de relief, de `manager.notifyTerrainChanged()`.

## Scènes 3D Tiles

La scène modèle doit contenir :

- au moins un objet opaque placé entre l’origine du senseur et son volume ;
- un objet opaque hors champ de la caméra principale mais dans le champ du
  senseur ;
- un matériau translucide qui ne doit pas occulter ;
- un objet non occluder de contrôle.

Les tuiles visibles sont enregistrées dans l’index du manager avec
`attachTileset()` et `syncTiles3DVisibility(tile, visible)`. La fixture doit
être versionnée par URL ou par archive de test, avec une licence et une
provenance documentées.

## Matrice minimale

| Scène                    |        Réseau |   Terrain |  3D Tiles | But                           |
| ------------------------ | ------------: | --------: | --------: | ----------------------------- |
| `ellipsoid-only`         |           non |       non |       non | géométrie de V et ellipsoïde  |
| `opaque-primitives`      |           non |       non |       non | occlusion par entités         |
| `transparent-primitives` |           non |       non |       non | exclusion de la transparence  |
| `benchmark-500`          |           non |       non |       non | performance de 500 volumes    |
| `terrain-integration`    | oui/configuré |       oui | optionnel | carte d’horizon réelle        |
| `tileset-integration`    | oui/configuré | optionnel |       oui | proxies et objets hors caméra |

## Règle

Un test qui dépend d’un service externe doit être marqué explicitement
`integration` et ne doit pas bloquer les tests unitaires ou les tests de build.
