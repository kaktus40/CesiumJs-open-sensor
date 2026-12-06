# Developer Guide — `cesiumjs-open-sensor` (Beginner-Friendly)

Welcome! This guide explains how `cesiumjs-open-sensor` works from scratch, assuming **zero prior WebGL, WebGPU, or 3D graphics experience**.

---

## 1. Repository Map (Where Everything Lives)

| Folder             | Purpose                                                                                                                                                                                                                             |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/core/`        | Sensor definitions (`DetailedSensor`), shape factories (`SensorFactories`, `ExtendedSensorFactories`), angular patterns (`SensorPattern`), bounding volumes (`SensorBounds`), and the central coordinator (`SensorManager`).        |
| `src/gpu/`         | GPU memory & occlusion engines: `SensorVisibilityAtlas` (2D Mega-Atlas texture), `SensorMetadataTexture` (sensor parameters on GPU), `EntityOcclusionRunner`, `TerrainOcclusionRunner`, `Tiles3DOcclusionGpu`, and `AsyncReadback`. |
| `src/render/`      | 3D visual rendering: `InstancedSensorVolume` (3D aerial volumes in 1 template mesh) and `SensorDeferredStage` (ground footprint, contour, heatmap, viewshed).                                                                       |
| `src/queries/`     | Spatial & volumetric math: `GpuVisibilityQuery` (`viewOf`, `queryVisibilityBatch`), `ShadowZoneAnalyzer` (`analyzeShadowZones`), and `SensorVolumeCalculator` (`computeVolume`).                                                    |
| `src/dataSources/` | CesiumJS `Entity` & `CZML` integration (`DetailedSensorGraphics`, `DetailedSensorVisualizer`, `czml.js`, including legacy `agi_*` packets).                                                                                         |
| `Specs/`           | Fast Node.js unit tests (`npm test`).                                                                                                                                                                                               |
| `tests/e2e/`       | Real browser WebGL2/CesiumJS end-to-end tests (`npm run test:e2e`).                                                                                                                                                                 |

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
