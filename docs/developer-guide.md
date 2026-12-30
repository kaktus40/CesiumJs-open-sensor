# Developer Guide — `cesiumjs-open-sensor` (Beginner-Friendly)

Welcome! This guide explains how `cesiumjs-open-sensor` works from scratch, assuming **zero prior WebGL, WebGPU, or 3D graphics experience**.

---

## 1. Repository Map (Where Everything Lives)

| Folder             | Purpose                                                                                                                                                                                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/core/`        | Sensor definitions (`DetailedSensor`), shape factories (`SensorFactories`, `ExtendedSensorFactories`), angular patterns (`SensorPattern`), bounding volumes (`SensorBounds`), and the central coordinator (`SensorManager`).                |
| `src/gpu/`         | GPU memory & occlusion engines: `SensorVisibilityAtlas` (2D Mega-Atlas texture), `SensorMetadataTexture` (sensor parameters on GPU), `EntityOcclusionRunner`, `TerrainOcclusionRunner`, `Tiles3DOcclusionGpu`, and `AsyncReadback`.         |
| `src/render/`      | 3D visual rendering: `InstancedSensorVolume` (3D aerial volumes in 1 template mesh), `SensorDeferredStage` (ground footprint, contour, heatmap, viewshed), `OpenViewshed`, `OpenViewshedNetwork`, and `ViewshedGizmo`.                      |
| `src/queries/`     | Spatial & volumetric math: `GpuVisibilityQuery` (`viewOf`, `queryVisibilityBatch`), `LineOfSightAnalysis` (1-to-N, sector, RF Fresnel 60%, elevation profile), `TrajectoryLosAnalysis`, `ShadowZoneAnalyzer`, and `SensorVolumeCalculator`. |
| `src/dataSources/` | CesiumJS `Entity` & `CZML` integration (`DetailedSensorGraphics`, `DetailedSensorVisualizer`, `czml.js`, including legacy `agi_*` packets).                                                                                                 |
| `Specs/`           | Fast Node.js unit tests (`npm test`).                                                                                                                                                                                                       |
| `tests/e2e/`       | Real browser WebGPU + WebGL2/CesiumJS end-to-end tests (`npm run test:e2e`, Lots L0–L9, 26 specs).                                                                                                                                          |

---

## 2. How a Sensor Works (Local Coordinates & Angles)

Every sensor has a **3D position and orientation** in the world given by a 4×4 matrix (`modelMatrix`). Inside the sensor's own local coordinate system:

- **`+Z` is the main pointing axis** (boresight).
- **`clock` (azimuth)** is the angle around `+Z` in the `X-Y` plane, from `0` to `2π` (`360°`).
- **`elevation`** is the angle measured from the `X-Y` horizon plane toward `+Z`:
  - `0` = horizontal (`X-Y` plane)
  - `+π/2` (`+90°`) = straight along `+Z`
  - `-π/2` (`-90°`) = straight along `-Z` (used by 360° spherical sensors like `torus`, `lidar`, `dome`).

A sensor's angular shape (`SensorPattern`) is simply a list of closed polygons in `(clock, elevation)` coordinates.

---

## 3. What the 2D `RGBA8` Mega-Atlas Is (and Why It Is Fast)

Instead of rebuilding a heavy 3D mesh on the CPU every frame, each sensor is assigned a small square tile ("page") inside a single shared `2048 × 2048` GPU texture (`SensorVisibilityAtlas`):

- **Tier `lod = 0`**: `256 × 256` pixels (high detail, close-up)
- **Tier `lod = 1`**: `128 × 128` pixels (medium detail)
- **Tier `lod = 2`**: `64 × 64` pixels (fast default for hundreds of sensors)

Every pixel `(u, v)` inside a sensor's tile represents **one ray direction** leaving the sensor, and stores **4 bytes (`RGBA8`)**:

- **24 bits (`R, G, B`)**: distance `tex.distance` to the first obstacle hit (WGS84 ellipsoid, terrain, 3D entity, or 3D Tiles building).
- **8 bits (`A`)**: flags (`inPattern`, `valid`, and `occludedKind`: ellipsoid / entity / terrain / 3D Tiles).

Because **rendering**, **point visibility (`viewOf`)**, **shadow-zone analysis**, and **volume calculation (`computeVolume`)** all read this exact same Mega-Atlas, there is **zero divergence** between what you see and what you compute.

---

## 4. Two Projections: `"angular"` vs `"octahedral"`

- **`"angular"`**: Maps `(u, v)` linearly to `(clock, elevation)`. Great for directional beams (`conic`, `rectangular`, `elliptical`, `fanBeam`, `antenna`, `parabolic`).
- **`"octahedral"`**: Maps `(u, v) ∈ [0, 1]²` smoothly onto the **entire 3D sphere** (including `z < 0` below the local horizon) with no polar distortion. Used for `omni`, `torus`, `lidar`, `dome`, `cardioid`, and `bidirectional`.

---

## 5. How 3D Volume Rendering Works (`InstancedSensorVolume`)

`InstancedSensorVolume` renders **all** sensors in **two instanced GPU passes** (no CPU loops per sensor):

1. **Depth Pre-Pass**: Draws the parametric template mesh (`cap` + elevation/clock walls) into the depth buffer only (`colorMask = false`), recording the closest surface per pixel.
2. **Color Pass**: Draws the same mesh with `ALPHA_BLEND` and `depthTest = LESS_OR_EQUAL`, so only the frontmost surface is shaded per pixel—preventing double-alpha seams where faces overlap.

> **Important WebGL2 Rule (`READ_FRAMEBUFFER` vs `DRAW_FRAMEBUFFER`)**: When reading an atlas page back to the CPU (e.g. in `SensorManager.computeSensorVolume`), always attach the texture to `gl.READ_FRAMEBUFFER`—never `gl.FRAMEBUFFER`—so Cesium's active `DRAW_FRAMEBUFFER` is never disturbed.

---

## 6. Step-by-Step: How to Add a New Sensor Type

1. **Create the factory** in `src/core/ExtendedSensorFactories.js` (validate inputs, build a `createSensorPattern(...)`, return `new SensorClass({ ... })`), and re-export it from `src/core/SensorFactories.js`.
2. **Add the static method** on `DetailedSensor` in `src/core/DetailedSensor.js` and add its type constant to `SENSOR_TYPE` in `src/core/SensorFactories.js`.
3. **Wire Entity & CZML support**:
   - Add any new option names to `DETAILED_SENSOR_GRAPHICS_PROPERTIES` in `src/dataSources/DetailedSensorGraphics.js`.
   - Extract them in `extractSensorSpec` / `computeStructuralKey` and handle the new `case` in `DetailedSensorVisualizer.js`.
   - Add numeric/string keys in `src/dataSources/czml.js`.
4. **Add TypeScript types** in `types/open-sensor.d.ts`.
5. **Write tests**:
   - Unit test in `Specs/SensorTypesSpec.js`.
   - Run `npm run format && npm run lint && npm run typecheck && npm test && npm run build && npm run docs`.

---

## 7. Real-Time 3D Viewshed (`OpenViewshed`), PCF Filtering & CesiumJS Version Adapter

### Why `OpenViewshed` Exists

While `SensorManager` and `DetailedSensor` expose the full multi-sensor GPGPU pipeline, many applications only need a single directional visibility overlay (green = visible, red = occluded, optional tint = out of range) positioned by `(origin, azimuth, elevation, roll)` and `(fovHorizontal, fovVertical, minRange, maxRange)`. `OpenViewshed` (`src/render/OpenViewshed.js`) wraps `DetailedSensor.rectangular`, `SensorManager`, and `SensorDeferredStage` behind a zero-boilerplate facade with `update(params)`, `setEnabled(bool)`, and `destroy()`.

### What Percentage-Closer Filtering (PCF) Solves

In `SensorDeferredStage` (`src/render/SensorDeferredStage.js`), each pixel reconstructs its 3D world position from Cesium's `depthTexture` and compares its distance against the single nearest texel in the 2D visibility atlas. On building edges or mountain ridges, a single texel lookup produces **staircase aliasing** (hard jagged transitions between green and red).

When `pcfEnabled: true` is active, the fragment shader performs a **3×3 (9-tap) Percentage-Closer Filtering (PCF)** neighborhood lookup around the projected atlas coordinate (spaced by `u_atlasTexelSize * u_pcfRadius`) and averages the binary visibility tests into a smooth factor in `[0.0, 1.0]`:

- **PCF OFF (`pcfEnabled: false`)**: 1 texture lookup per pixel — lowest GPU cost, crisp/hard pixel boundaries.
- **PCF ON (`pcfEnabled: true`)**: 9 texture lookups per pixel inside the viewshed frustum — smooth anti-aliased shadow borders on 3D Tiles facades and terrain crests.

### Why `src/cesiumAdapter.js` Exists (Multi-Version CesiumJS Stability)

CesiumJS does not expose public getters for certain low-level WebGL2 handles needed by GPGPU pipelines (such as the raw `WebGL2RenderingContext` on `scene.context`, the native `WebGLTexture` handle on `Cesium.Texture`, or `uniformState.globeDepthTexture`). Instead of scattering `context._gl` or `tex._texture` across 8+ modules, `src/cesiumAdapter.js` isolates all internal CesiumJS accesses behind documented helpers (`getWebGl2Context`, `getNativeTextureHandle`, `getGlobeDepthTexture`, `getViewportDimensions`, `getCesiumAdapterInfo`) and checks `Cesium.VERSION` against `SUPPORTED_CESIUM_RANGE` (`>=1.120.0 <2.0.0`).

```mermaid
flowchart LR
  App["OpenViewshed / SensorManager"] --> Adapter["src/cesiumAdapter.js (Cesium.VERSION + internal handles)"]
  App --> Atlas["SensorVisibilityAtlas (2D RGBA8 Mega-Atlas)"]
  Atlas --> Stage["SensorDeferredStage (PostProcessStage + depthTexture)"]
  Stage -->|"pcfEnabled = false"| Tap1["1-tap hard visibility"]
  Stage -->|"pcfEnabled = true"| Tap9["3x3 PCF smooth edge blend"]
```

---

## 8. Acronyms & Abbreviations Glossary (Zero-Prerequisite Reference)

Every acronym used in this repository and its documentation is expanded, explained in plain language, and illustrated below:

| Acronym         | Full Expansion                                               | Plain-Language Meaning                                                                                                                                                 | Concrete Example / Illustration                                                                       |
| --------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| **AABB**        | Axis-Aligned Bounding Box                                    | A rectangular box whose faces are parallel to the X, Y, Z axes, used for fast overlap checks.                                                                          | `min=(-10,-10,0), max=(10,10,50)` enclosing a building before triangle tests.                         |
| **b3dm**        | Batched 3D Model                                             | Legacy OGC 3D Tiles binary container wrapping a `glTF`/`glb` mesh plus a batch table and `RTC_CENTER`.                                                                 | `terrain/3dtiles/buildings.b3dm` parsed by `Tiles3DOcclusionGpu.js`.                                  |
| **BDV**         | Bounding Volume (_Volume Englobant_)                         | A conservative outer shape (cylinder/sphere) guaranteed to contain a sensor's full reach.                                                                              | `ScreenTileClusterer` projects each sensor's BDV to 16×16 screen tiles.                               |
| **BVH**         | Bounding Volume Hierarchy                                    | A tree of nested bounding boxes so raycasts skip empty space in `O(log N)` instead of testing every triangle.                                                          | Used by `LbvhBuilder.js` for glTF arches and 3D Tiles buildings.                                      |
| **CI**          | Continuous Integration                                       | Automated server checks (lint, typecheck, unit tests, build) run on every commit/PR.                                                                                   | `.github/workflows/ci.yml` with Node 24 + CesiumJS version matrix.                                    |
| **Clipmap**     | Local Centered Terrain Grid                                  | A fixed-size elevation grid centered tightly around the active sensor instead of the entire globe, giving thousands of times finer resolution in the same VRAM budget. | `attachLocalTerrainClipmap(origin, 4000)` gives `~31 m/texel` vs `~156 km/texel` global.              |
| **cmpt**        | Composite 3D Tile                                            | An OGC 3D Tiles binary container that bundles multiple inner tiles (`b3dm`, `i3dm`, or nested `cmpt`) into one payload.                                                | `Tiles3dParser.js` unwraps nested `cmpt` chunks recursively.                                          |
| **CSV**         | Comma-Separated Values                                       | Plain-text tabular data format where each line is a row and columns are separated by commas.                                                                           | `traj.exportCsv()` exports `index,time,x,y,z,visible,distanceM,clearanceM,occludedBy`.                |
| **CZML**        | Cesium Language                                              | JSON schema for describing time-dynamic 3D scenes, entities, and sensors in CesiumJS.                                                                                  | `Specs/fixtures/benchmark-500.czml` loaded via `processSensorManager`.                                |
| **Draco**       | Google Draco Mesh Compression (`KHR_draco_mesh_compression`) | Open-source geometry compression library shrinking 3D vertex/index buffers inside `glTF` and 3D Tiles payloads.                                                        | `GltfDracoDecoder.js` decodes Draco primitives via `draco3d` WASM or a custom hook.                   |
| **DF64**        | Double-Float 64 (emulated `float64`)                         | Splitting one 64-bit coordinate into two `float32` values `(hi, lo)` so WebGL2/WGSL keeps sub-millimeter precision.                                                    | `6378137.123456 m` → `hi=6378137.0` + `lo=0.123456` in `PrecisionRtcDf64.js`.                         |
| **E2E**         | End-to-End                                                   | Automated browser tests running the real CesiumJS WebGL2/WebGPU viewer via Playwright.                                                                                 | `tests/e2e/l5-rendering-and-occlusion.spec.js`.                                                       |
| **ECEF**        | Earth-Centered, Earth-Fixed                                  | Global 3D Cartesian coordinate system `(X, Y, Z)` in meters with `(0,0,0)` at Earth's center of mass.                                                                  | Paris is around `(4200000, 170000, 4780000)` m in ECEF.                                               |
| **ENU**         | East-North-Up                                                | Local tangent-plane frame at a point on Earth: `+X` East, `+Y` North, `+Z` Up.                                                                                         | `OpenViewshed` converts `(azimuth, elevation, roll)` from ENU to ECEF.                                |
| **FBO**         | Framebuffer Object                                           | An off-screen GPU render target in WebGL2 used to write compute/occlusion outputs into a texture.                                                                      | `EntityOcclusionRunner` renders into an FBO or directly into the atlas.                               |
| **FOV**         | Field of View                                                | Angular opening of a sensor or camera, horizontally and vertically.                                                                                                    | `fovHorizontal: 90°`, `fovVertical: 60°` on `OpenViewshed`.                                           |
| **glTF / glb**  | GL Transmission Format (`.gltf` JSON / `.glb` binary)        | Standard 3D mesh format for models and 3D Tiles payloads.                                                                                                              | Parsed by `src/core/GltfTriangles.js` for concave mesh occlusion.                                     |
| **GLSL**        | OpenGL Shading Language                                      | C-like shader language executed on the GPU by WebGL2.                                                                                                                  | `src/gpu/shaders/occlusionEntities.glsl.js`.                                                          |
| **GPGPU**       | General-Purpose computing on Graphics Processing Units       | Using GPU shaders/compute pipelines for math/raycasting instead of CPU loops.                                                                                          | Computing 500 sensor occlusion pages in parallel on the GPU.                                          |
| **Hi-Z**        | Hierarchical-Z                                               | A mipmap-like pyramid storing the **maximum** terrain height per cell at coarser levels to skip empty air during raymarching.                                          | `TerrainGpuField.js` Max-Pyramid for Alpine terrain ridges.                                           |
| **LBVH**        | Linear Bounding Volume Hierarchy                             | A GPU-friendly BVH built by sorting primitives along Morton (Z-order) codes so it packs into flat GPU textures/buffers.                                                | `src/gpu/LbvhBuilder.js` packs nodes/triangles into `RGBA32F` textures.                               |
| **LOD**         | Level of Detail                                              | Adjusting resolution/detail based on distance or importance to save VRAM and frame time.                                                                               | Atlas tiers: `0` (`256×256`), `1` (`128×128`), `2` (`64×64`).                                         |
| **LOS**         | Line-of-Sight                                                | Straight-line visibility check between an observer point and one or more target points.                                                                                | `sensor.viewOf(target)` and `manager.queryVisibilityBatch(targets)`.                                  |
| **LRU**         | Least Recently Used                                          | Cache eviction policy that discards the least recently accessed entry first when capacity is reached.                                                                  | `bakeLocalClipmapFromTerrainProvider` caches up to 8 terrain regions via LRU.                         |
| **OBB**         | Oriented Bounding Box                                        | A rotated 3D box aligned to an entity's orientation (tighter than an AABB).                                                                                            | Fallback occluder representation when a model has no triangle mesh yet.                               |
| **PCF**         | Percentage-Closer Filtering                                  | Sampling a small neighborhood of depth/distance texels and averaging the pass/fail results to soften shadow/viewshed edges.                                            | 3×3 kernel in `SensorDeferredStage.js` toggled by `pcfEnabled`.                                       |
| **RF**          | Radio Frequency                                              | Electromagnetic wave band (MHz–GHz) used by telecom, radar, and drone links, subject to Fresnel diffraction and $k$-factor refraction.                                 | `LineOfSightAnalysis` with `frequencyGhz: 2.4` and `kFactor: 4/3` checks 60% Fresnel clearance.       |
| **RTC**         | Relative-To-Center                                           | Subtracting a local origin `(hi, lo)` before converting to `float32` so nearby distances stay accurate to `< 1 mm`.                                                    | `camMinusOrigin + offsetWC` in `SensorDeferredStage.js`.                                              |
| **VRAM**        | Video Random Access Memory                                   | Dedicated GPU memory holding textures, atlas pages, and LBVH buffers.                                                                                                  | `2048×2048` `RGBA8` Mega-Atlas uses a fixed `16.0 MiB` of VRAM.                                       |
| **VTF**         | Vertex Texture Fetch                                         | Reading GPU textures (`SensorMetadataTexture`) inside a vertex shader to position/shape instanced geometry.                                                            | `InstancedSensorVolume.js` reads per-sensor pose & bounds via VTF.                                    |
| **WGSL**        | WebGPU Shading Language                                      | Modern shader language used by WebGPU compute shaders.                                                                                                                 | `src/gpu/shaders/occlusionEntities.wgsl.js`.                                                          |
| **AGL**         | Above Ground Level                                           | Vertical height measured relative to the local terrain surface rather than sea level.                                                                                  | A `300 m AGL` pylon sits `300 m` above the ground beneath it.                                         |
| **GeoJSON**     | Geographic JSON                                              | Open standard JSON format (`FeatureCollection`, `LineString`, `Point`) for encoding geographic vector features.                                                        | `los.toGeoJson()` exports LOS segments and impact points.                                             |
| **MSL**         | Mean Sea Level                                               | Vertical elevation measured relative to the global geoid / reference sea level.                                                                                        | Elevation profiles compare ray height (m) vs terrain height (m).                                      |
| **PMTiles**     | Protomaps Tiles                                              | Single-file cloud-native archive format for vector, raster, or terrain/3D tiles served over HTTP `Range` requests.                                                     | Pairs with `cesium-pmtiles` for self-hosted terrain & 3D Tiles (`prototype/pmtiles-los.html`).        |
| **OPFS**        | Origin Private File System                                   | Browser-local persistent sandboxed storage used to cache streamed tile chunks offline without re-downloading.                                                          | `createTiles3dByteResolver` reads cached `.glb` bytes from OPFS with zero network XHR.                |
| **XHR / Fetch** | XMLHttpRequest / Fetch API                                   | Browser network request mechanisms used to download files over HTTP(S).                                                                                                | Passing `resolveTileBytes` avoids duplicate XHR/Fetch calls when bytes are already in RAM/OPFS.       |
| **WGS84**       | World Geodetic System 1984                                   | Standard mathematical ellipsoid model of Earth's shape used by GPS and CesiumJS (`Cartographic` / `ECEF`).                                                             | Heights in WGS84 differ from sea-level (geoid) heights by ~49.5 m in the French Alps.                 |
| **RAF20**       | Réseau Altimétrique Français 2020                            | French vertical geoid grid converting WGS84 ellipsoidal heights into Mean Sea Level (IGN69) altitudes.                                                                 | Setting `geoidOffsetMeters: 49.5` aligns Alps terrain grids with MSL sensor altitudes.                |
| **SVG**         | Scalable Vector Graphics                                     | XML-based 2D vector image format rendered natively in browsers.                                                                                                        | `prototype/los.html` draws the ray elevation profile as an `<svg>` polyline.                          |
| **WASM**        | WebAssembly                                                  | Portable binary bytecode running near-native speed inside browsers and Node.js.                                                                                        | `draco3d` decodes `KHR_draco_mesh_compression` buffers via WASM.                                      |
| **PBO**         | Pixel Buffer Object                                          | Asynchronous GPU memory buffer in WebGL2 used to transfer rendered pixels back to CPU without blocking the main thread (`gl.finish()`-free).                           | `AsyncReadbackQueue` reads `RGBA32F` field grids via PBO + fence sync.                                |
| **R32F**        | Single-Channel 32-bit Float Texture                          | GPU texture format storing one 32-bit floating-point number per texel, ideal for elevation, canopy thickness, or gain LUTs.                                            | `GainLutTexture` and `TerrainGpuField.syncToCesiumContext()` upload `R32F` textures.                  |
| **RGBA8**       | 4-Channel 8-bit Unsigned Texture                             | GPU texture format storing 4 bytes `(R, G, B, A)` per texel; `24` bits encode distance and `8` bits encode flags/occluder kind.                                        | `SensorVisibilityAtlas` packs all sensor pages into one `2048×2048` `RGBA8` Mega-Atlas.               |
| **RGBA32F**     | 4-Channel 32-bit Float Texture                               | High-precision GPU texture format storing 4 32-bit floats per texel for offscreen GPGPU outputs and LBVH nodes.                                                        | `ScalarFieldGrid` renders WebGL2 results into an `RGBA32F` FBO before PBO readback.                   |
| **GIS**         | Geographic Information System                                | Software and data models for capturing, storing, analyzing, and visualizing spatial/geographic data on Earth.                                                          | Self-hosted Alps terrain + 3D Tiles workflows combining `cesiumjs-open-sensor` & PMTiles.             |
| **LiDAR**       | Light Detection and Ranging                                  | Laser-based remote sensing measuring distances through air, buildings, and semi-transparent vegetation canopies.                                                       | `attachAttenuationGrid()` models canopy transmittance via `s.mediaPathLength`.                        |
| **3GPP**        | 3rd Generation Partnership Project                           | International standards organization defining cellular radio specifications (4G/5G antenna radiation patterns).                                                        | `gainLut` models continuous 3GPP horizontal/vertical antenna gain curves.                             |
| **ITU-R / ISO** | International Telecommunication Union / Intl. Org. for Std.  | Global standards bodies publishing RF propagation (`ITU-R P.526` / `P.833`) and acoustic barrier (`ISO 9613`) models.                                                  | `customField` uses `grazingAngleRad` and `shadowClearanceM` to implement `ITU-R P.526` or `ISO 9613`. |

---

## 9. Multi-Target Line-of-Sight & Elevation Profiles (`LineOfSightAnalysis`)

### Why Hybrid Raycasting Exists

While `OpenViewshed` paints a continuous 2D/3D visibility overlay across every pixel on screen, engineering and RF planning workflows often need exact **vectorial** answers between one observer and specific targets (or a sector probe grid): _where_ is the exact impact point (`obstructionPoint`), _how many meters_ of vertical clearance (`clearanceM`) remain above terrain, and _what_ does the terrain profile look like?

`LineOfSightAnalysis` (`src/queries/LineOfSightAnalysis.js`) combines two complementary raycasting paths and takes the closest intersection `min(t)`:

- **Scene ray picking (`pickSceneRay` in `src/cesiumAdapter.js`)**: Uses `scene.pickFromRayMostDetailed` (with fallback to `scene.pickFromRay`) to test live CesiumJS `quantized-mesh` terrain, 3D Tiles, and entities in the browser.
- **Analytic GPGPU-oracle path (`LbvhBuilder.js` + `TerrainGpuField.js`)**: Tests the WGS84 ellipsoid, `OccluderRegistry` LBVH primitives, and `TerrainGpuField` Hi-Z terrain deterministically—working identically in headless Node.js tests and offline benchmarks.

```mermaid
flowchart LR
  Obs["Observer + Targets / Sector Grid"] --> Mode{"LOS Mode"}
  Mode -->|"hybrid / scene"| Pick["pickSceneRay (Cesium Scene)"]
  Mode -->|"hybrid / analytic"| Ana["WGS84 + LBVH + TerrainGpuField"]
  Pick --> MinT["min(t) Intersection + Clearance"]
  Ana --> MinT
  MinT --> Render["Bicolour Polylines (Green / Red) + Impact Marker"]
  MinT --> Export["Elevation Profile + JSON / GeoJSON"]
```

---

## 10. Plain-English Guide to Geoid Offsets, 360° Off-Frustum Preload & RF Fresnel

### Why `geoidOffsetMeters` Matters (Ellipsoid vs Sea Level)

A GPS receiver and CesiumJS measure heights above a smooth mathematical egg shape (**WGS84 ellipsoid**). Traditional maps and IGN altitudes measure heights above **Mean Sea Level (geoid)**. In the French Alps, the geoid sits roughly **+49.5 meters** above the ellipsoid (`RAF20`). If your terrain grid is in one reference and your sensor is in the other, a `50 m` ridge error will falsely block or clear grazing rays. `SensorManager.attachClipmapFromSampler({ sampleSensorClipmapGrid, geoidOffsetMeters })` converts the sensor's exact geodetic position (`Cartographic.fromCartesian`) and shifts the sampled terrain grid in one call (`prototype/pmtiles-los.html`).

### Why 360° Off-Frustum Preloading Matters (`preload3dTilesInBounds`)

CesiumJS normally only streams 3D Tiles visible inside the **camera's** current view frustum. A `360°` radar, omni antenna, or `LineOfSightAnalysis` ray pointing behind the camera would miss buildings that Cesium hasn't rendered on screen. `SensorManager.preload3dTilesInBounds(...)` queries `cesium-pmtiles` (`query3dTilesInBounds`) around the sensor's full circle, resolves raw `.glb`/`.b3dm`/`.cmpt` bytes from the local archive/OPFS cache (`createTiles3dByteResolver`) with **zero extra HTTP requests**, and inserts those triangles into `OccluderRegistry`.

### Selective Building Exclusion (`_FEATURE_ID_0`)

3D Tiles 1.1 buildings often tag each building with an integer `_FEATURE_ID_0`. Passing `excludeFeatureIds: [0]` to `attachTileset(...)` or `preload3dTilesInBounds(...)` skips building `#0`'s triangles during LBVH construction (for example, to ignore the tower on which the antenna is mounted). `Tiles3DOcclusionGpu` includes `excludeFeatureIds` in its `_urlMeshCache` key so toggling the filter live immediately re-decodes the tile.

### RF Fresnel 60% Clearance & $k=4/3$ Atmospheric Refraction

Optical rays travel in straight lines, whereas radio waves (**RF**) bend slightly downward through the atmosphere (modeled by $k = 4/3$ effective Earth radius) and spread into an invisible football-shaped **1st Fresnel zone** around the line of sight. Even if the center line clears a mountain ridge optically, intruding into **60%** of that Fresnel ellipse degrades the radio signal. `LineOfSightAnalysis` and `sampleElevationProfile({ azimuthDeg })` plot both the terrain/building silhouette and the dashed 60% Fresnel curve (`prototype/los.html`), while `ViewshedGizmo` provides draggable 3D handles to adjust `(origin, azimuth, elevation, fovHorizontal, maxRange)` live.

### Weighted Scalar Fields (`WEIGHTED_MAX` / `WEIGHTED_SUM`), Dense Tile Clustering & Large Hi-Z Grids

- **Domain-agnostic scalar fields, logarithmic normalization & smooth angular lobe roll-off ([`SensorMetadataTexture.js`](../src/gpu/SensorMetadataTexture.js), [`SensorDeferredStage.js`](../src/render/SensorDeferredStage.js))**: Instead of hardcoding radio (`dBm`) or acoustic units in the shader, each sensor stores 4 generic scalars in **Texel 10** (`weight`, `falloffExponent`, `falloffRefDist`, `occludedTransmission`) and `angularFalloff` + `mediaAttenuationPerMeter` in **Texel 11** (`0.0` = sharp `tex.inPattern` cutoff; `> 0` = smooth `(1 - r²)^angularFalloff` / dB roll-off from beam center toward pattern edges). In `RENDER_MODE.WEIGHTED_MAX` (strongest contributor per pixel) or `RENDER_MODE.WEIGHTED_SUM` (cumulative energy), the fragment shader evaluates either a power law (`FALLOFF_SCALE.POWER`) or a base-10 logarithm (`FALLOFF_SCALE.LOG`), normalizes against `[fieldMin, fieldMax]` using either `"linear"` or `"log10"` (`fieldNormalization`, which maps `log10(max(weightedAcc, 1e-12))` between `log10(fieldMin)` and `log10(fieldMax)` so multi-decade shadowed gradients remain readable), and highlights pixels below `fieldThreshold` with `belowThresholdColor` (e.g., coverage gaps / shadow zones).
- **Shadow grazing geometry & secondary semi-transparent attenuation layer ([`FieldHookContract.js`](../src/render/FieldHookContract.js), [`SensorManager.js`](../src/core/SensorManager.js))**:
  - **Shadow grazing (`shadowDepthM`, `grazingAngleRad`, `shadowClearanceM`)**: When a target is occluded (`!visible`), both `SensorDeferredStage` and `ScalarFieldGrid` scan up to 16 elevation steps upward in the visibility atlas to find the ridge/horizon angle (`grazingAngleRad`, `0` when visible) and vertical clearance (`shadowClearanceM ≈ dist * tan(grazingAngleRad)`), enabling knife-edge diffraction (ITU-R P.526, ISO 9613) or smooth optical penumbra inside `customField` without touching the default path when `visible == true`.
  - **Semi-transparent media layer (`attachAttenuationGrid`, `mediaPathLength`, `mediaAttenuationPerMeter`)**: Attaches a secondary `TerrainGpuField` representing delta height above ground (e.g., forest canopy or smoke). Rather than hard-blocking rays in the Mega-Atlas, the field pass integrates ray thickness (`mediaPathLength` in meters) across the layer; `DEFAULT_FIELD_EVALUATOR` applies Beer-Lambert attenuation (`exp(-mediaAttenuationPerMeter * mediaPathLength)` in `POWER` mode, `-4.3429448 * mediaAttenuationPerMeter * mediaPathLength` in `LOG` mode), while `customField` receives `s.mediaPathLength` directly without double-counting.
- **Dense networks (`> 64` sensors per `16×16` screen tile) ([`ScreenTileClusterer.js`](../src/render/ScreenTileClusterer.js))**: `maxSensorsPerTile` is configurable up to `256` (matching the compile-time loop bound injected by `buildDeferredFragmentShader()`), and `ScreenTileClusterer.cluster()` sorts sensors by descending `weight` before truncating so dominant emitters are never dropped in crowded scenes.
- **Large `512×512` / `1024×1024` terrain grids ([`TerrainGpuField.js`](../src/gpu/TerrainGpuField.js), [`TerrainOcclusionRunner.js`](../src/gpu/TerrainOcclusionRunner.js))**: To prevent premature ray termination across multi-kilometer `512×512` or `1024×1024` grids, `maxSteps` automatically scales to `max(512, 2 * max(width, height))`. When `SensorManager.attachHeightGrid()` receives a new grid with matching dimensions, `updateHeightsInPlace()` reuses the CPU pyramid arrays and updates existing GPU textures/buffers (`texSubImage2D` / `writeBuffer`) without reallocating VRAM.
- **WebGPU WGSL (`levelMeta`) & `OCCLUDED_BY_LABEL` ([`occlusionTerrain.wgsl.js`](../src/gpu/shaders/occlusionTerrain.wgsl.js), [`GpuVisibilityQuery.js`](../src/queries/GpuVisibilityQuery.js))**: All WGSL shaders avoid reserved identifiers (`meta` → `levelMeta`), and `OCCLUDED_BY_LABEL` maps `queryVisibilityBatch().occludedKind` codes (`0..4`) to `"ellipsoid" | "entity" | "terrain" | "tiles3d" | null`.
- **Offscreen `evaluateScalarFieldGrid()`, `GainLutTexture` & Symmetric `customField` Contract ([`ScalarFieldGrid.js`](../src/queries/ScalarFieldGrid.js), [`scalarFieldGrid.shaders.js`](../src/gpu/shaders/scalarFieldGrid.shaders.js), [`GainLutTexture.js`](../src/gpu/GainLutTexture.js), [`FieldHookContract.js`](../src/render/FieldHookContract.js))**:
  - **Why offscreen grid evaluation (`evaluateScalarFieldGrid`) exists**: Screen rendering (`PostProcessStage`) only computes pixels currently visible to the camera. To measure coverage statistics (such as "% of uncovered white zones") over a fixed geographic map rectangle, `evaluateScalarFieldGrid()` bypasses the screen camera completely: it steps over a regular `width × height` longitude/latitude grid, looks up terrain elevation via **bilinear interpolation** (averaging the 4 nearest elevation cells instead of snapping to one cell) in `TerrainGpuField`, checks each sensor's pre-baked visibility atlas (`SensorVisibilityAtlas`), and writes a single `Float32Array` result.
  - **How `RTC` + `DF64` geodetic delta precision avoids `Float32` drift**: Evaluating ECEF (**Earth-Centered, Earth-Fixed**) coordinates directly in 32-bit `Float32` around `6.37 × 10⁶ m` introduces sub-meter to multi-hundred-meter errors at mid-latitudes (`45° N`) during subtraction. `ScalarFieldGrid.js` and `scalarFieldGrid.shaders.js` compute the grid center in `Float64` (`RTC` — **Relative-To-Center** + `DF64` **Double-Float** split), evaluate incremental trigonometric deltas (`geodeticDeltaRtc` / `geodetic_delta_rtc`) relative to that center in GLSL and WGSL, and subtract `(t0 - rtcCenterHi) + (t1 - rtcCenterLo)` so WebGPU, WebGL2, and CPU agree at any latitude.
  - **How GPU readback works without freezing the browser**: In **WebGL2**, results are rendered into an offscreen **FBO** (**Framebuffer Object** — an offscreen image buffer in **VRAM** instead of the screen) formatted as **`RGBA32F`** (4 32-bit floats per pixel) with isolated WebGL2 state save/restore, then transferred asynchronously via a **PBO** (**Pixel Buffer Object**) + fence in `AsyncReadbackQueue`. In **WebGPU**, a compute shader writes to a storage buffer and `mapAsync` reads it back (reusing `SensorVisibilityAtlas.getCpuMirrorBytes()` or a version-cached atlas mirror in `_gridEvalCache`). Compiled WebGL2 programs, FBOs, and WebGPU pipelines are cached in `_gridEvalCache` so repeated calls pay zero recompilation cost.
  - **Why `GainLutTexture` uses a 360-sample `R32F` Look-Up Table (LUT)**: Real-world emitters (such as **3GPP** — _3rd Generation Partnership Project_ — cellular antennas or radar horns) have smooth horizontal and vertical gain curves rather than sharp flat cones. Storing two `360`-float rows per sensor in a **`R32F`** (single 32-bit float per texel) **LUT** (**Look-Up Table**, precomputed array of values) with explicit 2-tap linear interpolation in **GLSL** (_OpenGL Shading Language_, WebGL2), **WGSL** (_WebGPU Shading Language_, WebGPU), and JavaScript CPU guarantees bit-for-bit parity without requiring optional hardware float-filtering extensions (`OES_texture_float_linear`) and allocates zero memory unless at least one sensor defines `gainLut`.
  - **Symmetric `customField` contract**: When an application needs custom math beyond built-in power/log laws and `gainLut`, `customField` enforces supplying **both** `glsl` and `wgsl` implementations of `evaluateCustomField(OpenSensorFieldSample)` (contract v2) so `backend: "auto"` works identically across WebGPU, WebGL2, and CPU.

---

### Shadow Grazing Geometry, Semi-Transparent Attenuation Layer & `log10` Normalization (Contract v2)

For a developer with **no prior GIS (Geographic Information System) or physics background**, here is why three generic extensions were added in `OPEN_SENSOR_FIELD_CONTRACT_VERSION = 2`:

1. **Why binary occlusion is not enough (`shadowDepthM`, `grazingAngleRad`, `shadowClearanceM`)**:
   - Previously, once a target was behind a mountain ridge or building (`!visible`), the shader only knew `occludedTransmission` (a flat multiplier), regardless of whether the target sat **2 meters** below the grazing ridge line (where **RF** — _Radio Frequency_ — knife-edge diffraction such as **ITU-R P.526** or acoustic barrier attenuation such as **ISO 9613** only loses ~6–10 dB) or **200 meters** deep inside a canyon (~30+ dB loss).
   - When `customField` is provided and `!visible`, `computeShadowGrazing` (in [`SensorDeferredStage.js`](../src/render/SensorDeferredStage.js) and [`scalarFieldGrid.shaders.js`](../src/gpu/shaders/scalarFieldGrid.shaders.js)) scans up to **16 elevation steps upward** in `[0, 0.45 rad]` inside the `RGBA8` (**Red-Green-Blue-Alpha 8-bit**) Mega-Atlas until the ray clears the obstacle:
     - `grazingAngleRad`: upward angle (radians) needed to clear the ridge (`0.0` when `visible`).
     - `shadowClearanceM`: vertical clearance below the grazing ray (`dist * tan(grazingAngleRad)` in meters, `0.0` when `visible`).
     - `shadowDepthM`: horizontal/radial distance behind the first hit (`max(0.0, dist - occluderDist)` in meters, `0.0` when `visible`).
   - **Zero overhead when unused**: if no `customField` is attached, a compile-time guard (`#ifdef OPEN_SENSOR_HAS_CUSTOM_FIELD` in GLSL and conditional generation in WGSL) omits the 16-tap scan completely.

2. **Why a secondary semi-transparent layer is needed (`attachAttenuationGrid`, `mediaPathLength`, `mediaAttenuationPerMeter`)**:
   - Merging trees or smoke into the opaque terrain **Hi-Z** (**Hierarchical Z-buffer** max-pyramid) turns porous foliage into a solid rock wall.
   - `SensorManager.attachAttenuationGrid(grid, options)` ([`SensorManager.js`](../src/core/SensorManager.js)) stores **delta thickness above ground** (in meters) in a secondary [`TerrainGpuField`](../src/gpu/TerrainGpuField.js) synchronized to **VRAM** (**Video Random-Access Memory**) as an **`R32F`** (single 32-bit float per texel) texture (`syncToCesiumContext()` in WebGL2) or storage buffer (WebGPU).
   - During field evaluation, `computeMediaPathLength` steps along the ray (`attenuationSteps`, default `12`) and accumulates `mediaPathLength` (meters where `groundH - 0.5 <= rayH <= groundH + thickness`).
   - **No double-counting**:
     - With the built-in `DEFAULT_FIELD_EVALUATOR` ([`FieldHookContract.js`](../src/render/FieldHookContract.js)), per-sensor `mediaAttenuationPerMeter` ($\text{m}^{-1}$, packed in Texel 11 `.y` of [`SensorMetadataTexture.js`](../src/gpu/SensorMetadataTexture.js)) applies the **Beer-Lambert exponential attenuation law**: `exp(-mediaAttenuationPerMeter * mediaPathLength)` in `FALLOFF_SCALE.POWER`, or `-4.3429448 * mediaAttenuationPerMeter * mediaPathLength` in `FALLOFF_SCALE.LOG`.
     - When `customField` is provided, your shader receives `s.mediaPathLength` and `s.mediaAttenuationPerMeter` directly without automatic Beer-Lambert multiplication, so you can implement non-linear laws (e.g., **ITU-R P.833** vegetation saturation or **LiDAR** — _Light Detection and Ranging_ — canopy transmittance).

```mermaid
flowchart LR
    S["Sensor Origin"] -->|"Ray (dist)"| T["Target Point"]
    S -.->|"Grazing Ray (+grazingAngleRad)"| R["Ridge Crest (occluderDist)"]
    R -->|"shadowClearanceM"| T
    S -->|"mediaPathLength (m) through canopy"| C["Secondary Attenuation Layer (delta height above ground)"]
```

3. **Why `fieldNormalization: "log10"` and `fieldOpacity` exist (`SensorDeferredStage`)**:
   - Physical power fields (`1 / r²` or `1 / r⁴`) span **4 to 8 orders of magnitude** between a pylon's base and shadowed valleys. Linear normalization (`(acc - fieldMin) / (fieldMax - fieldMin)`) clips near-field peaks and crushes the entire shadowed zone near `0.0` (uniform blue).
   - Setting `fieldNormalization: "log10"` on `SensorManager` ([`SensorDeferredStage.js`](../src/render/SensorDeferredStage.js)) maps `log10(max(acc, 1e-12))` between `log10(fieldMin)` and `log10(fieldMax)`, keeping multi-decade gradients readable while still summing powers linearly in `RENDER_MODE.WEIGHTED_SUM`.
   - Adjusting `manager.fieldOpacity` (clamped `[0.0, 1.0]`, default `0.65`) updates `uniform float u_fieldOpacity` immediately without recompiling shaders or rebuilding the atlas, letting users fade `HEATMAP`, `WEIGHTED_MAX`, and `WEIGHTED_SUM` overlays to inspect underlying terrain or 3D buildings.

4. **Why `ScalarFieldGrid` converts `RTC` offsets via local `ENU` instead of global `ECEF` `atan2`**:
   - Converting global **ECEF** (**Earth-Centered, Earth-Fixed**) coordinates (`~6.37 × 10⁶ m`) back to geodetic `(lon, lat, h)` in 32-bit `Float32` via `rxy / cos(lat) - N` amplifies tiny `atan2` approximations (such as headless **SwiftShader**'s fast `atan2`) by `N * tan(lat) * dLat`, causing up to `400 m` height errors at `45° N`.
   - [`scalarFieldGrid.shaders.js`](../src/gpu/shaders/scalarFieldGrid.shaders.js) avoids this completely by projecting the small **RTC** (**Relative-To-Center**) ray sample directly onto the grid center's local **ENU** (**East-North-Up**) frame (`rtcRelToGeodetic` / `rtc_rel_to_geodetic`), achieving millimeter precision across **WebGPU**, **WebGL2**, and **CPU** with zero `atan2`/`sin`/`cos` calls inside the ray-march loop.

```mermaid
flowchart TD
    A["SensorManager.attachAttenuationGrid(grid)"] --> B["TerrainGpuField (delta thickness m)"]
    C["DetailedSensor.mediaAttenuationPerMeter"] --> D["SensorMetadataTexture (Texel 11 .y)"]
    B --> E["WebGL2 R32F Texture (syncToCesiumContext) / WebGPU Storage Buffer"]
    D --> F["SensorDeferredStage (GLSL) & ScalarFieldGrid (GLSL / WGSL / CPU)"]
    E --> F
    F -->|"customField == null"| G["DEFAULT_FIELD_EVALUATOR (Beer-Lambert + 0-cost grazing skip)"]
    F -->|"customField != null"| H["User evaluateCustomField(OpenSensorFieldSample v2)"]
    G --> I["fieldNormalization: linear | log10 -> Heatmap / Float32Array"]
    H --> I
```

5. **Why `userData`/`userData2`, `fieldParams`, `colorRamp`, `excludeSensorIds`, and `polygon` exist**:
   - **Per-sensor custom scalars (`userData`, `userData2`)**: Physical `customField` laws often need emitter-specific constants (such as carrier frequency in MHz, acoustic octave band, or optical wavelength) without abusing `weight` or `falloffExponent`. Packing `userData` and `userData2` into the already-allocated Texel 11 `.z`/`.w` slots of [`SensorMetadataTexture.js`](../src/gpu/SensorMetadataTexture.js) costs **zero extra VRAM** (**Video Random-Access Memory**) and **zero overhead** when `DEFAULT_FIELD_EVALUATOR` runs.
   - **Zero-recompile global parameters (`fieldParams`)**: Recompiling a **GLSL** (**OpenGL Shading Language**) or **WGSL** (**WebGPU Shading Language**) shader every time a user drags a UI slider causes frame stutters. Exposing a 4-component uniform vector (`u_fieldParams` / `GridParams.fieldParams`) lets `customField` hooks react at 60 FPS with zero shader rebuilds.
   - **Custom color ramps (`colorRamp`, `colorRampInterpolation`)**: [`FieldRampUtils.js`](../src/render/FieldRampUtils.js) bakes user-provided `{ stop, color }` arrays on the CPU via `bakeColorRampBytes()` into a `256×1` **RGBA8** (**Red-Green-Blue-Alpha 8-bit per channel**) **LUT** (**Lookup Table**) texture (`CLAMP_TO_EDGE` wrapping, `"linear"` filtering by default or `"nearest"` for crisp stepped thresholds) uploaded by [`SensorDeferredStage.js`](../src/render/SensorDeferredStage.js). Setting `colorRamp = null` falls back to the built-in 5-stop ramp with zero extra texture reads.
   - **Non-destructive grid queries (`excludeSensorIds`, `polygon`)**: What-if interference/coverage queries (`evaluateScalarFieldGrid()`) often need to disable specific emitters ("leave-one-out" analysis) or clip statistics to a municipal/regional boundary polygon without mutating the live 3D scene. [`ScalarFieldGridCpu.js`](../src/queries/ScalarFieldGridCpu.js) and [`ScalarFieldGrid.js`](../src/queries/ScalarFieldGrid.js) cull out-of-reach sensors against the grid bounding sphere (`collectCulledSensorIndices`), mask excluded/culled sensors in a reused staging metadata slice (with `texSubImage2D` reuse on WebGL2), and memoize the `polygon` into a GPU early-out mask (1-bit-per-cell `u32` bitset on WebGPU, `R8` texture on WebGL2) so exterior cells return immediately before looping over sensors.
   - **Shadow-edge anti-aliasing across all render modes (`pcfEnabled`, `pcfRadius`, `pcfTaps`, `pcssEnabled`, `pcssScale`)**: Because the Mega-Atlas stores discrete texel depths, grazing rays over terrain or 3D Tiles produce staircase aliasing—and **octahedral** (`omni`, `torus`, `dome`) sensors near a ridge or roof project radial saw-tooth spikes at long range. Enabling `pcfEnabled` triggers `computePcfVisibility()` in [`sensorDeferredStage.shaders.js`](../src/gpu/shaders/sensorDeferredStage.shaders.js) with three selectable kernels (`pcfTaps: 4` corners, `9` `3×3` Gaussian, or `12` Poisson disk rotated per pixel via _Interleaved Gradient Noise_ (**IGN**) to prevent banding). When `pcssEnabled` (**Percentage-Closer Soft Shadows**) is enabled, `estimatePcssBlockerDist()` performs a 4-tap symmetric blocker search (`blockerDist = min(tex.distance, neighborMinDist)`) so both sides of a shadow edge compute the same `penumbraRatio = clamp((dist - blockerDist) / max(1.0, blockerDist), 0.0, 1.0)` and expand `effectiveRadius` dynamically (capped at `min(6.0, 0.25 * minPageTexels)`). This smoothing applies uniformly across `VIEWSHED`, `HEATMAP` (fractional `coverageSum`), `FOOTPRINT` (alpha modulation), and `WEIGHTED_MAX`/`WEIGHTED_SUM` (blending lit and shadowed `evalSampleContribution()` values — performed in linear power space `10^(dB/10)` when `falloffScale === "log"` and `occludedTransmission > 0`, or directly `contribLit + 10 * log10(visFactor)` when `occludedTransmission === 0`). When `pcfEnabled === false` (default), zero extra texture fetches are executed.

```mermaid
flowchart LR
    A["Center Atlas Texel (dist, tex.distance)"] -->|"pcssEnabled = true"| B["4-Tap Blocker Search -> blockerDist"]
    B --> C["penumbraRatio -> effectiveRadius (<= 6 px & 25% page)"]
    A -->|"pcssEnabled = false"| D["effectiveRadius = pcfRadius"]
    C --> E{"pcfTaps"}
    D --> E
    E -->|"4"| F["2x2 Corners + Center"]
    E -->|"9"| G["3x3 Gaussian Kernel"]
    E -->|"12"| H["12-Tap Poisson Disk + IGN Rotation"]
    F --> I["visFactor -> VIEWSHED / WEIGHTED_* / HEATMAP / FOOTPRINT"]
    G --> I
    H --> I
```

- **Elevated receiver evaluation (`observerHeightOffsetM`, `observerHeightReference`)**: By default, `SensorDeferredStage` evaluates the pixel position reconstructed from CesiumJS's `depthTexture` (ground or 3D building roofs). Setting `observerHeightOffsetM > 0` shifts `offsetWC` in **RTC** space along the local vertical (`normalize((u_cameraHi + offsetWC) + u_cameraLo)`) before computing `relWC`, `dist`, `localUv`, `computeMediaPathLength()`, and `evaluateCustomField()`—preserving sub-millimeter precision with **zero** atlas rebuild or shader recompilation. With `observerHeightReference: "surface"` (default), the offset is added to the depth buffer surface (**DTM** (**Digital Terrain Model**) + roofs + `h`, ideal for roof-mounted masts); with `observerHeightReference: "terrain"` (when `TerrainGpuField` is attached), the shader snaps the pixel height to the terrain grid first (`DTM + h`, ideal for constant-**AGL** (**Above Ground Level**) drone/aircraft coverage slices across cities).

```mermaid
flowchart LR
    A["depthTexture -> offsetWC (RTC)"] --> B{"observerHeightReference"}
    B -->|"surface (default)"| C["offsetWC += upWC * observerHeightOffsetM"]
    B -->|"terrain (with TerrainGpuField)"| D["Snap height to DTM + observerHeightOffsetM"]
    C --> E["relWC -> dist, localUv, Occlusion, Attenuation, customField"]
    D --> E
```

- **Headless on-demand mode, render suspension & time-sliced baking (`renderStage`, `setRenderSuspended`, `maxBudgetMs`)**: On dense **3D Tiles** scenes, keeping `SensorDeferredStage` active during camera drags wastes **GPU** (**Graphics Processing Unit**) fill-rate. Setting `renderStage: false` skips creating `SensorDeferredStage` and `InstancedSensorVolume` altogether while keeping the **Mega-Atlas** and `SensorMetadataTexture` active for `queryVisibilityBatch()` and `evaluateScalarFieldGrid()` (and `setRenderStage(true)` creates them lazily if needed). Calling `setRenderSuspended(true)` (or enabling `autoSuspendOnCameraMove: true`) temporarily disables the stage and volumes without touching `showFootprints`/`showVolumes` or recompiling **GLSL** shaders. Finally, `updateDirtyPages({ budget, maxBudgetMs })` pops dirty pages one-by-one (`takeDirtyBatch(1)`) until `maxBudgetMs` elapses, preventing main-thread stalls without ever dropping remaining dirty pages.

```mermaid
flowchart LR
    A["SensorManager(scene, options)"] -->|"renderStage = false"| B["Headless Mega-Atlas + Queries Only"]
    A -->|"renderStage = true"| C["SensorDeferredStage + InstancedSensorVolume"]
    C -->|"setRenderSuspended(true)"| D["Paused (0 full-screen GPU cost, atlas preserved)"]
    D -->|"setRenderSuspended(false)"| C
    B -->|"setRenderStage(true)"| C
```

```mermaid
flowchart LR
    A["DetailedSensor (userData, userData2)"] --> B["SensorMetadataTexture (Texel 11 .z/.w)"]
    C["SensorManager (fieldParams vec4, colorRamp)"] --> D["SensorDeferredStage (256x1 RGBA8 LUT + u_fieldParams)"]
    B --> D
    B --> E["ScalarFieldGrid (excludeSensorIds + polygon mask)"]
    C --> E
```
