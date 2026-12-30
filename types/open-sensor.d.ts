/**
 * TypeScript declarations for `cesiumjs-open-sensor` v2 (GPGPU-First).
 */

export type GpuBackendRequest = "auto" | "webgpu" | "webgl2" | "webgl" | "cpu";
export type GpuBackendLevel = "webgpu" | "webgl2" | "cpu";
export type AtlasProjection = "angular" | "octahedral";
export type SensorLodTier = 0 | 1 | 2;
export type RenderMode =
  "footprint" | "heatmap" | "viewshed" | "weightedMax" | "weightedSum";
export type FalloffScale = "power" | "log";
export type ShadowHeightReference = "relative_to_ground" | "absolute";

export type SensorType =
  | "arbitrary"
  | "conic"
  | "rectangular"
  | "antenna"
  | "omni"
  | "beamforming"
  | "parabolic"
  | "bidirectional"
  | "yagi"
  | "cardioid"
  | "radiation_pattern";

export type OccludedKind = 0 | 1 | 2 | 3 | 4;
export type OccludedByLabel = "ellipsoid" | "entity" | "terrain" | "3dtiles";
export type ShadowReason = 0 | 1 | 2;

export interface Cartesian3Like {
  x: number;
  y: number;
  z: number;
}

export interface CartographicLike {
  longitude: number;
  latitude: number;
  height?: number;
}

export interface RectangleLike {
  west: number;
  south: number;
  east: number;
  north: number;
}

export interface ColorLike {
  red: number;
  green: number;
  blue: number;
  alpha: number;
}

export type Matrix4Like = ArrayLike<number>;

export interface PolygonHierarchyLike {
  positions: Array<Cartesian3Like | CartographicLike | [number, number]>;
  holes?: Array<
    | PolygonHierarchyLike
    | Array<Cartesian3Like | CartographicLike | [number, number]>
  >;
}

export type ShadowPolygonInput =
  | Array<Cartesian3Like | CartographicLike | [number, number]>
  | PolygonHierarchyLike;

export interface PatternPoint {
  readonly clock: number;
  readonly elevation: number;
}

export interface SensorPattern {
  readonly contours: ReadonlyArray<ReadonlyArray<PatternPoint>>;
  readonly clockMin: number;
  readonly clockMax: number;
  readonly clockSpan: number;
  readonly elevationMin: number;
  readonly elevationMax: number;
  readonly elevationSpan: number;
  readonly wrapsClock: boolean;
  contains(clock: number, elevation: number): boolean;
  rasterizeMask(
    width: number,
    height: number,
    projection?: AtlasProjection,
  ): Uint8Array;
}

export interface SensorBounds {
  readonly zMin: number;
  readonly zMax: number;
  readonly centerZ: number;
  readonly halfHeight: number;
  readonly radius: number;
  readonly maxDistance: number;
  readonly boundingSphereRadius: number;
  readonly minimum: Readonly<Cartesian3Like>;
  readonly maximum: Readonly<Cartesian3Like>;
}

export interface CommonSensorOptions {
  id?: string;
  zMin?: number;
  zMax?: number;
  maximumRadius?: number;
  maxRadius?: number;
  modelMatrix?: Matrix4Like;
  lod?: SensorLodTier;
  tangencyEpsilon?: number;
  attenuationRadius?: number;
  weight?: number;
  falloffExponent?: number;
  falloffRefDist?: number;
  occludedTransmission?: number;
  angularFalloff?: number;
  mediaAttenuationPerMeter?: number;
  userData?: number;
  userData2?: number;
  gainLut?: GainLutDescriptor | null;
  projection?: AtlasProjection;
  show?: boolean;
  showVolume?: boolean;
  showIntersection?: boolean;
  color?: ColorLike;
  intersectionColor?: ColorLike;
  intersectionWidth?: number;
}

export interface ArbitrarySensorOptions extends CommonSensorOptions {
  pattern?: SensorPattern;
  conic?: { elevationMin: number; elevationMax?: number };
}

export interface ConicSensorOptions extends CommonSensorOptions {
  outerHalfAngle: number;
  innerHalfAngle?: number;
  minimumClockAngle?: number;
  maximumClockAngle?: number;
}

export interface RectangularSensorOptions extends CommonSensorOptions {
  xHalfAngle: number;
  yHalfAngle: number;
  samplesPerSide?: number;
}

export interface EllipticalSensorOptions extends CommonSensorOptions {
  xHalfAngle: number;
  yHalfAngle: number;
  samples?: number;
}

export interface FanBeamSensorOptions extends CommonSensorOptions {
  azimuth?: number;
  tilt?: number;
  horizontalHalfAngle?: number;
  verticalHalfAngle?: number;
  innerVerticalHalfAngle?: number;
}

export interface TorusSensorOptions extends CommonSensorOptions {
  azimuth?: number;
  tilt?: number;
  verticalHalfAngle?: number;
  elevationMin?: number;
  elevationMax?: number;
  minimumClockAngle?: number;
  maximumClockAngle?: number;
}

export interface LidarSensorOptions extends CommonSensorOptions {
  azimuth?: number;
  tilt?: number;
  lowerHalfAngle?: number;
  upperHalfAngle?: number;
  minimumClockAngle?: number;
  maximumClockAngle?: number;
}

export interface DomeSensorOptions extends CommonSensorOptions {
  outerHalfAngle?: number;
  innerHalfAngle?: number;
}

export interface ScanningPairOptions extends CommonSensorOptions {
  origin?: Cartesian3Like;
  azimuth?: number;
  tilt?: number;
  fovHorizontalHalfAngle?: number;
  fovVerticalHalfAngle?: number;
  forVerticalHalfAngle?: number;
  forId?: string;
  fovId?: string;
  forColor?: unknown;
  fovColor?: unknown;
}

export interface ScanningPairResult {
  fieldOfRegard: DetailedSensor;
  fieldOfView: DetailedSensor;
  updateScan(azimuth: number, tilt?: number): void;
  destroy(): void;
}

export interface SensorVolumeResult {
  theoreticalVolume: number;
  visibleVolume: number;
  occludedVolume: number;
  occludedRatio: number;
  texelCount: number;
  occludedTexelCount: number;
}

export interface AntennaSensorOptions extends CommonSensorOptions {
  azimuth?: number;
  tilt?: number;
  horizontalHalfAngle?: number;
  verticalHalfAngle?: number;
  sideLobeCount?: number;
  sideLobeRatio?: number;
  frontToBackRatio?: number;
}

export interface OmniSensorOptions extends CommonSensorOptions {
  azimuth?: number;
  tilt?: number;
  verticalHalfAngle?: number;
}

export interface BeamformingSensorOptions extends CommonSensorOptions {
  azimuth?: number;
  tilt?: number;
  maxHorizontalScan?: number;
  maxVerticalScanUp?: number;
  maxVerticalScanDown?: number;
  beamHorizontalHalfAngle?: number;
  beamVerticalHalfAngle?: number;
  frontToBackRatio?: number;
}

export interface ParabolicSensorOptions extends CommonSensorOptions {
  origin?: Cartesian3Like;
  target?: Cartesian3Like;
  azimuth?: number;
  tilt?: number;
  beamHalfAngle?: number;
  halfAngle?: number;
  sideLobeHalfAngle?: number;
  frontToBackRatio?: number;
}

export interface BidirectionalSensorOptions extends CommonSensorOptions {
  azimuth?: number;
  tilt?: number;
  horizontalHalfAngle?: number;
  verticalHalfAngle?: number;
  lobeSeparation?: number;
  backLobeScale?: number;
}

export interface YagiSensorOptions extends CommonSensorOptions {
  azimuth?: number;
  tilt?: number;
  horizontalHalfAngle?: number;
  verticalHalfAngle?: number;
  sideLobeCount?: number;
  sideLobeRatio?: number;
  frontToBackRatio?: number;
}

export interface CardioidSensorOptions extends CommonSensorOptions {
  azimuth?: number;
  tilt?: number;
  horizontalHalfAngle?: number;
  verticalHalfAngle?: number;
}

export interface RadiationPatternSample {
  angle: number;
  attenuationDb: number;
}

export interface RadiationPatternSensorOptions extends CommonSensorOptions {
  horizontalPattern: RadiationPatternSample[];
  verticalPattern: RadiationPatternSample[];
  cutoffDb?: number;
  azimuth?: number;
  tilt?: number;
}

export interface ViewOfOptions {
  targetId?: string | number | null;
  includeHidden?: boolean;
  includeOccludedVolume?: boolean;
  flushDirty?: boolean;
  time?: unknown;
  forceBackend?: GpuBackendLevel;
}

export interface ViewOfResult {
  sensor: DetailedSensor;
  distance: number;
  inVolume: boolean;
  occluded: boolean;
  occludedBy: OccludedByLabel | null;
  occludedKind: OccludedKind;
  hitDistance: number;
  backend?: GpuBackendLevel;
}

export interface VisibilityTargetObject {
  position: Cartesian3Like;
  id?: string | number | null;
}

export type VisibilityTarget = Cartesian3Like | VisibilityTargetObject;

export interface VisibilityBatchOptions {
  targetIds?: Array<string | number | null>;
  includeOccludedVolume?: boolean;
  includeHidden?: boolean;
  flushDirty?: boolean;
  time?: unknown;
  forceBackend?: GpuBackendLevel;
}

export interface VisibilityBatchResult {
  sensorCount: number;
  targetCount: number;
  inVolume: Uint8Array;
  occluded: Uint8Array;
  occludedKind: Uint8Array;
  distance: Float32Array;
  hitDistance: Float32Array;
  backend: GpuBackendLevel;
}

export interface ShadowZoneAnalysisOptions {
  height?: number;
  heightReference?: ShadowHeightReference;
  resolution?: number;
  gridWidth?: number;
  gridHeight?: number;
  maxCells?: number;
  minCoverage?: number;
  surfaceOffset?: number;
  extractPolygons?: boolean;
  sensors?: DetailedSensor[];
  includeHidden?: boolean;
  flushDirty?: boolean;
  elevationSampler?: (lonRad: number, latRad: number) => number | undefined;
  time?: unknown;
  forceBackend?: GpuBackendLevel;
}

export interface ShadowZoneGrid {
  width: number;
  height: number;
  cellAreaM2: number;
  insideMask: Uint8Array;
  shadowMask: Uint8Array;
  shadowReason: Uint8Array;
  coverageCount: Uint16Array;
  dominantOccludedKind: Uint8Array;
  groundHeights: Float32Array;
}

export interface ShadowZoneSummary {
  totalCells: number;
  visibleCells: number;
  shadowCells: number;
  occludedCells: number;
  outOfRangeCells: number;
  totalAreaM2: number;
  visibleAreaM2: number;
  shadowAreaM2: number;
  occludedAreaM2: number;
  outOfRangeAreaM2: number;
  coverageRatio: number;
  shadowRatio: number;
  occludedByBreakdown: {
    ellipsoid: number;
    entity: number;
    terrain: number;
    tiles3d: number;
  };
}

export interface ShadowZonePolygon {
  id: string;
  areaM2: number;
  cellCount: number;
  occludedCellCount: number;
  outOfRangeCellCount: number;
  dominantOccludedKind: OccludedKind;
  dominantOccludedBy: OccludedByLabel | "out_of_range";
  centroid: {
    longitude: number;
    latitude: number;
    height: number;
    cartesian: Cartesian3Like;
  };
  positions: Cartesian3Like[];
  cartographics: Array<{ longitude: number; latitude: number; height: number }>;
  holes: Cartesian3Like[][];
  holeCartographics: Array<
    Array<{ longitude: number; latitude: number; height: number }>
  >;
}

export interface ShadowZoneAnalysisResult {
  backend: GpuBackendLevel;
  height: number;
  heightReference: ShadowHeightReference;
  resolutionMeters: number;
  rectangle: Readonly<RectangleLike>;
  grid: ShadowZoneGrid;
  summary: ShadowZoneSummary;
  shadowZones: ShadowZonePolygon[];
}

export interface SensorManagerOptions {
  atlasSize?: number;
  initialCapacity?: number;
  keepCpuMirror?: boolean;
  ellipsoidOcclusion?: boolean;
  renderMode?: RenderMode;
  heatmapMax?: number;
  falloffScale?: FalloffScale;
  fieldNormalization?: "linear" | "log10";
  fieldOpacity?: number;
  pcfEnabled?: boolean;
  pcfRadius?: number;
  pcfTaps?: 4 | 9 | 12;
  pcssEnabled?: boolean;
  pcssScale?: number;
  observerHeightOffsetM?: number;
  observerHeightReference?: "surface" | "terrain";
  fieldParams?:
    | [number, number, number, number]
    | Float32Array
    | { x: number; y: number; z: number; w: number };
  colorRamp?: Array<{
    stop: number;
    color: ColorLike | string | [number, number, number, number?];
  }> | null;
  colorRampInterpolation?: "linear" | "nearest";
  fieldMin?: number;
  fieldMax?: number;
  fieldThreshold?: number;
  belowThresholdColor?: ColorLike | [number, number, number, number];
  maxSensorsPerTile?: number;
  customField?: CustomFieldHook | null;
  maxPagesPerFrame?: number;
  maxPageBudgetMs?: number;
  renderStage?: boolean;
  autoUpdateAtlas?: boolean;
  autoSuspendOnCameraMove?: boolean;
  show?: boolean;
  showVolumes?: boolean;
  showFootprints?: boolean;
  backend?: GpuBackendRequest;
  forceBackend?: GpuBackendRequest;
  preferWebGPU?: boolean;
  gpuManager?: GpuDeviceManager;
}

export interface SensorManagerStats {
  backend: GpuBackendLevel;
  sensorCount: number;
  dirtyPages: number;
  occluderCount: number;
  tiles3d: {
    tilesetCount: number;
    tileCount: number;
    triangleCount: number;
    obbCount: number;
  };
  hasTerrain: boolean;
}

export interface UpdateDirtyPagesOptions {
  budget?: number;
  maxBudgetMs?: number;
  time?: unknown;
  forceBackend?: GpuBackendLevel;
}

export interface BakeTerrainOptions {
  width?: number;
  height?: number;
  minValidHeight?: number;
  maxValidHeight?: number;
}

export interface GpuDeviceManagerOptions {
  webgl2Context?: WebGL2RenderingContext | null;
  backend?: GpuBackendRequest;
  forceBackend?: GpuBackendRequest;
  preferWebGPU?: boolean;
  requireHardware?: boolean;
}

export interface HeightGridInput {
  heights: Float32Array | ArrayLike<number>;
  width: number;
  height: number;
  west: number;
  south: number;
  east: number;
  north: number;
  minHeight?: number;
  maxHeight?: number;
}

export interface TilesetAttachOptions {
  id?: string;
  enabled?: boolean;
  resolveTileBytes?: (
    uri: string,
  ) =>
    Promise<ArrayBuffer | Uint8Array | null> | ArrayBuffer | Uint8Array | null;
  excludeFeatureIds?: Set<number> | number[];
  featureFilter?: (
    featureId: number,
    metadata: Record<string, unknown>,
  ) => boolean;
}

export interface CzmlTilesetSpec {
  id?: string;
  url?: string;
  assetId?: number;
  enabled?: boolean;
}

export interface DetailedSensorGraphicsOptions {
  id?: unknown;
  type?: unknown;
  contours?: PatternPoint[][];
  excludedEntityIds?: string[];
  excludedOccluderIds?: string[];
  zMin?: unknown;
  zMax?: unknown;
  maximumRadius?: unknown;
  maxRadius?: unknown;
  outerHalfAngle?: unknown;
  innerHalfAngle?: unknown;
  xHalfAngle?: unknown;
  yHalfAngle?: unknown;
  horizontalHalfAngle?: unknown;
  verticalHalfAngle?: unknown;
  sideLobeCount?: unknown;
  sideLobeRatio?: unknown;
  frontToBackRatio?: unknown;
  azimuth?: unknown;
  tilt?: unknown;
  projection?: unknown;
  maxHorizontalScan?: unknown;
  maxVerticalScanUp?: unknown;
  maxVerticalScanDown?: unknown;
  beamHorizontalHalfAngle?: unknown;
  beamVerticalHalfAngle?: unknown;
  beamHalfAngle?: unknown;
  sideLobeHalfAngle?: unknown;
  lobeSeparation?: unknown;
  backLobeScale?: unknown;
  horizontalPattern?: RadiationPatternSample[];
  verticalPattern?: RadiationPatternSample[];
  cutoffDb?: unknown;
  lod?: unknown;
  tangencyEpsilon?: unknown;
  attenuationRadius?: unknown;
  show?: unknown;
  showVolume?: unknown;
  showIntersection?: unknown;
  color?: unknown;
  intersectionColor?: unknown;
  intersectionWidth?: unknown;
  managerId?: unknown;
}

export interface DetailedSensorVisualizerOptions {
  manager?: SensorManager;
  getManagerOptions?: (managerId: string) => SensorManagerOptions | undefined;
  onDestroy?: () => void;
  atlasSize?: number;
  backend?: GpuBackendRequest;
  forceBackend?: GpuBackendRequest;
  strictGlobalIds?: boolean;
}

export declare const SENSOR_TYPE: Readonly<{
  ARBITRARY: "arbitrary";
  CONIC: "conic";
  RECTANGULAR: "rectangular";
  ELLIPTICAL: "elliptical";
  FAN_BEAM: "fan_beam";
  TORUS: "torus";
  LIDAR: "lidar";
  DOME: "dome";
  ANTENNA: "antenna";
  OMNI: "omni";
  BEAMFORMING: "beamforming";
  PARABOLIC: "parabolic";
  BIDIRECTIONAL: "bidirectional";
  YAGI: "yagi";
  CARDIOID: "cardioid";
  RADIATION_PATTERN: "radiation_pattern";
}>;

export declare const ATLAS_PROJECTION: Readonly<{
  ANGULAR: "angular";
  OCTAHEDRAL: "octahedral";
}>;

export declare const OCCLUDED_KIND: Readonly<{
  NONE: 0;
  ELLIPSOID: 1;
  ENTITY: 2;
  TERRAIN: 3;
  TILES3D: 4;
}>;

export declare const GPU_BACKEND_LEVEL: Readonly<{
  WEBGPU: "webgpu";
  WEBGL2: "webgl2";
  CPU: "cpu";
}>;

export declare const RENDER_MODE: Readonly<{
  FOOTPRINT: "footprint";
  HEATMAP: "heatmap";
  VIEWSHED: "viewshed";
  WEIGHTED_MAX: "weightedMax";
  WEIGHTED_SUM: "weightedSum";
}>;

export declare const FALLOFF_SCALE: Readonly<{
  POWER: "power";
  LOG: "log";
}>;

export interface GainLutDescriptor {
  horizontal?: ArrayLike<number>;
  vertical?: ArrayLike<number>;
  mode?: "linear" | "db";
}

export interface NormalizedGainLut {
  horizontal: Float32Array;
  vertical: Float32Array;
  mode: "linear" | "db";
}

export interface OpenSensorFieldSample {
  dist: number;
  maxDist: number;
  localDir: [number, number, number];
  localUv: [number, number];
  azimuthRad: number;
  elevationRad: number;
  visible: boolean;
  occludedKind: OccludedKind;
  occluderDist: number;
  weight: number;
  falloffExponent: number;
  falloffRefDist: number;
  occludedTransmission: number;
  angularFalloff: number;
  mediaAttenuationPerMeter: number;
  userData: number;
  userData2: number;
  fieldParams: [number, number, number, number];
  falloffScale: 0 | 1;
  shadowDepthM: number;
  grazingAngleRad: number;
  shadowClearanceM: number;
  mediaPathLength: number;
}

export interface CustomFieldHook {
  glsl: string;
  wgsl: string;
  cpu?: (sample: OpenSensorFieldSample) => number;
}

export interface ScalarFieldGridOptions {
  bounds: RectangleLike;
  units?: "degrees" | "radians";
  width?: number;
  height?: number;
  heightAboveGroundM?: number;
  mode?: "weightedMax" | "weightedSum" | "coverageCount";
  falloffScale?: FalloffScale;
  customField?: CustomFieldHook | null;
  excludeSensorIds?: Array<string | number> | Set<string | number> | null;
  polygon?:
    Array<[number, number]> | { positions: Array<[number, number]> } | null;
  forceBackend?: GpuBackendLevel;
  flushDirty?: boolean;
  time?: unknown;
  outValues?: Float32Array;
}

export interface ScalarFieldGridResult {
  values: Float32Array;
  width: number;
  height: number;
  bounds: RectangleLike;
  mode: string;
  coveredCount: number;
  occludedCount: number;
  outOfRangeCount: number;
  backend: GpuBackendLevel;
  durationMs: number;
}

export declare const OPEN_SENSOR_FIELD_CONTRACT_VERSION: number;
export declare const OPEN_SENSOR_FIELD_SAMPLE_GLSL: string;
export declare const OPEN_SENSOR_FIELD_SAMPLE_WGSL: string;
export declare function validateCustomFieldHook(
  customField?: CustomFieldHook | null,
): CustomFieldHook | null;

export declare const OCCLUDED_BY_LABEL: Readonly<
  Record<OccludedKind, OccludedByLabel | null>
>;

export declare const SHADOW_REASON: Readonly<{
  VISIBLE: 0;
  OUT_OF_RANGE: 1;
  OCCLUDED: 2;
}>;

export declare const SHADOW_HEIGHT_REFERENCE: Readonly<{
  RELATIVE_TO_GROUND: "relative_to_ground";
  ABSOLUTE: "absolute";
}>;

export declare function configureCesium(cesiumModule: unknown): void;
export declare function getCesium(): Record<string, unknown>;
export declare function resetCesium(): void;
export declare function createSensorPattern(
  contours: PatternPoint[][],
): SensorPattern;

export declare class DetailedSensor {
  id?: string;
  type: SensorType;
  projection: AtlasProjection;
  pattern: SensorPattern;
  bounds: SensorBounds;
  zMin: number;
  zMax: number;
  maximumRadius?: number;
  modelMatrix: Matrix4Like;
  inverseModelMatrix: Matrix4Like;
  origin: Cartesian3Like;
  axis: Cartesian3Like;
  lod: SensorLodTier;
  tangencyEpsilon: number;
  attenuationRadius: number;
  weight: number;
  falloffExponent: number;
  falloffRefDist: number;
  occludedTransmission: number;
  angularFalloff: number;
  mediaAttenuationPerMeter: number;
  userData: number;
  userData2: number;
  gainLut: NormalizedGainLut | null;
  show: boolean;
  showVolume: boolean;
  showIntersection: boolean;
  color: ColorLike;
  intersectionColor: ColorLike;
  intersectionWidth: number;
  readonly version: number;
  readonly dirty: boolean;

  constructor(options: ArbitrarySensorOptions);

  setModelMatrix(modelMatrix: Matrix4Like): void;
  markDirty(): void;
  clearDirty(): void;
  viewOf(
    target: Cartesian3Like,
    options?: ViewOfOptions,
  ): Promise<ViewOfResult | null>;
  computeVolume(options?: {
    resolution?: number;
    flushDirty?: boolean;
    time?: unknown;
    forceBackend?: GpuBackendRequest;
  }): Promise<SensorVolumeResult | null>;
  sampleElevationProfile(
    options?: AzimuthProfileOptions,
  ): Promise<AzimuthProfileResult | null>;
  destroy(): void;
  isDestroyed(): boolean;

  static conic(options: ConicSensorOptions): DetailedSensor;
  static rectangular(options: RectangularSensorOptions): DetailedSensor;
  static elliptical(options: EllipticalSensorOptions): DetailedSensor;
  static fanBeam(options?: FanBeamSensorOptions): DetailedSensor;
  static sar(options?: FanBeamSensorOptions): DetailedSensor;
  static torus(options: TorusSensorOptions): DetailedSensor;
  static lidar(options: LidarSensorOptions): DetailedSensor;
  static dome(options: DomeSensorOptions): DetailedSensor;
  static scanningPair(options: ScanningPairOptions): ScanningPairResult;
  static antenna(options?: AntennaSensorOptions): DetailedSensor;
  static omni(options?: OmniSensorOptions): DetailedSensor;
  static beamforming(options?: BeamformingSensorOptions): DetailedSensor;
  static parabolic(options?: ParabolicSensorOptions): DetailedSensor;
  static bidirectional(options?: BidirectionalSensorOptions): DetailedSensor;
  static yagi(options?: YagiSensorOptions): DetailedSensor;
  static cardioid(options?: CardioidSensorOptions): DetailedSensor;
  static fromRadiationPattern(
    options: RadiationPatternSensorOptions,
  ): DetailedSensor;
}

export declare class GpuDeviceManager {
  constructor(options?: GpuDeviceManagerOptions);
  init(): Promise<GpuBackendLevel>;
  isInitialized(): boolean;
  getLevel(): GpuBackendLevel;
  getWebGpuDevice(): unknown;
  getWebGl2Context(): WebGL2RenderingContext | null;
  destroy(): void;
  isDestroyed(): boolean;
}

export declare class OccluderRegistry {
  readonly count: number;
  readonly version: number;
  readonly changed: unknown;
  allocateTag(): number;
  registerExternalAlias(id: string | number, tag: number): void;
  unregisterExternalAlias(id: string | number): boolean;
  getEntityTag(entityOrId: unknown): number;
  add(entity: unknown): boolean;
  remove(entity: unknown): boolean;
  addCollection(collection: unknown): boolean;
  removeCollection(collection: unknown): boolean;
  destroy(): void;
  isDestroyed(): boolean;
}

export declare class TerrainGpuField {
  readonly rectangle: Readonly<RectangleLike>;
  readonly width: number;
  readonly height: number;
  readonly sampledCount: number;
  readonly minHeight: number;
  readonly maxHeight: number;
  readonly version: number;
  constructor(options: {
    rectangle: RectangleLike;
    width: number;
    height: number;
    heights: ArrayLike<number>;
  });
  sampleHeightUv(u: number, v: number): number;
  destroy(): void;
  isDestroyed(): boolean;
}

export declare function bakeTerrainFromGlobe(
  globe: unknown,
  rectangle: RectangleLike,
  options?: BakeTerrainOptions,
): TerrainGpuField;

export declare function isTileset(obj: unknown): boolean;
export declare function isPrimitiveCollection(obj: unknown): boolean;

export declare class Tiles3DOcclusionGpu {
  constructor(options?: { registry?: OccluderRegistry });
  hasTileset(tileset: unknown): boolean;
  getTilesetById(id: string | number): unknown;
  getTilesets(): unknown[];
  attachTileset(tileset: unknown, options?: TilesetAttachOptions): () => void;
  preloadBoundsFromUris(
    uris: string[],
    options?: TilesetAttachOptions & {
      upAxis?: "X" | "Y" | "Z" | number;
    },
  ): Promise<{ tileCount: number; triangleCount: number; uris: string[] }>;
  detachTileset(tileset: unknown): boolean;
  setTilesetEnabled(tileset: unknown, enabled: boolean): void;
  syncTilesetVisibility(tileset: unknown): void;
  syncAllVisibility(): void;
  attachCollection(
    collection: unknown,
    options?: TilesetAttachOptions,
  ): boolean;
  detachCollection(collection: unknown): boolean;
  getStats(): {
    tilesetCount: number;
    tileCount: number;
    triangleCount: number;
    pendingLoads: number;
  };
  destroy(): void;
  isDestroyed(): boolean;
}

export declare class GpuVisibilityQuery {
  constructor(options?: Record<string, unknown>);
  queryBatch(
    sensors: DetailedSensor[],
    targets: VisibilityTarget[],
    options?: VisibilityBatchOptions & Record<string, unknown>,
  ): Promise<VisibilityBatchResult>;
  destroy(): void;
  isDestroyed(): boolean;
}

export declare class SensorManager {
  readonly scene: unknown;
  readonly atlas: unknown;
  readonly metadata: unknown;
  readonly occluders: OccluderRegistry;
  readonly tiles3d: Tiles3DOcclusionGpu;
  readonly terrainField: TerrainGpuField | null;
  readonly count: number;
  ellipsoidOcclusion: boolean;
  show: boolean;
  showVolumes: boolean;
  showFootprints: boolean;
  renderMode: RenderMode;
  heatmapMax: number;
  falloffScale: FalloffScale;
  fieldNormalization: "linear" | "log10";
  fieldOpacity: number;
  fieldParams: [number, number, number, number];
  colorRamp: Array<{
    stop: number;
    color: ColorLike | string | [number, number, number, number?];
  }> | null;
  colorRampInterpolation: "linear" | "nearest";
  fieldMin: number;
  fieldMax: number;
  fieldThreshold: number;
  belowThresholdColor: unknown;
  renderStage: boolean;
  renderSuspended: boolean;

  constructor(scene?: unknown, options?: SensorManagerOptions);

  setRenderSuspended(suspended: boolean): void;
  isRenderSuspended(): boolean;
  setRenderStage(enabled: boolean): void;

  isDestroyed(): boolean;
  initializeGpu(): Promise<GpuBackendLevel>;
  getBackend(): GpuBackendLevel;
  setBackend(backend?: GpuBackendRequest): Promise<GpuBackendLevel>;
  getSensors(): DetailedSensor[];
  has(sensor: DetailedSensor): boolean;
  add(sensor: DetailedSensor): DetailedSensor;
  remove(sensor: DetailedSensor): boolean;
  addOccluder(
    entityOrTileset: unknown,
    options?: TilesetAttachOptions,
  ): boolean;
  removeOccluder(entityOrTileset: unknown): boolean;
  addOccluderCollection(
    collection: unknown,
    options?: TilesetAttachOptions,
  ): boolean;
  removeOccluderCollection(collection: unknown): boolean;
  setTerrainField(terrainField: TerrainGpuField | null): void;
  attachLocalTerrainClipmap(
    globe: unknown,
    originWorld: Cartesian3Like,
    maxRangeM: number,
    options?: BakeTerrainOptions,
  ): () => void;
  attachLocalTerrainProviderClipmap(
    terrainProvider: unknown,
    originWorld: Cartesian3Like,
    maxRangeM: number,
    options?: BakeTerrainOptions & {
      level?: number;
      useCache?: boolean;
      moveThresholdRatio?: number;
    },
  ): Promise<TerrainGpuField | null>;
  updateTerrainProviderClipmapOrigin(
    newOriginWorld: Cartesian3Like,
  ): Promise<boolean>;
  attachGlobe(
    globe: unknown,
    rectangle: RectangleLike,
    options?: BakeTerrainOptions,
  ): () => void;
  detachGlobe(): void;
  attachHeightGrid(
    grid: HeightGridInput,
    options?: { units?: "degrees" | "radians" },
  ): () => void;
  attachAttenuationGrid(
    grid: HeightGridInput,
    options?: { units?: "degrees" | "radians"; steps?: number },
  ): () => void;
  detachAttenuationGrid(): void;
  attachClipmapFromSampler(options: {
    sampleSensorClipmapGrid: (opts: unknown) => Promise<HeightGridInput>;
    provider: unknown;
    originWorld: Cartesian3Like;
    rangeMeters?: number;
    resolution?: number;
    level?: number;
    geoidOffsetMeters?: number | ((lonDeg: number, latDeg: number) => number);
  }): Promise<() => void>;
  preload3dTilesInBounds(options: {
    source: unknown;
    originWorld: Cartesian3Like;
    rangeMeters?: number;
    query3dTilesInBounds: (
      source: unknown,
      bounds: { west: number; south: number; east: number; north: number },
      opts?: { maxTiles?: number; prefix?: string },
    ) => Promise<string[]>;
    createTiles3dByteResolver?: (
      source: unknown,
      alias?: string,
    ) => (uri: string) => Promise<ArrayBuffer | Uint8Array | null>;
    resolveTileBytes?: (
      uri: string,
    ) => Promise<ArrayBuffer | Uint8Array | null>;
    id?: string | number;
    upAxis?: "X" | "Y" | "Z" | number;
    maxTiles?: number;
    prefix?: string;
    excludeFeatureIds?: Set<number> | number[];
    featureFilter?: (
      featureId: number,
      metadata: Record<string, unknown>,
    ) => boolean;
  }): Promise<{ tileCount: number; triangleCount: number; uris: string[] }>;
  attachTileset(tileset: unknown, options?: TilesetAttachOptions): () => void;
  detachTileset(tileset: unknown): boolean;
  setTilesetEnabled(tileset: unknown, enabled: boolean): void;
  invalidateAll(): void;
  invalidateRegion(boundingSphere: {
    center: Cartesian3Like;
    radius?: number;
  }): void;
  updateDirtyPages(options?: UpdateDirtyPagesOptions): Promise<number>;
  evaluateScalarFieldGrid(
    options: ScalarFieldGridOptions,
  ): Promise<ScalarFieldGridResult>;
  queryVisibilityBatch(
    targets: VisibilityTarget[],
    options?: VisibilityBatchOptions,
  ): Promise<VisibilityBatchResult>;
  querySensorPoint(
    sensor: DetailedSensor,
    target: Cartesian3Like,
    options?: ViewOfOptions,
  ): Promise<ViewOfResult | null>;
  analyzeShadowZones(
    polygon: ShadowPolygonInput,
    options?: ShadowZoneAnalysisOptions,
  ): Promise<ShadowZoneAnalysisResult>;
  computeSensorVolume(
    sensor: DetailedSensor,
    options?: {
      flushDirty?: boolean;
      time?: unknown;
      forceBackend?: GpuBackendRequest;
    },
  ): Promise<SensorVolumeResult | null>;
  setRenderMode(mode: RenderMode): void;
  pcfEnabled: boolean;
  pcfRadius: number;
  pcfTaps: 4 | 9 | 12;
  pcssEnabled: boolean;
  pcssScale: number;
  observerHeightOffsetM: number;
  observerHeightReference: "surface" | "terrain";
  setViewshedColors(options?: {
    visibleColor?: ViewshedColorInput;
    occludedColor?: ViewshedColorInput;
    outOfRangeColor?: ViewshedColorInput;
  }): void;
  updateDynamicLod(options?: {
    highResDistance?: number;
    midResDistance?: number;
  }): number;
  getStats(): SensorManagerStats;
  destroy(): void;
}

export declare class DetailedSensorGraphics {
  readonly definitionChanged: unknown;
  [key: string]: unknown;
  constructor(options?: DetailedSensorGraphicsOptions);
  clone(result?: DetailedSensorGraphics): DetailedSensorGraphics;
  merge(source: DetailedSensorGraphicsOptions | DetailedSensorGraphics): void;
}

export declare class DetailedSensorVisualizer {
  constructor(
    scene: unknown,
    entityCollection: unknown,
    options?: DetailedSensorVisualizerOptions,
  );
  getManager(managerId?: string): SensorManager | undefined;
  update(time: unknown): boolean;
  isDestroyed(): boolean;
  destroy(): void;
}

export declare function initialize(
  viewer?: unknown,
  options?: DetailedSensorVisualizerOptions,
): DetailedSensorVisualizer | null;

export declare function processDetailedSensor(
  entity: unknown,
  packet: unknown,
  entityCollection: unknown,
  sourceUri?: string,
): void;

export declare function processSensorManager(
  entity: unknown,
  packet: unknown,
  entityCollection: unknown,
  sourceUri?: string,
): void;

export declare function resetCzml(): void;

export interface ParsedCesiumVersion {
  major: number;
  minor: number;
  patch: number;
  raw: string;
}

export interface CesiumAdapterInfo {
  version: ParsedCesiumVersion | null;
  supported: boolean;
  range: {
    min: string;
    maxExclusive: string;
  };
}

export declare const SUPPORTED_CESIUM_RANGE: {
  readonly min: string;
  readonly maxExclusive: string;
};

export declare function parseCesiumVersion(
  versionStr?: string | null,
): ParsedCesiumVersion | null;

export declare function getCesiumVersion(
  cesium?: unknown,
): ParsedCesiumVersion | null;

export declare function isSupportedCesiumVersion(
  version: string | ParsedCesiumVersion | null,
): boolean;

export declare function getCesiumAdapterInfo(
  cesium?: unknown,
): CesiumAdapterInfo;

export type ViewshedColorInput =
  | { red?: number; green?: number; blue?: number; alpha?: number }
  | [number, number, number, number?];

export interface OpenViewshedOptions {
  scene?: unknown;
  manager?: SensorManager;
  origin: Cartesian3Like;
  azimuth?: number;
  elevation?: number;
  roll?: number;
  fovHorizontal?: number;
  fovVertical?: number;
  minRange?: number;
  maxRange?: number;
  visibleColor?: ViewshedColorInput;
  occludedColor?: ViewshedColorInput;
  outOfRangeColor?: ViewshedColorInput;
  opacity?: number;
  pcfEnabled?: boolean;
  pcfRadius?: number;
  pcfTaps?: 4 | 9 | 12;
  pcssEnabled?: boolean;
  pcssScale?: number;
  observerHeightOffsetM?: number;
  observerHeightReference?: "surface" | "terrain";
  enabled?: boolean;
  lod?: 0 | 1 | 2;
  backend?: GpuBackendRequest;
}

export declare function buildViewshedModelMatrix(
  origin: Cartesian3Like,
  azimuthDeg?: number,
  elevationDeg?: number,
  rollDeg?: number,
  result?: unknown,
): unknown;

export interface AzimuthProfileOptions {
  azimuthDeg?: number;
  elevationDeg?: number;
  rangeM?: number;
  samples?: number;
  frequencyGhz?: number | null;
  kFactor?: number;
  fresnelClearanceRatio?: number;
  manager?: SensorManager | null;
  scene?: unknown;
  terrainField?: TerrainGpuField | null;
  registry?: OccluderRegistry | null;
  ellipsoidOcclusion?: boolean;
  mode?: LosMode;
}

export type AzimuthProfileResult = LosTargetResult & {
  origin: Cartesian3Like;
  azimuthDeg: number;
  elevationDeg: number;
  rangeM: number;
};

export declare function sampleAzimuthElevationProfile(
  origin: Cartesian3Like,
  options?: AzimuthProfileOptions,
): Promise<AzimuthProfileResult | null>;

export declare class OpenViewshed {
  constructor(options: OpenViewshedOptions);
  isEnabled(): boolean;
  isDestroyed(): boolean;
  getSensor(): DetailedSensor | null;
  getManager(): SensorManager | null;
  setEnabled(enabled: boolean): void;
  update(params?: Partial<OpenViewshedOptions>): void;
  sampleElevationProfile(
    options?: AzimuthProfileOptions,
  ): Promise<AzimuthProfileResult | null>;
  destroy(): void;
}

export type LosMode = "hybrid" | "scene" | "analytic";

export declare const LOS_MODE: {
  readonly HYBRID: "hybrid";
  readonly SCENE: "scene";
  readonly ANALYTIC: "analytic";
};

export interface LosSectorOptions {
  azimuth?: number;
  elevation?: number;
  fovHorizontal?: number;
  minRange?: number;
  maxRange?: number;
  azimuthSteps?: number;
  rangeSteps?: number;
}

export interface LosProfileSample {
  distanceM: number;
  terrainHeightM: number | null;
  buildingHeightM: number | null;
  surfaceHeightM: number | null;
  rayHeightM: number;
  refractedRayHeightM: number;
  clearanceM: number | null;
  fresnelRadiusM: number | null;
  fresnelRequiredM: number | null;
  fresnelClearanceM: number | null;
}

export interface LosTargetResult {
  index: number;
  target: Cartesian3Like;
  visible: boolean;
  obstructionPoint: Cartesian3Like | null;
  distanceM: number;
  targetDistanceM: number;
  clearanceM: number;
  occludedBy: string;
  fresnelClear: boolean | null;
  minFresnelClearanceM: number | null;
  profile?: LosProfileSample[];
}

export interface LosAnalysisResult {
  origin: Cartesian3Like;
  mode: LosMode;
  elapsedMs: number;
  summary: {
    total: number;
    visible: number;
    occluded: number;
    kFactor: number;
    frequencyGhz?: number;
    fresnelClear?: number;
    fresnelObstructed?: number;
  };
  results: LosTargetResult[];
}

export interface LineOfSightAnalysisOptions {
  scene?: unknown;
  manager?: SensorManager;
  origin: Cartesian3Like;
  targets?: Cartesian3Like[];
  sector?: LosSectorOptions | null;
  terrainField?: TerrainGpuField | null;
  registry?: OccluderRegistry | null;
  ellipsoidOcclusion?: boolean;
  mode?: LosMode;
  useGpuBatch?: boolean;
  frequencyGhz?: number | null;
  kFactor?: number;
  fresnelClearanceRatio?: number;
  includeProfile?: boolean;
  profileSamples?: number;
  toleranceM?: number;
  visibleColor?: unknown;
  occludedColor?: unknown;
  markerColor?: unknown;
  lineWidth?: number;
  markerSize?: number;
  enabled?: boolean;
  objectsToExclude?: unknown[];
}

export declare function generateSectorTargets(
  origin: Cartesian3Like,
  sector?: LosSectorOptions,
): Cartesian3Like[];

export declare class LineOfSightAnalysis {
  constructor(options: LineOfSightAnalysisOptions);
  analyze(
    overrideOptions?: Partial<LineOfSightAnalysisOptions>,
  ): Promise<LosAnalysisResult>;
  update(params?: Partial<LineOfSightAnalysisOptions>): LineOfSightAnalysis;
  setEnabled(enabled: boolean): void;
  isEnabled(): boolean;
  isDestroyed(): boolean;
  exportJson(): LosAnalysisResult | null;
  toGeoJson(): { type: "FeatureCollection"; features: unknown[] };
  destroy(): void;
}

export interface ParsedGlbResult {
  triangles: Float64Array;
  triangleCount: number;
  minimum: number[];
  maximum: number[];
}

export declare function parseGlbTriangles(
  glbData: ArrayBuffer | Uint8Array,
  worldMatrix?: ArrayLike<number> | null,
  options?: {
    excludeFeatureIds?: Set<number> | number[];
    featureFilter?: (
      featureId: number,
      metadata: Record<string, unknown>,
    ) => boolean;
  },
): ParsedGlbResult;

export declare function parseGlbTrianglesAsync(
  glbData: ArrayBuffer | Uint8Array,
  worldMatrix?: ArrayLike<number> | null,
  options?: {
    excludeFeatureIds?: Set<number> | number[];
    featureFilter?: (
      featureId: number,
      metadata: Record<string, unknown>,
    ) => boolean;
  },
): Promise<ParsedGlbResult>;

export declare function parsePntsTriangles(
  bytes: Uint8Array,
  options?: {
    voxelSizeM?: number;
    maxVoxels?: number;
    tileTransform?: ArrayLike<number> | null;
  },
): ParsedGlbResult & { voxelCount: number };

export declare function parseB3dmTrianglesAsync(
  data: ArrayBuffer | Uint8Array,
  options?: {
    upAxis?: "X" | "Y" | "Z" | number;
    tileTransform?: ArrayLike<number> | null;
  },
): Promise<
  ParsedGlbResult & { rtcCenter: number[] | null; batchLength: number }
>;

export declare function registerDracoDecoder(
  decoderFn:
    ((bytes: Uint8Array, dracoExt: unknown, prim: unknown) => unknown) | null,
): void;

export declare function ensureDracoModule(): Promise<unknown>;

export declare class Tiles3dWorkerPool {
  constructor(options?: { maxWorkers?: number; enabled?: boolean });
  decode(
    data: ArrayBuffer | Uint8Array,
    options?: {
      upAxis?: "X" | "Y" | "Z" | number;
      tileTransform?: ArrayLike<number> | null;
      excludeFeatureIds?: Set<number> | number[];
      featureFilter?: (
        featureId: number,
        metadata: Record<string, unknown>,
      ) => boolean;
    },
  ): Promise<ParsedGlbResult>;
  decodeFromUris(
    uris: string[],
    options?: {
      resolveTileBytes?: (
        uri: string,
      ) =>
        | Promise<ArrayBuffer | Uint8Array | null>
        | ArrayBuffer
        | Uint8Array
        | null;
      upAxis?: "X" | "Y" | "Z" | number;
      tileTransform?: ArrayLike<number> | null;
      excludeFeatureIds?: Set<number> | number[];
      featureFilter?: (
        featureId: number,
        metadata: Record<string, unknown>,
      ) => boolean;
    },
  ): Promise<Array<ParsedGlbResult | null>>;
  getStats(): {
    workerCount: number;
    jobsCompleted: number;
    pendingJobs: number;
    workerFallbacks: number;
    usingWorkers: boolean;
  };
  destroy(): void;
}

export declare function computeLocalClipmapRectangle(
  originWorld: Cartesian3Like,
  maxRangeM: number,
): RectangleLike;

export declare function bakeLocalClipmapFromGlobe(
  globe: unknown,
  originWorld: Cartesian3Like,
  maxRangeM: number,
  options?: BakeTerrainOptions,
): TerrainGpuField;

export declare function bakeLocalClipmapFromTerrainProvider(
  terrainProvider: unknown,
  originWorld: Cartesian3Like,
  maxRangeM: number,
  options?: BakeTerrainOptions & {
    level?: number;
    useCache?: boolean;
  },
): Promise<TerrainGpuField>;

export declare function bakeTerrainFromHeightGrid(
  grid: HeightGridInput,
  options?: { units?: "degrees" | "radians" },
): TerrainGpuField;

export declare function clearLocalClipmapCache(): void;

export interface TrajectoryWaypointInput {
  position?: Cartesian3Like;
  time?: string;
  x?: number;
  y?: number;
  z?: number;
}

export interface TrajectorySampleResult {
  index: number;
  time: string | null;
  position: Cartesian3Like;
  visible: boolean;
  distanceM: number;
  targetDistanceM: number;
  clearanceM: number;
  occludedBy: string;
  obstructionPoint: Cartesian3Like | null;
}

export interface TrajectoryOutageSegment {
  startIndex: number;
  endIndex: number;
  startTime: string | null;
  endTime: string | null;
  lengthM: number;
  dominantOccluder: string;
}

export interface TrajectoryLosResult {
  totalSamples: number;
  visibleSamples: number;
  occludedSamples: number;
  coverageRatio: number;
  coveragePercent: number;
  outageSegments: TrajectoryOutageSegment[];
  samples: TrajectorySampleResult[];
  elapsedMs: number;
}

export interface TrajectoryLosAnalysisOptions {
  origin: Cartesian3Like;
  scene?: unknown;
  manager?: SensorManager | null;
  terrainField?: TerrainGpuField | null;
  registry?: OccluderRegistry | null;
  waypoints?: TrajectoryWaypointInput[];
  positionProperty?: unknown;
  startTime?: unknown;
  stopTime?: unknown;
  samples?: number;
  mode?: LosMode;
  useGpuBatch?: boolean;
  renderPath?: boolean;
  ellipsoidOcclusion?: boolean;
}

export declare function sampleTrajectory(
  options?: Partial<TrajectoryLosAnalysisOptions>,
): Array<{ position: Cartesian3Like; time: string | null }>;

export declare class TrajectoryLosAnalysis {
  constructor(options: TrajectoryLosAnalysisOptions);
  analyze(): Promise<TrajectoryLosResult>;
  evaluateAtTime(
    julianDateOrProgress: unknown,
  ): Promise<Omit<TrajectorySampleResult, "index"> | null>;
  attachClock(
    clock: unknown,
    onUpdate?: (result: Omit<TrajectorySampleResult, "index">) => void,
  ): () => void;
  detachClock(): void;
  exportCsv(): string;
  toGeoJson(): { type: "FeatureCollection"; features: unknown[] };
  destroy(): void;
}

export interface OpenViewshedNetworkOptions {
  scene?: unknown;
  manager?: SensorManager | null;
  redundancyTarget?: number;
  renderMode?: RenderMode;
  pcfEnabled?: boolean;
  backend?: GpuBackendRequest;
  ellipsoidOcclusion?: boolean;
}

export interface NetworkRedundancyResult {
  totalSamples: number;
  deadSamples: number;
  singleCoverageSamples: number;
  redundantSamples: number;
  deadPercent: number;
  singlePercent: number;
  redundantPercent: number;
  maxCoverage: number;
}

export declare class OpenViewshedNetwork {
  constructor(options?: OpenViewshedNetworkOptions);
  readonly count: number;
  getManager(): SensorManager;
  addViewshed(params: OpenViewshedOptions & { id?: string }): OpenViewshed;
  removeViewshed(id: string): boolean;
  setRenderMode(mode: "heatmap" | "viewshed"): void;
  analyzeRedundancy(
    samplePoints: Cartesian3Like[],
  ): Promise<NetworkRedundancyResult>;
  destroy(): void;
}

export interface ViewshedGizmoOptions {
  scene?: unknown;
  viewshed: OpenViewshed;
  altitudeOffsetM?: number;
  enabled?: boolean;
  onChange?: (state: ViewshedGizmoState) => void;
}

export interface ViewshedGizmoState {
  origin: Cartesian3Like;
  azimuth: number;
  elevation: number;
  fovHorizontal: number;
  fovVertical: number;
  minRange: number;
  maxRange: number;
}

export declare class ViewshedGizmo {
  constructor(options: ViewshedGizmoOptions);
  getState(): ViewshedGizmoState;
  setParams(params?: Partial<OpenViewshedOptions>): void;
  syncFromViewshed(): void;
  onChange(listener: (state: ViewshedGizmoState) => void): () => void;
  setEnabled(enabled: boolean): void;
  isEnabled(): boolean;
  isDestroyed(): boolean;
  destroy(): void;
}
