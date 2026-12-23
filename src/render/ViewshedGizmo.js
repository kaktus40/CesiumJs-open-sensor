/**
 * Interactive on-globe 3D Gizmo for `OpenViewshed`, providing draggable
 * Origin and Boresight/Aim handles (`PointPrimitiveCollection` +
 * `PolylineCollection` + `ScreenSpaceEventHandler`) and bidirectional state
 * synchronization with UI sliders.
 *
 * @module render/ViewshedGizmo
 */

import { getCesium } from "../cesium.js";
import { buildViewshedModelMatrix } from "./OpenViewshed.js";

const RAD_TO_DEG = 180.0 / Math.PI;

function computeBoresightTarget(origin, azimuthDeg, elevationDeg, rangeM) {
  const m = buildViewshedModelMatrix(origin, azimuthDeg, elevationDeg, 0);
  return {
    x: origin.x + m[8] * rangeM,
    y: origin.y + m[9] * rangeM,
    z: origin.z + m[10] * rangeM,
  };
}

function solveAzimuthElevationRange(origin, aimWorld) {
  const { Cartesian3, Matrix4, Transforms } = getCesium();
  const dx = aimWorld.x - origin.x;
  const dy = aimWorld.y - origin.y;
  const dz = aimWorld.z - origin.z;
  const range = Math.hypot(dx, dy, dz);
  if (!(range > 1)) {
    return null;
  }
  const enu = Transforms.eastNorthUpToFixedFrame(
    new Cartesian3(origin.x, origin.y, origin.z),
  );
  const invEnu = Matrix4.inverse(enu, new Matrix4());
  const local = Matrix4.multiplyByPointAsVector(
    invEnu,
    new Cartesian3(dx, dy, dz),
    new Cartesian3(),
  );
  const horiz = Math.hypot(local.x, local.y);
  let azimuth = Math.atan2(local.x, local.y) * RAD_TO_DEG;
  if (azimuth < 0) {
    azimuth += 360;
  }
  const elevation = Math.max(
    -85,
    Math.min(85, Math.atan2(local.z, horiz) * RAD_TO_DEG),
  );
  return {
    azimuth,
    elevation,
    maxRange: Math.max(50, range),
  };
}

/**
 * Interactive 3D handle controller for repositioning and orienting an
 * `OpenViewshed` directly on the Cesium globe.
 */
export class ViewshedGizmo {
  /**
   * @param {object} options
   * @param {object|null} [options.scene=null] `Cesium.Scene` instance.
   * @param {object} options.viewshed `OpenViewshed` instance to control.
   * @param {number} [options.altitudeOffsetM=25] Height above picked terrain when dragging origin.
   * @param {boolean} [options.enabled=true] Initial active state.
   * @param {Function} [options.onChange] Optional listener invoked when parameters change.
   */
  constructor(options = {}) {
    if (!options.viewshed) {
      throw new Error("ViewshedGizmo requires a `viewshed` instance.");
    }
    this._scene = options.scene || options.viewshed._manager?.scene || null;
    this._viewshed = options.viewshed;
    this._altitudeOffsetM = Number.isFinite(options.altitudeOffsetM)
      ? Number(options.altitudeOffsetM)
      : 25;
    this._enabled = options.enabled !== false;
    this._listeners = new Set();
    if (typeof options.onChange === "function") {
      this._listeners.add(options.onChange);
    }

    this._destroyed = false;
    this._draggingHandle = null; // "origin" | "aim" | null
    this._points = null;
    this._polylines = null;
    this._originPt = null;
    this._aimPt = null;
    this._handler = null;

    this._initSceneHandles();
    this.syncFromViewshed();
  }

  _initSceneHandles() {
    if (!this._scene?.primitives || !this._scene?.canvas) {
      return;
    }
    const {
      Cartesian3,
      Color,
      Material,
      PointPrimitiveCollection,
      PolylineCollection,
      ScreenSpaceEventHandler,
      ScreenSpaceEventType,
    } = getCesium();

    if (typeof PointPrimitiveCollection === "function") {
      this._points = new PointPrimitiveCollection();
      this._originPt = this._points.add({
        id: "__viewshed_gizmo_origin__",
        position: new Cartesian3(1, 0, 0),
        pixelSize: 12,
        color: Color.fromCssColorString("#f59e0b"),
        outlineColor: Color.WHITE,
        outlineWidth: 2,
      });
      this._aimPt = this._points.add({
        id: "__viewshed_gizmo_aim__",
        position: new Cartesian3(1, 0, 0),
        pixelSize: 11,
        color: Color.fromCssColorString("#38bdf8"),
        outlineColor: Color.WHITE,
        outlineWidth: 2,
      });
      this._points.show = this._enabled;
      this._scene.primitives.add(this._points);
    }

    if (typeof PolylineCollection === "function") {
      this._polylines = new PolylineCollection();
      this._polylines.show = this._enabled;
      this._scene.primitives.add(this._polylines);
    }

    if (typeof ScreenSpaceEventHandler === "function") {
      this._handler = new ScreenSpaceEventHandler(this._scene.canvas);
      this._handler.setInputAction((movement) => {
        if (!this._enabled || this._destroyed) {
          return;
        }
        const picked = this._scene.pick(movement.position);
        if (picked?.id === "__viewshed_gizmo_origin__") {
          this._draggingHandle = "origin";
          if (this._scene.screenSpaceCameraController) {
            this._scene.screenSpaceCameraController.enableRotate = false;
          }
        } else if (picked?.id === "__viewshed_gizmo_aim__") {
          this._draggingHandle = "aim";
          if (this._scene.screenSpaceCameraController) {
            this._scene.screenSpaceCameraController.enableRotate = false;
          }
        }
      }, ScreenSpaceEventType.LEFT_DOWN);

      this._handler.setInputAction((movement) => {
        if (!this._enabled || this._destroyed || !this._draggingHandle) {
          return;
        }
        const pos = this._pickGlobePosition(movement.endPosition);
        if (!pos) {
          return;
        }
        if (this._draggingHandle === "origin") {
          const { Ellipsoid } = getCesium();
          const up = Ellipsoid.WGS84.geodeticSurfaceNormal(pos);
          const lifted = {
            x: pos.x + up.x * this._altitudeOffsetM,
            y: pos.y + up.y * this._altitudeOffsetM,
            z: pos.z + up.z * this._altitudeOffsetM,
          };
          this.setParams({ origin: lifted });
        } else if (this._draggingHandle === "aim") {
          const state = this.getState();
          const solved = solveAzimuthElevationRange(state.origin, pos);
          if (solved) {
            this.setParams(solved);
          }
        }
      }, ScreenSpaceEventType.MOUSE_MOVE);

      this._handler.setInputAction(() => {
        if (this._draggingHandle) {
          this._draggingHandle = null;
          if (this._scene.screenSpaceCameraController) {
            this._scene.screenSpaceCameraController.enableRotate = true;
          }
        }
      }, ScreenSpaceEventType.LEFT_UP);
    }

    this._Material = Material;
  }

  _pickGlobePosition(screenPos) {
    if (!this._scene || !screenPos) {
      return null;
    }
    const ray = this._scene.camera?.getPickRay?.(screenPos);
    if (ray && this._scene.globe?.pick) {
      const hit = this._scene.globe.pick(ray, this._scene);
      if (hit) {
        return hit;
      }
    }
    return this._scene.pickPosition?.(screenPos) || null;
  }

  /**
   * Returns current viewshed parameters controlled by the gizmo.
   */
  getState() {
    const p = this._viewshed._params;
    return {
      origin: { x: p.origin.x, y: p.origin.y, z: p.origin.z },
      azimuth: p.azimuth,
      elevation: p.elevation,
      fovHorizontal: p.fovHorizontal,
      fovVertical: p.fovVertical,
      minRange: p.minRange,
      maxRange: p.maxRange,
    };
  }

  /**
   * Applies partial parameter updates to the viewshed, refreshes the 3D
   * gizmo handles, and notifies listeners.
   *
   * @param {object} [params={}]
   */
  setParams(params = {}) {
    if (this._destroyed || !params || typeof params !== "object") {
      return;
    }
    this._viewshed.update(params);
    this.syncFromViewshed();
    const state = this.getState();
    for (const cb of this._listeners) {
      cb(state);
    }
  }

  /**
   * Updates handle positions from the underlying `OpenViewshed`.
   */
  syncFromViewshed() {
    if (this._destroyed) {
      return;
    }
    const { Cartesian3, Color } = getCesium();
    const state = this.getState();
    const aim = computeBoresightTarget(
      state.origin,
      state.azimuth,
      state.elevation,
      Math.min(state.maxRange, 1200),
    );
    if (this._originPt && typeof Cartesian3 === "function") {
      this._originPt.position = new Cartesian3(
        state.origin.x,
        state.origin.y,
        state.origin.z,
      );
    }
    if (this._aimPt && typeof Cartesian3 === "function") {
      this._aimPt.position = new Cartesian3(aim.x, aim.y, aim.z);
    }
    if (this._polylines && typeof Cartesian3 === "function") {
      this._polylines.removeAll();
      this._polylines.add({
        positions: [
          new Cartesian3(state.origin.x, state.origin.y, state.origin.z),
          new Cartesian3(aim.x, aim.y, aim.z),
        ],
        width: 2,
        material: this._Material?.fromType("Color", {
          color: Color.fromCssColorString("#38bdf8"),
        }),
      });
    }
    this._scene?.requestRender?.();
  }

  onChange(listener) {
    if (typeof listener !== "function") {
      return () => {};
    }
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  setEnabled(enabled) {
    if (this._destroyed) {
      return;
    }
    this._enabled = Boolean(enabled);
    if (this._points) {
      this._points.show = this._enabled;
    }
    if (this._polylines) {
      this._polylines.show = this._enabled;
    }
    this._scene?.requestRender?.();
  }

  isEnabled() {
    return this._enabled;
  }

  isDestroyed() {
    return this._destroyed;
  }

  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._listeners.clear();
    if (this._handler) {
      this._handler.destroy();
      this._handler = null;
    }
    if (this._points && this._scene?.primitives) {
      try {
        this._scene.primitives.remove(this._points);
      } catch {
        // Already removed
      }
    }
    if (this._polylines && this._scene?.primitives) {
      try {
        this._scene.primitives.remove(this._polylines);
      } catch {
        // Already removed
      }
    }
    this._points = null;
    this._polylines = null;
    this._originPt = null;
    this._aimPt = null;
  }
}
