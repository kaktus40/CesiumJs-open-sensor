/**
 * Vérification stricte TypeScript de toutes les déclarations publiques
 * exportées par `cesiumjs-open-sensor` (`types/open-sensor.d.ts`).
 */

import {
  ATLAS_PROJECTION,
  DetailedSensor,
  DetailedSensorGraphics,
  DetailedSensorVisualizer,
  FALLOFF_SCALE,
  GPU_BACKEND_LEVEL,
  GpuDeviceManager,
  LOS_MODE,
  LineOfSightAnalysis,
  OCCLUDED_BY_LABEL,
  OCCLUDED_KIND,
  OPEN_SENSOR_FIELD_CONTRACT_VERSION,
  OPEN_SENSOR_FIELD_SAMPLE_GLSL,
  OPEN_SENSOR_FIELD_SAMPLE_WGSL,
  OccluderRegistry,
  OpenViewshed,
  OpenViewshedNetwork,
  RENDER_MODE,
  SENSOR_TYPE,
  SHADOW_HEIGHT_REFERENCE,
  SHADOW_REASON,
  SensorManager,
  TerrainGpuField,
  Tiles3DOcclusionGpu,
  Tiles3dWorkerPool,
  TrajectoryLosAnalysis,
  ViewshedGizmo,
  bakeLocalClipmapFromTerrainProvider,
  bakeTerrainFromGlobe,
  bakeTerrainFromHeightGrid,
  clearLocalClipmapCache,
  computeLocalClipmapRectangle,
  configureCesium,
  createSensorPattern,
  getCesium,
  getCesiumAdapterInfo,
  initialize,
  sampleAzimuthElevationProfile,
  parseGlbTrianglesAsync,
  parsePntsTriangles,
  registerDracoDecoder,
  sampleTrajectory,
  processDetailedSensor,
  processSensorManager,
  resetCesium,
  resetCzml,
} from "cesiumjs-open-sensor";
import type {
  ShadowZoneAnalysisResult,
  ViewOfResult,
  VisibilityBatchResult,
} from "cesiumjs-open-sensor";

async function verifyPublicApiTypes(): Promise<{
  batch: VisibilityBatchResult;
  hit: ViewOfResult | null;
  shadow: ShadowZoneAnalysisResult;
}> {
  configureCesium({});
  void getCesium();
  resetCesium();

  const pat = createSensorPattern([
    [
      { clock: 0, elevation: 0.1 },
      { clock: 1, elevation: 0.1 },
      { clock: 1, elevation: 0.9 },
    ],
  ]);
  const sArb = new DetailedSensor({
    pattern: pat,
    projection: ATLAS_PROJECTION.OCTAHEDRAL,
    zMax: 5000,
  });
  const sConic = DetailedSensor.conic({
    outerHalfAngle: 0.5,
    zMax: 4000,
    weight: 10.0,
    falloffExponent: 2.0,
    falloffRefDist: 100.0,
    occludedTransmission: 0.1,
    angularFalloff: 1.5,
    mediaAttenuationPerMeter: 0.02,
    userData: 3.5e9,
    userData2: 1.0,
    gainLut: {
      horizontal: [1.0, 0.5, 1.0],
      vertical: [0.2, 1.0, 0.2],
      mode: "linear",
    },
  });
  void FALLOFF_SCALE.LOG;
  void RENDER_MODE.WEIGHTED_MAX;
  void RENDER_MODE.WEIGHTED_SUM;
  void OCCLUDED_BY_LABEL[OCCLUDED_KIND.TERRAIN];
  void OPEN_SENSOR_FIELD_CONTRACT_VERSION;
  void OPEN_SENSOR_FIELD_SAMPLE_GLSL;
  void OPEN_SENSOR_FIELD_SAMPLE_WGSL;
  const sRect = DetailedSensor.rectangular({
    xHalfAngle: 0.3,
    yHalfAngle: 0.2,
    zMax: 4000,
  });
  const sAnt = DetailedSensor.antenna({ zMax: 10000, attenuationRadius: 5000 });
  const sOmni = DetailedSensor.omni({ zMax: 8000 });
  const s5g = DetailedSensor.beamforming({
    maxHorizontalScan: 1.0,
    maxVerticalScanUp: 0.15,
    maxVerticalScanDown: 0.35,
    zMax: 12000,
  });
  const sFh = DetailedSensor.parabolic({
    origin: { x: 4500000, y: 500000, z: 4480000 },
    target: { x: 4505000, y: 501000, z: 4481000 },
    beamHalfAngle: 0.03,
  });
  const sBi = DetailedSensor.bidirectional({
    lobeSeparation: Math.PI,
    zMax: 3000,
  });
  const sYagi = DetailedSensor.yagi({ zMax: 9000 });
  const sCard = DetailedSensor.cardioid({
    horizontalHalfAngle: 2.1,
    zMax: 15000,
  });
  const sMsi = DetailedSensor.fromRadiationPattern({
    horizontalPattern: [
      { angle: 0, attenuationDb: 0 },
      { angle: 0.5, attenuationDb: -2 },
      { angle: 3.14, attenuationDb: -20 },
    ],
    verticalPattern: [
      { angle: -0.2, attenuationDb: -1 },
      { angle: 0.2, attenuationDb: -1 },
    ],
    cutoffDb: -3,
    zMax: 12000,
  });

  const gpu = new GpuDeviceManager({ backend: "webgl2" });
  await gpu.init();
  const manager = new SensorManager(null, {
    backend: GPU_BACKEND_LEVEL.WEBGL2,
    renderMode: RENDER_MODE.HEATMAP,
    gpuManager: gpu,
  });
  for (const s of [
    sArb,
    sConic,
    sRect,
    sAnt,
    sOmni,
    s5g,
    sFh,
    sBi,
    sYagi,
    sCard,
    sMsi,
  ]) {
    manager.add(s);
  }

  const tf = new TerrainGpuField({
    rectangle: { west: 0.1, south: 0.7, east: 0.12, north: 0.72 },
    width: 4,
    height: 4,
    heights: new Float32Array(16),
  });
  manager.setTerrainField(tf);
  void bakeTerrainFromGlobe(null, {
    west: 0.1,
    south: 0.7,
    east: 0.12,
    north: 0.72,
  });

  const reg = new OccluderRegistry();
  const t3d = new Tiles3DOcclusionGpu({ registry: reg });
  t3d.destroy();
  reg.destroy();

  const hit = await s5g.viewOf({ x: 4500000, y: 500000, z: 4480000 });
  const batch = await manager.queryVisibilityBatch([
    { x: 4500000, y: 500000, z: 4480000 },
  ]);
  const shadow = await manager.analyzeShadowZones(
    [
      [6.0, 45.0],
      [6.1, 45.0],
      [6.1, 45.1],
      [6.0, 45.1],
    ],
    {
      height: 50,
      heightReference: SHADOW_HEIGHT_REFERENCE.RELATIVE_TO_GROUND,
      resolution: 200,
    },
  );

  void new DetailedSensorGraphics({ type: SENSOR_TYPE.BEAMFORMING });
  void new DetailedSensorVisualizer(null, null, { manager });
  void initialize(null);
  void processDetailedSensor;
  void processSensorManager;
  resetCzml();
  void OCCLUDED_KIND.TERRAIN;
  void SHADOW_REASON.OCCLUDED;
  void getCesiumAdapterInfo();

  const viewshed = new OpenViewshed({
    origin: { x: 4500000, y: 500000, z: 4480000 },
    azimuth: 45,
    elevation: -5,
    roll: 0,
    fovHorizontal: 90,
    fovVertical: 60,
    minRange: 10,
    maxRange: 2000,
    pcfEnabled: true,
    opacity: 0.5,
  });
  viewshed.update({ azimuth: 90, pcfEnabled: false });
  viewshed.setEnabled(false);
  void viewshed.sampleElevationProfile({ azimuthDeg: 90 });
  void sampleAzimuthElevationProfile(
    { x: 4500000, y: 500000, z: 4480000 },
    { azimuthDeg: 90, rangeM: 1000 },
  );
  void sConic.sampleElevationProfile({ azimuthDeg: 180 });
  viewshed.destroy();

  const los = new LineOfSightAnalysis({
    origin: { x: 4500000, y: 500000, z: 4480000 },
    sector: { azimuth: 45, fovHorizontal: 60, maxRange: 2000 },
    mode: LOS_MODE.ANALYTIC,
    includeProfile: true,
    frequencyGhz: 2.4,
    kFactor: 4 / 3,
    fresnelClearanceRatio: 0.6,
  });
  const losResult = await los.analyze();
  void losResult.summary.visible;
  void losResult.summary.fresnelClear;
  void losResult.results[0]?.minFresnelClearanceM;
  void los.exportJson();
  void los.toGeoJson();
  los.setEnabled(false);
  los.destroy();

  void parseGlbTrianglesAsync;
  void registerDracoDecoder;
  const clipRect = computeLocalClipmapRectangle(
    { x: 4500000, y: 500000, z: 4480000 },
    2000,
  );
  void clipRect.west;
  void bakeTerrainFromHeightGrid;
  void manager.attachHeightGrid;
  void manager.attachAttenuationGrid;
  void manager.detachAttenuationGrid;
  manager.fieldNormalization = "log10";
  manager.fieldOpacity = 0.5;
  manager.fieldParams = [1.0, 2.0, 3.0, 4.0];
  manager.colorRamp = [
    { stop: 0.0, color: [0.1, 0.1, 0.4, 1.0] },
    { stop: 1.0, color: "#ff4400" },
  ];
  manager.colorRampInterpolation = "nearest";
  manager.pcfTaps = 12;
  manager.pcssEnabled = true;
  manager.pcssScale = 3.5;
  manager.observerHeightOffsetM = 30.0;
  manager.observerHeightReference = "terrain";
  manager.setRenderSuspended(true);
  manager.setRenderSuspended(false);
  void manager.isRenderSuspended();
  manager.setRenderStage(false);
  manager.setRenderStage(true);
  void manager.updateDirtyPages({ budget: 8, maxBudgetMs: 4 });
  void manager.attachClipmapFromSampler;
  void manager.preload3dTilesInBounds;
  void clearLocalClipmapCache;
  void manager.attachLocalTerrainProviderClipmap;
  void manager.updateTerrainProviderClipmapOrigin;

  const pool = new Tiles3dWorkerPool({ enabled: false });
  void pool.getStats().jobsCompleted;
  void pool.decodeFromUris;
  pool.destroy();

  const sampled = sampleTrajectory({
    waypoints: [
      { x: 4500100, y: 500000, z: 4480000 },
      { x: 4500400, y: 500000, z: 4480000 },
    ],
    samples: 5,
  });
  void sampled.length;

  const traj = new TrajectoryLosAnalysis({
    origin: { x: 4500000, y: 500000, z: 4480000 },
    waypoints: [
      { x: 4500100, y: 500000, z: 4480000 },
      { x: 4500400, y: 500000, z: 4480000 },
    ],
    samples: 4,
  });
  const trajRes = await traj.analyze();
  void trajRes.coveragePercent;
  void parsePntsTriangles;
  void traj.evaluateAtTime(0.5);
  traj.detachClock();
  void traj.exportCsv();
  void traj.toGeoJson();
  traj.destroy();

  const net = new OpenViewshedNetwork({ redundancyTarget: 2 });
  net.addViewshed({
    id: "v1",
    origin: { x: 4500000, y: 500000, z: 4480000 },
    azimuth: 45,
    maxRange: 1000,
  });
  const red = await net.analyzeRedundancy([
    { x: 4500200, y: 500200, z: 4480000 },
  ]);
  void red.redundantPercent;

  const gizmo = new ViewshedGizmo({
    viewshed: net.addViewshed({
      id: "v-gizmo",
      origin: { x: 4500000, y: 500000, z: 4480000 },
    }),
  });
  gizmo.setParams({ azimuth: 120, maxRange: 1500 });
  void gizmo.getState().azimuth;
  gizmo.destroy();
  net.destroy();

  return { batch, hit, shadow };
}

void verifyPublicApiTypes;
