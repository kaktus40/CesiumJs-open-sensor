# Changelog

Toutes les modifications notables de `open-sensor` sont documentées ici.

## [2.0.0-alpha.0] — 2026-11-26 (`feat/gpgpu-first`)

Réécriture complète **GPGPU-First** pour **CesiumJS `1.147.0`** (scène 3D
uniquement). L'ancienne implémentation CPU est archivée sous le tag
`open-sensor-v1.0.0-cpu`.

### Ajouté

- **Socle GPGPU (`L0`)** : `GpuDeviceManager` (`WebGPU → WebGL2 → CPU`),
  précision `RTC` / `DF64` (`PrecisionRtcDf64`, shaders WGSL & GLSL), encodage
  atlas `RGBA8` (24 bits distance + 8 bits drapeaux) et `AsyncReadbackQueue`
  (`PBO` + `fenceSync` / `mapAsync`, zéro `gl.finish()`, compatible
  `requestRenderMode: true`).
- **Modèle 5 formes & Méga-Atlas 2D (`L1`)** : `DetailedSensor` (`arbitrary`,
  `conic`, `rectangular`, `antenna`, `omni`), `SensorPattern`, `SensorBounds`,
  `OctahedralMapping`, `SensorVisibilityAtlas` (multi-tiers `256/128/64` dans
  une `Cesium.Texture` `RGBA8`), `SensorMetadataTexture` (`RGBA32F`) et
  `WebGpuToWebGl2Bridge`.
- **Occlusion LBVH GPU & Ellipsoïde `DF64` (`L2`)** : `GltfTriangles` /
  `GltfMeshCache` (maillages concaves au triangle près), `OccluderRegistry`,
  `LbvhBuilder` (Morton 30 bits), shaders `occlusionEntities.{wgsl,glsl}.js` et
  `EntityOcclusionRunner`.
- **Occlusion Terrain Hi-Z (`L3`)** : `TerrainGpuField` (Max-Pyramid
  conservatrice en VRAM), `bakeTerrainFromGlobe()`,
  `occlusionTerrain.{wgsl,glsl}.js` et `TerrainOcclusionRunner` fusionnant par
  `min(t)`.
- **Occlusion 3D Tiles réels (`L4`)** : `Tiles3DOcclusionGpu`, parser
  `b3dm`/`glb` (`parseB3dmTriangles`), gestion `RTC_CENTER`/`upAxis`, repli OBB
  et cycle de vie `attachTileset`/`detachTileset`.
- **Rendu 3D anti-overdraw (`L5`)** : `ScreenTileClusterer` (grille 16×16),
  `SensorDeferredStage` (`FOOTPRINT`, `HEATMAP`, `VIEWSHED`, liseré exact,
  compatible `globeDepthTexture` + MSAA), `InstancedSensorVolume` (1 seul
  `DrawCommand` VTF avec atténuation `r²` native et picking `scene.pick()`),
  désactivation silencieuse hors `SceneMode.SCENE3D`.
- **Requêtes GPGPU & `SensorManager` (`L6`)** : `GpuVisibilityQuery`,
  `manager.queryVisibilityBatch()` (50 000 paires asynchrones sans
  `gl.finish()`) et `await sensor.viewOf()` asynchrone directement sur le
  Méga-Atlas VRAM (zéro miroir CPU requis en mode GPU).
- **Intégration `Entity` / CZML & Prototypes V2 (`L7`)** :
  `DetailedSensorGraphics`, `DetailedSensorVisualizer` (mise à jour en place
  sans recréation), `czml.js` (`openSensor_sensor`, `openSensor_model`,
  `openSensor_manager`, tableaux multi-senseurs et propriétés temporelles),
  prototypes Pylônes, Antennes et Stress-500.
- **Qualification & Benchmarks (`L8`)** : `scripts/benchmark-v2.mjs`,
  `docs/benchmarks/v1-vs-v2-gpgpu.md`, `docs/api/open-sensor-api.md`,
  `docs/api/czml-schema.md`, génération JSDoc sans erreur et suite complète
  (48 unitaires Node + 18 E2E Playwright WebGL2/Cesium).

### Changements cassants (v1 → v2)

- `DetailedSensor.prototype.viewOf()` est désormais **asynchrone** (`Promise`).
- `new SensorManager(scene, options)` prend `viewer.scene` en premier paramètre.
- Les modes `2D`, `COLUMBUS_VIEW` et `MORPHING` sont ignorés proprement (scène
  3D uniquement).
- Les anciens symboles internes CPU v1 sont supprimés de la surface publique.

---

## [1.0.0] — 2026-11-14 (archivé sous `open-sensor-v1.0.0-cpu`)

Première release CPU d'`open-sensor` (`SensorSystem`, `ConicSensor`,
`DetailedSensor` CPU, CZML v1 et premiers prototypes).
