# `cesiumjs-open-sensor` v2.6 — Community-Driven Feature Specifications & Tracking Todo

> **Target release**: `v2.6.0` (incremental lots `Lot 1` → `Lot 5`, strictly English, compliant with [`AGENTS.md`](../AGENTS.md)).
> **Origin**: Synthesis of recurring CesiumJS community requests (`community.cesium.com` & GitHub) for open-source RF/GIS visibility analytics without Cesium ion SDK.

---

## Tracking Checklist

- [x] **Lot 1 — RF Fresnel Zone (1st Fresnel + 60% Clearance) & Earth-Curvature Refraction (`k = 4/3`)**
- [x] **Lot 2 — Frustum-Independent Terrain Baking (`bakeLocalClipmapFromTerrainProvider` via `sampleTerrainMostDetailed`)**
- [x] **Lot 3 — Native Extruded Polygon (`entity.polygon.extrudedHeight`) Occlusion in `OccluderRegistry`**
- [x] **Lot 4 — 3D Tiles Point Cloud (`pnts`) Occlusion & Time-Dynamic `Cesium.Clock` Trajectory Playback**
- [x] **Lot 5 — Interactive On-Globe Sensor / Viewshed Gizmo (Live Azimuth, Elevation, FOV & Range Handles)**

---

## Detailed Lot Specifications

### Lot 1 — RF Fresnel Zone (1st Fresnel + 60% Clearance) & Earth-Curvature Refraction (`k = 4/3`)

- **Problem**: Optical straight-line visibility (`visible === true`) is insufficient for microwave/RF links (`parabolic`, `yagi`, `beamforming`, drone telemetry). Even when the direct ray clears terrain or buildings, diffraction attenuation occurs if obstacles intrude into **60% of the 1st Fresnel zone**, and atmospheric refraction bends radio rays according to the effective Earth radius factor $k$ (standard atmosphere $k = 4/3$).
- **API & Options (`LineOfSightAnalysis`)**:
  - `frequencyGhz` (`number | null`, optional, e.g., `2.4`, `5.8`, `18`): enables Fresnel radius computation ($\lambda = c / f$).
  - `kFactor` (`number`, default `1.0` optical; `4 / 3` standard RF refraction): applies effective Earth-curvature bulge compensation along the ray:
    $$h_{\text{bulge}}(d_1, d_2) = \frac{d_1 \cdot d_2}{2 \cdot k \cdot R_{\text{Earth}}}$$
    where $R_{\text{Earth}} = 6\,371\,000\text{ m}$, $d_1$ is distance from observer, and $d_2 = D - d_1$ is distance to target.
  - `fresnelClearanceRatio` (`number`, default `0.6`): minimum required fraction of $r_1$ that must remain unobstructed (60% rule).
- **Outputs**:
  - Each `profile` sample gains:
    - `fresnelRadiusM` (`number | null`): $r_1 = \sqrt{\frac{\lambda \cdot d_1 \cdot d_2}{d_1 + d_2}}$
    - `fresnelRequiredM` (`number | null`): `fresnelClearanceRatio * fresnelRadiusM`
    - `refractedRayHeightM` (`number`): ray height adjusted for $k$-factor Earth-curvature bulge relative to terrain/buildings.
    - `fresnelClearanceM` (`number | null`): `refractedRayHeightM - surfaceHeightM - fresnelRequiredM` (when `surfaceHeightM !== null`).
  - Each ray result gains:
    - `fresnelClear` (`boolean | null`): `true` if `visible` and no profile sample intrudes into `fresnelClearanceRatio * r_1`.
    - `minFresnelClearanceM` (`number | null`): minimum Fresnel margin along the profile.
  - `summary` gains `fresnelClear` and `fresnelObstructed` counts when `frequencyGhz > 0`.
  - `toGeoJson()` / `exportJson()` include `fresnelClear` and `minFresnelClearanceM`.
- **Prototype & Verification**:
  - `prototype/los.html` / `prototype/los.js`: frequency selector (`Optical / None`, `2.4 GHz`, `5.8 GHz`, `24 GHz`) + `k = 4/3 RF Refraction` checkbox, plus dashed cyan Fresnel 60% envelope in `#los-profile-svg`.
  - Unit tests (`Specs/V26Lot1FresnelSpec.js`) + `types/open-sensor.d.ts` + `Specs/types-check.ts` + `README.md` / `docs/api/open-sensor-api.md` / `docs/developer-guide.md`.

---

### Lot 2 — Frustum-Independent Terrain Baking (`bakeLocalClipmapFromTerrainProvider`)

- **Problem**: `Cesium.Globe.getHeight()` only returns elevations for tiles currently loaded in the camera frustum. Off-screen or long-range sensors miss terrain ridges until the user zooms over them.
- **Specification**:
  - Add `bakeLocalClipmapFromTerrainProvider(terrainProvider, originWorld, maxRangeM, options)` in `src/gpu/TerrainGpuField.js` and `manager.attachLocalTerrainProviderClipmap(...)` in `src/core/SensorManager.js`, using `Cesium.sampleTerrainMostDetailed` (isolated in `src/cesiumAdapter.js`) on a **`64×64` grid (4,096 points)** by default with an LRU region cache, automatically rebaking only when `origin` moves by **`> 25%` of `maxRangeM`**.
  - **Acceptance**: Off-screen mountain ridge occludes a sensor without requiring the camera to look at the ridge.

---

### Lot 3 — Native Extruded Polygon (`entity.polygon.extrudedHeight`) Occlusion

- **Problem**: Users frequently load GeoJSON/OSM building footprints as Cesium `Entity` polygons with `extrudedHeight`, which currently do not occlude sensors unless converted to 3D Tiles or `box` entities.
- **Specification**:
  - Extend `OccluderRegistry.js` (`extractEntityTriangles` / primitive extraction) to **automatically** triangulate `entity.polygon` (`hierarchy` + `holes`, `height`, `extrudedHeight`) when `addOccluder(entity)` is called, generating bottom/top caps (ear-clipping) and vertical side walls fed directly into the L2 GPU LBVH.
  - **Acceptance**: An extruded L-shaped GeoJSON building polygon blocks rays on its wings while letting rays pass through its concave courtyard.

---

### Lot 4 — 3D Tiles Point Cloud (`pnts`) Occlusion & Time-Dynamic `Cesium.Clock` Playback

- **Problem**: LiDAR surveys are often served as `pnts` 3D Tiles, and drone/satellite missions need live coverage metrics synchronized with `viewer.clock`.
- **Specification**:
  - Parse `pnts` `POSITION` / `POSITION_QUANTIZED` in `Tiles3dParser.js` into **voxelized LBVH boxes** (configurable `voxelSizeM = 1.0`) for conservative point-cloud occlusion.
  - Add `TrajectoryLosAnalysis.attachClock(clock)` / `evaluateAtTime(julianDate)` using a **single-ray live `Clock.onTick` readout** over the precomputed trajectory summary (zero full multi-ray re-analysis per frame).

---

### Lot 5 — Interactive On-Globe Sensor / Viewshed Gizmo

- **Problem**: Users want interactive handles to drag a sensor's origin and tune `azimuth`, `elevation`, `fovHorizontal`, and `maxRange` live on the globe with instant visual and numeric feedback.
- **Specification**:
  - Build a **reusable `ViewshedGizmo` class** (`src/render/ViewshedGizmo.js`) with draggable 3D globe handles (origin, heading/target, range) **plus** live UI sliders (`azimuth`, `elevation`, `fovHorizontal`, `maxRange`) in `prototype/los.html` with before/after coverage diffing.
