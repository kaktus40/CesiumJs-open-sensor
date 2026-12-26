/**
 * Point d'entrée public de `cesiumjs-open-sensor` v2.0.0 (architecture GPGPU-First).
 *
 * @module cesiumjs-open-sensor
 */

export { configureCesium, getCesium, resetCesium } from "./cesium.js";
export {
  SUPPORTED_CESIUM_RANGE,
  getCesiumAdapterInfo,
  getCesiumVersion,
  isSupportedCesiumVersion,
  parseCesiumVersion,
} from "./cesiumAdapter.js";
export {
  ATLAS_PROJECTION,
  DetailedSensor,
  SENSOR_TYPE,
} from "./core/DetailedSensor.js";
export {
  ensureDracoModule,
  registerDracoDecoder,
} from "./core/GltfDracoDecoder.js";
export {
  parseGlbTriangles,
  parseGlbTrianglesAsync,
} from "./core/GltfTriangles.js";
export { OccluderRegistry } from "./core/OccluderRegistry.js";
export { SensorManager } from "./core/SensorManager.js";
export { createSensorPattern } from "./core/SensorPattern.js";
export { DetailedSensorGraphics } from "./dataSources/DetailedSensorGraphics.js";
export { DetailedSensorVisualizer } from "./dataSources/DetailedSensorVisualizer.js";
export {
  initialize,
  processAgiSensors,
  processDetailedSensor,
  processSensorManager,
  reset as resetCzml,
} from "./dataSources/czml.js";
export { OCCLUDED_KIND } from "./gpu/AtlasEncoding.js";
export { GPU_BACKEND_LEVEL, GpuDeviceManager } from "./gpu/GpuDeviceManager.js";
export {
  TerrainGpuField,
  bakeLocalClipmapFromGlobe,
  bakeLocalClipmapFromTerrainProvider,
  bakeTerrainFromGlobe,
  bakeTerrainFromHeightGrid,
  clearLocalClipmapCache,
  computeLocalClipmapRectangle,
} from "./gpu/TerrainGpuField.js";
export {
  parseB3dmTrianglesAsync,
  parsePntsTriangles,
} from "./gpu/Tiles3dParser.js";
export { Tiles3dWorkerPool } from "./gpu/Tiles3dWorkerPool.js";
export {
  Tiles3DOcclusionGpu,
  isTileset,
  isPrimitiveCollection,
} from "./gpu/Tiles3DOcclusionGpu.js";
export {
  GpuVisibilityQuery,
  OCCLUDED_BY_LABEL,
} from "./queries/GpuVisibilityQuery.js";
export {
  LOS_MODE,
  LineOfSightAnalysis,
  generateSectorTargets,
  sampleAzimuthElevationProfile,
} from "./queries/LineOfSightAnalysis.js";
export { computeSensorVolumeFromAtlas } from "./queries/SensorVolumeCalculator.js";
export {
  SHADOW_HEIGHT_REFERENCE,
  SHADOW_REASON,
} from "./queries/ShadowZoneAnalyzer.js";
export {
  TrajectoryLosAnalysis,
  sampleTrajectory,
} from "./queries/TrajectoryLosAnalysis.js";
export {
  OpenViewshed,
  buildViewshedModelMatrix,
} from "./render/OpenViewshed.js";
export { ViewshedGizmo } from "./render/ViewshedGizmo.js";
export { OpenViewshedNetwork } from "./render/OpenViewshedNetwork.js";
export {
  OPEN_SENSOR_FIELD_CONTRACT_VERSION,
  OPEN_SENSOR_FIELD_SAMPLE_GLSL,
  OPEN_SENSOR_FIELD_SAMPLE_WGSL,
  validateCustomFieldHook,
} from "./render/FieldHookContract.js";
export { FALLOFF_SCALE, RENDER_MODE } from "./render/SensorDeferredStage.js";
