# Matrice de compatibilité

## Statut au 23 novembre 2026

API actuelle validée : `npm test` (313 tests unitaires) et `npm run test:e2e`
(46 tests Playwright) passent sous Chromium avec SwiftShader. Un banc matériel
NVIDIA a été qualifié en P12.0 pour les mesures de rendu ; voir la section
« Fixture et benchmarks ».

| Élément               | Version testée                                | Résultat                                                                                                |
| --------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Node.js               | `26.13.0` (`.nvmrc`) / `27.0.0-alpha` (shell) | `npm test` et `npm run test:e2e` passent                                                                |
| CesiumJS              | `1.147.0` (`peerDependencies`)                | import ESM et rendu des volumes détaillés OK                                                            |
| `@cesium/engine`      | secondaire                                    | création du contexte WebGL2 et compilation des shaders sans erreur                                      |
| WebGL 2               | backend officiel                              | contexte créé, shaders compilés sans erreur dans les tests ciblés                                       |
| WebGPU                | détection interne du producteur de V          | WebGPU → WebGL2 → CPU ; publication CPU obligatoire, aucun buffer partagé ; POC measure-only non adopté |
| Chromium              | `/usr/bin/chromium`, SwiftShader              | tests e2e de rendu, d’occlusion et de requête OK                                                        |
| Google Chrome         | `158.0.0.0`, X11, GPU NVIDIA discret          | banc P12.0 qualifié : WebGL 2, timer GPU, 1920×1080                                                     |
| Brave                 | `/usr/bin/brave` disponible                   | non qualifié systématiquement                                                                           |
| Firefox               | à tester                                      | à confirmer                                                                                             |
| Safari                | à tester                                      | à confirmer                                                                                             |
| Scène 3D              | garantie initiale                             | oui                                                                                                     |
| 2D / Columbus / morph | selon prototype                               | à confirmer                                                                                             |
| Terrain               | `CesiumTerrainProvider`                       | champ de hauteurs, max-pyramid et horizon map                                                           |
| 3D Tiles opaques      | tuiles chargées                               | index de proxies (sphères / OBB) dans `SensorManager`                                                   |
| Imagery               | OpenStreetMap ou IGN Géoplateforme WMTS       | oui                                                                                                     |
| Transparence          | non occluder                                  | oui                                                                                                     |
| Assets Cesium         | Vite middleware `/Assets/`                    | optionnel, pour les assets locaux                                                                       |
| Build                 | `npm run build`                               | `dist/open-sensor.js` généré                                                                            |
| Documentation         | `npm run docs`                                | JSDoc généré sans erreur                                                                                |
| Lint                  | `npm run lint`                                | 0 erreur                                                                                                |

## Modules de l’API actuelle

| Fichier                                       | Contenu                                                                                  |
| --------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `src/core/DetailedSensor.js`                  | volume V, BDV, LOD, `viewOf()`, samplers, fabriques `conic()` / `rectangular()`          |
| `src/core/SensorTypes.js`                     | spécialisations conique et rectangulaire internes, utilisées par les fabriques statiques |
| `src/core/SensorManager.js`                   | appartenance des senseurs, occulteurs, invalidations, budget                             |
| `src/core/SensorFactory.js`                   | `createSensorFromGraphics()`, `resolveSensorType()`                                      |
| `src/core/OccluderRegistry.js`                | registre et filtre des entités occultantes                                               |
| `src/core/TerrainOcclusion.js`                | max-pyramid, horizon map, samplers terrain                                               |
| `src/core/Tiles3DOcclusion.js`                | index de proxies et sampler 3D Tiles                                                     |
| `src/DetailedSensorVolume.js`                 | rendu du maillage, liseré, texture d’horizon                                             |
| `src/dataSources/DetailedSensorGraphics.js`   | graphiques déclaratifs                                                                   |
| `src/dataSources/DetailedSensorVisualizer.js` | synchronisation Entity → senseurs                                                        |
| `src/dataSources/czml.js`                     | `openSensor_sensor` / `openSensor_model`, `openSensor_manager`                           |

## Fixture et benchmarks

`Specs/fixtures/benchmark-500.czml` est régénéré avec la clé actuelle
`openSensor_sensor` : 500 satellites animés, chacun avec un senseur conique.
Il sert au chargement CZML, à la mise à jour des poses et au coût des 500
volumes détaillés. Les mesures GPU sous SwiftShader restent des tendances
relatives. Le banc matériel P12.0 est qualifié sur RTX 5060 / Chrome 158 :
trois rapports recevables donnent 557 ms/image médians pour 500 volumes `HIGH`
et 487 ms avec samplers, contre 0,43 ms pour la scène de base. Détails et
procédure dans [`performance/p12.0-handoff.md`](performance/p12.0-handoff.md) et
les rapports consolidés dans [`performance/runs/`](performance/runs/).

Les optimisations transparentes P12.2 ont été remesurées sur le même banc : la
médiane à 500 volumes `HIGH` est de 564,22 ms, mais un témoin exécuté avec
l'ancien code dans la même session donne 564,14 ms. L'écart avec les 557 ms
figés est donc une dérive du banc, non une régression, et aucun gain n'est
mesurable : le scénario de référence n'exerce aucun des trois leviers. Voir
[`performance/p12.2-handoff.md`](performance/p12.2-handoff.md).

Chaque release doit mettre à jour ce document et préciser la version exacte de
CesiumJS testée.
