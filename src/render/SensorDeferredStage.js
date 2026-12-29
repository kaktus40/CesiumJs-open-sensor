/**
 * Single clustered/tiled (`16 x 16` px) `Cesium.PostProcessStage` for ground and
 * 3D Tiles footprints, exact intersection edges, N-coverage heatmaps, weighted
 * scalar fields, and viewshed rendering.
 *
 * - Reads `uniform sampler2D depthTexture;` (globe + 3D Tiles + opaque entities)
 *   via `czm_readDepth` + `czm_screenToEyeCoordinates` + sub-millimeter `RTC`
 *   reconstruction (`u_cameraHi`, `u_cameraLo`).
 * - Short-circuits cleanly (`stage.enabled = false`) outside `SceneMode.SCENE3D`.
 *
 * @module render/SensorDeferredStage
 */

import { getCesium } from "../cesium.js";
import {
  getGlobeDepthTexture,
  getViewportDimensions,
} from "../cesiumAdapter.js";
import { splitVec3 } from "../gpu/PrecisionRtcDf64.js";
import {
  FALLOFF_SCALE,
  RENDER_MODE,
  SENSOR_DEFERRED_FRAG_GLSL,
  buildDeferredFragmentShader,
  falloffScaleToInt,
  renderModeToInt,
} from "../gpu/shaders/sensorDeferredStage.shaders.js";
import { validateCustomFieldHook } from "./FieldHookContract.js";
import {
  bakeColorRampBytes,
  normalizeColorRampInterpolation,
  normalizeFieldOpacity,
  normalizeFieldParams,
  normalizeObserverHeightOffsetM,
  normalizeObserverHeightReference,
  normalizePcfTaps,
  normalizePcssScale,
} from "./FieldRampUtils.js";
import { ScreenTileClusterer } from "./ScreenTileClusterer.js";

export {
  FALLOFF_SCALE,
  RENDER_MODE,
  SENSOR_DEFERRED_FRAG_GLSL,
  bakeColorRampBytes,
  buildDeferredFragmentShader,
  normalizeColorRampInterpolation,
  normalizeFieldOpacity,
  normalizeFieldParams,
};

/**
 * Single deferred `PostProcessStage` managing footprints, intersection lines,
 * heatmaps, weighted scalar fields, and viewshed rendering in 3D scenes.
 */

export class SensorDeferredStage {
  /**
   * @param {object} options
   * @param {object} options.scene `Cesium.Scene` instance.
   * @param {object} options.atlas `SensorVisibilityAtlas` instance.
   * @param {object} options.metadata `SensorMetadataTexture` instance.
   * @param {Function} options.getSensors Provider returning active sensors in metadata row order.
   * @param {string} [options.renderMode=RENDER_MODE.FOOTPRINT]
   * @param {number} [options.heatmapMax=5]
   * @param {number} [options.tileSize=16]
   */
  constructor(options = {}) {
    if (!options.scene || !options.atlas || !options.metadata) {
      throw new Error(
        "SensorDeferredStage requires scene, atlas, and metadata.",
      );
    }
    const Cesium = getCesium();
    const {
      Cartesian2,
      Cartesian3,
      Cartesian4,
      PixelDatatype,
      PixelFormat,
      PostProcessStage,
      Sampler,
      SceneMode,
      Texture,
      TextureMagnificationFilter,
      TextureMinificationFilter,
      TextureWrap,
    } = Cesium;

    this._scene = options.scene;
    this._atlas = options.atlas;
    this._metadata = options.metadata;
    this._getSensors =
      typeof options.getSensors === "function" ? options.getSensors : () => [];

    this._renderMode = options.renderMode || RENDER_MODE.FOOTPRINT;
    this._heatmapMax = Math.max(1, options.heatmapMax || 5);
    this._enabled = options.enabled !== false;
    this._pcfEnabled = Boolean(options.pcfEnabled);
    this._pcfRadius = Number.isFinite(options.pcfRadius)
      ? Math.max(0.5, Number(options.pcfRadius))
      : 1.25;
    this._pcfTaps = normalizePcfTaps(options.pcfTaps);
    this._pcssEnabled = Boolean(options.pcssEnabled);
    this._pcssScale = normalizePcssScale(options.pcssScale);
    this._observerHeightOffsetM = normalizeObserverHeightOffsetM(
      options.observerHeightOffsetM,
    );
    this._observerHeightReference = normalizeObserverHeightReference(
      options.observerHeightReference,
    );
    this._Vec4Ctor =
      Cartesian4 ||
      function Vec4(x, y, z, w) {
        this.x = x;
        this.y = y;
        this.z = z;
        this.w = w;
      };
    this._viewshedVisibleColor = this._toVec4(
      options.viewshedVisibleColor,
      [0.15, 0.85, 0.35, 0.45],
    );
    this._viewshedOccludedColor = this._toVec4(
      options.viewshedOccludedColor,
      [0.9, 0.18, 0.18, 0.45],
    );
    this._viewshedOutOfRangeColor = this._toVec4(
      options.viewshedOutOfRangeColor,
      [0.55, 0.55, 0.6, 0.0],
    );
    this._falloffScale =
      options.falloffScale === FALLOFF_SCALE.LOG
        ? FALLOFF_SCALE.LOG
        : FALLOFF_SCALE.POWER;
    this._fieldNormalization =
      options.fieldNormalization === "log10" ? "log10" : "linear";
    this._fieldOpacity = normalizeFieldOpacity(options.fieldOpacity);
    const fp = normalizeFieldParams(options.fieldParams);
    this._fieldParams = new Cartesian4(fp[0], fp[1], fp[2], fp[3]);
    this._colorRamp = Array.isArray(options.colorRamp)
      ? options.colorRamp
      : null;
    this._colorRampInterpolation = normalizeColorRampInterpolation(
      options.colorRampInterpolation,
    );
    this._colorRampBytes = bakeColorRampBytes(this._colorRamp);
    this._colorRampTex = null;
    this._colorRampDirty = Boolean(this._colorRampBytes);
    this._colorRampFilterDirty = false;
    this._fieldMin = Number.isFinite(options.fieldMin)
      ? Number(options.fieldMin)
      : 0.0;
    this._fieldMax = Number.isFinite(options.fieldMax)
      ? Number(options.fieldMax)
      : 1.0;
    this._fieldThreshold = Number.isFinite(options.fieldThreshold)
      ? Number(options.fieldThreshold)
      : -1e30;
    this._belowThresholdColor = this._toVec4(
      options.belowThresholdColor,
      [0.25, 0.25, 0.3, 0.0],
    );
    this._customField = validateCustomFieldHook(options.customField);
    this._gainLut = options.gainLut || null;
    this._getTerrainField = options.getTerrainField || (() => null);
    this._getAttenuationField = options.getAttenuationField || (() => null);
    this._getAttenuationSteps = options.getAttenuationSteps || (() => 12);
    this._dummyRect = { x: 0, y: 0, z: 0, w: 0 };
    this._terrainRectUniform = { x: 0, y: 0, z: 0, w: 0 };
    this._attenRectUniform = { x: 0, y: 0, z: 0, w: 0 };

    const maxSensorsPerTile = Math.max(
      1,
      Math.min(256, Math.floor(Number(options.maxSensorsPerTile) || 64)),
    );
    this._clusterer = new ScreenTileClusterer({
      tileSize: options.tileSize,
      maxSensorsPerTile,
    });
    this._cameraHi = new Cartesian3();
    this._cameraLo = new Cartesian3();
    this._viewportSize = new Cartesian2(1, 1);
    this._tileGridSize = new Cartesian2(1, 1);
    this._scratchHi = new Float32Array(3);
    this._scratchLo = new Float32Array(3);
    this._dummyRgba8 = null;
    this._dummyRgba32f = null;
    this._destroyed = false;

    const ensureDummies = () => {
      const ctx = this._scene.context;
      if (!ctx) {
        return;
      }
      if (!this._dummyRgba8 || this._dummyRgba8.isDestroyed?.()) {
        this._dummyRgba8 = new Texture({
          context: ctx,
          width: 1,
          height: 1,
          pixelFormat: PixelFormat.RGBA,
          pixelDatatype: PixelDatatype.UNSIGNED_BYTE,
          flipY: false,
          sampler: new Sampler({
            wrapS: TextureWrap.CLAMP_TO_EDGE,
            wrapT: TextureWrap.CLAMP_TO_EDGE,
            minificationFilter: TextureMinificationFilter.NEAREST,
            magnificationFilter: TextureMagnificationFilter.NEAREST,
          }),
          source: {
            width: 1,
            height: 1,
            arrayBufferView: new Uint8Array([0, 0, 0, 0]),
          },
        });
      }
      if (!this._dummyRgba32f || this._dummyRgba32f.isDestroyed?.()) {
        this._dummyRgba32f = new Texture({
          context: ctx,
          width: 1,
          height: 1,
          pixelFormat: PixelFormat.RGBA,
          pixelDatatype: PixelDatatype.FLOAT,
          flipY: false,
          sampler: new Sampler({
            wrapS: TextureWrap.CLAMP_TO_EDGE,
            wrapT: TextureWrap.CLAMP_TO_EDGE,
            minificationFilter: TextureMinificationFilter.NEAREST,
            magnificationFilter: TextureMagnificationFilter.NEAREST,
          }),
          source: {
            width: 1,
            height: 1,
            arrayBufferView: new Float32Array([0, 0, 0, 0]),
          },
        });
      }
    };

    ensureDummies();

    this._stage = new PostProcessStage({
      name: options.name || "open_sensor_deferred_stage",
      fragmentShader: buildDeferredFragmentShader(
        maxSensorsPerTile,
        this._customField,
      ),
      uniforms: {
        u_atlasTex: () => {
          ensureDummies();
          return this._atlas.getCesiumTexture() || this._dummyRgba8;
        },
        u_metadataTex: () => {
          ensureDummies();
          return this._metadata.getCesiumTexture() || this._dummyRgba32f;
        },
        u_tileMetaTex: () => {
          ensureDummies();
          return this._clusterer.metaTexture || this._dummyRgba32f;
        },
        u_tileIndicesTex: () => {
          ensureDummies();
          return this._clusterer.indicesTexture || this._dummyRgba32f;
        },
        u_globeDepthTex: () => {
          ensureDummies();
          return getGlobeDepthTexture(this._scene) || this._dummyRgba8;
        },
        u_gainLutTex: () => {
          ensureDummies();
          return this._gainLut?.getCesiumTexture?.() || this._dummyRgba32f;
        },
        u_cameraHi: () => this._cameraHi,
        u_cameraLo: () => this._cameraLo,
        u_viewportSize: () => this._viewportSize,
        u_tileGridSize: () => this._tileGridSize,
        u_tileSize: () => this._clusterer.tileSize,
        u_indexTexWidth: () => this._clusterer.indexTextureWidth,
        u_renderMode: () => renderModeToInt(this._renderMode),
        u_heatmapMax: () => this._heatmapMax,
        u_atlasTexelSize: () => 1.0 / Math.max(1, this._atlas.size),
        u_pcfEnabled: () => (this._pcfEnabled ? 1 : 0),
        u_pcfRadius: () => this._pcfRadius,
        u_pcfTaps: () => this._pcfTaps,
        u_pcssEnabled: () => (this._pcssEnabled ? 1 : 0),
        u_pcssScale: () => this._pcssScale,
        u_observerHeightOffsetM: () => this._observerHeightOffsetM,
        u_observerHeightReference: () =>
          this._observerHeightReference === "terrain" ? 1 : 0,
        u_viewshedVisibleColor: () => this._viewshedVisibleColor,
        u_viewshedOccludedColor: () => this._viewshedOccludedColor,
        u_viewshedOutOfRangeColor: () => this._viewshedOutOfRangeColor,
        u_falloffScale: () => falloffScaleToInt(this._falloffScale),
        u_fieldNormalization: () =>
          this._fieldNormalization === "log10" ? 1 : 0,
        u_fieldOpacity: () => this._fieldOpacity,
        u_fieldParams: () => this._fieldParams,
        u_colorRampTex: () => {
          ensureDummies();
          return this._colorRampTex || this._dummyRgba8;
        },
        u_hasColorRamp: () =>
          this._colorRampTex && this._colorRampBytes ? 1 : 0,
        u_fieldMin: () => this._fieldMin,
        u_fieldMax: () => this._fieldMax,
        u_fieldThreshold: () => this._fieldThreshold,
        u_belowThresholdColor: () => this._belowThresholdColor,
        u_terrainTex: () => {
          ensureDummies();
          const tf = this._getTerrainField();
          return (
            (tf && tf.sampledCount > 0 ? tf.getCesiumTexture?.() : null) ||
            this._dummyRgba32f
          );
        },
        u_hasTerrain: () => {
          const tf = this._getTerrainField();
          return tf && tf.sampledCount > 0 && tf.getCesiumTexture?.() ? 1 : 0;
        },
        u_terrainRect: () => {
          const tf = this._getTerrainField();
          if (tf && tf.sampledCount > 0 && tf.rectangle) {
            this._terrainRectUniform.x = tf.rectangle.west;
            this._terrainRectUniform.y = tf.rectangle.south;
            this._terrainRectUniform.z = tf.rectangle.east;
            this._terrainRectUniform.w = tf.rectangle.north;
            return this._terrainRectUniform;
          }
          return this._dummyRect;
        },
        u_attenuationTex: () => {
          ensureDummies();
          const af = this._getAttenuationField();
          return (
            (af && af.sampledCount > 0 ? af.getCesiumTexture?.() : null) ||
            this._dummyRgba32f
          );
        },
        u_hasAttenuation: () => {
          const af = this._getAttenuationField();
          return af && af.sampledCount > 0 && af.getCesiumTexture?.() ? 1 : 0;
        },
        u_attenuationRect: () => {
          const af = this._getAttenuationField();
          if (af && af.sampledCount > 0 && af.rectangle) {
            this._attenRectUniform.x = af.rectangle.west;
            this._attenRectUniform.y = af.rectangle.south;
            this._attenRectUniform.z = af.rectangle.east;
            this._attenRectUniform.w = af.rectangle.north;
            return this._attenRectUniform;
          }
          return this._dummyRect;
        },
        u_attenuationSteps: () => this._getAttenuationSteps(),
      },
    });
    this._stage.enabled = false;
    this._scene.postProcessStages.add(this._stage);

    this._removePreRender = this._scene.preRender.addEventListener(() => {
      this._onPreRender(SceneMode);
    });
  }

  get stage() {
    return this._stage;
  }

  get clusterer() {
    return this._clusterer;
  }

  get enabled() {
    return this._enabled;
  }

  set enabled(val) {
    this._enabled = Boolean(val);
    if (!this._enabled && this._stage) {
      this._stage.enabled = false;
    }
    this._scene?.requestRender?.();
  }

  get renderMode() {
    return this._renderMode;
  }

  set renderMode(mode) {
    this._renderMode = mode || RENDER_MODE.FOOTPRINT;
    this._scene?.requestRender?.();
  }

  get heatmapMax() {
    return this._heatmapMax;
  }

  set heatmapMax(val) {
    this._heatmapMax = Math.max(1, Number(val) || 1);
    this._scene?.requestRender?.();
  }

  get pcfEnabled() {
    return this._pcfEnabled;
  }

  get fieldNormalization() {
    return this._fieldNormalization;
  }

  set fieldNormalization(mode) {
    this._fieldNormalization = mode === "log10" ? "log10" : "linear";
    this._scene?.requestRender?.();
  }

  /**
   * Overlay blend opacity for `HEATMAP`, `WEIGHTED_MAX`, and `WEIGHTED_SUM` in `[0.0, 1.0]`.
   *
   * @returns {number}
   */
  get fieldOpacity() {
    return this._fieldOpacity;
  }

  /**
   * Updates `u_fieldOpacity` immediately without recompiling shaders or rebuilding the atlas.
   *
   * @param {number} val
   */
  set fieldOpacity(val) {
    this._fieldOpacity = normalizeFieldOpacity(val);
    this._scene?.requestRender?.();
  }

  /**
   * Global 4-float runtime parameters exposed as `OpenSensorFieldSample.fieldParams`.
   *
   * @returns {Array<number>}
   */
  get fieldParams() {
    return [
      this._fieldParams.x,
      this._fieldParams.y,
      this._fieldParams.z,
      this._fieldParams.w,
    ];
  }

  /**
   * Updates `u_fieldParams` immediately without recompiling shaders.
   *
   * @param {Array<number>|Float32Array|{x:number,y:number,z:number,w:number}|null} val
   */
  set fieldParams(val) {
    const fp = normalizeFieldParams(val);
    this._fieldParams.x = fp[0];
    this._fieldParams.y = fp[1];
    this._fieldParams.z = fp[2];
    this._fieldParams.w = fp[3];
    this._scene?.requestRender?.();
  }

  /**
   * Custom heatmap color ramp stops (`Array<{stop, color}> | null`).
   *
   * @returns {Array<{stop: number, color: unknown}>|null}
   */
  get colorRamp() {
    return this._colorRamp;
  }

  /**
   * Updates the `1x256` `RGBA8` color ramp texture without recompiling shaders.
   *
   * @param {Array<{stop: number, color: unknown}>|null} stops
   */
  set colorRamp(stops) {
    this._colorRamp = Array.isArray(stops) ? stops : null;
    this._colorRampBytes = bakeColorRampBytes(this._colorRamp);
    this._colorRampDirty = true;
    this._scene?.requestRender?.();
  }

  /**
   * Sampling mode for `colorRamp` (`"linear"` default, or `"nearest"` for crisp stepped bands).
   *
   * @returns {"linear"|"nearest"}
   */
  get colorRampInterpolation() {
    return this._colorRampInterpolation;
  }

  /**
   * Updates the `colorRamp` texture sampling filter (`"linear"` | `"nearest"`).
   *
   * @param {"linear"|"nearest"} mode
   */
  set colorRampInterpolation(mode) {
    const next = normalizeColorRampInterpolation(mode);
    if (next !== this._colorRampInterpolation) {
      this._colorRampInterpolation = next;
      this._colorRampFilterDirty = true;
      this._colorRampDirty = true;
      this._scene?.requestRender?.();
    }
  }

  set pcfEnabled(val) {
    this._pcfEnabled = Boolean(val);
    this._scene?.requestRender?.();
  }

  get pcfRadius() {
    return this._pcfRadius;
  }

  set pcfRadius(val) {
    if (Number.isFinite(val)) {
      this._pcfRadius = Math.max(0.5, Number(val));
      this._scene?.requestRender?.();
    }
  }

  /**
   * PCF kernel size (`4`, `9` 3x3 Gaussian, or `12` rotated Poisson disk).
   *
   * @returns {4|9|12}
   */
  get pcfTaps() {
    return this._pcfTaps;
  }

  /**
   * Updates `pcfTaps` (`4 | 9 | 12`) with zero shader recompilation.
   *
   * @param {number} val
   */
  set pcfTaps(val) {
    this._pcfTaps = normalizePcfTaps(val);
    this._scene?.requestRender?.();
  }

  /**
   * Enables distance-adaptive Percentage-Closer Soft Shadows (`PCSS`).
   *
   * @returns {boolean}
   */
  get pcssEnabled() {
    return this._pcssEnabled;
  }

  /**
   * Toggles `PCSS` distance-adaptive penumbra expansion.
   *
   * @param {boolean} val
   */
  set pcssEnabled(val) {
    this._pcssEnabled = Boolean(val);
    this._scene?.requestRender?.();
  }

  /**
   * Penumbra expansion scale for `PCSS` (`3.0` default, clamped `[0.0, 20.0]`).
   *
   * @returns {number}
   */
  get pcssScale() {
    return this._pcssScale;
  }

  /**
   * Updates `pcssScale` (`[0.0, 20.0]`).
   *
   * @param {number} val
   */
  set pcssScale(val) {
    this._pcssScale = normalizePcssScale(val);
    this._scene?.requestRender?.();
  }

  /**
   * Vertical height offset in meters (`>= 0`, default `0`) added along the local up vector
   * when evaluating deferred coverage/visibility above the surface.
   *
   * @returns {number}
   */
  get observerHeightOffsetM() {
    return this._observerHeightOffsetM;
  }

  /**
   * Updates `observerHeightOffsetM` (`>= 0` m) with zero atlas rebuild or shader recompilation.
   *
   * @param {number} val
   */
  set observerHeightOffsetM(val) {
    this._observerHeightOffsetM = normalizeObserverHeightOffsetM(val);
    this._scene?.requestRender?.();
  }

  /**
   * Reference frame for `observerHeightOffsetM` (`"surface"` default, or `"terrain"`).
   *
   * @returns {"surface"|"terrain"}
   */
  get observerHeightReference() {
    return this._observerHeightReference;
  }

  /**
   * Updates `observerHeightReference` (`"surface"` | `"terrain"`).
   *
   * @param {"surface"|"terrain"} val
   */
  set observerHeightReference(val) {
    this._observerHeightReference = normalizeObserverHeightReference(val);
    this._scene?.requestRender?.();
  }

  get viewshedVisibleColor() {
    return this._viewshedVisibleColor;
  }

  set viewshedVisibleColor(color) {
    this._viewshedVisibleColor = this._toVec4(
      color,
      [0.15, 0.85, 0.35, 0.45],
      this._viewshedVisibleColor,
    );
    this._scene?.requestRender?.();
  }

  get viewshedOccludedColor() {
    return this._viewshedOccludedColor;
  }

  set viewshedOccludedColor(color) {
    this._viewshedOccludedColor = this._toVec4(
      color,
      [0.9, 0.18, 0.18, 0.45],
      this._viewshedOccludedColor,
    );
    this._scene?.requestRender?.();
  }

  get falloffScale() {
    return this._falloffScale;
  }

  set falloffScale(scale) {
    this._falloffScale =
      scale === FALLOFF_SCALE.LOG ? FALLOFF_SCALE.LOG : FALLOFF_SCALE.POWER;
    this._scene?.requestRender?.();
  }

  get fieldMin() {
    return this._fieldMin;
  }

  set fieldMin(val) {
    if (Number.isFinite(val)) {
      this._fieldMin = Number(val);
      this._scene?.requestRender?.();
    }
  }

  get fieldMax() {
    return this._fieldMax;
  }

  set fieldMax(val) {
    if (Number.isFinite(val)) {
      this._fieldMax = Number(val);
      this._scene?.requestRender?.();
    }
  }

  get fieldThreshold() {
    return this._fieldThreshold;
  }

  set fieldThreshold(val) {
    if (Number.isFinite(val)) {
      this._fieldThreshold = Number(val);
      this._scene?.requestRender?.();
    }
  }

  get belowThresholdColor() {
    return this._belowThresholdColor;
  }

  set belowThresholdColor(color) {
    this._belowThresholdColor = this._toVec4(
      color,
      [0.25, 0.25, 0.3, 0.0],
      this._belowThresholdColor,
    );
    this._scene?.requestRender?.();
  }

  get viewshedOutOfRangeColor() {
    return this._viewshedOutOfRangeColor;
  }

  set viewshedOutOfRangeColor(color) {
    this._viewshedOutOfRangeColor = this._toVec4(
      color,
      [0.55, 0.55, 0.6, 0.0],
      this._viewshedOutOfRangeColor,
    );
    this._scene?.requestRender?.();
  }

  _toVec4(color, fallback, target = null) {
    const out =
      target ||
      new this._Vec4Ctor(fallback[0], fallback[1], fallback[2], fallback[3]);
    if (!color) {
      out.x = fallback[0];
      out.y = fallback[1];
      out.z = fallback[2];
      out.w = fallback[3];
      return out;
    }
    if (Array.isArray(color)) {
      out.x = Number.isFinite(color[0]) ? color[0] : fallback[0];
      out.y = Number.isFinite(color[1]) ? color[1] : fallback[1];
      out.z = Number.isFinite(color[2]) ? color[2] : fallback[2];
      out.w = Number.isFinite(color[3]) ? color[3] : fallback[3];
      return out;
    }
    out.x = Number.isFinite(color.red)
      ? color.red
      : Number.isFinite(color.x)
        ? color.x
        : fallback[0];
    out.y = Number.isFinite(color.green)
      ? color.green
      : Number.isFinite(color.y)
        ? color.y
        : fallback[1];
    out.z = Number.isFinite(color.blue)
      ? color.blue
      : Number.isFinite(color.z)
        ? color.z
        : fallback[2];
    out.w = Number.isFinite(color.alpha)
      ? color.alpha
      : Number.isFinite(color.w)
        ? color.w
        : fallback[3];
    return out;
  }

  isDestroyed() {
    return this._destroyed;
  }

  _onPreRender(SceneMode) {
    if (this._destroyed || !this._stage) {
      return;
    }
    const scene = this._scene;
    // Court-circuit propre hors SceneMode.SCENE3D
    if (!this._enabled || scene.mode !== SceneMode.SCENE3D) {
      this._stage.enabled = false;
      return;
    }

    const sensors = this._getSensors();
    if (!sensors || sensors.length === 0) {
      this._stage.enabled = false;
      return;
    }

    const ctx = scene.context;
    const { width: vw, height: vh } = getViewportDimensions(scene);
    const cam = scene.camera;

    this._metadata.syncToCesiumContext(ctx);
    const tf = this._getTerrainField();
    if (tf && tf.sampledCount > 0) {
      tf.syncToCesiumContext?.(ctx);
    }
    const af = this._getAttenuationField();
    if (af && af.sampledCount > 0) {
      af.syncToCesiumContext?.(ctx);
    }
    this._syncColorRampTexture(ctx);
    const stats = this._clusterer.cluster(sensors, {
      viewMatrix: cam.viewMatrix,
      projectionMatrix: cam.frustum.projectionMatrix,
      viewportWidth: vw,
      viewportHeight: vh,
      near: cam.frustum.near || 1.0,
    });
    if (stats.activeSensors === 0) {
      this._stage.enabled = false;
      return;
    }
    this._clusterer.syncToCesiumContext(ctx);

    splitVec3(cam.positionWC, this._scratchHi, this._scratchLo);
    this._cameraHi.x = this._scratchHi[0];
    this._cameraHi.y = this._scratchHi[1];
    this._cameraHi.z = this._scratchHi[2];
    this._cameraLo.x = this._scratchLo[0];
    this._cameraLo.y = this._scratchLo[1];
    this._cameraLo.z = this._scratchLo[2];
    this._viewportSize.x = vw;
    this._viewportSize.y = vh;
    this._tileGridSize.x = stats.tilesX;
    this._tileGridSize.y = stats.tilesY;

    this._stage.enabled = true;
  }

  _syncColorRampTexture(context) {
    if (!this._colorRampDirty) {
      return;
    }
    this._colorRampDirty = false;
    if (!this._colorRampBytes) {
      this._colorRampFilterDirty = false;
      if (this._colorRampTex && !this._colorRampTex.isDestroyed?.()) {
        this._colorRampTex.destroy();
      }
      this._colorRampTex = null;
      return;
    }
    const {
      PixelDatatype,
      PixelFormat,
      Sampler,
      Texture,
      TextureMagnificationFilter,
      TextureMinificationFilter,
      TextureWrap,
    } = getCesium();
    if (this._colorRampFilterDirty) {
      this._colorRampFilterDirty = false;
      if (this._colorRampTex && !this._colorRampTex.isDestroyed?.()) {
        this._colorRampTex.destroy();
      }
      this._colorRampTex = null;
    }
    const filter =
      this._colorRampInterpolation === "nearest"
        ? TextureMagnificationFilter.NEAREST
        : TextureMagnificationFilter.LINEAR;
    const minFilter =
      this._colorRampInterpolation === "nearest"
        ? TextureMinificationFilter.NEAREST
        : TextureMinificationFilter.LINEAR;
    if (!this._colorRampTex || this._colorRampTex.isDestroyed?.()) {
      this._colorRampTex = new Texture({
        context,
        width: 256,
        height: 1,
        pixelFormat: PixelFormat.RGBA,
        pixelDatatype: PixelDatatype.UNSIGNED_BYTE,
        flipY: false,
        sampler: new Sampler({
          wrapS: TextureWrap.CLAMP_TO_EDGE,
          wrapT: TextureWrap.CLAMP_TO_EDGE,
          minificationFilter: minFilter,
          magnificationFilter: filter,
        }),
        source: {
          width: 256,
          height: 1,
          arrayBufferView: this._colorRampBytes,
        },
      });
    } else {
      this._colorRampTex.copyFrom({
        source: {
          width: 256,
          height: 1,
          arrayBufferView: this._colorRampBytes,
        },
      });
    }
  }

  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._removePreRender?.();
    this._removePreRender = null;
    if (this._stage && this._scene?.postProcessStages) {
      try {
        this._scene.postProcessStages.remove(this._stage);
      } catch {
        // Déjà retiré lors de la destruction de la scène
      }
    }
    this._stage = null;
    this._clusterer.destroy();
    if (this._dummyRgba8 && !this._dummyRgba8.isDestroyed?.()) {
      this._dummyRgba8.destroy();
    }
    if (this._dummyRgba32f && !this._dummyRgba32f.isDestroyed?.()) {
      this._dummyRgba32f.destroy();
    }
    if (this._colorRampTex && !this._colorRampTex.isDestroyed?.()) {
      this._colorRampTex.destroy();
    }
    this._dummyRgba8 = null;
    this._dummyRgba32f = null;
    this._colorRampTex = null;
    this._scene = null;
  }
}
