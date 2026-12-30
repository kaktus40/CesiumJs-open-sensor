/**
 * Orchestrateur principal GPGPU-First (`SensorManager`) coordonnant :
 * - le Méga-Atlas 2D `SensorVisibilityAtlas` et `SensorMetadataTexture` ;
 * - l'occlusion ellipsoïde `DF64` + LBVH entités/glTF (`EntityOcclusionRunner`) ;
 * - l'occlusion terrain Max-Pyramid Hi-Z (`TerrainGpuField`, `TerrainOcclusionRunner`) ;
 * - l'occlusion 3D Tiles réels (`Tiles3DOcclusionGpu`) ;
 * - le rendu 3D anti-overdraw (`SensorDeferredStage` + `InstancedSensorVolume`)
 *   silencieusement désactivé hors `SceneMode.SCENE3D` ;
 * - les requêtes batch GPGPU (`queryVisibilityBatch`) et unitaires (`viewOf`).
 *
 * @module core/SensorManager
 */

import { getCesium } from "../cesium.js";
import { getNativeTextureHandle, getWebGl2Context } from "../cesiumAdapter.js";
import { AsyncReadbackQueue } from "../gpu/AsyncReadback.js";
import { EntityOcclusionRunner } from "../gpu/EntityOcclusionRunner.js";
import { GainLutTexture } from "../gpu/GainLutTexture.js";
import {
  GPU_BACKEND_LEVEL,
  GpuDeviceManager,
} from "../gpu/GpuDeviceManager.js";
import { buildLbvh } from "../gpu/LbvhBuilder.js";
import { SensorMetadataTexture } from "../gpu/SensorMetadataTexture.js";
import { SensorVisibilityAtlas } from "../gpu/SensorVisibilityAtlas.js";
import {
  bakeLocalClipmapFromTerrainProvider,
  bakeTerrainFromGlobe,
  bakeTerrainFromHeightGrid,
  computeLocalClipmapRectangle,
} from "../gpu/TerrainGpuField.js";
import { TerrainOcclusionRunner } from "../gpu/TerrainOcclusionRunner.js";
import {
  Tiles3DOcclusionGpu,
  isTileset,
  isPrimitiveCollection,
} from "../gpu/Tiles3DOcclusionGpu.js";
import {
  GpuVisibilityQuery,
  OCCLUDED_BY_LABEL,
} from "../queries/GpuVisibilityQuery.js";
import { evaluateScalarFieldGridOnManager } from "../queries/ScalarFieldGrid.js";
import { computeSensorVolumeFromAtlas } from "../queries/SensorVolumeCalculator.js";
import { analyzeShadowZonesOnManager } from "../queries/ShadowZoneAnalyzer.js";
import { validateCustomFieldHook } from "../render/FieldHookContract.js";
import { InstancedSensorVolume } from "../render/InstancedSensorVolume.js";
import {
  RENDER_MODE,
  SensorDeferredStage,
  normalizeColorRampInterpolation,
  normalizeFieldOpacity,
  normalizeFieldParams,
} from "../render/SensorDeferredStage.js";
import { OccluderRegistry } from "./OccluderRegistry.js";
import { cylinderIntersectsSphere } from "./SensorBounds.js";

/**
 * Gestionnaire central des senseurs V2 (GPGPU-First).
 */
export class SensorManager {
  /**
   * @param {object|null} [scene=null] Instance `Cesium.Scene` (optionnelle en mode headless/Node).
   * @param {object} [options]
   * @param {number} [options.atlasSize=2048] Taille du Méga-Atlas 2D `RGBA8`.
   * @param {boolean} [options.keepCpuMirror] Conserve un miroir CPU de l'atlas (par défaut `false` avec WebGL2/WebGPU, `true` en mode CPU headless).
   * @param {boolean} [options.ellipsoidOcclusion=true] Active l'occlusion par l'ellipsoïde WGS84.
   * @param {string} [options.renderMode=RENDER_MODE.FOOTPRINT]
   * @param {number} [options.heatmapMax=5]
   * @param {number} [options.maxPagesPerFrame=16] Budget de recalcul d'atlas par frame.
   * @param {boolean} [options.showVolumes=true]
   * @param {boolean} [options.showFootprints=true]
   * @param {"auto"|"webgpu"|"webgl2"|"webgl"|"cpu"} [options.backend="auto"]
   *   Force un backend GPGPU (`"webgl2"` / `"webgl"` pour forcer WebGL2 sans
   *   WebGPU, `"cpu"` pour forcer le repli CPU, `"auto"` par défaut).
   * @param {"auto"|"webgpu"|"webgl2"|"webgl"|"cpu"} [options.forceBackend] Alias de `options.backend`.
   * @param {boolean} [options.preferWebGPU] Alias bas niveau transmis à `GpuDeviceManager`.
   * @param {GpuDeviceManager} [options.gpuManager]
   */
  constructor(scene = null, options = {}) {
    this._scene = scene || null;
    this._context = scene?.context || null;
    this._gl = getWebGl2Context(scene);
    this._requestedBackend = options.backend || options.forceBackend || "auto";

    this._gpuManager =
      options.gpuManager ||
      new GpuDeviceManager({
        webgl2Context: this._gl,
        backend: this._requestedBackend,
        preferWebGPU: options.preferWebGPU,
      });
    this._ownsGpuManager = !options.gpuManager;

    this._atlas = new SensorVisibilityAtlas({
      size: options.atlasSize || 2048,
      context: this._context,
      keepCpuMirror:
        options.keepCpuMirror !== undefined
          ? Boolean(options.keepCpuMirror)
          : !this._gl,
    });
    this._metadata = new SensorMetadataTexture({
      initialCapacity: options.initialCapacity || 64,
    });

    this._registry = new OccluderRegistry();
    this._tiles3d = new Tiles3DOcclusionGpu({ registry: this._registry });
    this._terrainField = null;
    this._attenuationField = null;
    this._attenuationSteps = Number.isFinite(options.attenuationSteps)
      ? Math.max(1, Math.min(64, Math.floor(options.attenuationSteps)))
      : 12;
    this._fieldNormalization =
      options.fieldNormalization === "log10" ? "log10" : "linear";
    this._fieldOpacity = normalizeFieldOpacity(options.fieldOpacity);
    this._fieldParams = normalizeFieldParams(options.fieldParams);
    this._colorRamp = Array.isArray(options.colorRamp)
      ? options.colorRamp
      : null;
    this._colorRampInterpolation = normalizeColorRampInterpolation(
      options.colorRampInterpolation,
    );
    this._globeRemover = null;
    this._globeConfig = null;

    this._ellipsoidOcclusion = options.ellipsoidOcclusion !== false;
    this._maxPagesPerFrame = Math.max(1, options.maxPagesPerFrame || 16);
    this._maxPageBudgetMs =
      Number.isFinite(options.maxPageBudgetMs) && options.maxPageBudgetMs > 0
        ? Number(options.maxPageBudgetMs)
        : Infinity;
    this._autoUpdateAtlas = options.autoUpdateAtlas !== false;
    this._autoSuspendOnCameraMove = Boolean(options.autoSuspendOnCameraMove);
    this._renderStageEnabled = options.renderStage !== false;
    this._renderSuspended = false;
    this._show = options.show !== false;
    this._showVolumes = options.showVolumes !== false;
    this._showFootprints = options.showFootprints !== false;

    this._sensors = [];
    this._sensorSet = new Set();
    this._sensorVersions = new Map();

    // Cache LBVH
    this._lbvh = null;
    this._lbvhVersion = -1;
    this._lbvhOrigin = { x: 0, y: 0, z: 0 };

    const requestRender = () => {
      this._scene?.requestRender?.();
    };
    this._readback = new AsyncReadbackQueue({ requestRender });
    this._gainLut = new GainLutTexture({
      initialCapacity: options.initialCapacity,
    });

    this._entityRunner = new EntityOcclusionRunner({
      atlas: this._atlas,
      gpuManager: this._gpuManager,
      webgl2Context: this._gl,
    });
    this._terrainRunner = new TerrainOcclusionRunner({
      atlas: this._atlas,
      gpuManager: this._gpuManager,
      webgl2Context: this._gl,
    });
    this._queryEngine = new GpuVisibilityQuery({
      atlas: this._atlas,
      metadata: this._metadata,
      gpuManager: this._gpuManager,
      webgl2Context: this._gl,
      readback: this._readback,
      requestRender,
    });

    // Invalidation automatique lors des mutations d'occulteurs ou de tuiles 3D
    this._removeRegistryListener = this._registry.changed.addEventListener(
      () => {
        this._lbvhVersion = -1;
        this.invalidateAll();
      },
    );
    this._removeTiles3dListener = this._tiles3d.invalidated.addEventListener(
      (evt) => {
        this._lbvhVersion = -1;
        if (evt?.boundingSphere) {
          this.invalidateRegion(evt.boundingSphere);
        } else {
          this.invalidateAll();
        }
      },
    );

    // Rendu 3D anti-overdraw (uniquement si une scène Cesium est fournie)
    this._deferredStage = null;
    this._instancedVolume = null;
    this._removePreRender = null;
    this._removeCameraMoveStart = null;
    this._removeCameraMoveEnd = null;
    this._flushing = false;
    this._updateChain = Promise.resolve();
    this._destroyed = false;
    this._customField = validateCustomFieldHook(options.customField);
    this._stageOptions = { ...options };

    if (this._scene) {
      if (this._renderStageEnabled) {
        this._createRenderStage();
      }
      this._removePreRender = this._scene.preRender.addEventListener(() => {
        this._onPreRender();
      });
      if (this._autoSuspendOnCameraMove && this._scene.camera) {
        this._attachCameraMoveSuspend();
      }
    }
  }

  _createRenderStage() {
    if (!this._scene || this._deferredStage || this._destroyed) {
      return;
    }
    const options = this._stageOptions;
    this._deferredStage = new SensorDeferredStage({
      scene: this._scene,
      atlas: this._atlas,
      metadata: this._metadata,
      getSensors: () => this._sensors,
      renderMode: options.renderMode || RENDER_MODE.FOOTPRINT,
      heatmapMax: options.heatmapMax || 5,
      enabled: this._show && this._showFootprints && !this._renderSuspended,
      pcfEnabled: options.pcfEnabled,
      pcfRadius: options.pcfRadius,
      pcfTaps: options.pcfTaps,
      pcssEnabled: options.pcssEnabled,
      pcssScale: options.pcssScale,
      observerHeightOffsetM: options.observerHeightOffsetM,
      observerHeightReference: options.observerHeightReference,
      viewshedVisibleColor: options.viewshedVisibleColor,
      viewshedOccludedColor: options.viewshedOccludedColor,
      viewshedOutOfRangeColor: options.viewshedOutOfRangeColor,
      falloffScale: options.falloffScale,
      fieldNormalization: this._fieldNormalization,
      fieldOpacity: this._fieldOpacity,
      fieldParams: this._fieldParams,
      colorRamp: this._colorRamp,
      colorRampInterpolation: this._colorRampInterpolation,
      fieldMin: options.fieldMin,
      fieldMax: options.fieldMax,
      fieldThreshold: options.fieldThreshold,
      belowThresholdColor: options.belowThresholdColor,
      maxSensorsPerTile: options.maxSensorsPerTile,
      customField: this._customField,
      gainLut: this._gainLut,
      getTerrainField: () => this._terrainField,
      getAttenuationField: () => this._attenuationField,
      getAttenuationSteps: () => this._attenuationSteps,
    });
    this._instancedVolume = new InstancedSensorVolume({
      atlas: this._atlas,
      metadata: this._metadata,
      gainLut: this._gainLut,
      getSensors: () => this._sensors,
      show: this._show && this._showVolumes && !this._renderSuspended,
    });
    this._scene.primitives.add(this._instancedVolume);
  }

  _destroyRenderStage() {
    if (this._deferredStage) {
      this._deferredStage.destroy();
      this._deferredStage = null;
    }
    if (this._instancedVolume) {
      if (this._scene?.primitives) {
        try {
          this._scene.primitives.remove(this._instancedVolume);
        } catch {
          this._instancedVolume.destroy();
        }
      } else {
        this._instancedVolume.destroy();
      }
      this._instancedVolume = null;
    }
  }

  _attachCameraMoveSuspend() {
    const cam = this._scene?.camera;
    if (!cam || this._removeCameraMoveStart) {
      return;
    }
    if (cam.moveStart?.addEventListener) {
      this._removeCameraMoveStart = cam.moveStart.addEventListener(() => {
        this.setRenderSuspended(true);
      });
    }
    if (cam.moveEnd?.addEventListener) {
      this._removeCameraMoveEnd = cam.moveEnd.addEventListener(() => {
        this.setRenderSuspended(false);
      });
    }
  }

  _setStageProp(key, val) {
    this._stageOptions[key] = val;
    if (this._deferredStage) {
      this._deferredStage[key] = val;
    }
  }

  get scene() {
    return this._scene;
  }

  get pcfEnabled() {
    return this._deferredStage
      ? this._deferredStage.pcfEnabled
      : Boolean(this._stageOptions.pcfEnabled);
  }

  set pcfEnabled(val) {
    this._setStageProp("pcfEnabled", val);
  }

  get pcfRadius() {
    return this._deferredStage
      ? this._deferredStage.pcfRadius
      : (this._stageOptions.pcfRadius ?? 1.25);
  }

  set pcfRadius(val) {
    this._setStageProp("pcfRadius", val);
  }

  /**
   * PCF kernel size (`4`, `9`, or `12`).
   *
   * @returns {4|9|12}
   */
  get pcfTaps() {
    return this._deferredStage
      ? this._deferredStage.pcfTaps
      : (this._stageOptions.pcfTaps ?? 4);
  }

  /**
   * Updates `pcfTaps` (`4 | 9 | 12`) on `SensorDeferredStage`.
   *
   * @param {number} val
   */
  set pcfTaps(val) {
    this._setStageProp("pcfTaps", val);
  }

  /**
   * Whether distance-adaptive PCSS shadow softening is enabled.
   *
   * @returns {boolean}
   */
  get pcssEnabled() {
    return this._deferredStage
      ? this._deferredStage.pcssEnabled
      : Boolean(this._stageOptions.pcssEnabled);
  }

  /**
   * Toggles distance-adaptive PCSS shadow softening on `SensorDeferredStage`.
   *
   * @param {boolean} val
   */
  set pcssEnabled(val) {
    this._setStageProp("pcssEnabled", val);
  }

  /**
   * PCSS penumbra expansion scale (`3.0` default).
   *
   * @returns {number}
   */
  get pcssScale() {
    return this._deferredStage
      ? this._deferredStage.pcssScale
      : (this._stageOptions.pcssScale ?? 3.0);
  }

  /**
   * Updates `pcssScale` on `SensorDeferredStage`.
   *
   * @param {number} val
   */
  set pcssScale(val) {
    this._setStageProp("pcssScale", val);
  }

  /**
   * Vertical height offset in meters (`>= 0`, default `0`) added along the local up vector
   * when evaluating deferred coverage/visibility above the surface.
   *
   * @returns {number}
   */
  get observerHeightOffsetM() {
    return this._deferredStage
      ? this._deferredStage.observerHeightOffsetM
      : 0.0;
  }

  /**
   * Updates `observerHeightOffsetM` (`>= 0` m) on `SensorDeferredStage` with zero atlas rebuild.
   *
   * @param {number} val
   */
  set observerHeightOffsetM(val) {
    if (this._deferredStage) {
      this._deferredStage.observerHeightOffsetM = val;
    }
  }

  /**
   * Reference frame for `observerHeightOffsetM` (`"surface"` default, or `"terrain"`).
   *
   * @returns {"surface"|"terrain"}
   */
  get observerHeightReference() {
    return this._deferredStage
      ? this._deferredStage.observerHeightReference
      : "surface";
  }

  /**
   * Updates `observerHeightReference` (`"surface"` | `"terrain"`) on `SensorDeferredStage`.
   *
   * @param {"surface"|"terrain"} val
   */
  set observerHeightReference(val) {
    if (this._deferredStage) {
      this._deferredStage.observerHeightReference = val;
    }
  }

  setViewshedColors({ visibleColor, occludedColor, outOfRangeColor } = {}) {
    if (!this._deferredStage) {
      return;
    }
    if (visibleColor !== undefined) {
      this._deferredStage.viewshedVisibleColor = visibleColor;
    }
    if (occludedColor !== undefined) {
      this._deferredStage.viewshedOccludedColor = occludedColor;
    }
    if (outOfRangeColor !== undefined) {
      this._deferredStage.viewshedOutOfRangeColor = outOfRangeColor;
    }
  }

  get atlas() {
    return this._atlas;
  }

  get metadata() {
    return this._metadata;
  }

  get occluders() {
    return this._registry;
  }

  get tiles3d() {
    return this._tiles3d;
  }

  get terrainField() {
    return this._terrainField;
  }

  get attenuationField() {
    return this._attenuationField;
  }

  get attenuationSteps() {
    return this._attenuationSteps;
  }

  set attenuationSteps(val) {
    if (Number.isFinite(val)) {
      this._attenuationSteps = Math.max(1, Math.min(64, Math.floor(val)));
    }
  }

  get fieldNormalization() {
    return this._deferredStage
      ? this._deferredStage.fieldNormalization
      : this._fieldNormalization;
  }

  set fieldNormalization(mode) {
    const norm = mode === "log10" ? "log10" : "linear";
    this._fieldNormalization = norm;
    if (this._deferredStage) {
      this._deferredStage.fieldNormalization = norm;
    }
  }

  /**
   * Overlay blend opacity for `HEATMAP`, `WEIGHTED_MAX`, and `WEIGHTED_SUM` in `[0.0, 1.0]`.
   *
   * @returns {number}
   */
  get fieldOpacity() {
    return this._deferredStage
      ? this._deferredStage.fieldOpacity
      : this._fieldOpacity;
  }

  /**
   * Updates `fieldOpacity` on the active `SensorDeferredStage` with zero shader recompilation.
   *
   * @param {number} val
   */
  set fieldOpacity(val) {
    const clamped = normalizeFieldOpacity(val);
    this._fieldOpacity = clamped;
    if (this._deferredStage) {
      this._deferredStage.fieldOpacity = clamped;
    }
  }

  /**
   * Global 4-float runtime parameters exposed as `OpenSensorFieldSample.fieldParams`.
   *
   * @returns {Array<number>}
   */
  get fieldParams() {
    return this._deferredStage
      ? this._deferredStage.fieldParams
      : [...this._fieldParams];
  }

  /**
   * Updates `fieldParams` across `SensorDeferredStage` and `evaluateScalarFieldGrid()`.
   *
   * @param {Array<number>|Float32Array|{x:number,y:number,z:number,w:number}|null} val
   */
  set fieldParams(val) {
    const fp = normalizeFieldParams(val);
    this._fieldParams = fp;
    if (this._deferredStage) {
      this._deferredStage.fieldParams = fp;
    }
  }

  /**
   * Custom heatmap color ramp stops (`Array<{stop, color}> | null`).
   *
   * @returns {Array<{stop: number, color: unknown}>|null}
   */
  get colorRamp() {
    return this._deferredStage
      ? this._deferredStage.colorRamp
      : this._colorRamp;
  }

  /**
   * Updates the `1x256` `RGBA8` color ramp texture on `SensorDeferredStage`.
   *
   * @param {Array<{stop: number, color: unknown}>|null} stops
   */
  set colorRamp(stops) {
    this._colorRamp = Array.isArray(stops) ? stops : null;
    if (this._deferredStage) {
      this._deferredStage.colorRamp = this._colorRamp;
    }
  }

  /**
   * Sampling mode for `colorRamp` (`"linear"` default, or `"nearest"` for crisp stepped bands).
   *
   * @returns {"linear"|"nearest"}
   */
  get colorRampInterpolation() {
    return this._deferredStage
      ? this._deferredStage.colorRampInterpolation
      : this._colorRampInterpolation;
  }

  /**
   * Updates `colorRampInterpolation` (`"linear"` | `"nearest"`) on `SensorDeferredStage`.
   *
   * @param {"linear"|"nearest"} mode
   */
  set colorRampInterpolation(mode) {
    this._colorRampInterpolation = normalizeColorRampInterpolation(mode);
    if (this._deferredStage) {
      this._deferredStage.colorRampInterpolation = this._colorRampInterpolation;
    }
  }

  get count() {
    return this._sensors.length;
  }

  get ellipsoidOcclusion() {
    return this._ellipsoidOcclusion;
  }

  set ellipsoidOcclusion(val) {
    const next = Boolean(val);
    if (this._ellipsoidOcclusion !== next) {
      this._ellipsoidOcclusion = next;
      this.invalidateAll();
    }
  }

  _syncRenderVisibility() {
    const active = this._show && !this._renderSuspended;
    if (this._deferredStage) {
      this._deferredStage.enabled = active && this._showFootprints;
    }
    if (this._instancedVolume) {
      this._instancedVolume.show = active && this._showVolumes;
    }
  }

  /**
   * Temporarily suspends or resumes screen-space deferred rendering and instanced volumes
   * without altering `showFootprints`/`showVolumes`, rebuilding the Mega-Atlas, or recompiling shaders.
   *
   * @param {boolean} suspended
   */
  setRenderSuspended(suspended) {
    const next = Boolean(suspended);
    if (next === this._renderSuspended) {
      return;
    }
    this._renderSuspended = next;
    this._syncRenderVisibility();
    this._scene?.requestRender?.();
  }

  /**
   * Returns whether screen-space rendering is currently suspended.
   *
   * @returns {boolean}
   */
  isRenderSuspended() {
    return this._renderSuspended;
  }

  get renderSuspended() {
    return this._renderSuspended;
  }

  set renderSuspended(val) {
    this.setRenderSuspended(val);
  }

  /**
   * Whether the 3D `PostProcessStage` and instanced volumes are active (`false` = headless GPU query mode).
   *
   * @returns {boolean}
   */
  get renderStage() {
    return this._renderStageEnabled;
  }

  /**
   * Enables or disables the 3D `PostProcessStage` and instanced volumes at runtime.
   *
   * @param {boolean} enabled
   */
  set renderStage(enabled) {
    this.setRenderStage(enabled);
  }

  /**
   * Enables or disables the 3D `PostProcessStage` and instanced volumes at runtime.
   *
   * @param {boolean} enabled
   */
  setRenderStage(enabled) {
    const next = Boolean(enabled);
    if (next === this._renderStageEnabled) {
      return;
    }
    this._renderStageEnabled = next;
    if (next) {
      this._createRenderStage();
      this._syncRenderVisibility();
    } else {
      this._destroyRenderStage();
    }
    this._scene?.requestRender?.();
  }

  get show() {
    return this._show;
  }

  set show(val) {
    this._show = Boolean(val);
    this._syncRenderVisibility();
    this._scene?.requestRender?.();
  }

  get showVolumes() {
    return this._showVolumes;
  }

  set showVolumes(val) {
    this._showVolumes = Boolean(val);
    this._syncRenderVisibility();
    this._scene?.requestRender?.();
  }

  get showFootprints() {
    return this._showFootprints;
  }

  set showFootprints(val) {
    this._showFootprints = Boolean(val);
    this._syncRenderVisibility();
    this._scene?.requestRender?.();
  }

  get renderMode() {
    return this._deferredStage?.renderMode || RENDER_MODE.FOOTPRINT;
  }

  set renderMode(mode) {
    if (this._deferredStage) {
      this._deferredStage.renderMode = mode;
      this._scene?.requestRender?.();
    }
  }

  /**
   * Sets the deferred ground rendering mode (`RENDER_MODE`).
   *
   * @param {string} mode
   */
  setRenderMode(mode) {
    this.renderMode = mode;
  }

  get falloffScale() {
    return this._deferredStage?.falloffScale || "power";
  }

  set falloffScale(scale) {
    if (this._deferredStage) {
      this._deferredStage.falloffScale = scale;
    }
  }

  get fieldMin() {
    return this._deferredStage ? this._deferredStage.fieldMin : 0.0;
  }

  set fieldMin(val) {
    if (this._deferredStage) {
      this._deferredStage.fieldMin = val;
    }
  }

  get fieldMax() {
    return this._deferredStage ? this._deferredStage.fieldMax : 1.0;
  }

  set fieldMax(val) {
    if (this._deferredStage) {
      this._deferredStage.fieldMax = val;
    }
  }

  get fieldThreshold() {
    return this._deferredStage ? this._deferredStage.fieldThreshold : -1e30;
  }

  set fieldThreshold(val) {
    if (this._deferredStage) {
      this._deferredStage.fieldThreshold = val;
    }
  }

  get belowThresholdColor() {
    return this._deferredStage?.belowThresholdColor || null;
  }

  set belowThresholdColor(color) {
    if (this._deferredStage) {
      this._deferredStage.belowThresholdColor = color;
    }
  }

  /**
   * Dynamically adjusts each sensor's atlas LOD tier (`0`=256, `1`=128, `2`=64)
   * based on distance from the camera, preserving VRAM budget at scale.
   *
   * @param {object} [options]
   * @param {number} [options.highResDistance=5000] Distance threshold (m) for Tier 0.
   * @param {number} [options.midResDistance=20000] Distance threshold (m) for Tier 1.
   * @returns {number} Number of sensors whose LOD tier changed.
   */
  updateDynamicLod(options = {}) {
    if (this._destroyed || !this._scene?.camera?.positionWC) {
      return 0;
    }
    const cam = this._scene.camera.positionWC;
    const highDist =
      options.highResDistance !== undefined ? options.highResDistance : 5000.0;
    const midDist =
      options.midResDistance !== undefined ? options.midResDistance : 20000.0;

    let resized = 0;
    for (let i = 0; i < this._sensors.length; i++) {
      const s = this._sensors[i];
      if (!s || s.isDestroyed?.()) {
        continue;
      }
      const d = Math.hypot(
        s.origin.x - cam.x,
        s.origin.y - cam.y,
        s.origin.z - cam.z,
      );
      const targetLod = d <= highDist ? 0 : d <= midDist ? 1 : 2;
      if (s.lod !== targetLod) {
        s.lod = targetLod;
        this._atlas.resize(s, targetLod);
        resized++;
      }
    }
    if (resized > 0) {
      this._syncMetadata();
      this._scene?.requestRender?.();
    }
    return resized;
  }

  get heatmapMax() {
    return this._deferredStage?.heatmapMax || 5;
  }

  set heatmapMax(val) {
    if (this._deferredStage) {
      this._deferredStage.heatmapMax = val;
    }
  }

  isDestroyed() {
    return this._destroyed;
  }

  /**
   * Initialise la détection matérielle WebGPU/WebGL2/CPU.
   */
  async initializeGpu() {
    return this._gpuManager.init();
  }

  getBackend() {
    if (this._gpuManager.isInitialized()) {
      return this._gpuManager.getLevel();
    }
    const req = String(this._requestedBackend || "auto").toLowerCase();
    if (req === GPU_BACKEND_LEVEL.CPU) {
      return GPU_BACKEND_LEVEL.CPU;
    }
    if (req === "webgl" || req === GPU_BACKEND_LEVEL.WEBGL2) {
      return this._gl ? GPU_BACKEND_LEVEL.WEBGL2 : GPU_BACKEND_LEVEL.CPU;
    }
    const lvl = this._gpuManager.getLevel();
    if (lvl && lvl !== GPU_BACKEND_LEVEL.CPU) {
      return lvl;
    }
    return this._gl ? GPU_BACKEND_LEVEL.WEBGL2 : GPU_BACKEND_LEVEL.CPU;
  }

  /**
   * Force ou bascule dynamiquement le backend GPGPU (`"auto"`, `"webgpu"`,
   * `"webgl2"` / `"webgl"`, `"cpu"`), puis invalide les pages pour recalcul.
   *
   * @param {"auto"|"webgpu"|"webgl2"|"webgl"|"cpu"} backend
   * @returns {Promise<string>} Niveau actif après bascule.
   */
  async setBackend(backend = "auto") {
    if (this._destroyed) {
      return GPU_BACKEND_LEVEL.CPU;
    }
    this._requestedBackend = backend || "auto";
    if (this._ownsGpuManager && this._gpuManager) {
      this._gpuManager.destroy();
    }
    this._gpuManager = new GpuDeviceManager({
      webgl2Context: this._gl,
      backend: this._requestedBackend,
    });
    this._ownsGpuManager = true;
    this._entityRunner._gpuManager = this._gpuManager;
    this._terrainRunner._gpuManager = this._gpuManager;
    this._queryEngine._gpuManager = this._gpuManager;
    await this._gpuManager.init();
    this.invalidateAll();
    return this.getBackend();
  }

  getSensors() {
    return this._sensors.slice();
  }

  has(sensor) {
    return this._sensorSet.has(sensor);
  }

  /**
   * Ajoute un `DetailedSensor` au gestionnaire.
   */
  add(sensor) {
    if (this._destroyed || !sensor || this._sensorSet.has(sensor)) {
      return sensor;
    }
    this._sensorSet.add(sensor);
    this._sensors.push(sensor);
    sensor._manager = this;
    this._atlas.allocate(sensor, sensor.lod);
    this._atlas.markDirty(sensor);
    this._sensorVersions.set(sensor, -1);
    this._syncMetadata();
    this._scene?.requestRender?.();
    return sensor;
  }

  /**
   * Retire un `DetailedSensor` du gestionnaire et libère sa page d'atlas.
   */
  remove(sensor) {
    if (!this._sensorSet.has(sensor)) {
      return false;
    }
    this._sensorSet.delete(sensor);
    const idx = this._sensors.indexOf(sensor);
    if (idx >= 0) {
      this._sensors.splice(idx, 1);
    }
    if (sensor._manager === this) {
      sensor._manager = null;
    }
    this._sensorVersions.delete(sensor);
    this._atlas.release(sensor);
    this._syncMetadata();
    this._scene?.requestRender?.();
    return true;
  }

  // --- Occulteurs (Entités, Terrain, 3D Tiles) -----------------------------

  addOccluder(entityOrTileset, options = {}) {
    if (isTileset(entityOrTileset)) {
      if (this._tiles3d.hasTileset(entityOrTileset)) {
        return false;
      }
      this._tiles3d.attachTileset(entityOrTileset, options);
      return true;
    }
    return this._registry.add(entityOrTileset);
  }

  removeOccluder(entityOrTileset) {
    if (isTileset(entityOrTileset)) {
      return this._tiles3d.detachTileset(entityOrTileset);
    }
    return this._registry.remove(entityOrTileset);
  }

  addOccluderCollection(collection, options = {}) {
    if (isPrimitiveCollection(collection)) {
      return this._tiles3d.attachCollection(collection, options);
    }
    return this._registry.addCollection(collection);
  }

  removeOccluderCollection(collection) {
    if (isPrimitiveCollection(collection)) {
      return this._tiles3d.detachCollection(collection);
    }
    return this._registry.removeCollection(collection);
  }

  setTerrainField(terrainField) {
    this._terrainField = terrainField || null;
    this._terrainRunner.setTerrainField(this._terrainField);
    this.invalidateAll();
  }

  /**
   * Attaches a sensor-centered local Hi-Z terrain clipmap around `originWorld`
   * and `maxRangeM`, giving fine terrain resolution in steep valleys.
   *
   * @param {object} globe `viewer.scene.globe` instance.
   * @param {{ x: number, y: number, z: number }} originWorld Observer ECEF position (meters).
   * @param {number} maxRangeM Clipmap half-extent in meters.
   * @param {object} [options] Forwarded to `attachGlobe` (defaults to `width: 256, height: 256`).
   * @returns {Function} Detach callback.
   */
  attachLocalTerrainClipmap(globe, originWorld, maxRangeM, options = {}) {
    if (!globe || !originWorld) {
      return () => {};
    }
    const rect = computeLocalClipmapRectangle(originWorld, maxRangeM);
    return this.attachGlobe(globe, rect, {
      width: options.width || 128,
      height: options.height || 128,
      rebakeDebounceMs: options.rebakeDebounceMs ?? 350,
      ...options,
    });
  }

  /**
   * Attaches a frustum-independent local Hi-Z terrain clipmap backed by
   * `Cesium.sampleTerrainMostDetailed` on a `TerrainProvider` (`64x64` default
   * grid + LRU region cache). Automatically rebakes only when
   * `updateTerrainProviderClipmapOrigin()` moves beyond `25%` of `maxRangeM`.
   *
   * @param {object} terrainProvider CesiumJS `TerrainProvider`.
   * @param {{ x: number, y: number, z: number }} originWorld Observer ECEF position (meters).
   * @param {number} maxRangeM Clipmap half-extent in meters.
   * @param {object} [options] Forwarded to `bakeLocalClipmapFromTerrainProvider`.
   * @returns {Promise<TerrainGpuField|null>}
   */
  async attachLocalTerrainProviderClipmap(
    terrainProvider,
    originWorld,
    maxRangeM,
    options = {},
  ) {
    if (this._destroyed || !terrainProvider || !originWorld) {
      return null;
    }
    const range = Math.max(50, Number(maxRangeM) || 1000);
    const seq = (this._providerClipmapSeq || 0) + 1;
    this._providerClipmapSeq = seq;
    this._providerClipmapConfig = {
      terrainProvider,
      origin: {
        x: Number(originWorld.x),
        y: Number(originWorld.y),
        z: Number(originWorld.z),
      },
      maxRangeM: range,
      moveThresholdRatio: Number.isFinite(options.moveThresholdRatio)
        ? Math.max(0, Number(options.moveThresholdRatio))
        : 0.25,
      options,
    };

    const next = await bakeLocalClipmapFromTerrainProvider(
      terrainProvider,
      this._providerClipmapConfig.origin,
      range,
      options,
    );
    if (this._destroyed || this._providerClipmapSeq !== seq) {
      next.destroy();
      return null;
    }
    if (this._terrainField && this._terrainField !== next) {
      this._terrainField.destroy();
    }
    this._terrainField = next;
    this._terrainRunner.setTerrainField(next);
    this.invalidateAll();
    return next;
  }

  /**
   * Re-evaluates the active `TerrainProvider` clipmap when the observer moves.
   * Skips re-sampling unless displacement exceeds `25%` of `maxRangeM`.
   *
   * @param {{ x: number, y: number, z: number }} newOriginWorld New observer ECEF position.
   * @returns {Promise<boolean>} `true` if a rebake occurred, `false` if skipped.
   */
  async updateTerrainProviderClipmapOrigin(newOriginWorld) {
    const cfg = this._providerClipmapConfig;
    if (this._destroyed || !cfg || !newOriginWorld) {
      return false;
    }
    const dist = Math.hypot(
      Number(newOriginWorld.x) - cfg.origin.x,
      Number(newOriginWorld.y) - cfg.origin.y,
      Number(newOriginWorld.z) - cfg.origin.z,
    );
    if (dist <= cfg.maxRangeM * cfg.moveThresholdRatio) {
      return false;
    }
    await this.attachLocalTerrainProviderClipmap(
      cfg.terrainProvider,
      newOriginWorld,
      cfg.maxRangeM,
      cfg.options,
    );
    return true;
  }

  /**
   * Lie le gestionnaire à un `Globe` CesiumJS sur un rectangle géographique :
   * rebake automatiquement le champ Hi-Z à chaque fin de chargement de tuiles.
   */
  attachGlobe(globe, rectangle, options = {}) {
    this.detachGlobe();
    if (!globe || !rectangle) {
      return () => {};
    }
    this._globeConfig = { globe, rectangle, options };
    const rebake = (allowEmpty = false) => {
      if (this._destroyed) {
        return;
      }
      const next = bakeTerrainFromGlobe(globe, rectangle, options);
      if (
        !allowEmpty &&
        next.sampledCount === 0 &&
        this._terrainField &&
        this._terrainField.sampledCount > 0
      ) {
        next.destroy();
        return;
      }
      const prev = this._terrainField;
      const unchanged =
        prev &&
        prev !== next &&
        prev.sampledCount === next.sampledCount &&
        prev.minHeight === next.minHeight &&
        prev.maxHeight === next.maxHeight;
      if (prev && prev !== next) {
        prev.destroy();
      }
      this._terrainField = next;
      this._terrainRunner.setTerrainField(next);
      if (!unchanged) {
        this.invalidateAll();
      }
    };
    rebake(true);

    const removers = [];
    let rebakeTimer = null;
    const debounceMs = Number.isFinite(options.rebakeDebounceMs)
      ? Math.max(0, Number(options.rebakeDebounceMs))
      : 0;
    const scheduleRebake = (allowEmpty = false) => {
      if (this._destroyed) {
        return;
      }
      if (debounceMs === 0) {
        rebake(allowEmpty);
        return;
      }
      if (rebakeTimer !== null) {
        globalThis.clearTimeout?.(rebakeTimer);
      }
      rebakeTimer = globalThis.setTimeout?.(() => {
        rebakeTimer = null;
        if (!this._destroyed) {
          rebake(allowEmpty);
        }
      }, debounceMs);
    };
    if (globe.tileLoadProgressEvent?.addEventListener) {
      removers.push(
        globe.tileLoadProgressEvent.addEventListener((remaining) => {
          if (remaining === 0 && !this._destroyed) {
            scheduleRebake(false);
          }
        }),
      );
    }
    if (globe.terrainProviderChanged?.addEventListener) {
      removers.push(
        globe.terrainProviderChanged.addEventListener(() => {
          if (!this._destroyed) {
            scheduleRebake(true);
          }
        }),
      );
    }
    this._globeRemover = () => {
      if (rebakeTimer !== null) {
        globalThis.clearTimeout?.(rebakeTimer);
        rebakeTimer = null;
      }
      for (let i = 0; i < removers.length; i++) {
        removers[i]?.();
      }
      removers.length = 0;
    };
    return () => this.detachGlobe();
  }

  detachGlobe() {
    this._globeRemover?.();
    this._globeRemover = null;
    this._globeConfig = null;
  }

  /**
   * Attaches a pre-sampled row-major north-to-south elevation grid directly
   * (e.g., `sampleElevationGrid()` from `cesium-pmtiles@0.6.0`) without
   * touching `viewer.scene.globe` or triggering `sampleTerrainMostDetailed`.
   *
   * @param {object} grid `{ heights, width, height, west, south, east, north }` (WGS84 degrees by default).
   * @param {object} [options] Forwarded to `bakeTerrainFromHeightGrid`.
   * @returns {Function} Detach callback.
   */
  attachHeightGrid(grid, options = {}) {
    if (this._destroyed) {
      return () => {};
    }
    this.detachGlobe();
    this._providerClipmapConfig = null;
    const next = bakeTerrainFromHeightGrid(grid, options);
    if (
      options.reuseExisting !== false &&
      this._terrainField &&
      this._terrainField.width === next.width &&
      this._terrainField.height === next.height
    ) {
      this._terrainField.updateHeightsInPlace(
        next.levels[0].data,
        next.rectangle,
        next.sampledCount,
      );
      next.destroy();
      this.invalidateAll();
      return () => {
        if (this._destroyed) {
          return;
        }
        if (this._terrainField) {
          this._terrainField.destroy();
          this._terrainField = null;
          this._terrainRunner.setTerrainField(null);
          this.invalidateAll();
        }
      };
    }
    if (this._terrainField && this._terrainField !== next) {
      this._terrainField.destroy();
    }
    this._terrainField = next;
    this._terrainRunner.setTerrainField(next);
    this.invalidateAll();
    return () => {
      if (this._destroyed) {
        return;
      }
      if (this._terrainField === next) {
        this._terrainField.destroy();
        this._terrainField = null;
        this._terrainRunner.setTerrainField(null);
        this.invalidateAll();
      }
    };
  }

  /**
   * Attaches an optional secondary semi-transparent height/thickness grid
   * (e.g. canopy/foliage height above ground in meters) used to compute
   * `s.mediaPathLength` in `OpenSensorFieldSample` without triggering hard
   * occlusion in the Mega-Atlas.
   *
   * @param {object} grid `{ heights, width, height, west, south, east, north }`
   * @param {object} [options]
   * @returns {Function} Detach callback.
   */
  attachAttenuationGrid(grid, options = {}) {
    if (this._destroyed) {
      return () => {};
    }
    const next = bakeTerrainFromHeightGrid(grid, options);
    if (
      options.reuseExisting !== false &&
      this._attenuationField &&
      this._attenuationField.width === next.width &&
      this._attenuationField.height === next.height
    ) {
      this._attenuationField.updateHeightsInPlace(
        next.levels[0].data,
        next.rectangle,
        next.sampledCount,
      );
      next.destroy();
      this._scene?.requestRender?.();
      return () => this.detachAttenuationGrid();
    }
    if (this._attenuationField && this._attenuationField !== next) {
      this._attenuationField.destroy();
    }
    this._attenuationField = next;
    this._scene?.requestRender?.();
    return () => this.detachAttenuationGrid();
  }

  /**
   * Detaches and destroys the secondary semi-transparent attenuation grid.
   */
  detachAttenuationGrid() {
    if (this._attenuationField) {
      this._attenuationField.destroy();
      this._attenuationField = null;
      this._scene?.requestRender?.();
    }
  }

  attachTileset(tileset, options = {}) {
    return this._tiles3d.attachTileset(tileset, options);
  }

  /**
   * Samples a sensor-centered clipmap grid via an external sampler (such as
   * `sampleSensorClipmapGrid` from `cesium-pmtiles@0.6.2+` supporting
   * `geoidOffsetMeters`) and attaches it directly via `attachHeightGrid()`.
   *
   * @param {object} options
   * @param {Function} options.sampleSensorClipmapGrid `cesium-pmtiles` `sampleSensorClipmapGrid`.
   * @param {object} options.provider Terrain provider (`PMTilesTerrainProvider`, `CogTerrainProvider`, etc.).
   * @param {{ x: number, y: number, z: number }} options.originWorld Observer ECEF position (meters).
   * @param {number} [options.rangeMeters=5000] Clipmap half-width in meters.
   * @param {number} [options.resolution=128] Grid width/height.
   * @param {number} [options.level=14] Terrain zoom level.
   * @param {number|Function} [options.geoidOffsetMeters=0] Vertical geoid offset in meters.
   * @returns {Promise<Function>} Detach callback.
   */
  async attachClipmapFromSampler(options = {}) {
    if (
      this._destroyed ||
      typeof options.sampleSensorClipmapGrid !== "function" ||
      !options.provider ||
      !options.originWorld
    ) {
      return () => {};
    }
    const { Cartographic } = getCesium();
    const carto = Cartographic.fromCartesian(options.originWorld);
    const radToDeg = 180 / Math.PI;
    const lonDeg = carto ? carto.longitude * radToDeg : 0;
    const latDeg = carto ? carto.latitude * radToDeg : 0;
    const grid = await options.sampleSensorClipmapGrid({
      provider: options.provider,
      lonDeg,
      latDeg,
      rangeMeters: options.rangeMeters || 5000,
      resolution: options.resolution || 128,
      level: options.level ?? 14,
      geoidOffsetMeters: options.geoidOffsetMeters,
    });
    if (this._destroyed || !grid) {
      return () => {};
    }
    return this.attachHeightGrid(grid);
  }

  /**
   * Queries and preloads 360-degree off-frustum 3D Tiles intersecting a sensor's
   * range (e.g., behind the camera) via `query3dTilesInBounds` and
   * `createTiles3dByteResolver` from `cesium-pmtiles@0.6.2+`.
   *
   * @param {object} options
   * @param {object} options.source `ShardedPMTilesSource` instance.
   * @param {{ x: number, y: number, z: number }} options.originWorld Sensor ECEF position (meters).
   * @param {number} [options.rangeMeters=5000] Search half-extent in meters.
   * @param {Function} options.query3dTilesInBounds `cesium-pmtiles` `query3dTilesInBounds`.
   * @param {Function} [options.createTiles3dByteResolver] `cesium-pmtiles` `createTiles3dByteResolver`.
   * @param {Function} [options.resolveTileBytes] Explicit byte resolver override.
   * @param {number} [options.maxTiles=64] Maximum tiles to preload.
   * @param {string} [options.prefix] Optional URI prefix inside the PMTiles archive.
   * @param {Set<number>|number[]} [options.excludeFeatureIds]
   * @param {Function} [options.featureFilter]
   * @returns {Promise<{ tileCount: number, triangleCount: number, uris: string[] }>}
   */
  async preload3dTilesInBounds(options = {}) {
    if (
      this._destroyed ||
      !options.source ||
      !options.originWorld ||
      typeof options.query3dTilesInBounds !== "function"
    ) {
      return { tileCount: 0, triangleCount: 0, uris: [] };
    }
    const rangeM = options.rangeMeters || 5000;
    const { Cartographic } = getCesium();
    const carto = Cartographic.fromCartesian(options.originWorld);
    const radToDeg = 180 / Math.PI;
    const lonDeg = carto ? carto.longitude * radToDeg : 0;
    const latDeg = carto ? carto.latitude * radToDeg : 0;
    const halfLatDeg = rangeM / 111320;
    const cosLat = Math.max(0.05, Math.cos((latDeg * Math.PI) / 180));
    const halfLonDeg = rangeM / (111320 * cosLat);
    const boundsDeg = {
      west: Math.max(-180, lonDeg - halfLonDeg),
      south: Math.max(-90, latDeg - halfLatDeg),
      east: Math.min(180, lonDeg + halfLonDeg),
      north: Math.min(90, latDeg + halfLatDeg),
    };
    const uris = await options.query3dTilesInBounds(options.source, boundsDeg, {
      maxTiles: options.maxTiles ?? 64,
      prefix: options.prefix,
    });
    if (this._destroyed || !Array.isArray(uris) || uris.length === 0) {
      return { tileCount: 0, triangleCount: 0, uris: [] };
    }
    const resolveTileBytes =
      typeof options.resolveTileBytes === "function"
        ? options.resolveTileBytes
        : typeof options.createTiles3dByteResolver === "function"
          ? options.createTiles3dByteResolver(options.source)
          : undefined;
    const res = await this._tiles3d.preloadBoundsFromUris(uris, {
      id: options.id || "tiles3d_offfrustum",
      resolveTileBytes,
      upAxis: options.upAxis || "Y",
      excludeFeatureIds: options.excludeFeatureIds,
      featureFilter: options.featureFilter,
    });
    if (res.tileCount > 0) {
      this.invalidateAll();
    }
    return res;
  }

  detachTileset(tileset) {
    return this._tiles3d.detachTileset(tileset);
  }

  setTilesetEnabled(tileset, enabled) {
    this._tiles3d.setTilesetEnabled(tileset, enabled);
  }

  invalidateAll() {
    for (let i = 0; i < this._sensors.length; i++) {
      this._atlas.markDirty(this._sensors[i]);
    }
    this._scene?.requestRender?.();
  }

  /**
   * Invalide uniquement les senseurs dont la BDV intersecte `boundingSphere`.
   */
  invalidateRegion(boundingSphere) {
    if (!boundingSphere || !boundingSphere.center) {
      this.invalidateAll();
      return;
    }
    const { center, radius } = boundingSphere;
    const r = radius || 0.0;
    for (let i = 0; i < this._sensors.length; i++) {
      const s = this._sensors[i];
      const rx = center.x - s.origin.x;
      const ry = center.y - s.origin.y;
      const rz = center.z - s.origin.z;
      const inv = s.inverseModelMatrix;
      const localCenter = {
        x: inv[0] * rx + inv[4] * ry + inv[8] * rz,
        y: inv[1] * rx + inv[5] * ry + inv[9] * rz,
        z: inv[2] * rx + inv[6] * ry + inv[10] * rz,
      };
      if (cylinderIntersectsSphere(s.bounds, localCenter, r)) {
        this._atlas.markDirty(s);
      }
    }
    this._scene?.requestRender?.();
  }

  _ensureLbvh(time) {
    if (this._lbvh && this._lbvhVersion === this._registry.version) {
      return this._lbvh;
    }
    const prims = this._registry.extractPrimitives(time);
    // Origine RTC commune : moyenne des origines des senseurs actifs
    let ox = 0;
    let oy = 0;
    let oz = 0;
    const n = this._sensors.length;
    if (n > 0) {
      for (let i = 0; i < n; i++) {
        ox += this._sensors[i].origin.x;
        oy += this._sensors[i].origin.y;
        oz += this._sensors[i].origin.z;
      }
      ox /= n;
      oy /= n;
      oz /= n;
    }
    this._lbvhOrigin = { x: ox, y: oy, z: oz };
    this._lbvh = buildLbvh(prims, this._lbvhOrigin);
    this._lbvhVersion = this._registry.version;
    this._entityRunner.setLbvh(this._lbvh);
    return this._lbvh;
  }

  _syncMetadata() {
    const entries = new Array(this._sensors.length);
    for (let i = 0; i < this._sensors.length; i++) {
      const s = this._sensors[i];
      entries[i] = {
        sensor: s,
        page: this._atlas.getPage(s),
        pickColor: this._instancedVolume?.getPickColor(s) || null,
      };
    }
    this._metadata.packAll(entries);
    this._gainLut.packAll(this._sensors);
    if (this._context) {
      this._metadata.syncToCesiumContext(this._context);
      this._gainLut.syncToCesiumContext(this._context);
    }
  }

  _detectMovedSensors() {
    let anyMoved = false;
    for (let i = 0; i < this._sensors.length; i++) {
      const s = this._sensors[i];
      if (this._sensorVersions.get(s) !== s.version || s.dirty) {
        this._sensorVersions.set(s, s.version);
        this._atlas.markDirty(s);
        s.clearDirty();
        anyMoved = true;
      }
    }
    return anyMoved;
  }

  /**
   * Recalcule les pages d'atlas marquées `dirty` (L2 entités/ellipsoïde/3D Tiles
   * puis fusion L3 terrain Hi-Z par `min(t)`).
   *
   * @param {object} [options]
   * @param {number} [options.budget=Infinity] Nombre maximal de pages à traiter.
   * @param {object} [options.time] Instant Cesium `JulianDate`.
   * @param {"webgpu"|"webgl2"|"cpu"} [options.forceBackend]
   * @returns {Promise<number>} Nombre de pages recalculées.
   */
  async updateDirtyPages(options = {}) {
    if (this._destroyed || this._sensors.length === 0) {
      return 0;
    }
    const run = async () => {
      if (this._destroyed || this._sensors.length === 0) {
        return 0;
      }
      this._tiles3d.syncAllVisibility();
      this._detectMovedSensors();
      const budget = options.budget !== undefined ? options.budget : Infinity;
      const maxBudgetMs =
        Number.isFinite(options.maxBudgetMs) && options.maxBudgetMs > 0
          ? Number(options.maxBudgetMs)
          : Infinity;
      const tStart = Number.isFinite(maxBudgetMs) ? performance.now() : 0;

      let processed = 0;
      let lbvhPrepared = false;
      const hasTerrain =
        Boolean(this._terrainField) && this._terrainField.sampledCount > 0;

      if (Number.isFinite(maxBudgetMs)) {
        while (processed < budget) {
          if (processed > 0 && performance.now() - tStart >= maxBudgetMs) {
            break;
          }
          const one = this._atlas.takeDirtyBatch(1);
          if (one.length === 0) {
            break;
          }
          const sensor = one[0]?.key ?? one[0];
          if (!this._sensorSet.has(sensor)) {
            continue;
          }
          if (!lbvhPrepared) {
            this._ensureLbvh(options.time);
            lbvhPrepared = true;
          }
          await this._bakeSingleSensorPage(sensor, hasTerrain, options);
          processed++;
        }
      } else {
        const batch = this._atlas.takeDirtyBatch(budget);
        if (batch.length === 0) {
          return 0;
        }
        this._ensureLbvh(options.time);
        for (let i = 0; i < batch.length; i++) {
          const sensor = batch[i]?.key ?? batch[i];
          if (!this._sensorSet.has(sensor)) {
            continue;
          }
          await this._bakeSingleSensorPage(sensor, hasTerrain, options);
          processed++;
        }
      }

      if (processed > 0) {
        this._syncMetadata();
        this._scene?.requestRender?.();
      }
      return processed;
    };

    const next = this._updateChain.then(run, run);
    this._updateChain = next.catch(() => {});
    return next;
  }

  async _bakeSingleSensorPage(sensor, hasTerrain, options) {
    const excludedTags = this._resolveExcludedTags(sensor);
    const entityRes = await this._entityRunner.computeSensorPage(sensor, {
      ellipsoid: this._ellipsoidOcclusion,
      excludedTags,
      forceBackend: options.forceBackend,
    });
    if (hasTerrain && this._sensorSet.has(sensor) && !this._destroyed) {
      await this._terrainRunner.computeSensorPage(sensor, {
        mergeExisting: true,
        existingBytes: entityRes?.rgbaBytes || null,
        forceBackend: options.forceBackend,
      });
    }
  }

  _resolveExcludedTags(sensor) {
    const ids = [];
    if (Array.isArray(sensor?.excludedEntityIds)) {
      ids.push(...sensor.excludedEntityIds);
    }
    if (Array.isArray(sensor?.excludedOccluderIds)) {
      ids.push(...sensor.excludedOccluderIds);
    }
    if (ids.length === 0) {
      return null;
    }
    const tags = new Set();
    for (let i = 0; i < ids.length; i++) {
      const item = ids[i];
      if (item === null || item === undefined) {
        continue;
      }
      const tag = this._registry.getEntityTag(item);
      if (tag > 0) {
        tags.add(tag);
      } else if (isTileset(item)) {
        const entry = this._tiles3d._tilesets.get(item);
        if (entry && entry.tag > 0) {
          tags.add(entry.tag);
        }
      }
    }
    return tags.size > 0 ? tags : null;
  }

  _onPreRender() {
    if (this._destroyed || !this._scene) {
      return;
    }
    const { SceneMode } = getCesium();
    if (this._scene.mode !== SceneMode.SCENE3D) {
      return;
    }
    this._tiles3d.syncAllVisibility();
    const moved = this._detectMovedSensors();
    if (moved) {
      this._syncMetadata();
    }
    if (!this._autoUpdateAtlas || this._renderSuspended) {
      return;
    }
    if (!this._flushing && this._atlas.dirtyCount > 0) {
      this._flushing = true;
      this.updateDirtyPages({
        budget: this._maxPagesPerFrame,
        maxBudgetMs: this._maxPageBudgetMs,
      }).finally(() => {
        this._flushing = false;
      });
    }
  }

  /**
   * Requête batch GPGPU évaluant toutes les paires `(senseur, cible)`.
   *
   * @param {Array<object>} targets Positions `Cartesian3` ou `{ position, id }`.
   * @param {object} [options]
   * @param {boolean} [options.flushDirty=true] Recalcule les pages sales avant la requête.
   * @param {boolean} [options.includeOccludedVolume=false]
   * @param {boolean} [options.includeHidden=false]
   * @param {Array<string|number|null>} [options.targetIds]
   * @param {object} [options.time]
   * @param {"webgpu"|"webgl2"|"cpu"} [options.forceBackend]
   */
  async queryVisibilityBatch(targets, options = {}) {
    if (this._destroyed) {
      throw new Error("SensorManager is destroyed.");
    }
    if (options.flushDirty !== false) {
      await this.updateDirtyPages({
        time: options.time,
        forceBackend: options.forceBackend,
      });
    } else {
      this._ensureLbvh(options.time);
      this._syncMetadata();
    }

    return this._queryEngine.queryBatch(this._sensors, targets, {
      ...options,
      registry: this._registry,
      lbvh: this._lbvh,
      terrainField: this._terrainField,
      ellipsoid: this._ellipsoidOcclusion,
    });
  }

  /**
   * Evaluates a regular geographic scalar-field grid (`weightedMax`,
   * `weightedSum`, or `coverageCount`) directly on GPU (WebGPU Compute or
   * WebGL2 `RGBA32F` FBO) or CPU fallback, returning a `Float32Array` without
   * coupling to the camera frustum.
   *
   * @param {object} options
   * @param {{west: number, south: number, east: number, north: number}} options.bounds Grid bounds in degrees (or radians if `units: "radians"`).
   * @param {number} [options.width=256] Grid width in cells.
   * @param {number} [options.height=256] Grid height in cells.
   * @param {number} [options.heightAboveGroundM=1.5] Height offset above terrain (m).
   * @param {"weightedMax"|"weightedSum"|"coverageCount"} [options.mode="weightedMax"] Aggregation mode.
   * @param {"power"|"log"} [options.falloffScale] Optional falloff scale override.
   * @param {{glsl: string, wgsl: string, cpu: Function}} [options.customField] Optional symmetric GLSL+WGSL field hook.
   * @param {"webgpu"|"webgl2"|"cpu"} [options.forceBackend] Optional backend override.
   * @param {Float32Array} [options.outValues] Optional reusable output array of length `width * height`.
   * @returns {Promise<{values: Float32Array, width: number, height: number, bounds: object, mode: string, coveredCount: number, occludedCount: number, outOfRangeCount: number, backend: string, durationMs: number}>}
   */
  async evaluateScalarFieldGrid(options = {}) {
    if (this._destroyed) {
      throw new Error("SensorManager is destroyed.");
    }
    return evaluateScalarFieldGridOnManager(this, options);
  }

  /**
   * Requête unitaire asynchrone GPGPU utilisée par `DetailedSensor.prototype.viewOf()`.
   * Utilise directement le même pipeline VRAM (`GpuVisibilityQuery`) que
   * `queryVisibilityBatch()` sans nécessiter de miroir CPU en mémoire.
   */
  async querySensorPoint(sensor, target, options = {}) {
    if (this._destroyed || !sensor || !target) {
      return null;
    }
    const sensorIdx = this._sensors.indexOf(sensor);
    if (sensorIdx < 0) {
      return null;
    }
    if (options.flushDirty !== false) {
      await this.updateDirtyPages({
        time: options.time,
        forceBackend: options.forceBackend,
      });
    } else {
      this._ensureLbvh(options.time);
      this._syncMetadata();
    }

    const res = await this._queryEngine.queryBatch(
      [sensor],
      [{ position: target, id: options.targetId ?? null }],
      {
        ...options,
        sensorOffset: sensorIdx,
        registry: this._registry,
        lbvh: this._lbvh,
        terrainField: this._terrainField,
        ellipsoid: this._ellipsoidOcclusion,
      },
    );
    const inVolume = res.inVolume[0] === 1;
    const occluded = res.occluded[0] === 1;
    if (!inVolume && !occluded) {
      return null;
    }
    const occludedKind = res.occludedKind[0];
    return {
      sensor,
      distance: res.distance[0],
      inVolume,
      occluded,
      occludedBy: OCCLUDED_BY_LABEL[occludedKind] ?? null,
      occludedKind,
      hitDistance: res.hitDistance[0],
      backend: res.backend,
    };
  }

  /**
   * Computes theoretical, visible (unoccluded), and occluded volumes (in m³)
   * for a registered sensor from its VRAM Mega-Atlas page.
   *
   * @param {object} sensor `DetailedSensor` instance.
   * @param {object} [options]
   * @param {boolean} [options.flushDirty=true]
   * @param {object} [options.time]
   * @param {"webgpu"|"webgl2"|"cpu"} [options.forceBackend]
   * @returns {Promise<object|null>}
   */
  async computeSensorVolume(sensor, options = {}) {
    if (this._destroyed || !sensor || !this._sensors.includes(sensor)) {
      return null;
    }
    if (options.flushDirty !== false) {
      await this.updateDirtyPages({
        time: options.time,
        forceBackend: options.forceBackend,
      });
    }
    const page = this._atlas.getPage(sensor);
    if (!page) {
      return null;
    }

    const pageSize = page.width;
    let rgbaBytes = page.cpuMirror || null;
    if (!rgbaBytes) {
      const gl = getWebGl2Context(this._scene);
      const tex = this._atlas.getCesiumTexture();
      const glTex = getNativeTextureHandle(tex);
      if (gl && glTex) {
        const fbo = gl.createFramebuffer();
        const prevReadFbo = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(
          gl.READ_FRAMEBUFFER,
          gl.COLOR_ATTACHMENT0,
          gl.TEXTURE_2D,
          glTex,
          0,
        );
        try {
          rgbaBytes = await this._readback.readWebGl2Framebuffer(gl, {
            x: page.x,
            y: page.y,
            width: pageSize,
            height: page.height,
            framebuffer: fbo,
          });
        } finally {
          gl.bindFramebuffer(gl.READ_FRAMEBUFFER, prevReadFbo);
          gl.deleteFramebuffer(fbo);
        }
      }
    }

    return computeSensorVolumeFromAtlas(sensor, rgbaBytes, pageSize);
  }

  /**
   * Analyse les **zones d'ombre** à l'intérieur d'un polygone géographique
   * plaqué au sol à la hauteur `options.height` (AGL par défaut) par rapport à
   * tous les senseurs enregistrés dans ce gestionnaire.
   *
   * Prend automatiquement en compte tous les occulteurs actifs sur le
   * gestionnaire (ellipsoïde WGS84, entités / glTF concaves, relief terrain
   * Max-Pyramid Hi-Z et 3D Tiles `b3dm`/`glb`) via le même pipeline GPGPU que
   * `queryVisibilityBatch()` et `DetailedSensor.prototype.viewOf()`.
   *
   * @param {Array<object|number[]>|object} polygon Polygone (`Cartesian3[]`,
   *   `Cartographic[]`, `[lonDeg, latDeg][]` ou `Cesium.PolygonHierarchy`).
   * @param {object} [options]
   * @param {number} [options.height=0] Hauteur (m) au-dessus du sol (`relative_to_ground`) ou absolue (`absolute`).
   * @param {"relative_to_ground"|"absolute"} [options.heightReference="relative_to_ground"]
   * @param {number} [options.resolution] Pas de grille souhaité en mètres.
   * @param {number} [options.gridWidth] Largeur explicite de la grille d'analyse.
   * @param {number} [options.gridHeight] Hauteur explicite de la grille d'analyse.
   * @param {number} [options.maxCells=65536] Plafond de cellules.
   * @param {number} [options.minCoverage=1] Couverture minimale requise (sinon zone d'ombre).
   * @param {boolean} [options.extractPolygons=true] Extrait les polygones vectoriels de chaque zone d'ombre.
   * @param {Array<object>} [options.sensors] Sous-ensemble de senseurs à évaluer.
   * @param {boolean} [options.includeHidden=false] Inclut les senseurs masqués.
   * @param {boolean} [options.flushDirty=true] Recuit les pages d'atlas sales avant l'analyse.
   * @param {Function} [options.elevationSampler] Échantillonneur sol personnalisé `(lonRad, latRad) => number`.
   * @param {object} [options.time] Instant Cesium `JulianDate`.
   * @param {"webgpu"|"webgl2"|"cpu"} [options.forceBackend] Forçage de backend.
   * @returns {Promise<object>} `{ backend, height, heightReference, resolutionMeters, rectangle, grid, summary, shadowZones }`.
   */
  async analyzeShadowZones(polygon, options = {}) {
    return analyzeShadowZonesOnManager(this, polygon, options);
  }

  getStats() {
    return {
      backend: this.getBackend(),
      sensorCount: this._sensors.length,
      dirtyPages: this._atlas.dirtyCount,
      occluderCount: this._registry.count,
      tiles3d: this._tiles3d.getStats(),
      hasTerrain: Boolean(this._terrainField?.sampledCount),
    };
  }

  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._removePreRender?.();
    this._removeCameraMoveStart?.();
    this._removeCameraMoveEnd?.();
    this._removeRegistryListener?.();
    this._removeTiles3dListener?.();
    this.detachGlobe();

    for (let i = 0; i < this._sensors.length; i++) {
      if (this._sensors[i]._manager === this) {
        this._sensors[i]._manager = null;
      }
    }
    this._sensors.length = 0;
    this._sensorSet.clear();
    this._sensorVersions.clear();

    this._destroyRenderStage();

    this._queryEngine.destroy();
    this._entityRunner.destroy();
    this._terrainRunner.destroy();
    this._tiles3d.destroy();
    this._terrainField?.destroy();
    this._attenuationField?.destroy();
    this._attenuationField = null;
    this._registry.destroy();
    this._gridEvalCache?.destroy?.();
    this._gridEvalCache = null;
    this._gainLut.destroy();
    this._metadata.destroy();
    this._atlas.destroy();
    this._readback.destroy();
    if (this._ownsGpuManager) {
      this._gpuManager.destroy();
    }
    this._scene = null;
    this._context = null;
    this._gl = null;
  }
}
