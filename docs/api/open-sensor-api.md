# Référence API publique — `cesiumjs-open-sensor` v2.8.7 (`GPGPU-First`)

Installation :

```bash
npm install cesiumjs-open-sensor cesium
```

Point d'entrée unique :

```js
import {
  configureCesium,
  getCesium,
  resetCesium,
  DetailedSensor,
  SENSOR_TYPE,
  ATLAS_PROJECTION,
  createSensorPattern,
  SensorManager,
  RENDER_MODE,
  OCCLUDED_KIND,
  DetailedSensorGraphics,
  DetailedSensorVisualizer,
  initialize,
  resetCzml,
  GpuDeviceManager,
  GPU_BACKEND_LEVEL,
  TerrainGpuField,
  bakeTerrainFromGlobe,
  Tiles3DOcclusionGpu,
  OccluderRegistry,
  GpuVisibilityQuery,
  SHADOW_REASON,
  SHADOW_HEIGHT_REFERENCE,
} from "cesiumjs-open-sensor";
```

> **Prérequis** : **CesiumJS `1.147.0`** (WebGL2) en scène 3D
> (`Cesium.SceneMode.SCENE3D`). En modes `2D`, `COLUMBUS_VIEW` et `MORPHING`,
> la bibliothèque ne rend rien et ne lève aucune erreur.

---

## 1. Injection CesiumJS

| Symbole           | Signature                | Rôle                                                                     |
| ----------------- | ------------------------ | ------------------------------------------------------------------------ |
| `configureCesium` | `(cesiumModule) => void` | Injecte explicitement l'instance `Cesium` (recommandé en ESM/Vite/Node). |
| `getCesium`       | `() => object`           | Retourne l'instance injectée (ou `globalThis.Cesium` en repli).          |
| `resetCesium`     | `() => void`             | Réinitialise l'injection (principalement pour l'isolation des tests).    |

---

## 2. Modèle de senseur : `DetailedSensor` & `createSensorPattern`

### 2.1 Fabriques géométriques & d'antennes RF

- **`DetailedSensor.conic(options)`** : cône plein ou creux (`outerHalfAngle`, `innerHalfAngle = 0`, `zMin = 0`, `zMax` ou `maximumRadius`).
- **`DetailedSensor.rectangular(options)`** : pyramide rectangulaire / cornet (`xHalfAngle`, `yHalfAngle`, `zMin`, `zMax`).
- **`DetailedSensor.antenna(options)`** : antenne panneau sectorielle multi-lobes (`horizontalHalfAngle`, `verticalHalfAngle`, `sideLobeCount`, `sideLobeRatio`, `frontToBackRatio`, `azimuth`, `tilt`, `zMax`).
- **`DetailedSensor.omni(options)`** : émetteur omnidirectionnel 360° en projection octaédrique (`verticalHalfAngle`, `azimuth`, `tilt`, `zMax`, `maxRadius`).
- **`DetailedSensor.beamforming(options)`** : antenne active 5G à faisceau orientable (_Massive MIMO / AESA_) modélisée par son **gabarit enveloppe balayant les orientations maximales** (`maxHorizontalScan`, `maxVerticalScanUp`, `maxVerticalScanDown`, `beamHorizontalHalfAngle`, `beamVerticalHalfAngle`, `frontToBackRatio`, `azimuth`, `tilt`, `zMax`).
- **`DetailedSensor.parabolic(options)`** : parabole / faisceau hertzien (FH) / station satellite (`beamHalfAngle`, `sideLobeHalfAngle`, `origin` + `target` pour visée point-à-point automatique avec `zMax = distance`, ou `azimuth` + `tilt` dans `[-π/2, π/2]`).
- **`DetailedSensor.bidirectional(options)`** : antenne bi-directionnelle dos-à-dos ou en V en un seul senseur octaédrique (`horizontalHalfAngle`, `verticalHalfAngle`, `lobeSeparation = π`, `backLobeScale = 1.0`).
- **`DetailedSensor.yagi(options)`** : antenne Yagi / log-périodique directive à faisceau serré (`horizontalHalfAngle = 22.5°`, `verticalHalfAngle = 22.5°`, `sideLobeCount = 2`, `sideLobeRatio = 0.35`, `frontToBackRatio = 0.3`).
- **`DetailedSensor.cardioid(options)`** : antenne cardioïde / directive très large `> 180°` avec encoche arrière en projection octaédrique (`horizontalHalfAngle ∈ (0, π)`, `verticalHalfAngle`).
- **`DetailedSensor.fromRadiationPattern(options)`** : diagramme constructeur mesuré H + V (ex. table MSI / Planet / NSMA : `horizontalPattern`, `verticalPattern`, `cutoffDb = -3`).
- **`new DetailedSensor({ pattern, projection, zMin, zMax, ... })`** : motif arbitraire issu de `createSensorPattern(contours)` (`projection: "angular" | "octahedral"`).

### 2.2 Options communes

| Option              | Type          | Défaut             | Description                                                                           |
| ------------------- | ------------- | ------------------ | ------------------------------------------------------------------------------------- |
| `id`                | `string`      | `undefined`        | Identifiant du senseur.                                                               |
| `modelMatrix`       | `Matrix4`     | `Matrix4.IDENTITY` | Pose locale → monde ECEF (`Float64`).                                                 |
| `lod`               | `0 \| 1 \| 2` | `2`                | Palier de page dans le Méga-Atlas (`0`=256², `1`=128², `2`=64²).                      |
| `show`              | `boolean`     | `true`             | Active/désactive le senseur (rendu et requêtes).                                      |
| `showVolume`        | `boolean`     | `true`             | Affiche l'enveloppe volumique 3D (`InstancedSensorVolume`).                           |
| `showIntersection`  | `boolean`     | `false`            | Affiche le liseré d'intersection sur la scène (`SensorDeferredStage`).                |
| `color`             | `Color`       | `WHITE (α=0.35)`   | Couleur du volume et de l'empreinte sol.                                              |
| `intersectionColor` | `Color`       | `WHITE`            | Couleur du liseré d'intersection.                                                     |
| `intersectionWidth` | `number`      | `5.0`              | Largeur écran du liseré (pixels).                                                     |
| `attenuationRadius` | `number`      | `0`                | Rayon `r0` (m) d'atténuation physique native `1 / (1 + (r / r0)²)` (`0` = désactivé). |
| `tangencyEpsilon`   | `number`      | `1e-3`             | Tolérance de rejet rasant sur l'occlusion LBVH.                                       |

### 2.3 Méthodes principales

- **`sensor.setModelMatrix(matrix)`** : met à jour la pose **en place** (zéro recréation) et marque uniquement la page de ce senseur comme `dirty`.
- **`await sensor.viewOf(target, options)`** : requête unitaire **asynchrone** GPGPU exécutée directement sur le Méga-Atlas VRAM (ou test géométrique autonome si le senseur n'est pas attaché à un `SensorManager`).
  - `options`: `{ targetId, includeHidden, includeOccludedVolume, flushDirty, time, forceBackend }`.
  - Retourne `Promise<{ sensor, distance, inVolume, occluded, occludedBy, occludedKind, hitDistance, backend } | null>`.
- **`sensor.destroy()`** / **`sensor.isDestroyed()`**.

---

## 3. Orchestrateur central : `SensorManager`

```js
const manager = new SensorManager(viewer.scene, {
  atlasSize: 2048,
  backend: "webgl2", // "auto" (défaut) | "webgpu" | "webgl2" | "webgl" | "cpu"
  ellipsoidOcclusion: true,
  renderMode: RENDER_MODE.FOOTPRINT, // "footprint" | "heatmap" | "viewshed" | "weightedMax" | "weightedSum"
  heatmapMax: 5,
  maxSensorsPerTile: 64, // configurable up to 256 for dense networks (sorted by descending weight)
  falloffScale: FALLOFF_SCALE.POWER, // "power" | "log" (for WEIGHTED_MAX / WEIGHTED_SUM)
  fieldNormalization: "linear", // "linear" | "log10"
  fieldOpacity: 0.65, // [0.0, 1.0] overlay blend opacity for HEATMAP / WEIGHTED_MAX / WEIGHTED_SUM
  observerHeightOffsetM: 0.0, // >= 0 m receiver elevation offset above surface/terrain
  observerHeightReference: "surface", // "surface" (DTM + roofs) | "terrain" (DTM only)
  renderStage: true, // set false for headless on-demand GPU queries with zero PostProcessStage
  autoUpdateAtlas: true, // set false to bake dirty pages only on explicit query/update calls
  autoSuspendOnCameraMove: false, // auto-pause deferred rendering during camera moveStart..moveEnd
  maxPageBudgetMs: Infinity, // optional per-frame millisecond budget for progressive atlas baking
  fieldParams: [0.0, 0.0, 0.0, 0.0], // global vec4 parameters forwarded to OpenSensorFieldSample.fieldParams
  colorRamp: null, // optional [{ stop: 0..1, color }] baked into a 256x1 RGBA8 LUT
  colorRampInterpolation: "linear", // "linear" | "nearest" (use "nearest" for crisp stepped bands)
  fieldMin: 0.0,
  fieldMax: 1.0,
  fieldThreshold: -1e30,
  belowThresholdColor: [0.25, 0.25, 0.3, 0.0],
  maxPagesPerFrame: 16,
  showVolumes: true,
  showFootprints: true,
});
await manager.initializeGpu();
// Bascule dynamique optionnelle :
await manager.setBackend("webgl2");
```

### 3.1 Cycle de vie des senseurs

- `manager.add(sensor)` / `manager.remove(sensor)` / `manager.has(sensor)` / `manager.getSensors()` / `manager.count`.
- `manager.show`, `manager.showVolumes`, `manager.showFootprints`, `manager.renderMode`, `manager.heatmapMax`, `manager.ellipsoidOcclusion`.
- Weighted scalar field controls (`RENDER_MODE.WEIGHTED_MAX` / `RENDER_MODE.WEIGHTED_SUM`): `manager.falloffScale` (`FALLOFF_SCALE.POWER` | `FALLOFF_SCALE.LOG`), `manager.fieldNormalization` (`"linear"` | `"log10"`), `manager.fieldOpacity` (`0.65` default, clamped `[0.0, 1.0]`, live-updated via `u_fieldOpacity` without shader recompilation), `manager.pcfEnabled` (`false` default), `manager.pcfRadius` (`1.25` texels default), `manager.pcfTaps` (`4 | 9 | 12`, default `4` — 4-tap corners, 9-tap `3×3` Gaussian, or 12-tap rotated Poisson disk), `manager.pcssEnabled` (`false` default) & `manager.pcssScale` (`3.0` default) for **PCF** (**Percentage-Closer Filtering**) and distance-adaptive **PCSS** (**Percentage-Closer Soft Shadows**) shadow-edge smoothing across `VIEWSHED`, `WEIGHTED_MAX`, `WEIGHTED_SUM`, `HEATMAP`, and `FOOTPRINT` (preserving power-space interpolation in `LOG` dB mode), `manager.observerHeightOffsetM` (`0.0` default, meters `>= 0`) & `manager.observerHeightReference` (`"surface"` | `"terrain"` — live-updated via `u_observerHeightOffsetM` with zero atlas rebuild to evaluate coverage/viewshed at `h` meters above ground or roofs), `manager.fieldParams` (`[p0, p1, p2, p3]` global `vec4` uniforms updated live with zero shader recompilation), `manager.colorRamp` (`Array<{ stop, color }> | null`, baked into a `256×1` `RGBA8` LUT texture for `HEATMAP`, `WEIGHTED_MAX`, and `WEIGHTED_SUM`), `manager.colorRampInterpolation` (`"linear"` | `"nearest"`), `manager.fieldMin`, `manager.fieldMax`, `manager.fieldThreshold`, `manager.belowThresholdColor`, paired with per-sensor `weight`, `falloffExponent`, `falloffRefDist`, `occludedTransmission` (`0.0` = strict blocking), `angularFalloff` (`0.0` = sharp `tex.inPattern` cutoff, `> 0` = smooth lobe roll-off from beam center toward pattern edges), `mediaAttenuationPerMeter` (`0.0` default, m⁻¹ Beer-Lambert attenuation inside `attachAttenuationGrid()`), `userData` / `userData2` (generic per-sensor `f32` metadata packed in Texel 11 `.z`/`.w` for `customField` laws such as frequency, band, or power offset), and **`gainLut`** (`{ horizontal, vertical, mode: "linear" | "db" }`, `360`-sample `R32F` H/V gain LUT for continuous 3GPP/antenna patterns without custom shaders).
- **Semi-transparent attenuation layer (`manager.attachAttenuationGrid(grid, options)` / `manager.detachAttenuationGrid()`)**: attaches a secondary delta-height grid (e.g. canopy/foliage thickness in meters above ground) without triggering hard occlusion in the Mega-Atlas.
- **Headless on-demand mode & render pause (`renderStage`, `setRenderSuspended`, `maxBudgetMs`)**: instantiate `SensorManager(scene, { renderStage: false, autoUpdateAtlas: false })` to run `queryVisibilityBatch()` and `evaluateScalarFieldGrid()` with zero `PostProcessStage` overhead during camera navigation (or call `manager.setRenderStage(true)` lazily later). Call `manager.setRenderSuspended(true/false)` (or enable `autoSuspendOnCameraMove: true`) to pause full-screen rendering during camera drags without altering `showFootprints`/`showVolumes` or recompiling shaders, and pass `maxBudgetMs` to `manager.updateDirtyPages({ budget, maxBudgetMs })` to time-slice atlas baking across frames. attaches a secondary delta-height grid (e.g. canopy/foliage thickness in meters above ground) without triggering hard occlusion in the Mega-Atlas.
- **Offscreen grid evaluation (`manager.evaluateScalarFieldGrid`)**: evaluates `bounds` (`{ west, south, east, north }` degrees), `width`, `height`, `heightAboveGroundM`, `mode` (`"weightedMax" | "weightedSum" | "coverageCount"`), optional `excludeSensorIds` (array or `Set` of sensor IDs masked out without modifying the live scene), and optional `polygon` (GeoJSON-style `[lon, lat]` ring masking out exterior cells to `0.0`) on WebGPU Compute, WebGL2 `RGBA32F` FBO, or CPU fallback, returning `{ values: Float32Array, coveredCount, occludedCount, outOfRangeCount, backend, durationMs }`.
- **Symmetric GLSL + WGSL `customField` hook (`OPEN_SENSOR_FIELD_CONTRACT_VERSION = 2`)**: when passing `customField` to `SensorManager` or `evaluateScalarFieldGrid()`, **both** `glsl` (`float evaluateCustomField(OpenSensorFieldSample s)`) and `wgsl` (`fn evaluateCustomField(s: OpenSensorFieldSample) -> f32`) are required (plus optional `cpu(s)`) to preserve `backend: "auto"` parity. `OpenSensorFieldSample` exposes `dist`, `maxDist`, `localDir`, `localUv`, `azimuthRad`, `elevationRad`, `visible`, `occludedKind`, `occluderDist`, `weight`, `falloffExponent`, `falloffRefDist`, `occludedTransmission`, `angularFalloff`, `mediaAttenuationPerMeter`, `userData`, `userData2`, `fieldParams`, `falloffScale`, `shadowDepthM`, `grazingAngleRad`, `shadowClearanceM`, and `mediaPathLength`.

```js
// 1. Continuous 3GPP H/V gain LUT on any DetailedSensor / DetailedSensorGraphics
const antenna = DetailedSensor.omni({
  modelMatrix,
  verticalHalfAngle: Math.PI * 0.45,
  zMax: 15000,
  weight: 43, // e.g. baseline EIRP in dBm when falloffScale === FALLOFF_SCALE.LOG
  falloffExponent: 20,
  falloffRefDist: 1000,
  gainLut: {
    horizontal: my360AzimuthDbArray,
    vertical: my181ElevationDbArray,
    mode: "db", // or "linear"
  },
});

// 2. Offscreen GPU grid evaluation + Float32Array readback
const grid = await manager.evaluateScalarFieldGrid({
  bounds: { west: 5.7, south: 44.7, east: 6.7, north: 45.3 },
  width: 256,
  height: 256,
  heightAboveGroundM: 1.5,
  mode: RENDER_MODE.WEIGHTED_MAX,
});
const whiteZonePct = (1 - grid.coveredCount / (grid.width * grid.height)) * 100;

// 3. Semi-transparent canopy/foliage layer + log10 normalization + Contract v2 customField
manager.fieldNormalization = "log10";
manager.fieldMin = 1e-4;
manager.fieldMax = 100.0;
manager.attachAttenuationGrid(
  {
    west: 6.08,
    south: 44.96,
    east: 6.26,
    north: 45.06,
    width: 32,
    height: 32,
    heights: new Float32Array(32 * 32).fill(25.0), // 25 m canopy above ground
  },
  { units: "degrees", steps: 12 },
);
antenna.mediaAttenuationPerMeter = 0.015; // used by DEFAULT_FIELD_EVALUATOR (Beer-Lambert)

// Optional symmetric GLSL + WGSL customField using Contract v2 shadow & media fields:
manager.customField = {
  glsl: `float evaluateCustomField(OpenSensorFieldSample s) {
    float p = s.weight * pow(s.falloffRefDist / max(s.dist, s.falloffRefDist), s.falloffExponent);
    if (!s.visible) {
      // Smooth diffraction-like roll-off using shadowClearanceM & grazingAngleRad
      p *= exp(-0.08 * s.shadowClearanceM) * max(s.occludedTransmission, 0.01);
    }
    return p * exp(-0.02 * s.mediaPathLength);
  }`,
  wgsl: `fn evaluateCustomField(s: OpenSensorFieldSample) -> f32 {
    var p = s.weight * pow(s.falloffRefDist / max(s.dist, s.falloffRefDist), s.falloffExponent);
    if (!s.visible) {
      p *= exp(-0.08 * s.shadowClearanceM) * max(s.occludedTransmission, 0.01);
    }
    return p * exp(-0.02 * s.mediaPathLength);
  }`,
};
```

- `OCCLUDED_BY_LABEL[res.occludedKind[i]]`: maps each `OCCLUDED_KIND` value from `queryVisibilityBatch()` (`0..4`) to `null | "ellipsoid" | "entity" | "terrain" | "tiles3d"`.
- `manager.getBackend()` → `"webgpu" | "webgl2" | "cpu"`.
- `manager.getStats()` → `{ backend, sensorCount, dirtyPages, occluderCount, tiles3d, hasTerrain }`.

### 3.2 Sources d'occlusion

- **Entités, glTF concaves & 3D Tilesets unifiés** : `manager.addOccluder(entityOrTileset, options)`, `manager.removeOccluder(entityOrTileset)`, `manager.addOccluderCollection(entityOrPrimitiveCollection)`, `manager.removeOccluderCollection(entityOrPrimitiveCollection)`. Un `Cesium3DTileset` suit automatiquement `tileset.show` et peut être exclu par capteur via `sensor.excludedEntityIds` / `sensor.excludedOccluderIds`.
- **Terrain Hi-Z** : `manager.attachGlobe(viewer.scene.globe, rectangle, options)` (auto-rebake sur fin de chargement de tuiles), `manager.detachGlobe()`, `manager.setTerrainField(field)`.
- **3D Tiles réels (`b3dm`/`glb`, API dédiée)** : `manager.attachTileset(tileset, { id, enabled })`, `manager.detachTileset(tileset)`, `manager.setTilesetEnabled(tileset, enabled)`.
- **Invalidation ciblée** : `manager.invalidateAll()`, `manager.invalidateRegion({ center, radius })`.
- **Cuisson manuelle** : `await manager.updateDirtyPages({ budget, time, forceBackend })`.

### 3.3 Requêtes batch GPGPU

```js
const res = await manager.queryVisibilityBatch(targets, {
  targetIds, // optionnel : auto-exclusion par ID
  includeOccludedVolume: false,
  includeHidden: false,
  flushDirty: true,
  time,
  forceBackend, // optionnel : "webgpu" | "webgl2" | "cpu"
});
// res = { sensorCount, targetCount, inVolume, occluded, occludedKind, distance, hitDistance, backend }
```

Constantes **`OCCLUDED_KIND`** : `NONE (0)`, `ELLIPSOID (1)`, `ENTITY (2)`, `TERRAIN (3)`, `TILES3D (4)`.

### 3.4 Analyse des zones d'ombre sur un polygone plaqué au sol (`analyzeShadowZones`)

```js
import { SHADOW_REASON, SHADOW_HEIGHT_REFERENCE } from "cesiumjs-open-sensor";

const analysis = await manager.analyzeShadowZones(
  [
    [6.2, 44.88], // [lonDeg, latDeg] | Cartesian3[] | Cartographic[] | PolygonHierarchy
    [6.3, 44.88],
    [6.3, 44.94],
    [6.2, 44.94],
  ],
  {
    height: 50, // hauteur (m) au-dessus du relief (AGL)
    heightReference: SHADOW_HEIGHT_REFERENCE.RELATIVE_TO_GROUND,
    resolution: 100, // pas d'échantillonnage souhaité (m)
    minCoverage: 1, // < 1 senseur voyant le point => zone d'ombre
    extractPolygons: true, // génère les polygones vectoriels fermés + trous
  },
);
// analysis.summary : { totalCells, visibleCells, shadowCells, occludedCells,
//   outOfRangeCells, coverageRatio, shadowRatio, occludedByBreakdown }
// analysis.shadowZones : [{ id, areaM2, dominantOccludedBy, centroid,
//   positions (Cartesian3[]), holes (Cartesian3[][]) }]
```

Prend automatiquement en compte **tous les occulteurs actifs** sur le `SensorManager` (ellipsoïde WGS84, entités / glTF concaves, relief terrain Max-Pyramid Hi-Z et 3D Tiles `b3dm`/`glb`) via le même Méga-Atlas VRAM que `viewOf()` et `queryVisibilityBatch()`.

---

## 4. Intégration `Entity` & CZML

- **`DetailedSensorGraphics`** : propriétés CesiumJS (`Property` + `definitionChanged`) attachables sous `entity.detailedSensor` (instance unique ou tableau de plusieurs senseurs).
- **`DetailedSensorVisualizer(scene, entityCollection, options)`** : synchronise les entités **en place** (zéro recréation lors des déplacements), gère plusieurs `managerId` et rejette les collisions d'ID dupliqués.
- **`initialize(viewer)`** / **`resetCzml()`** : enregistre les updaters CZML (`openSensor_sensor`, `openSensor_model`, `openSensor_manager`) et le visualiseur par défaut. Voir [czml-schema.md](czml-schema.md).

---

## 5. Guide de migration v1 → v2

| Changement v1 → v2                                             | Action                                                                                      |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `sensor.viewOf(target)` synchrone → **asynchrone**             | Ajouter `await sensor.viewOf(target, options)` (exécution GPU directe, zéro miroir CPU).    |
| `SensorManager(options)` → **`SensorManager(scene, options)`** | Passer `viewer.scene` en premier argument pour activer le rendu 3D anti-overdraw et WebGL2. |
| Atténuation `r²` par shader custom local                       | Utiliser directement `attenuationRadius` sur `DetailedSensor` / `DetailedSensorGraphics`.   |
| Occlusion 3D Tiles par proxies OBB/sphères                     | Remplacée par `manager.attachTileset(tileset)` (extraction exacte `b3dm`/`glb` → LBVH GPU). |
| Modes 2D / Columbus / Morphing                                 | Désactivés proprement sans erreur (scène 3D uniquement).                                    |

---

## 6. Extended Sensor Catalog & Volumetric Analysis (v2.3+, English Reference)

### Extended `DetailedSensor` Factories

All factories below run natively on the GPU Mega-Atlas (`InstancedSensorVolume`, `SensorDeferredStage`, `queryVisibilityBatch`, `viewOf`, `analyzeShadowZones`, and `computeVolume`):

- **`DetailedSensor.conic({ outerHalfAngle, innerHalfAngle, minimumClockAngle, maximumClockAngle, zMax, ... })`**: Supports full cones and partial azimuthal clock wedges (`0 < max - min <= 2π`).
- **`DetailedSensor.elliptical({ xHalfAngle, yHalfAngle, samples = 64, zMax, ... })`**: Smooth elliptical cone cross-section.
- **`DetailedSensor.fanBeam(options)` / `DetailedSensor.sar(options)`**: Narrow-azimuth, wide-elevation fan-beam / SAR swath (`horizontalHalfAngle`, `verticalHalfAngle`, `innerVerticalHalfAngle`, `azimuth`, `tilt`).
- **`DetailedSensor.torus({ verticalHalfAngle, elevationMin, elevationMax, minimumClockAngle, maximumClockAngle, zMax, ... })`**: 360° or sectorial torus spanning `elevation ∈ (-π/2, π/2)` around the local equatorial plane (octahedral projection, compatible with `TorusSensor`).
- **`DetailedSensor.lidar({ lowerHalfAngle, upperHalfAngle, minimumClockAngle, maximumClockAngle, zMax, ... })`**: 3D LiDAR scanner (`[-lowerHalfAngle, +upperHalfAngle]` vertical FOV, octahedral projection).
- **`DetailedSensor.dome({ outerHalfAngle = π/2, innerHalfAngle = 0, zMax, ... })`**: Hemispherical, wide-angle, or full-sphere (`outerHalfAngle ∈ (0, π]`, octahedral projection).
- **`DetailedSensor.scanningPair({ origin, azimuth, tilt, fovHorizontalHalfAngle, fovVerticalHalfAngle, forVerticalHalfAngle, zMax, ... })`**: Returns `{ fieldOfRegard, fieldOfView, updateScan(azimuth, tilt), destroy() }` for rotating radars or gimbals.

### Occluded Sensor Volume Calculation (`m³`)

```js
const stats = await sensor.computeVolume();
// or via manager:
const mgrStats = await manager.computeSensorVolume(sensor, {
  flushDirty: true,
});
// {
//   theoreticalVolume,   // Unoccluded geometric volume (m³)
//   visibleVolume,       // Unoccluded free volume after GPU occlusion (m³)
//   occludedVolume,      // Blocked volume = theoreticalVolume - visibleVolume (m³)
//   occludedRatio,       // occludedVolume / theoreticalVolume in [0, 1]
//   texelCount,          // In-pattern atlas texels integrated
//   occludedTexelCount,  // Occluded in-pattern texels
// }
```

---

## 7. Real-Time 3D Viewshed (`OpenViewshed`), PCF Filtering & CesiumJS Version Adapter

### `OpenViewshed`

High-level controller wrapping `DetailedSensor.rectangular`, `SensorManager`, and `SensorDeferredStage` (`RENDER_MODE.VIEWSHED`) with optional 3×3 Percentage-Closer Filtering (`pcfEnabled`):

```js
import * as Cesium from "cesium";
import { configureCesium, OpenViewshed } from "cesiumjs-open-sensor";

configureCesium(Cesium);

const viewshed = new OpenViewshed({
  scene: viewer.scene,
  origin: Cesium.Cartesian3.fromDegrees(6.03, 45.05, 1200),
  azimuth: 45, // degrees clockwise from North
  elevation: -8, // degrees above horizon
  roll: 0, // degrees around boresight
  fovHorizontal: 90, // degrees in (0, 180)
  fovVertical: 60, // degrees in (0, 180)
  minRange: 10, // meters (>= 0)
  maxRange: 3000, // meters (> minRange)
  visibleColor: Cesium.Color.LIME,
  occludedColor: Cesium.Color.RED,
  outOfRangeColor: Cesium.Color.GRAY.withAlpha(0.15),
  opacity: 0.45,
  pcfEnabled: true, // 3x3 PCF anti-aliased edges (false = 1-tap hard edge)
  pcfRadius: 1.25, // atlas texels (>= 0.5)
});

// Update pose in place (zero sensor recreation) or geometry when FOV/range changes:
viewshed.update({ azimuth: 90, pcfEnabled: false });
viewshed.setEnabled(false);
viewshed.destroy();
```

### `SensorManager` Viewshed & PCF Controls

- `manager.pcfEnabled = true | false`
- `manager.pcfRadius = 1.25`
- `manager.setViewshedColors({ visibleColor, occludedColor, outOfRangeColor })`

### CesiumJS Version Adapter Diagnostics

```js
import {
  getCesiumAdapterInfo,
  SUPPORTED_CESIUM_RANGE,
} from "cesiumjs-open-sensor";

const info = getCesiumAdapterInfo();
// { version: { major: 1, minor: 147, patch: 0, raw: "1.147.0" }, supported: true, range: { min: "1.120.0", maxExclusive: "2.0.0" } }
```

---

## 8. Multi-Target Line-of-Sight & Elevation Profile (`LineOfSightAnalysis`)

### `LineOfSightAnalysis`

Computes exact 1-observer-to-$N$-targets or sector-grid line-of-sight intersections, renders bicolour 3D segments (green up to the obstacle, red beyond) with impact markers, samples terrain elevation profiles, and exports JSON / GeoJSON (`cesium-open-analytics` compatible):

```js
import * as Cesium from "cesium";
import {
  LOS_MODE,
  LineOfSightAnalysis,
  configureCesium,
} from "cesiumjs-open-sensor";

configureCesium(Cesium);

const los = new LineOfSightAnalysis({
  scene: viewer.scene,
  origin: Cesium.Cartesian3.fromDegrees(6.03, 45.05, 1450),
  targets: [
    Cesium.Cartesian3.fromDegrees(6.055, 45.068, 900),
    Cesium.Cartesian3.fromDegrees(6.062, 45.055, 850),
  ],
  mode: LOS_MODE.HYBRID, // "hybrid" | "scene" | "analytic"
  includeProfile: true,
  profileSamples: 24,
});

const analysis = await los.analyze();
// analysis.summary -> { total: 2, visible: 1, occluded: 1 }
// analysis.results[0] -> { target, visible, obstructionPoint, distanceM, clearanceM, occludedBy, profile }

const geojson = los.toGeoJson(); // GeoJSON FeatureCollection for cesium-open-analytics
los.setEnabled(false);
los.destroy();
```

### Ecosystem Integration (`cesium-pmtiles` + `cesium-open-analytics`)

1. Load your self-hosted terrain, imagery, and 3D Tiles via `cesium-pmtiles`.
2. Attach `OpenViewshed` (with `manager.attachTileset(...)`) and `LineOfSightAnalysis` to `viewer.scene`.
3. Export `los.toGeoJson()` or `los.exportJson()` directly into downstream analytics pipelines such as `cesium-open-analytics`.

---

## 9. Trajectory LOS, Multi-Sensor Redundancy, Clipmap & Draco/Worker Decoding (v2.5)

### `TrajectoryLosAnalysis` & `sampleTrajectory`

Evaluates continuous Line-of-Sight coverage along a 3D polyline or a CesiumJS `SampledPositionProperty`, reporting visible percentage, outage segments, and GeoJSON/CSV exports:

```js
import { TrajectoryLosAnalysis } from "cesiumjs-open-sensor";

const traj = new TrajectoryLosAnalysis({
  scene: viewer.scene,
  origin: observerEcef,
  waypoints: [wp1, wp2, wp3],
  samples: 24,
});
const report = await traj.analyze();
// report -> { totalSamples, visibleSamples, coveragePercent, outageSegments, samples }
const csv = traj.exportCsv();
const geojson = traj.toGeoJson();
const liveSample = await traj.evaluateAtTime(0.5); // or Cesium.JulianDate
traj.attachClock(viewer.clock, (sample) => console.log(sample.visible));
traj.destroy();
```

### `OpenViewshedNetwork`

Coordinates multiple `OpenViewshed` nodes on a shared `SensorManager` for cumulative redundancy (`0` = dead zone, `1` = single coverage, `>= 2` = redundant overlap):

```js
import { OpenViewshedNetwork } from "cesiumjs-open-sensor";

const network = new OpenViewshedNetwork({
  scene: viewer.scene,
  redundancyTarget: 2,
});
network.addViewshed({
  id: "relay-a",
  origin: posA,
  azimuth: 90,
  maxRange: 3000,
});
network.addViewshed({
  id: "relay-b",
  origin: posB,
  azimuth: 270,
  maxRange: 3000,
});
const stats = await network.analyzeRedundancy(samplePoints);
network.destroy();
```

### Local Hi-Z Terrain Clipmap, `useGpuBatch`, RF Fresnel, Draco & Web Workers

- `new LineOfSightAnalysis({ ..., frequencyGhz: 2.4, kFactor: 4 / 3, fresnelClearanceRatio: 0.6 })`: computes 1st Fresnel zone radius ($r_1$), 60% clearance (`fresnelClear`, `minFresnelClearanceM`), and $k$-factor atmospheric refraction (`refractedRayHeightM`).
- `sensor.sampleElevationProfile({ azimuthDeg, ... })` & `viewshed.sampleElevationProfile({ azimuthDeg, ... })`: samples terrain, building, and RF Fresnel clearance along any local azimuth (`0–359°`), demonstrated live in `prototype/los.html`.
- `new ViewshedGizmo({ scene, viewshed, onChange })`: attaches draggable 3D globe handles (`origin`, `azimuth`, `elevation`, `fovHorizontal`, `maxRange`) synchronized with `OpenViewshed`.
- `manager.attachHeightGrid(grid)` (and `bakeTerrainFromHeightGrid(grid)`): ingests a pre-sampled row-major north-to-south `{ heights, width, height, west, south, east, north }` grid directly (such as `sampleElevationGrid()` or `sampleSensorClipmapGrid()` with `geoidOffsetMeters` from `cesium-pmtiles@0.6.3`) with zero WebGL globe readback. Supports `512×512` and `1024×1024` grids with adaptive Hi-Z `maxSteps` (`max(512, 2 * max(width, height))`) and automatic in-place GPU texture/buffer reuse via `updateHeightsInPlace()` when dimensions match. Use `manager.attachClipmapFromSampler(...)` for one-call integration.
- `manager.preload3dTilesInBounds({ source, originWorld, rangeMeters, query3dTilesInBounds, createTiles3dByteResolver })`: queries and decodes 360° off-frustum 3D Tiles behind the camera directly from `ShardedPMTilesSource` / OPFS without XHR.
- `attachTileset(tileset, { resolveTileBytes, excludeFeatureIds, featureFilter })` and `Tiles3dWorkerPool.decodeFromUris(uris, { resolveTileBytes })`: avoids duplicate `fetch()` calls on `pmtiles://` / OPFS caches, filters 3D Tiles by `_FEATURE_ID_0` / `EXT_structural_metadata`, and gracefully skips `POINTS` and `KHR_gaussian_splatting` primitives.
- `manager.attachLocalTerrainClipmap(globe, origin, maxRangeM, { width: 128, height: 128 })` and frustum-independent `await manager.attachLocalTerrainProviderClipmap(terrainProvider, origin, maxRangeM)` (plus `bakeLocalClipmapFromTerrainProvider` with `64×64` default grid, LRU region cache, and `> 25%` move threshold via `updateTerrainProviderClipmapOrigin()`).
- `new LineOfSightAnalysis({ ..., useGpuBatch: true })`: packs entity LBVH intersections across all targets in a single batch (`1.40 ms` vs `3.54 ms` sequential on 200 targets). Profile samples also include `buildingHeightM` and `surfaceHeightM`.
- `registerDracoDecoder(fn)` / `ensureDracoModule()` & `Tiles3dWorkerPool`: adds `KHR_draco_mesh_compression` support and off-thread `b3dm`/`glb`/`cmpt` decoding (`useWorkers: true` by default in `Tiles3DOcclusionGpu`).

#### Side-by-Side Comparison (`node scripts/benchmark-v25.mjs`)

| Feature / Mode                             | Baseline (Without)               | Optimized (With)                               | Observed Output                              |
| ------------------------------------------ | -------------------------------- | ---------------------------------------------- | -------------------------------------------- |
| **Terrain Hi-Z Clipmap** (`256×256`, 4 km) | `~156,543.0 m/texel` (global)    | `~31.18 m/texel` (`attachLocalTerrainClipmap`) | `5,021×` finer resolution                    |
| **LOS Batch** (`200` targets)              | `3.54 ms` (`useGpuBatch: false`) | `1.40 ms` (`useGpuBatch: true`)                | Exact parity (`173` visible / `27` occluded) |
| **3D Tiles Decoding** (`20` tiles)         | `1.48 ms` (sync)                 | `0.99 ms` (`Tiles3dWorkerPool`)                | `40` triangles, `20` async jobs              |
