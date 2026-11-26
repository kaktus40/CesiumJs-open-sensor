# Suivi — `cesiumjs-open-sensor` v2.0.0 (`CesiumJs-open-sensor`)

> **Version** : `2.0.0` (architecture GPGPU-first, scène 3D uniquement,
> compatible CesiumJS `1.147.0` WebGL2, paquet npm `cesiumjs-open-sensor`).
> **Archive legacy** : tag `legacy`.

- Guide pédagogique d'architecture : [architecture-et-algorithmes.md](architecture-et-algorithmes.md)
- Spécification technique : [spec-gpgpu-first.md](spec-gpgpu-first.md)
- Plan détaillé des lots et tests : [plan-lots-et-tests.md](plan-lots-et-tests.md)
- Benchmarks comparatifs v1/v2 : [benchmarks/v1-vs-v2-gpgpu.md](benchmarks/v1-vs-v2-gpgpu.md)
- API publique V2 : [api/open-sensor-api.md](api/open-sensor-api.md)
- Schéma CZML V2 : [api/czml-schema.md](api/czml-schema.md)

## État final v2.0.0 (26 novembre 2026)

Tous les lots **`L0` à `L8`** et les extensions post-L8 sont livrés, validés et qualifiés :

- **Tests unitaires Node (`npm test`)** : **55 / 55** verts + `check-cesium-injection` OK.
- **Tests E2E Playwright WebGL2 / CesiumJS (`npm run test:e2e`)** : **19 / 19** verts (`l0` à `l8`).
- **Qualité & artefacts** : `npm run build` (`dist/open-sensor.js`), `npm run docs` (`dist/docs/`), `npm run docs:pdf` (8 PDF A4), `npm run docs:screenshots` (7 captures WebGL2), `npm run lint`, `npm run preflight` et `git diff --check` 100 % verts.
- **Benchmarks reproductibles (`npm run benchmark`)** : 500 senseurs rendus en `0,8 ms/frame` médian sous SwiftShader (`1` draw call instancié + `1` stage différé), `0` appel `gl.finish()`, `+0,00 Mo` de tas JS sur 100 cycles création/destruction.

## Lots & extensions réalisés

- [x] **L0** — Socle GPGPU (`GpuDeviceManager` avec forçage `webgl2`/`webgpu`/`cpu`, précision `RTC`/`DF64`, `AsyncReadback` compatible `requestRenderMode`, encodage `RGBA8` 24+8 bits)
- [x] **L1** — Modèle de senseurs & catalogue complet d'antennes RF (`arbitrary`, `conic`, `rectangular`, `antenna`, `omni`, `beamforming` 5G, `parabolic` FH/satellite, `bidirectional`, `yagi`, `cardioid`, `fromRadiationPattern`), Méga-Atlas 2D `Cesium.Texture` (angulaire + octaédrique) & pont WebGPU → WebGL2
- [x] **L2** — Kernels GPGPU d'occlusion : Ellipsoïde `DF64`, entités analytiques et modèles glTF concaves (LBVH GPU)
- [x] **L3** — Occlusion Terrain GPGPU : Max-Pyramid Hi-Z en VRAM + ray-marching hiérarchique
- [x] **L4** — Occlusion 3D Tiles réels : LBVH géométrie `b3dm`/`glb` + repli OBB + `attachTileset`/`detachTileset`
- [x] **L5** — Rendu 3D anti-overdraw : `PostProcessStage` Clustered/Tiled (`depthTexture`, liseré, heatmap, viewshed) + `InstancedSensorVolume` (VTF + picking + atténuation `r²`) + skip propre hors 3D
- [x] **L6** — Requêtes GPGPU : `manager.queryVisibilityBatch()` asynchrone, `await sensor.viewOf()` asynchrone GPU (zéro miroir CPU en mode GPU) et `await manager.analyzeShadowZones(polygon, options)` (zones d'ombre vectorielles & raster sur polygone plaqué au sol)
- [x] **L7** — Intégration CesiumJS (`Entity`, `DetailedSensorGraphics`, `DetailedSensorVisualizer`, CZML) & prototypes V2 (Pylônes, Antennes, Stress-500, `/api/` JSDoc, `/snippets.html`)
- [x] **L8** — Qualification finale, documentation PDF unifiée, paquet npm `cesiumjs-open-sensor` v2.0.0 prêt à publier
