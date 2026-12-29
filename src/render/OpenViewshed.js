/**
 * High-level real-time 3D Viewshed facade (`OpenViewshed`) built on top of
 * `DetailedSensor`, `SensorManager`, and `SensorDeferredStage`.
 *
 * Provides a concise, ergonomic API for visibility analysis over quantized-mesh
 * terrain, 3D Tiles, and scene entities with configurable horizontal/vertical
 * field of view, min/max range, visible/occluded/out-of-range colors, opacity,
 * and Percentage-Closer Filtering (PCF) edge smoothing.
 *
 * @module render/OpenViewshed
 */

import { getCesium } from "../cesium.js";
import { DetailedSensor } from "../core/DetailedSensor.js";
import { SensorManager } from "../core/SensorManager.js";
import {
  normalizeObserverHeightOffsetM,
  normalizeObserverHeightReference,
  normalizePcfTaps,
  normalizePcssScale,
} from "./FieldRampUtils.js";
import { RENDER_MODE } from "./SensorDeferredStage.js";

const DEG_TO_RAD = Math.PI / 180.0;

/**
 * Builds a right-handed 4x4 local-to-ECEF model matrix where the sensor's `+Z`
 * boresight points along `(azimuthDeg, elevationDeg)` in the local
 * East-North-Up (ENU) frame, rotated by `rollDeg` around the boresight.
 *
 * @param {object} origin ECEF `Cartesian3` position in meters.
 * @param {number} azimuthDeg Azimuth clockwise from North in degrees.
 * @param {number} elevationDeg Elevation above the local horizon in degrees.
 * @param {number} rollDeg Roll around the sensor boresight in degrees.
 * @param {object} [result] Optional `Matrix4` target.
 * @returns {object} `Cesium.Matrix4` local-to-world transform.
 */
export function buildViewshedModelMatrix(
  origin,
  azimuthDeg = 0,
  elevationDeg = 0,
  rollDeg = 0,
  result = undefined,
) {
  const { Matrix4, Transforms } = getCesium();
  const enu = Transforms.eastNorthUpToFixedFrame(origin);

  const az = azimuthDeg * DEG_TO_RAD;
  const el = elevationDeg * DEG_TO_RAD;
  const roll = rollDeg * DEG_TO_RAD;

  const cosEl = Math.cos(el);
  const fx = cosEl * Math.sin(az);
  const fy = cosEl * Math.cos(az);
  const fz = Math.sin(el);

  const rx0 = Math.cos(az);
  const ry0 = -Math.sin(az);
  const rz0 = 0.0;

  // Y_sensor = Z_sensor x X_sensor to maintain a right-handed basis.
  const ux0 = fy * rz0 - fz * ry0;
  const uy0 = fz * rx0 - fx * rz0;
  const uz0 = fx * ry0 - fy * rx0;

  const cosR = Math.cos(roll);
  const sinR = Math.sin(roll);
  const rx = cosR * rx0 + sinR * ux0;
  const ry = cosR * ry0 + sinR * uy0;
  const rz = cosR * rz0 + sinR * uz0;

  const ux = -sinR * rx0 + cosR * ux0;
  const uy = -sinR * ry0 + cosR * uy0;
  const uz = -sinR * rz0 + cosR * uz0;

  const localRot = new Matrix4(
    rx,
    ux,
    fx,
    0.0,
    ry,
    uy,
    fy,
    0.0,
    rz,
    uz,
    fz,
    0.0,
    0.0,
    0.0,
    0.0,
    1.0,
  );
  return Matrix4.multiply(enu, localRot, result || new Matrix4());
}

function applyOpacityToColor(color, opacity, fallbackRgb) {
  if (!color) {
    return {
      red: fallbackRgb[0],
      green: fallbackRgb[1],
      blue: fallbackRgb[2],
      alpha: opacity,
    };
  }
  if (Array.isArray(color)) {
    return {
      red: color[0],
      green: color[1],
      blue: color[2],
      alpha: color[3] !== undefined ? color[3] : opacity,
    };
  }
  return {
    red: Number.isFinite(color.red) ? color.red : fallbackRgb[0],
    green: Number.isFinite(color.green) ? color.green : fallbackRgb[1],
    blue: Number.isFinite(color.blue) ? color.blue : fallbackRgb[2],
    alpha: Number.isFinite(color.alpha) ? color.alpha : opacity,
  };
}

/**
 * Ergonomic real-time 3D Viewshed controller.
 */
export class OpenViewshed {
  /**
   * Creates a real-time 3D Viewshed instance.
   *
   * @param {object} options
   * @param {object|null} [options.scene=null] `Cesium.Scene` instance (optional in headless/Node mode).
   * @param {SensorManager} [options.manager] Optional shared `SensorManager`. When omitted, an internal manager is created and owned.
   * @param {object} options.origin Sensor origin in ECEF `Cartesian3` coordinates (meters).
   * @param {number} [options.azimuth=0] Azimuth clockwise from North (degrees).
   * @param {number} [options.elevation=0] Elevation angle above horizon (degrees, `[-90, 90]`).
   * @param {number} [options.roll=0] Roll angle around boresight (degrees).
   * @param {number} [options.fovHorizontal=90] Horizontal field of view (degrees, `(0, 180)`).
   * @param {number} [options.fovVertical=60] Vertical field of view (degrees, `(0, 180)`).
   * @param {number} [options.minRange=0] Minimum range (meters, `>= 0`).
   * @param {number} [options.maxRange=1000] Maximum range (meters, `> minRange`).
   * @param {object|number[]} [options.visibleColor] Visible zone tint (`Cesium.Color` or `[r, g, b, a]`).
   * @param {object|number[]} [options.occludedColor] Occluded zone tint (`Cesium.Color` or `[r, g, b, a]`).
   * @param {object|number[]} [options.outOfRangeColor] Out-of-range zone tint (defaults to transparent).
   * @param {number} [options.opacity=0.45] Default overlay opacity in `[0, 1]`.
   * @param {boolean} [options.pcfEnabled=true] Enables Percentage-Closer Filtering (PCF) edge smoothing.
   * @param {number} [options.pcfRadius=1.25] PCF sampling radius in atlas texels (`>= 0.5`).
   * @param {4|9|12} [options.pcfTaps=4] PCF kernel tap count (`4`, `9` 3x3 Gaussian, or `12` Poisson disk).
   * @param {boolean} [options.pcssEnabled=false] Enables distance-adaptive PCSS penumbra expansion.
   * @param {number} [options.pcssScale=3.0] PCSS penumbra expansion factor (`[0, 20]`).
   * @param {number} [options.observerHeightOffsetM=0] Observer height offset above surface/terrain in meters (`>= 0`).
   * @param {"surface"|"terrain"} [options.observerHeightReference="surface"] Reference surface for `observerHeightOffsetM`.
   * @param {boolean} [options.enabled=true] Initial visibility state.
   * @param {number} [options.lod=0] Atlas LOD tier (`0`=256px, `1`=128px, `2`=64px).
   * @param {"auto"|"webgpu"|"webgl2"|"webgl"|"cpu"} [options.backend="auto"] GPGPU backend override when creating an internal manager.
   */
  constructor(options = {}) {
    if (!options.origin) {
      throw new Error("OpenViewshed requires an `origin` Cartesian3.");
    }

    this._params = {
      origin: options.origin,
      azimuth: Number.isFinite(options.azimuth) ? Number(options.azimuth) : 0,
      elevation: Number.isFinite(options.elevation)
        ? Number(options.elevation)
        : 0,
      roll: Number.isFinite(options.roll) ? Number(options.roll) : 0,
      fovHorizontal: Number.isFinite(options.fovHorizontal)
        ? Number(options.fovHorizontal)
        : 90,
      fovVertical: Number.isFinite(options.fovVertical)
        ? Number(options.fovVertical)
        : 60,
      minRange: Number.isFinite(options.minRange)
        ? Number(options.minRange)
        : 0,
      maxRange: Number.isFinite(options.maxRange)
        ? Number(options.maxRange)
        : 1000,
      opacity: Number.isFinite(options.opacity)
        ? Math.min(1, Math.max(0, Number(options.opacity)))
        : 0.45,
      visibleColor: options.visibleColor || null,
      occludedColor: options.occludedColor || null,
      outOfRangeColor: options.outOfRangeColor || null,
      pcfEnabled: options.pcfEnabled !== false,
      pcfRadius: Number.isFinite(options.pcfRadius)
        ? Math.max(0.5, Number(options.pcfRadius))
        : 1.25,
      pcfTaps: normalizePcfTaps(options.pcfTaps),
      pcssEnabled: Boolean(options.pcssEnabled),
      pcssScale: normalizePcssScale(options.pcssScale),
      observerHeightOffsetM: normalizeObserverHeightOffsetM(
        options.observerHeightOffsetM,
      ),
      observerHeightReference: normalizeObserverHeightReference(
        options.observerHeightReference,
      ),
      lod: Number.isInteger(options.lod) ? options.lod : 0,
    };

    this._validateParams(this._params);

    this._enabled = options.enabled !== false;
    this._destroyed = false;
    this._ownsManager = !options.manager;

    const visibleRgba = applyOpacityToColor(
      this._params.visibleColor,
      this._params.opacity,
      [0.15, 0.85, 0.35],
    );
    const occludedRgba = applyOpacityToColor(
      this._params.occludedColor,
      this._params.opacity,
      [0.9, 0.18, 0.18],
    );
    const outOfRangeRgba = applyOpacityToColor(
      this._params.outOfRangeColor,
      0.0,
      [0.55, 0.55, 0.6],
    );

    if (options.manager) {
      this._manager = options.manager;
      this._manager.renderMode = RENDER_MODE.VIEWSHED;
      this._manager.pcfEnabled = this._params.pcfEnabled;
      this._manager.pcfRadius = this._params.pcfRadius;
      this._manager.pcfTaps = this._params.pcfTaps;
      this._manager.pcssEnabled = this._params.pcssEnabled;
      this._manager.pcssScale = this._params.pcssScale;
      this._manager.observerHeightOffsetM = this._params.observerHeightOffsetM;
      this._manager.observerHeightReference =
        this._params.observerHeightReference;
      this._manager.setViewshedColors({
        visibleColor: visibleRgba,
        occludedColor: occludedRgba,
        outOfRangeColor: outOfRangeRgba,
      });
    } else {
      this._manager = new SensorManager(options.scene || null, {
        renderMode: RENDER_MODE.VIEWSHED,
        showVolumes: false,
        showFootprints: true,
        backend: options.backend || "auto",
        pcfEnabled: this._params.pcfEnabled,
        pcfRadius: this._params.pcfRadius,
        pcfTaps: this._params.pcfTaps,
        pcssEnabled: this._params.pcssEnabled,
        pcssScale: this._params.pcssScale,
        observerHeightOffsetM: this._params.observerHeightOffsetM,
        observerHeightReference: this._params.observerHeightReference,
        viewshedVisibleColor: visibleRgba,
        viewshedOccludedColor: occludedRgba,
        viewshedOutOfRangeColor: outOfRangeRgba,
      });
    }

    this._sensor = this._createSensor(this._params);
    this._sensor.show = this._enabled;
    this._manager.add(this._sensor);
  }

  _validateParams(p) {
    if (!(p.fovHorizontal > 0 && p.fovHorizontal < 180)) {
      throw new Error(
        "OpenViewshed `fovHorizontal` must be strictly between 0 and 180 degrees.",
      );
    }
    if (!(p.fovVertical > 0 && p.fovVertical < 180)) {
      throw new Error(
        "OpenViewshed `fovVertical` must be strictly between 0 and 180 degrees.",
      );
    }
    if (!(p.minRange >= 0)) {
      throw new Error("OpenViewshed `minRange` must be >= 0.");
    }
    if (!(p.maxRange > p.minRange)) {
      throw new Error(
        "OpenViewshed `maxRange` must be greater than `minRange`.",
      );
    }
  }

  _createSensor(p) {
    const modelMatrix = buildViewshedModelMatrix(
      p.origin,
      p.azimuth,
      p.elevation,
      p.roll,
    );
    return DetailedSensor.rectangular({
      xHalfAngle: 0.5 * p.fovHorizontal * DEG_TO_RAD,
      yHalfAngle: 0.5 * p.fovVertical * DEG_TO_RAD,
      zMin: p.minRange,
      zMax: p.maxRange,
      modelMatrix,
      lod: p.lod,
      show: this._enabled,
      showVolume: false,
      showIntersection: false,
    });
  }

  /**
   * Returns whether the viewshed is currently enabled.
   *
   * @returns {boolean}
   */
  isEnabled() {
    return this._enabled;
  }

  /**
   * Samples a vertical elevation + RF Fresnel profile slice from this
   * viewshed's origin along any local ENU azimuth (`0..359` degrees).
   *
   * @param {object} [options] Forwarded to `sampleAzimuthElevationProfile`.
   * @returns {Promise<object|null>}
   */
  async sampleElevationProfile(options = {}) {
    if (this._destroyed) {
      return null;
    }
    const { sampleAzimuthElevationProfile } =
      await import("../queries/LineOfSightAnalysis.js");
    return sampleAzimuthElevationProfile(this._params.origin, {
      azimuthDeg: options.azimuthDeg ?? this._params.azimuth,
      elevationDeg: options.elevationDeg ?? this._params.elevation,
      rangeM: options.rangeM ?? this._params.maxRange,
      ...options,
      manager: options.manager || this._manager,
      scene: options.scene || this._manager?.scene || null,
    });
  }

  /**
   * Returns whether this viewshed has been destroyed.
   *
   * @returns {boolean}
   */
  isDestroyed() {
    return this._destroyed;
  }

  /**
   * Returns the underlying `DetailedSensor` instance.
   *
   * @returns {DetailedSensor|null}
   */
  getSensor() {
    return this._sensor;
  }

  /**
   * Returns the `SensorManager` used by this viewshed.
   *
   * @returns {SensorManager|null}
   */
  getManager() {
    return this._manager;
  }

  /**
   * Enables or disables the viewshed rendering without destroying GPU resources.
   *
   * @param {boolean} enabled
   */
  setEnabled(enabled) {
    if (this._destroyed) {
      return;
    }
    this._enabled = Boolean(enabled);
    if (this._sensor) {
      this._sensor.show = this._enabled;
      this._sensor._dirty = true;
      this._sensor._version++;
    }
    this._manager.scene?.requestRender?.();
  }

  /**
   * Updates viewshed parameters in place when possible (pose/colors/PCF) or
   * rebuilds the underlying sensor pattern only when FOV or range bounds change.
   *
   * @param {object} [params={}] Partial update object matching constructor options.
   */
  update(params = {}) {
    if (this._destroyed || !params || typeof params !== "object") {
      return;
    }

    const prev = this._params;
    const next = {
      ...prev,
      ...params,
      opacity:
        params.opacity !== undefined
          ? Math.min(1, Math.max(0, Number(params.opacity)))
          : prev.opacity,
      pcfEnabled:
        params.pcfEnabled !== undefined
          ? Boolean(params.pcfEnabled)
          : prev.pcfEnabled,
      pcfRadius:
        params.pcfRadius !== undefined
          ? Math.max(0.5, Number(params.pcfRadius))
          : prev.pcfRadius,
      pcfTaps:
        params.pcfTaps !== undefined
          ? normalizePcfTaps(params.pcfTaps)
          : prev.pcfTaps,
      pcssEnabled:
        params.pcssEnabled !== undefined
          ? Boolean(params.pcssEnabled)
          : prev.pcssEnabled,
      pcssScale:
        params.pcssScale !== undefined
          ? normalizePcssScale(params.pcssScale)
          : prev.pcssScale,
      observerHeightOffsetM:
        params.observerHeightOffsetM !== undefined
          ? normalizeObserverHeightOffsetM(params.observerHeightOffsetM)
          : prev.observerHeightOffsetM,
      observerHeightReference:
        params.observerHeightReference !== undefined
          ? normalizeObserverHeightReference(params.observerHeightReference)
          : prev.observerHeightReference,
    };

    this._validateParams(next);

    const geometryChanged =
      next.fovHorizontal !== prev.fovHorizontal ||
      next.fovVertical !== prev.fovVertical ||
      next.minRange !== prev.minRange ||
      next.maxRange !== prev.maxRange;

    const poseChanged =
      next.origin !== prev.origin ||
      next.azimuth !== prev.azimuth ||
      next.elevation !== prev.elevation ||
      next.roll !== prev.roll;

    this._params = next;

    if (geometryChanged) {
      const oldSensor = this._sensor;
      this._sensor = this._createSensor(next);
      this._sensor.show = this._enabled;
      this._manager.remove(oldSensor);
      this._manager.add(this._sensor);
    } else if (poseChanged) {
      const nextMatrix = buildViewshedModelMatrix(
        next.origin,
        next.azimuth,
        next.elevation,
        next.roll,
      );
      this._sensor.setModelMatrix(nextMatrix);
    }

    if (params.pcfEnabled !== undefined) {
      this._manager.pcfEnabled = next.pcfEnabled;
    }
    if (params.pcfRadius !== undefined) {
      this._manager.pcfRadius = next.pcfRadius;
    }
    if (params.pcfTaps !== undefined) {
      this._manager.pcfTaps = next.pcfTaps;
    }
    if (params.pcssEnabled !== undefined) {
      this._manager.pcssEnabled = next.pcssEnabled;
    }
    if (params.pcssScale !== undefined) {
      this._manager.pcssScale = next.pcssScale;
    }
    if (params.observerHeightOffsetM !== undefined) {
      this._manager.observerHeightOffsetM = next.observerHeightOffsetM;
    }
    if (params.observerHeightReference !== undefined) {
      this._manager.observerHeightReference = next.observerHeightReference;
    }

    if (
      params.visibleColor !== undefined ||
      params.occludedColor !== undefined ||
      params.outOfRangeColor !== undefined ||
      params.opacity !== undefined
    ) {
      this._manager.setViewshedColors({
        visibleColor: applyOpacityToColor(
          next.visibleColor,
          next.opacity,
          [0.15, 0.85, 0.35],
        ),
        occludedColor: applyOpacityToColor(
          next.occludedColor,
          next.opacity,
          [0.9, 0.18, 0.18],
        ),
        outOfRangeColor: applyOpacityToColor(
          next.outOfRangeColor,
          0.0,
          [0.55, 0.55, 0.6],
        ),
      });
    }

    if (params.enabled !== undefined) {
      this.setEnabled(params.enabled);
    } else {
      this._manager.scene?.requestRender?.();
    }
  }

  /**
   * Releases the underlying sensor and, if owned, destroys the internal `SensorManager`.
   */
  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    if (this._sensor && this._manager && !this._manager.isDestroyed?.()) {
      this._manager.remove(this._sensor);
    }
    this._sensor = null;
    if (this._ownsManager && this._manager && !this._manager.isDestroyed?.()) {
      this._manager.destroy();
    }
    this._manager = null;
  }
}
