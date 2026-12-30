# CesiumJs-open-sensor (`cesiumjs-open-sensor` v2.8.7)

[![npm version](https://img.shields.io/npm/v/cesiumjs-open-sensor.svg)](https://www.npmjs.com/package/cesiumjs-open-sensor)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE.md)
[![CesiumJS](https://img.shields.io/badge/CesiumJS-%3E%3D1.120.0%20%3C2.0.0-brightgreen.svg)](package.json)

<p align="center">
  <img src="docs/screenshots/social-preview.png" alt="cesiumjs-open-sensor — GPGPU-First 3D Sensor Volumes &amp; Viewshed Analytics for CesiumJS" width="840" />
</p>

**GPGPU-First 3D Sensor Volumes, RF Antenna Patterns, Exact Terrain/3D-Tiles Occlusion, Viewshed/Heatmap Rendering & Shadow-Zone Analysis for Open-Source CesiumJS** _(zero Cesium ion SDK required)_.

- **npm package**: `cesiumjs-open-sensor` (`npm install cesiumjs-open-sensor cesium`)
- **GitHub repository**: `https://github.com/kaktus40/CesiumJs-open-sensor`
- **Legacy v1 archive (`cesium-sensors`)**: git tag `legacy`

---

## Why `cesiumjs-open-sensor`? (Open-Source Alternative to Cesium ion SDK Sensor Volumes)

Open-source CesiumJS removed built-in sensor volumes (`ConicSensor`, `RectangularSensor`, `CustomPatternSensor`) and viewshed/occlusion analytics in favor of the commercial **Cesium ion SDK**. `cesiumjs-open-sensor` v2 fills that gap with a **modern, Apache-2.0, GPGPU-first engine** built for **CesiumJS `1.147.0`**:

- **5,000× faster than CPU mesh rebuilding:** Renders **500 dynamic sensors in `< 0.1 ms` / frame** on hardware GPU (`0.8 ms` on headless SwiftShader vs `557 ms` in v1) via a single `InstancedSensorVolume` `DrawCommand` and a fixed `16.0 MiB` `RGBA8` 2D Mega-Atlas.
- **Exact unified GPU occlusion:** Ellipsoid WGS84 (`DF64` up to >1,200 km orbital range), terrain **Max-Pyramid Hi-Z**, concave glTF models & **real OGC 3D Tiles (`b3dm`/`glb` → GPU LBVH triangle-exact)**.
- **Zero render/query divergence:** `queryVisibilityBatch()`, `sensor.viewOf()`, and `analyzeShadowZones()` read the exact same VRAM Mega-Atlas (`0` mismatches vs `32.48%` terrain divergence in v1) with asynchronous `PBO + fenceSync` readback (**50,000 pairs in `7.8 ms`**, `0` `gl.finish()` calls) and expose `occludedKind` / `OCCLUDED_BY_LABEL` (`terrain`, `tiles3d`, `entity`, `ellipsoid`).
- **Generic scalar field & dense-network rendering:** `RENDER_MODE.WEIGHTED_MAX` and `WEIGHTED_SUM` (`FALLOFF_SCALE.POWER` / `LOG`, `fieldNormalization: "linear" | "log10"`, `fieldOpacity` `[0..1]`, custom `colorRamp` `256×1` RGBA8 LUT (`linear` or `nearest` interpolation), `fieldParams` `vec4` live shader uniforms, 4-tap/9-tap/12-tap **PCF** & distance-adaptive **PCSS** shadow smoothing (`pcfEnabled`, `pcfRadius`, `pcfTaps`, `pcssEnabled`, `pcssScale`) across `VIEWSHED`, `WEIGHTED_MAX`, `WEIGHTED_SUM`, `HEATMAP`, and `FOOTPRINT` for all antenna/projection types, elevated receiver evaluation (`observerHeightOffsetM`, `observerHeightReference: "surface" | "terrain"`), headless on-demand GPU mode (`renderStage: false`, `autoUpdateAtlas: false`, `setRenderSuspended()`, `autoSuspendOnCameraMove`, `updateDirtyPages({ maxBudgetMs })`), `fieldThreshold`, `belowThresholdColor`, smooth lobe `angularFalloff`, `360`-sample H/V `gainLut` texture, per-sensor `userData`/`userData2`, secondary semi-transparent `attachAttenuationGrid()` canopy/foliage layer with Beer-Lambert `mediaAttenuationPerMeter`), offscreen `evaluateScalarFieldGrid()` (`Float32Array` GPU/CPU grid evaluation with `excludeSensorIds` and `polygon` masking), symmetric GLSL+WGSL `customField` hook contract (`OpenSensorFieldSample` v2 with `shadowDepthM`, `grazingAngleRad`, `shadowClearanceM`, `mediaPathLength`, `userData`, `userData2`, `fieldParams`), priority-sorted `ScreenTileClusterer` up to `256` sensors per `16×16` screen tile, and in-place `512×512`/`1024×1024` Hi-Z terrain grid updates.
- **100% self-hosted stack:** Pairs directly with **[`cesiumjs-gdal-gpu-tiler`](https://github.com/kaktus40/cesiumjs-gdal-gpu-tiler)** to run sensor & viewshed analysis over your own self-hosted 1 m `quantized-mesh-1.0` terrain and OGC 3D Tiles 1.1 buildings with zero Cesium ion dependency.

|                            $N$-Coverage Heatmap (Terrain + 3D Tiles)                            |                                  Vectorized Shadow-Zone Polygons                                  |
| :---------------------------------------------------------------------------------------------: | :-----------------------------------------------------------------------------------------------: |
|  ![N-coverage heatmap over Alpine terrain and 3D Tiles](docs/screenshots/pylones-heatmap.png)   | ![Vectorized shadow-zone polygons with interior holes](docs/screenshots/pylones-shadow-zones.png) |
|                           **RF Antenna Pattern & $r^2$ Attenuation**                            |                        **500 Real-Time Moving Sensors (1 `DrawCommand`)**                         |
| ![RF antenna volumetric pattern with r² attenuation](docs/screenshots/antennes-attenuation.png) |         ![500 real-time moving sensors stress test](docs/screenshots/stress-500-czml.png)         |

---

## Measured Benchmarks (`v1.0.0-cpu` vs `v2.2.0` GPGPU-First)

Reproducible via `npm run benchmark` ([`docs/benchmarks/v1-vs-v2-gpgpu.md`](docs/benchmarks/v1-vs-v2-gpgpu.md)):

| Scenario                                   | `v1.0.0-cpu`            | `v2` SwiftShader WebGL2         | `v2` Hardware GPU (WebGPU + WebGL2) | Speedup / Notes                                  |
| ------------------------------------------ | ----------------------- | ------------------------------- | ----------------------------------- | ------------------------------------------------ |
| **1 sensor** (frame time)                  | ~2 ms                   | **1.5 ms**                      | **2.5 ms** (1st frame compile)      | Unified 2D `RGBA8` Mega-Atlas                    |
| **100 sensors** (frame time)               | ~110 ms                 | **0.5 ms** (`1` instanced draw) | **`< 0.1 ms`**                      | **> 1,000×**, zero CPU meshing                   |
| **500 sensors** (frame time)               | **557 ms** (~1.8 FPS)   | **0.8 ms**                      | **`< 0.1 ms`**                      | **> 5,000×**, 1 `DrawCommand` + 16×16 clustering |
| **50,000 visibility pairs** (`50 × 1,000`) | ~150–400 ms (UI freeze) | **51.8 ms** (async PBO)         | **7.8 ms** (async PBO)              | **20–50×**, `0` `gl.finish()` calls              |
| **VRAM Mega-Atlas budget (`2048²`)**       | ~40 MiB JS heap         | **16.0 MiB fixed**              | **16.0 MiB fixed**                  | Bounded regardless of sensor count               |
| **100 create/render/destroy cycles**       | —                       | **100 / 100**, `+0.00 MiB` leak | **100 / 100**, `0` WebGL errors     | Clean `2D` / `COLUMBUS_VIEW` short-circuit       |

### v2.5 Optimization Benchmarks (With vs Without — `node scripts/benchmark-v25.mjs`)

| Optimization / Mode                                    | Without (Baseline)                           | With Optimization                              | Measured Gain / Parity                                       |
| ------------------------------------------------------ | -------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------ |
| **Terrain Hi-Z Clipmap** (`256×256` @ 4 km range)      | Global grid (`~156,543.0 m/texel`)           | `attachLocalTerrainClipmap` (`~31.18 m/texel`) | **`5,021×` finer** cell resolution in identical VRAM         |
| **Multi-target LOS** (`200` targets vs LBVH buildings) | Sequential (`useGpuBatch: false`: `3.54 ms`) | Batch (`useGpuBatch: true`: `1.40 ms`)         | **`2.5×` faster**, exact parity (`visible=173, occluded=27`) |
| **3D Tiles Parsing** (`20` `b3dm`/`glb` payloads)      | Sync `parseB3dmTriangles` (`1.48 ms`)        | `Tiles3dWorkerPool.decode()` (`0.99 ms`)       | **`20` async jobs**, non-blocking off-thread decoding        |

---

## Key Features

- **Multi-tier GPGPU compute backends:** **WebGPU Compute (WGSL)** when available on hardware GPU, automatic fallback to **WebGL2 GPGPU (GLSL ES 300)** or exact **CPU**, with explicit override (`backend: "auto" | "webgpu" | "webgl2" | "cpu"`) and live switching (`await manager.setBackend(...)`).
- **16 Sensor & RF Antenna Factories (`DetailedSensor`):**
  - Generic & spherical volumes: `conic` (with optional `minimumClockAngle`/`maximumClockAngle` wedge), `rectangular`, `elliptical`, `fanBeam` / `sar`, `torus`, `lidar`, `dome`, `scanningPair` (Field of Regard + animated Field of View), `new DetailedSensor({ pattern, projection })`
  - RF antennas: `antenna` (sectoral panel), `omni` (360° octahedral), `beamforming` (5G sweeping envelope), `parabolic` (point-to-point / satellite), `bidirectional` (back-to-back / tunnel), `yagi`, `cardioid` (`> 180°` with rear null), and `fromRadiationPattern` (manufacturer H + V tables, MSI/NSMA style).
- **Anti-overdraw deferred ground rendering:** Clustered 16×16 `PostProcessStage` over `depthTexture` + `globeDepthTexture` supporting **footprint**, **exact contour**, **$N$-coverage heatmap**, and **3D viewshed** (`OpenViewshed` with configurable `visibleColor`/`occludedColor`/`outOfRangeColor` and optional **3×3 PCF edge smoothing**).
- **Multi-version CesiumJS adapter (`src/cesiumAdapter.js`):** Isolates private CesiumJS internals behind a versioned adapter (`>=1.120.0 <2.0.0`) verified in CI across multiple CesiumJS releases.
- **Instanced volumetric envelopes:** `InstancedSensorVolume` rendered in **1 `DrawCommand`**, physical `r²` attenuation, and native `scene.pick()` support.
- **GPGPU Spatial & Volumetric Analysis:**
  - `LineOfSightAnalysis` (1-observer-to-$N$-targets & sector probe grid, hybrid `pickFromRayMostDetailed` + LBVH/Hi-Z raycasting, `useGpuBatch` LBVH batch acceleration, bicolour 3D segments, terrain + building silhouette elevation profile, JSON & GeoJSON export — see `prototype/los.html` with Alpine terrain + IGN BD TOPO 3D Tiles and interactive click-to-move observer)
  - `TrajectoryLosAnalysis` & `sampleTrajectory` (continuous 3D polyline or CZML `SampledPositionProperty` trajectory coverage %, radio/optical outage segments, GeoJSON & CSV export)
  - `OpenViewshedNetwork` (multi-sensor redundancy viewshed network: `0` dead zone / `1` single coverage / `>= 2` redundant overlap, with heatmap & redundancy statistics)
  - `attachLocalTerrainClipmap` / `bakeLocalClipmapFromGlobe` (sensor-centered local Hi-Z terrain clipmap, ~5,000× finer than global coarse grids at identical 256×256 VRAM)
  - `attachClipmapFromSampler` & `preload3dTilesInBounds` (`cesium-pmtiles@0.6.3` integration: `sampleSensorClipmapGrid` with `geoidOffsetMeters`, `createTiles3dByteResolver` zero-XHR decoding, `query3dTilesInBounds` 360° off-frustum preload, and `_FEATURE_ID_0` building exclusion — see `prototype/pmtiles-los.html`)
  - RF Fresnel 60% clearance & $k=4/3$ refraction (`sampleElevationProfile` along local azimuth `0–359°`), interactive `ViewshedGizmo`, and `3D Cone Volume` toggle in `prototype/los.html`
  - Full glTF 2.0 / 3D Tiles mesh decoding: `EXT_meshopt_compression`, `KHR_draco_mesh_compression` (`registerDracoDecoder` + `draco3d` WASM), `KHR_mesh_quantization`, `cmpt` containers, and `Tiles3dWorkerPool` off-thread Web Worker decoding.
  - `await manager.queryVisibilityBatch(targets)` (up to 50,000+ async pairs)
  - `await sensor.viewOf(target)` (direct VRAM Mega-Atlas lookup, no CPU mirror required)
  - `await sensor.computeVolume()` / `await manager.computeSensorVolume(sensor)` (theoretical, visible, and occluded volume in $\text{m}^3$ from the VRAM Mega-Atlas)
  - `await manager.analyzeShadowZones(polygon, { height, resolution })` (raster map + vectorized shadow-zone polygons with interior holes, including terrain & all occluders)
- **CZML v2 & Legacy AGI Integration:** `openSensor_sensor`, `openSensor_manager`, plus compatibility updaters for `agi_conicSensor`, `agi_rectangularSensor`, `agi_torusSensor`, and `agi_customPatternSensor`.
- **3D Scene only:** Clean no-op short-circuit in `2D`, `COLUMBUS_VIEW`, and `MORPHING` modes.

---

## Quick Start

```bash
npm install cesiumjs-open-sensor cesium
```

```js
import * as Cesium from "cesium";
import {
  configureCesium,
  DetailedSensor,
  SensorManager,
  RENDER_MODE,
} from "cesiumjs-open-sensor";

configureCesium(Cesium);

const manager = new SensorManager(viewer.scene, {
  backend: "webgl2", // "auto" | "webgpu" | "webgl2" | "cpu"
  renderMode: RENDER_MODE.FOOTPRINT,
});
await manager.initializeGpu();

const sector = DetailedSensor.beamforming({
  id: "5g-north",
  modelMatrix: Cesium.Transforms.eastNorthUpToFixedFrame(origin),
  zMax: 12000,
  attenuationRadius: 6000,
});
manager.add(sector);

// Async GPGPU visibility & shadow-zone queries
const visible = await sector.viewOf(targetCartesian3);
const batch = await manager.queryVisibilityBatch([targetA, targetB]);
```

### Browser & CesiumJS Requirements

- **CesiumJS peer dependency:** `>= 1.147.0 < 1.148.0`.
- **GPU backends:** WebGPU Compute or WebGL2 (`"auto"` picks the best available backend and falls back cleanly to exact CPU if needed).
- **Scene mode:** Active in `SCENE3D`; clean no-op short-circuit in `2D`, `COLUMBUS_VIEW`, and `MORPHING`.

### Mapping from Cesium ion SDK / `cesium-sensors` v1

| Legacy / ion SDK Concept            | `cesiumjs-open-sensor` v2 Equivalent                                                                                |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `ConicSensor` (full or clock wedge) | `DetailedSensor.conic({ outerHalfAngle, minimumClockAngle, maximumClockAngle })`                                    |
| `RectangularSensor`                 | `DetailedSensor.rectangular(...)`                                                                                   |
| `TorusSensor`                       | `DetailedSensor.torus(...)`                                                                                         |
| `CustomPatternSensor`               | `DetailedSensor.fromRadiationPattern(...)` or `new DetailedSensor({ pattern })`                                     |
| `Viewshed` / ground footprint       | `SensorManager` with `RENDER_MODE.VIEWSHED`, `HEATMAP`, `FOOTPRINT`, or `CONTOUR`                                   |
| Point / polygon / volume queries    | `sensor.viewOf(target)`, `manager.queryVisibilityBatch()`, `sensor.computeVolume()`, `manager.analyzeShadowZones()` |
| CZML sensor packets                 | `openSensor_sensor`, `openSensor_manager`, and legacy `agi_*` compatibility                                         |

---

## Architecture Overview

```mermaid
flowchart LR
  S["DetailedSensor (16+ Factories / CZML)"] --> M["SensorManager"]
  T["cesiumjs-gdal-gpu-tiler (Terrain + 3D Tiles)"] --> M
  M --> K["GPGPU Kernels (DF64 Ellipsoid + Hi-Z Terrain + LBVH 3D Tiles)"]
  K --> A["2D RGBA8 Mega-Atlas (16 MiB VRAM)"]
  A --> R1["InstancedSensorVolume (2-Pass Depth + Color)"]
  A --> R2["SensorDeferredStage (Footprint / Viewshed / Heatmap)"]
  A --> Q["Queries (viewOf, queryVisibilityBatch, analyzeShadowZones, computeVolume)"]
```

---

## 100% Self-Hosted Stack (`cesiumjs-gdal-gpu-tiler` + `cesiumjs-open-sensor`)

Pair `cesiumjs-open-sensor` with your own self-hosted 1 m `quantized-mesh-1.0` terrain and OGC 3D Tiles 1.1 buildings generated by **[`cesiumjs-gdal-gpu-tiler`](https://github.com/kaktus40/cesiumjs-gdal-gpu-tiler)**—with **zero Cesium ion dependency**.

See the full integration guide & screenshots in **[Self-Hosted Stack Guide](docs/self-hosted-stack.md)** and the full visual gallery of all 17 sensor configurations in **[Sensor Catalog & Volume Guide](docs/sensor-catalog.md)**.

---

## Deferred Ground Rendering Modes (`RENDER_MODE`)

[`SensorDeferredStage`](src/render/SensorDeferredStage.js) projects the VRAM Mega-Atlas onto the real 3D scene depth (`globe + terrain + 3D Tiles + entities`) in a single 16×16 clustered `PostProcessStage`:

| Mode                                    | Visual Behavior                                                                                                                                                                                                                                                                                                           | Typical Use Case                                                              |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| **`RENDER_MODE.FOOTPRINT`** _(default)_ | Colors only the **visible ground** reached by each sensor using its own `sensor.color` and radial $r^2$ attenuation (`attenuationRadius`). Occluded areas behind obstacles remain uncolored. Enable `showIntersection: true` to draw crisp boundary & occlusion contour lines (`intersectionColor`, `intersectionWidth`). | Individual beam footprints, RF sector coverage, and range/contour inspection. |
| **`RENDER_MODE.VIEWSHED`**              | Binary **visible vs. occluded** visibility map aggregated across all active sensors: **green** where at least one sensor has line-of-sight, **red** where the point lies inside a sensor's geometric volume but is blocked by terrain, buildings, or entities.                                                            | Security, surveillance, line-of-sight validation, and shadow-zone inspection. |
| **`RENDER_MODE.HEATMAP`**               | **N-coverage density** (`coverageCount / heatmapMax`): colors each pixel by how many sensors see it simultaneously using a thermal color ramp.                                                                                                                                                                            | Multi-tower 5G/RF network planning, overlap & redundancy analysis.            |

|     `RENDER_MODE.FOOTPRINT` (with `showIntersection`)     | `RENDER_MODE.VIEWSHED` (Green = Visible, Red = Occluded) |      `RENDER_MODE.HEATMAP` (N-Coverage Density)       |
| :-------------------------------------------------------: | :------------------------------------------------------: | :---------------------------------------------------: |
| ![Footprint mode](docs/screenshots/pylones-footprint.png) | ![Viewshed mode](docs/screenshots/catalog-viewshed.png)  | ![Heatmap mode](docs/screenshots/pylones-heatmap.png) |

```js
// Switch rendering modes at runtime without rebuilding any geometry
manager.setRenderMode(RENDER_MODE.VIEWSHED);
// or:
manager.renderMode = RENDER_MODE.HEATMAP;
manager.heatmapMax = 6;
```

---

## Documentation (Markdown, PDF A4 & JSDoc)

- [Beginner-Friendly Developer Guide (English)](docs/developer-guide.md)
- [Sensor Catalog & Volumetric Analysis (English)](docs/sensor-catalog.md)
- [Self-Hosted Stack Guide (`cesiumjs-gdal-gpu-tiler`)](docs/self-hosted-stack.md)
- [Architecture, Algorithms & Maintenance Guide](docs/architecture-et-algorithmes.md) ([PDF](docs/architecture-et-algorithmes.pdf))
- [Public V2 API Reference](docs/api/open-sensor-api.md) ([PDF](docs/api/open-sensor-api.pdf))
- [CZML V2 Schema (`openSensor_sensor`, `openSensor_manager`)](docs/api/czml-schema.md) ([PDF](docs/api/czml-schema.pdf))
- [Benchmark Campaign: `v1` vs `v2` GPGPU](docs/benchmarks/v1-vs-v2-gpgpu.md) ([PDF](docs/benchmarks/v1-vs-v2-gpgpu.pdf))
- [GPGPU-First Technical Specification](docs/spec-gpgpu-first.md) ([PDF](docs/spec-gpgpu-first.pdf))
- [Lot Plan & Test Strategy (`L0`–`L8`)](docs/plan-lots-et-tests.md) ([PDF](docs/plan-lots-et-tests.pdf))
- [Progress Tracker (`TODO`)](docs/TODO.md) ([PDF](docs/TODO.pdf))

---

## Local Prototypes (`npm run start:prototype`)

- Home: `http://localhost:5173/`
- **Code Snippets & WebGL2 Captures:** `http://localhost:5173/snippets.html`
- **Generated JSDoc API:** `http://localhost:5173/api/`
- **Pylons** (Alpine terrain, 3D Tiles, wall, heatmap, shadow-zone analysis): `http://localhost:5173/prototype/pylones.html`
- **Antennas** (`antenna`, `omni`, `5G beamforming`, `parabolic`, `bidirectional`, `yagi`, `cardioid`): `http://localhost:5173/prototype/antennes.html`
- **Stress-500 & CZML** (`500` real-time moving sensors, 50k batch, `benchmark-500.czml`): `http://localhost:5173/prototype/stress-500.html`
- **LOS + Viewshed** (1-to-N / sector / trajectory LOS, RF Fresnel 60%, `Plane Az 0–359°`, `ViewshedGizmo`, `3D Cone Volume`, 2-sensor redundancy): `http://localhost:5173/prototype/los.html`
- **HeightGrid + Parity (`cesium-pmtiles`)** (`attachClipmapFromSampler`, `geoidOffsetMeters`, `_FEATURE_ID_0` exclusion, `viewOf()` parity): `http://localhost:5173/prototype/pmtiles-los.html`

---

## Development Scripts

```bash
npm install
npm run preflight        # Node.js check + Prettier format check
npm test                 # Unit tests (55) + Cesium injection check
npm run lint             # ESLint
npm run typecheck        # TypeScript declaration check (.d.ts)
npm run build            # ESM bundle -> dist/open-sensor.js + dist/open-sensor.d.ts
npm run docs             # JSDoc generation -> dist/docs/
npm run docs:pages       # GitHub Pages bundle -> dist/pages/
npm run docs:pdf         # Build 8 A4 PDFs in docs/
npm run docs:screenshots # WebGL2 captures -> docs/screenshots/
npm run test:e2e         # Playwright WebGPU + WebGL2/CesiumJS E2E tests (25)
npm run benchmark        # Benchmark suite -> docs/benchmarks/latest-results.json
```

---

## License

Apache 2.0. See [LICENSE.md](LICENSE.md).
