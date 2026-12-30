# Changelog

All notable changes to **`cesiumjs-open-sensor`** (`CesiumJs-open-sensor`) are documented here.

## [2.8.7] — 2026-12-30

### Added

- **Headless On-Demand GPU Mode, Render Suspension & Time-Sliced Baking (`SensorManager`)**:
  - Added `renderStage` (`true` default; `false` skips creating `SensorDeferredStage` / `InstancedSensorVolume`, with lazy `setRenderStage(true/false)`), `autoUpdateAtlas`, and `autoSuspendOnCameraMove`.
  - Added `setRenderSuspended(suspended)` / `isRenderSuspended()` (`renderSuspended` property) to pause full-screen rendering during camera drags without altering `showFootprints`/`showVolumes`, invalidating the Mega-Atlas, or recompiling shaders (plus a `Suspend Render (Pause)` toggle in `prototype/pylones.html`).
  - Added `maxBudgetMs` time-slicing to `updateDirtyPages({ budget, maxBudgetMs })` and `maxPageBudgetMs` on `SensorManagerOptions`, dequeuing dirty pages one-by-one so remaining pages are preserved for subsequent frames.

## [2.8.6] — 2026-12-29

### Added

- **Elevated Deferred Receiver Evaluation (`observerHeightOffsetM`, `observerHeightReference`)**:
  - Added `observerHeightOffsetM` (`>= 0` m, default `0.0`) and `observerHeightReference` (`"surface" | "terrain"`, default `"surface"`) on `SensorDeferredStage`, `SensorManager`, `OpenViewshed`, and `prototype/pylones.html` (`Observer Height` 0–250 m slider + `Height Reference` selector) to evaluate 3D coverage/viewshed/scalar fields at `h` meters above ground or roofs with zero atlas rebuild.

## [2.8.5] — 2026-12-28

### Added

- **Enriched PCF Kernels (`pcfTaps: 4 | 9 | 12`) & Distance-Adaptive PCSS (`pcssEnabled`, `pcssScale`)**:
  - Added `pcfTaps` (`4` 2×2 corners, `9` 3×3 Gaussian, `12` rotated Poisson disk via Interleaved Gradient Noise) and `pcssEnabled` / `pcssScale` (with symmetric 4-tap blocker search and LOD-safe radius cap) on `SensorDeferredStage`, `SensorManager`, `OpenViewshed`, and `prototype/pylones.html`.

## [2.8.4] — 2026-12-28

### Added

- **PCF Shadow Smoothing Across All Deferred Render Modes (`SensorDeferredStage`)**:
  - Extended 4-tap PCF (`pcfEnabled`, `pcfRadius`) from `VIEWSHED` to `WEIGHTED_MAX`, `WEIGHTED_SUM`, `HEATMAP` (fractional `coverageSum`), and `FOOTPRINT` (alpha modulation) across all angular and octahedral sensor types (`rectangular`, `parabolic`, `torus`, `omni`, etc.).
  - Added physically accurate linear-power interpolation (`10^(dB/10)`) along PCF penumbra borders when `falloffScale === FALLOFF_SCALE.LOG`, avoiding `0 dBm` boundary spikes when `occludedTransmission === 0`.
  - Updated `prototype/pylones.html` PCF toggle label to **`PCF Shadow Smoothing`**.

## [2.8.3] — 2026-12-28

### Added

- **Generic Field Extensibility & Grid Masking (`OpenSensorFieldSample` + `SensorDeferredStage` + `ScalarFieldGrid`)**:
  - Added `userData` and `userData2` (`f32`, default `0.0`) on `DetailedSensor`, `DetailedSensorGraphics`, `DetailedSensorVisualizer`, and CZML `openSensor_sensor`, packed in Texel 11 `.z`/`.w` of `SensorMetadataTexture` and forwarded to `OpenSensorFieldSample` (GLSL, WGSL, CPU) with zero overhead on `DEFAULT_FIELD_EVALUATOR`.
  - Added `fieldParams` (`[number, number, number, number]`, default `[0, 0, 0, 0]`) on `SensorManager` and `SensorDeferredStage`, exposed as `OpenSensorFieldSample.fieldParams` (`vec4` / `vec4<f32>`) for zero-recompile live shader tuning.
  - Added `colorRamp` (`Array<{ stop, color }> | null`, default `null`) and `colorRampInterpolation` (`"linear" | "nearest"`) on `SensorManager` and `SensorDeferredStage`, baked into a `256×1` `RGBA8` LUT texture (`bakeColorRampBytes`) for `RENDER_MODE.HEATMAP`, `WEIGHTED_MAX`, and `WEIGHTED_SUM`, plus a `Color Ramp` selector in `prototype/pylones.html`.
  - Added `excludeSensorIds` (with reusable staging buffer) and `polygon` masking (with memoized mask caching, GPU early-out bitset on WebGPU, `R8` mask texture with `texSubImage2D` reuse on WebGL2, and spatial bounding-sphere sensor culling) to `SensorManager.evaluateScalarFieldGrid()` with full parity across WebGPU, WebGL2, and CPU.
  - Added early-out in `SensorDeferredStage` when `u_fieldOpacity <= 0.0` in `HEATMAP`, `WEIGHTED_MAX`, and `WEIGHTED_SUM` modes.
  - Refactored `SensorDeferredStage.js` (`FieldRampUtils.js`, `sensorDeferredStage.shaders.js`) and `ScalarFieldGrid.js` (`ScalarFieldGridCpu.js`) into focused, cohesive modules.

## [2.8.2] — 2026-12-27

### Added

- **Configurable Scalar-Field / Heatmap Overlay Opacity (`fieldOpacity`)**:
  - Added `fieldOpacity` (`0.65` default, clamped `[0.0, 1.0]`) on `SensorManager` and `SensorDeferredStage`, exposed as `uniform float u_fieldOpacity` for `RENDER_MODE.HEATMAP`, `WEIGHTED_MAX`, and `WEIGHTED_SUM` with zero shader recompilation or atlas rebuild, plus a live `Field Opacity` slider in `prototype/pylones.html`.

## [2.8.1] — 2026-12-27

### Added

- **Shadow Geometry & Semi-Transparent Media Layer (`OPEN_SENSOR_FIELD_CONTRACT_VERSION = 2`)**:
  - Extended `OpenSensorFieldSample` across `SensorDeferredStage` (GLSL), `ScalarFieldGrid` (WebGL2 GLSL, WebGPU WGSL, and CPU) with `shadowDepthM`, `grazingAngleRad`, `shadowClearanceM`, `mediaPathLength`, and `mediaAttenuationPerMeter`.
  - Added `SensorManager.attachAttenuationGrid(grid, options)` / `detachAttenuationGrid()` (secondary delta-height `TerrainGpuField` with `syncToCesiumContext()`) and `mediaAttenuationPerMeter` (`0.0` default, m⁻¹ Beer-Lambert attenuation in `DEFAULT_FIELD_EVALUATOR`, bypassed when `customField` is provided) on `DetailedSensor`, `DetailedSensorGraphics`, `DetailedSensorVisualizer`, and CZML.
  - Added `fieldNormalization: "linear" | "log10"` on `SensorManager` and `SensorDeferredStage` for multi-decade `FALLOFF_SCALE.POWER` fields, plus interactive toggles in `prototype/pylones.html`.

## [2.8.0] — 2026-12-26

### Added

- **Offscreen Regular-Grid Evaluator (`SensorManager.evaluateScalarFieldGrid`)**:
  - Evaluates `weightedMax`, `weightedSum`, and `coverageCount` over any geographic `bounds` using WebGPU Compute, WebGL2 `RGBA32F` FBO (`AsyncReadbackQueue`), or CPU fallback, with `RTC`/`DF64` geodetic delta precision (`geodeticDeltaRtc`), bilinear terrain interpolation, version-cached atlas readback, isolated WebGL2 state save/restore, and cached shader pipelines/FBOs.
- **Playwright WebGPU + WebGL2 Parity & Prototype E2E Suite (`tests/e2e/l9-webgpu-and-field-eval.spec.js`)**:
  - Enabled WebGPU + WebGL2 in Chromium E2E (`tests/e2e/playwright.config.js`, configurable `PORT` in `server.js`) and added Lot L9 verifying WebGPU/WebGL2/CPU `evaluateScalarFieldGrid` parity at `45° N`, Cesium `Viewer` weighted+LUT rendering, `pylones.html` Eval Grid / Gain LUT, `catalog.html`, and `pmtiles-los.html`.
- **Shared 1D/H+V Angular Gain LUT (`GainLutTexture` & `DetailedSensor.gainLut`)**:
  - Lazy-allocated `360`-sample `R32F` texture (`linear` or `db` mode) with identical 2-tap linear interpolation across `SensorDeferredStage`, `InstancedSensorVolume`, `evaluateScalarFieldGrid()`, WebGPU, WebGL2, and CPU.
- **Symmetric GLSL + WGSL `customField` Contract (`FieldHookContract.js`)**:
  - Enforces providing both `glsl` and `wgsl` implementations of `evaluateCustomField(OpenSensorFieldSample)` (contract v1) so `backend: "auto"` stays identical across backends.

## [2.7.1] — 2026-12-25

### Added

- **Smooth Angular Lobe Roll-Off (`angularFalloff`)**:
  - Added `angularFalloff` (`0.0` default = sharp `tex.inPattern` cutoff) on `DetailedSensor`, `DetailedSensorGraphics`, `DetailedSensorVisualizer`, and CZML `openSensor_sensor`, packed in Texel 11 (`48` floats/sensor) of `SensorMetadataTexture`.
  - Applied smooth `(1 - r²)^angularFalloff` (and `10 * angularFalloff * log10(1 - r²)` in `FALLOFF_SCALE.LOG`) roll-off in `SensorDeferredStage` (`FOOTPRINT`, `WEIGHTED_MAX`, `WEIGHTED_SUM`) and `InstancedSensorVolume` alpha, with an interactive toggle in `prototype/pylones.html`.

## [2.7.0] — 2026-12-25

### Added

- **Generic Weighted Scalar Field Rendering (`RENDER_MODE.WEIGHTED_MAX`, `RENDER_MODE.WEIGHTED_SUM`, `FALLOFF_SCALE`)**:
  - Added domain-agnostic scalar parameters (`weight`, `falloffExponent`, `falloffRefDist`, `occludedTransmission`) on `DetailedSensor`, `DetailedSensorGraphics`, `DetailedSensorVisualizer`, and CZML `openSensor_sensor`, packed into Texel 10 (`44` floats/sensor) of `SensorMetadataTexture`.
  - Added `falloffScale` (`"power"` / `"log"`), `fieldMin`, `fieldMax`, `fieldThreshold`, and `belowThresholdColor` uniforms and accessors on `SensorDeferredStage` and `SensorManager`, plus interactive controls in `prototype/pylones.html`.
- **Dense Network Scaling (`ScreenTileClusterer` & `SensorDeferredStage`)**:
  - Made `maxSensorsPerTile` configurable up to `256` (injected at shader compile time via `buildDeferredFragmentShader()`) and sorted overlapping sensors by descending `weight` before per-tile truncation.
- **Occlusion Kind Label Export (`OCCLUDED_BY_LABEL`)**:
  - Re-exported `OCCLUDED_BY_LABEL` from `src/index.js` alongside `OCCLUDED_KIND` to map `queryVisibilityBatch().occludedKind` values to `"ellipsoid" | "entity" | "terrain" | "tiles3d" | null`.
- **Large Terrain Grid Support (`TerrainGpuField`, `TerrainOcclusionRunner`, `SensorManager.attachHeightGrid`)**:
  - Scaled default Hi-Z raymarching `maxSteps` to `max(512, 2 * max(width, height))` for `512×512` and `1024×1024` grids.
  - Added `TerrainGpuField.prototype.updateHeightsInPlace()` (reused automatically by `attachHeightGrid()` when grid dimensions match) to update WebGL2/WebGPU terrain resources without reallocation.

### Fixed

- **WebGPU WGSL Compatibility (`src/gpu/shaders/occlusionTerrain.wgsl.js`)**: renamed reserved WGSL identifier `meta` to `levelMeta` so `backend: "auto"` / `"webgpu"` compiles cleanly on modern Chromium/Dawn.
- **Async WebGPU Readback Race (`src/gpu/WebGpuToWebGl2Bridge.js`)**: safely skips stale `transferBuffer()` uploads when a sensor page has been freed or replaced while awaiting `readWebGpuBuffer()` (e.g. rapid `ViewshedGizmo` dragging).
- **Weighted Field Threshold Guard (`src/render/SensorDeferredStage.js`)**: restricted `belowThresholdColor` fallback to `anyOccluded` / below-threshold pixels inside the sensor volume so `anyOutOfRange` no longer tints empty screen-tile bounding boxes.

## [2.6.0] — 2026-12-23

### Added

- **`cesium-pmtiles@^0.6.3` Integration (`src/core/SensorManager.js`, `src/gpu/Tiles3DOcclusionGpu.js`, `prototype/pmtiles-los.html`)**:
  - `SensorManager.attachClipmapFromSampler(options)`: one-call geodetic integration for `sampleSensorClipmapGrid` with `geoidOffsetMeters` (e.g. `+49.5 m` RAF20 Alps) and `attachHeightGrid`.
  - `Tiles3DOcclusionGpu.preloadBoundsFromUris(uris, options)` & `SensorManager.preload3dTilesInBounds(options)`: 360° off-frustum 3D Tiles preloading via `query3dTilesInBounds` and zero-XHR `createTiles3dByteResolver` (`resolveTileBytes`).
  - `_FEATURE_ID_0` selective building exclusion (`excludeFeatureIds`) and `viewOf()` vs `LineOfSightAnalysis` parity demo in `prototype/pmtiles-los.html`.
- **RF Fresnel 60% Clearance, Local Azimuth Profile & Interactive `ViewshedGizmo` (`prototype/los.html`)**:
  - 60% 1st-Fresnel zone clearance + $k=4/3$ atmospheric refraction, `Plane Az (0–359°)` elevation profile slider, `3D Gizmo Handles` (`ViewshedGizmo`), and `3D Cone Volume` toggle.

### Fixed

- **`Tiles3DOcclusionGpu` Cache Key (`src/gpu/Tiles3DOcclusionGpu.js`)**: included `excludeFeatureIds` and `featureFilter` in `_urlMeshCache` keys so re-attaching a tileset with updated feature filters properly re-decodes filtered triangles.
- **Geodetic Clipmap Bounds (`src/core/SensorManager.js`)**: used `Cartographic.fromCartesian` instead of geocentric latitude in `attachClipmapFromSampler` and `preload3dTilesInBounds`.
- **Prototype `los.html` GPU & Terrain Depth (`prototype/los.js`)**: enabled `depthTestAgainstTerrain = true`, `await manager.initializeGpu()`, and `await manager.updateDirtyPages()` on `2-Sensor Redundancy` heatmap toggle.

## [2.5.0] — 2026-12-17

### Added

- **`KHR_draco_mesh_compression` Support (`src/core/GltfDracoDecoder.js`)**:
  - Added `registerDracoDecoder`, `ensureDracoModule`, `decodeDracoPrimitiveSync`, and `decodeDracoPrimitiveAsync` wired into `GltfTriangles` (`parseGlbTrianglesAsync`) and `Tiles3dParser` (`parseB3dmTrianglesAsync`), supporting custom decoders, `globalThis.DracoDecoderModule`, and `draco3d` WASM in Node.js.
- **Web Worker Pool for 3D Tiles (`src/gpu/Tiles3dWorkerPool.js`, `src/gpu/Tiles3dParserWorker.js`)**:
  - Off-thread `b3dm`/`glb`/`cmpt` triangle parsing in `Tiles3DOcclusionGpu` (`useWorkers`, `maxWorkers`) with automatic main-thread fallback in Node.js or Worker-less hosts.
- **Sensor-Centered Local Hi-Z Terrain Clipmap (`src/gpu/TerrainGpuField.js`, `src/core/SensorManager.js`)**:
  - Added `computeLocalClipmapRectangle`, `bakeLocalClipmapFromGlobe`, and `SensorManager.attachLocalTerrainClipmap(origin, maxRangeM)` (~5,021× finer cell resolution than global 256×256 grids at 4 km range).
- **LBVH Batch LOS Acceleration & 2D Building Silhouette Profile (`src/queries/LineOfSightAnalysis.js`)**:
  - Added `useGpuBatch` option (2.5× speedup on 200-target analytic batches with exact parity) and `buildingHeightM` / `surfaceHeightM` in `profile` samples, rendered as an amber building silhouette in `prototype/los.html`.
- **Continuous Trajectory LOS Coverage (`src/queries/TrajectoryLosAnalysis.js`)**:
  - Added `sampleTrajectory` and `TrajectoryLosAnalysis` supporting polyline waypoints and CZML `SampledPositionProperty`, outage segment extraction, 3D path polylines, CSV export (`exportCsv()`), and GeoJSON export (`toGeoJson()`).
- **Multi-Sensor Redundancy Viewshed Network (`src/render/OpenViewshedNetwork.js`)**:
  - Added `OpenViewshedNetwork` coordinating multiple `OpenViewshed` nodes on a shared `SensorManager` with `analyzeRedundancy()` (`0` dead / `1` single / `>=2` redundant coverage) and interactive click-to-move observer support in `prototype/los.html`.
- **Comparison Benchmark (`scripts/benchmark-v25.mjs`)**:
  - Side-by-side benchmark comparing Global vs Local Hi-Z Clipmap resolution, Sequential vs `useGpuBatch` LOS on 200 targets, and Sync vs `Tiles3dWorkerPool` tile decoding.

## [2.4.0] — 2026-12-17

### Added

- **Phase 1 — `OpenViewshed` & 4-Tap PCF Smoothing (`src/render/OpenViewshed.js`)**:
  - High-level 3D viewshed API (`azimuth`, `elevation`, `roll`, `fovHorizontal`, `fovVertical`, `minRange`, `maxRange`, `visibleColor`, `occludedColor`, `outOfRangeColor`, `opacity`, `pcfEnabled`, `pcfRadius`) with in-place `update()`, `setEnabled()`, and `destroy()`.
  - 4-tap PCF edge smoothing in `SensorDeferredStage` and versioned CesiumJS isolation in `src/cesiumAdapter.js` (CI matrix across multiple CesiumJS releases).
- **Phase 2 — `LineOfSightAnalysis` (`src/queries/LineOfSightAnalysis.js`)**:
  - 1-observer-to-$N$-targets and angular sector probe grids (`generateSectorTargets`), bicolour 3D polylines (`PolylineCollection`), impact markers (`PointPrimitiveCollection`), elevation profile sampling, JSON/GeoJSON export, and `pickGlobeRay` / `pickSceneRay` adapter isolation.
- **Full 3D Tiles / glTF 2.0 Variant Support (`src/core/GltfTriangles.js`, `src/gpu/Tiles3dParser.js`)**:
  - Added `EXT_meshopt_compression` decoding via vendored `src/vendor/meshopt_decoder.mjs` (zero-bundler compatible for Node, `dist/`, and GitHub Pages), `KHR_mesh_quantization` (`BYTE`/`UBYTE`/`SHORT`/`USHORT`/`FLOAT` normalized positions), `TRIANGLE_STRIP` / `TRIANGLE_FAN`, and recursive `cmpt` composite 3D Tile unwrapping.
- **Alpine 3D LOS + IGN BD TOPO Prototype (`prototype/los.html`)**:
  - Interactive Alpine terrain + IGN Ortho / OSM imagery + 1,251 static IGN BD TOPO 3D Tiles buildings (`terrain/alps_buildings/`) with dynamic `Random Buildings` targeting.

### Fixed

- **`Tiles3DOcclusionGpu` Subtree Containers**: prevented `tileObbFallback` from creating giant bounding-box occluders on 3D Tiles 1.1 `sub/*.json` subtree and parent container tiles.
- **`LineOfSightAnalysis` Stability**: hid and excluded prior LOS polylines/markers during consecutive `analyze()` runs to prevent self-picking, and prioritized `pickGlobeRay` (`scene.globe.pick`) over coarse Hi-Z bounds in steep terrain.

## [2.3.0] — 2026-12-06

### Added

- **Extended Sensor Catalog (`ExtendedSensorFactories`) & Spherical Extension (`elevation ∈ (-π/2, π/2)`)**:
  - `DetailedSensor.conic()`: added `minimumClockAngle` and `maximumClockAngle` for partial azimuthal wedges.
  - `DetailedSensor.elliptical()`: smooth elliptical cone (`xHalfAngle`, `yHalfAngle`, `samples`).
  - `DetailedSensor.fanBeam()` / `DetailedSensor.sar()`: narrow-azimuth, wide-elevation radar/SAR swath.
  - `DetailedSensor.torus()`: 360° or sectorial equatorial torus (`TorusSensor` equivalent).
  - `DetailedSensor.lidar()`: 3D LiDAR scanner (`[-lowerHalfAngle, +upperHalfAngle]`).
  - `DetailedSensor.dome()`: hemispherical, wide-angle, or full-sphere (`outerHalfAngle ∈ (0, π]`).
  - `DetailedSensor.scanningPair()`: coupled Field-of-Regard + animated Field-of-View pair with `updateScan(azimuth, tilt)`.
- **Occluded Volume Calculation (`m³`)**: `sensor.computeVolume()` and `manager.computeSensorVolume(sensor)` via spherical quadrature over the VRAM Mega-Atlas (`SensorVolumeCalculator`).
- **Legacy AGI CZML Compatibility**: `processAgiSensors` supporting `agi_conicSensor`, `agi_rectangularSensor`, `agi_torusSensor`, and `agi_customPatternSensor`.
- **Dynamic Atlas LOD & Render Mode API**: `manager.updateDynamicLod()` and `manager.setRenderMode()`.
- **Shadow-Zone Area Breakdown**: added `occludedAreaM2` and `outOfRangeAreaM2` to `analyzeShadowZones().summary`.
- **Static Catalog Prototype & English Docs**: `prototype/catalog.html` (all 17 configurations), `docs/developer-guide.md`, `docs/sensor-catalog.md`, `docs/self-hosted-stack.md`, and `README.md` updates.

### Fixed

- **2-Pass Instanced Volume Rendering (`InstancedSensorVolume`)**: added depth-only pre-pass (`LESS_OR_EQUAL` color pass), spherical `(clock, elevation)` mesh parameterization, closed azimuthal/elevation walls, and valid-neighbor distance smoothing to eliminate sawtooth edges and double-alpha radial stripes.
- **`SensorManager.computeSensorVolume()` WebGL2 Readback**: switched FBO attachment from `gl.FRAMEBUFFER` to `gl.READ_FRAMEBUFFER` so Cesium's active `DRAW_FRAMEBUFFER` is preserved.
- **GitHub Actions**: enabled `ci.yml` and `pages.yml` on both `main` and `master`.

## [2.2.0] — 2026-12-02

### Ajouté

- **Gestion multi-3D Tilesets unifiée comme entités occultantes** :
  - `SensorManager.addOccluder` / `removeOccluder` et `addOccluderCollection` / `removeOccluderCollection` acceptent désormais directement les `Cesium3DTileset` et `PrimitiveCollection` (détection via `isTileset` / `isPrimitiveCollection`), en plus de `attachTileset` / `detachTileset`.
  - Chaque tileset possède un `id` et un tag LBVH partagé pour toutes ses tuiles, permettant son exclusion par capteur via `sensor.excludedEntityIds` ou `sensor.excludedOccluderIds`.
  - Synchronisation automatique de `tileset.show` dans la boucle de rendu et `updateDirtyPages()`.
  - Schéma CZML `openSensor_manager.tilesets` (liste déclarative par `id`, `url` ou `assetId` Cesium Ion) et support rétrocompatible de `tiles3D: true` sur `scene.primitives`.

## [2.1.0] — 2026-11-26

### Ajouté

- **Déclarations TypeScript natives (`dist/open-sensor.d.ts`)** : typage complet de toute l'API publique (les 11 fabriques de `DetailedSensor`, `SensorManager`, `analyzeShadowZones`, `queryVisibilityBatch`, `viewOf`, Entity/CZML), validé en mode `strict` par `npm run typecheck`.
- **GitHub Actions CI & GitHub Pages** : `.github/workflows/ci.yml`, `.github/workflows/pages.yml` et `npm run docs:pages` (publication automatique de la JSDoc, des snippets illustrés et des guides PDF).
- **Qualification & benchmark sur GPU matériel (WebGPU + WebGL2)** : `19 / 19` E2E verts (`playwright.hardware.config.js`), `500` senseurs en `< 0,1 ms/frame` et `50 000` requêtes batch en `7,8 ms` (`docs/benchmarks/latest-hardware-results.json`).

### Corrigé

- **`GpuVisibilityQuery.queryBatch()` sous WebGPU matériel** : bascule désormais sur WebGL2 GPU (au lieu du repli CPU) lorsque l'atlas réside directement dans la `Cesium.Texture` WebGL2 sans tampon `atlasRgba8Buffer` séparé.

## [2.0.1] — 2026-11-26

### Modifié

- Suppression de la section interne « Publication npm » du `README.md` affiché sur npmjs.com.

## [2.0.0] — 2026-11-26

Première version stable **GPGPU-First** pour **CesiumJS `1.147.0`** (scène 3D uniquement), renommée en paquet npm **`cesiumjs-open-sensor`** (dépôt GitHub **`CesiumJs-open-sensor`**). L'historique legacy `cesium-sensors` est conservé sous le tag `legacy`.

### Ajouté

- **Socle GPGPU (`L0`)** : `GpuDeviceManager` (`WebGPU → WebGL2 → CPU`) avec forçage explicite `backend: "webgl2" | "webgpu" | "cpu" | "auto"` et bascule dynamique `await manager.setBackend(...)`, précision `RTC` / `DF64` (`PrecisionRtcDf64`, shaders WGSL & GLSL), encodage atlas `RGBA8` (24 bits distance + 8 bits drapeaux avec bornage `min(16777215u, ...)` anti-débordement float32) et `AsyncReadbackQueue` (`PBO` + `fenceSync` / `mapAsync`, zéro `gl.finish()`, compatible `requestRenderMode: true`).
- **Modèle de senseurs & catalogue complet d'antennes RF (`L1` + extensions)** :
  - Géométries génériques : `conic`, `rectangular`, `arbitrary` (`createSensorPattern`) avec exposition publique de `projection: "angular" | "octahedral"` et assouplissement `tilt ∈ [-π/2, π/2]`.
  - Antennes RF : `antenna` (secteur multi-lobes), `omni` (360° octaédrique), `beamforming` (enveloppe 5G balayant les orientations maximales asymétriques), `parabolic` (FH point-à-point `(origin, target)` ou satellite), `bidirectional` (dos-à-dos / tunnel), `yagi`, `cardioid` (`> 180°` avec encoche arrière) et `fromRadiationPattern` (diagrammes mesurés H + V type MSI/NSMA).
  - Méga-Atlas 2D `SensorVisibilityAtlas` (multi-tiers `256/128/64`), `SensorMetadataTexture` (`RGBA32F`) et `WebGpuToWebGl2Bridge`.
- **Occlusion LBVH GPU & Ellipsoïde `DF64` (`L2`)** : `GltfTriangles` / `GltfMeshCache` (maillages concaves au triangle près), `OccluderRegistry`, `LbvhBuilder` (Morton 30 bits), shaders `occlusionEntities.{wgsl,glsl}.js` et `EntityOcclusionRunner`.
- **Occlusion Terrain Hi-Z (`L3`)** : `TerrainGpuField` (Max-Pyramid conservatrice en VRAM), `bakeTerrainFromGlobe()`, `attachGlobe()` / `detachGlobe()`, `occlusionTerrain.{wgsl,glsl}.js` et `TerrainOcclusionRunner` fusionnant par `min(t)`.
- **Occlusion 3D Tiles réels (`L4`)** : `Tiles3DOcclusionGpu`, parser `b3dm`/`glb` (`parseB3dmTriangles`), gestion `RTC_CENTER`/`upAxis`, repli OBB et cycle de vie `attachTileset`/`detachTileset`.
- **Rendu 3D anti-overdraw (`L5`)** : `ScreenTileClusterer` (grille 16×16), `SensorDeferredStage` (`FOOTPRINT`, `HEATMAP`, `VIEWSHED`, liseré exact, compatible `globeDepthTexture` + MSAA), `InstancedSensorVolume` (1 seul `DrawCommand` VTF avec atténuation `r²` native et picking `scene.pick()`), désactivation silencieuse hors `SceneMode.SCENE3D`.
- **Requêtes GPGPU & analyse de zones d'ombre (`L6`)** :
  - `await manager.queryVisibilityBatch()` (50 000 paires asynchrones sans `gl.finish()`) ;
  - `await sensor.viewOf()` asynchrone directement sur le Méga-Atlas VRAM (zéro miroir CPU requis en mode GPU) ;
  - `await manager.analyzeShadowZones(polygon, options)` (`ShadowZoneAnalyzer`, `SHADOW_REASON`, `SHADOW_HEIGHT_REFERENCE`) : analyse des zones d'ombre sur un polygone plaqué au sol à hauteur AGL ou absolue avec tous les occulteurs actifs, produisant grille raster, statistiques et polygones vectoriels fermés avec trous.
- **Intégration `Entity` / CZML & Prototypes V2 (`L7`)** : `DetailedSensorGraphics`, `DetailedSensorVisualizer` (mise à jour en place sans recréation, support de tous les types d'antennes RF), `czml.js` (`openSensor_sensor`, `openSensor_model`, `openSensor_manager`), prototypes Pylônes (avec analyse zones d'ombre), Antennes (7 modèles interactifs) et Stress-500.
- **Documentation unifiée & qualification (`L8`)** :
  - Guide pédagogique d'architecture et d'algorithmes (sources scientifiques, qualification des structures, pseudo-code, schémas Mermaid), référence API V2, schéma CZML V2, benchmarks v1 vs v2 — tous générés en **PDF A4 vectoriels** (`npm run docs:pdf`).
  - JSDoc générée servie sur `/api/` (`npm run docs`) et page dédiée de snippets illustrés `/snippets.html` avec 7 captures WebGL2 réelles (`npm run docs:screenshots`).
  - Suite complète : **55 tests unitaires Node** + **19 tests E2E Playwright WebGL2/Cesium**.

### Changements cassants (v1 → v2)

- Nom du paquet npm : `open-sensor` → **`cesiumjs-open-sensor`**.
- `DetailedSensor.prototype.viewOf()` est désormais **asynchrone** (`Promise`).
- `new SensorManager(scene, options)` prend `viewer.scene` en premier paramètre.
- Les modes `2D`, `COLUMBUS_VIEW` et `MORPHING` sont ignorés proprement (scène 3D uniquement).
- Les anciens symboles internes CPU v1 sont supprimés de la surface publique.
