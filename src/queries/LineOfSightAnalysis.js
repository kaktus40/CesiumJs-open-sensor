/**
 * Multi-target Line-of-Sight (LOS) analysis, bicolour 3D segment rendering,
 * structured JSON/GeoJSON export, and elevation profile sampling.
 *
 * Supports:
 * - 1 observer -> N targets or an angular sector probe grid;
 * - Hybrid raycasting (`scene.pickFromRayMostDetailed` / `pickFromRay` +
 *   analytic WGS84 ellipsoid + LBVH entities/3D Tiles + Hi-Z TerrainGpuField);
 * - Bicolour polylines (green up to obstruction, red beyond) and impact
 *   markers via `PolylineCollection` and `PointPrimitiveCollection`.
 *
 * @module queries/LineOfSightAnalysis
 */

import { getCesium } from "../cesium.js";
import { pickGlobeRay, pickSceneRay } from "../cesiumAdapter.js";
import { OCCLUDED_KIND } from "../gpu/AtlasEncoding.js";
import {
  buildLbvh,
  intersectEllipsoidWgs84Cpu,
  raycastLbvhCpu,
} from "../gpu/LbvhBuilder.js";
import { buildViewshedModelMatrix } from "../render/OpenViewshed.js";

const DEG_TO_RAD = Math.PI / 180.0;
const SPEED_OF_LIGHT_MPS = 299792458;
const EARTH_MEAN_RADIUS_M = 6371000;
const WGS84_A = 6378137.0;
const WGS84_B = 6356752.314245179;
const WGS84_E2 = 1.0 - (WGS84_B * WGS84_B) / (WGS84_A * WGS84_A);

export const LOS_MODE = Object.freeze({
  HYBRID: "hybrid",
  SCENE: "scene",
  ANALYTIC: "analytic",
});

function toPlainVec3(v) {
  return { x: Number(v.x), y: Number(v.y), z: Number(v.z) };
}

function ecefToLonLatHeight(p) {
  const lon = Math.atan2(p.y, p.x);
  const pxy = Math.hypot(p.x, p.y);
  let lat = Math.atan2(p.z, pxy * (1.0 - WGS84_E2));
  for (let i = 0; i < 4; i++) {
    const sinLat = Math.sin(lat);
    const n = WGS84_A / Math.sqrt(1.0 - WGS84_E2 * sinLat * sinLat);
    lat = Math.atan2(p.z + WGS84_E2 * n * sinLat, pxy);
  }
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const n = WGS84_A / Math.sqrt(1.0 - WGS84_E2 * sinLat * sinLat);
  const height =
    Math.abs(cosLat) > 1e-10
      ? pxy / cosLat - n
      : Math.abs(p.z) / Math.abs(sinLat) - n * (1.0 - WGS84_E2);
  return { lon, lat, height };
}

function kindToLabel(kind) {
  if (kind === OCCLUDED_KIND.TERRAIN) {
    return "terrain";
  }
  if (kind === OCCLUDED_KIND.ELLIPSOID) {
    return "ellipsoid";
  }
  if (kind === OCCLUDED_KIND.TILES3D) {
    return "tiles3d";
  }
  if (kind === OCCLUDED_KIND.ENTITY) {
    return "entity";
  }
  return "none";
}

function resolveColor(colorInput, fallbackCss) {
  const { Color } = getCesium();
  if (!colorInput) {
    return typeof Color?.fromCssColorString === "function"
      ? Color.fromCssColorString(fallbackCss)
      : { red: 1, green: 1, blue: 1, alpha: 1 };
  }
  if (typeof colorInput === "string" && Color?.fromCssColorString) {
    return Color.fromCssColorString(colorInput);
  }
  return colorInput;
}

/**
 * Generates an evenly spaced grid of 3D ECEF probe targets across an angular
 * sector around `origin`.
 *
 * @param {object} origin Observer ECEF `Cartesian3` (meters).
 * @param {object} sector Sector specification.
 * @param {number} [sector.azimuth=0] Center azimuth clockwise from North (degrees).
 * @param {number} [sector.elevation=0] Center elevation above horizon (degrees).
 * @param {number} [sector.fovHorizontal=90] Horizontal angular span (degrees).
 * @param {number} [sector.minRange=100] Minimum probe distance (meters).
 * @param {number} [sector.maxRange=2000] Maximum probe distance (meters).
 * @param {number} [sector.azimuthSteps=5] Number of angular rays across `fovHorizontal`.
 * @param {number} [sector.rangeSteps=3] Number of range rings between `minRange` and `maxRange`.
 * @returns {Array<{ x: number, y: number, z: number }>}
 */
export function generateSectorTargets(origin, sector = {}) {
  const azimuth = Number.isFinite(sector.azimuth) ? sector.azimuth : 0;
  const elevation = Number.isFinite(sector.elevation) ? sector.elevation : 0;
  const fovH = Number.isFinite(sector.fovHorizontal)
    ? sector.fovHorizontal
    : 90;
  const minR = Number.isFinite(sector.minRange)
    ? Math.max(1, sector.minRange)
    : 100;
  const maxR = Number.isFinite(sector.maxRange)
    ? Math.max(minR + 1, sector.maxRange)
    : 2000;
  const azSteps = Math.max(1, Math.floor(sector.azimuthSteps || 5));
  const rSteps = Math.max(1, Math.floor(sector.rangeSteps || 3));

  const targets = [];
  for (let ai = 0; ai < azSteps; ai++) {
    const tAz = azSteps === 1 ? 0.5 : ai / (azSteps - 1);
    const az = azimuth + (tAz - 0.5) * fovH;
    const m = buildViewshedModelMatrix(origin, az, elevation, 0);
    // Column 2 of `m` is the unit boresight direction in ECEF.
    const dx = m[8];
    const dy = m[9];
    const dz = m[10];
    for (let ri = 0; ri < rSteps; ri++) {
      const tR = rSteps === 1 ? 1.0 : (ri + 1) / rSteps;
      const dist = minR + (maxR - minR) * tR;
      targets.push({
        x: origin.x + dx * dist,
        y: origin.y + dy * dist,
        z: origin.z + dz * dist,
      });
    }
  }
  return targets;
}

/**
 * Multi-target Line-of-Sight (LOS) analyzer with 3D bicolour rendering,
 * elevation profile sampling, and JSON/GeoJSON export.
 */
export class LineOfSightAnalysis {
  /**
   * @param {object} options
   * @param {object|null} [options.scene=null] `Cesium.Scene` instance (optional in Node/headless mode).
   * @param {object|null} [options.manager=null] Optional `SensorManager` to reuse terrain/occluder sources.
   * @param {object} options.origin Observer ECEF `Cartesian3` (meters).
   * @param {object[]} [options.targets=[]] Array of target ECEF `Cartesian3` points.
   * @param {object|null} [options.sector=null] Optional sector grid config (`generateSectorTargets`).
   * @param {object|null} [options.terrainField=null] Optional `TerrainGpuField` for analytic terrain LOS.
   * @param {object|null} [options.registry=null] Optional `OccluderRegistry` for analytic LBVH LOS.
   * @param {boolean} [options.ellipsoidOcclusion=true] Enables WGS84 ellipsoid occlusion in analytic mode.
   * @param {"hybrid"|"scene"|"analytic"} [options.mode="hybrid"] Raycasting strategy.
   * @param {boolean} [options.useGpuBatch=false] Uses `SensorManager.queryVisibilityBatch()` for multi-target analytic rays.
   * @param {number|null} [options.frequencyGhz=null] RF carrier frequency in GHz (e.g. `2.4`, `5.8`) to compute 1st Fresnel zone clearance.
   * @param {number} [options.kFactor=1] Effective Earth-radius refraction factor (`1` optical, `4/3` standard RF refraction).
   * @param {number} [options.fresnelClearanceRatio=0.6] Required unobstructed fraction of the 1st Fresnel zone radius (`0.6` = 60% rule).
   * @param {boolean} [options.includeProfile=false] Computes elevation profile samples along each ray.
   * @param {number} [options.profileSamples=24] Number of samples per elevation profile (`>= 2`).
   * @param {number} [options.toleranceM=0.5] Endpoint hit tolerance in meters.
   * @param {object|string} [options.visibleColor="#22c55e"] Visible segment color.
   * @param {object|string} [options.occludedColor="#ef4444"] Occluded segment color.
   * @param {object|string} [options.markerColor="#f59e0b"] Obstruction impact marker color.
   * @param {number} [options.lineWidth=2.5] Polyline width in pixels.
   * @param {number} [options.markerSize=8] Impact marker size in pixels.
   * @param {boolean} [options.enabled=true] Initial visibility of rendered primitives.
   */
  constructor(options = {}) {
    if (!options.origin) {
      throw new Error("LineOfSightAnalysis requires an `origin` Cartesian3.");
    }

    this._scene = options.scene || options.manager?.scene || null;
    this._manager = options.manager || null;
    this._origin = toPlainVec3(options.origin);
    this._sector = options.sector ? { ...options.sector } : null;
    this._targets = Array.isArray(options.targets)
      ? options.targets.map(toPlainVec3)
      : [];
    if (this._targets.length === 0 && this._sector) {
      this._targets = generateSectorTargets(this._origin, this._sector);
    }

    this._terrainField =
      options.terrainField || this._manager?._terrainField || null;
    this._registry = options.registry || this._manager?.occluders || null;
    this._ellipsoidOcclusion = options.ellipsoidOcclusion !== false;
    this._mode = options.mode || LOS_MODE.HYBRID;
    this._useGpuBatch = Boolean(options.useGpuBatch);
    this._frequencyGhz =
      Number.isFinite(options.frequencyGhz) && Number(options.frequencyGhz) > 0
        ? Number(options.frequencyGhz)
        : null;
    this._kFactor =
      Number.isFinite(options.kFactor) && Number(options.kFactor) > 0
        ? Number(options.kFactor)
        : 1.0;
    this._fresnelClearanceRatio = Number.isFinite(options.fresnelClearanceRatio)
      ? Math.min(1, Math.max(0, Number(options.fresnelClearanceRatio)))
      : 0.6;
    this._includeProfile = Boolean(options.includeProfile);
    this._profileSamples = Math.max(
      2,
      Math.floor(options.profileSamples || 24),
    );
    this._toleranceM = Number.isFinite(options.toleranceM)
      ? Math.max(0, Number(options.toleranceM))
      : 0.5;
    this._objectsToExclude = options.objectsToExclude || undefined;

    this._visibleColor = resolveColor(options.visibleColor, "#22c55e");
    this._occludedColor = resolveColor(options.occludedColor, "#ef4444");
    this._markerColor = resolveColor(options.markerColor, "#f59e0b");
    this._lineWidth = Number.isFinite(options.lineWidth)
      ? Math.max(1, Number(options.lineWidth))
      : 2.5;
    this._markerSize = Number.isFinite(options.markerSize)
      ? Math.max(2, Number(options.markerSize))
      : 8;

    this._enabled = options.enabled !== false;
    this._destroyed = false;
    this._lastAnalysis = null;

    this._polylines = null;
    this._points = null;
    this._lbvh = null;
    this._lbvhVersion = -1;

    this._initPrimitives();
  }

  _initPrimitives() {
    if (!this._scene?.primitives) {
      return;
    }
    const { PointPrimitiveCollection, PolylineCollection } = getCesium();
    if (typeof PolylineCollection === "function") {
      this._polylines = new PolylineCollection();
      this._polylines.show = this._enabled;
      this._scene.primitives.add(this._polylines);
    }
    if (typeof PointPrimitiveCollection === "function") {
      this._points = new PointPrimitiveCollection();
      this._points.show = this._enabled;
      this._scene.primitives.add(this._points);
    }
  }

  _ensureLbvh() {
    if (!this._registry) {
      return null;
    }
    if (!this._lbvh || this._lbvhVersion !== this._registry.version) {
      const prims = this._registry.extractPrimitives();
      this._lbvh = prims.length > 0 ? buildLbvh(prims, this._origin) : null;
      this._lbvhVersion = this._registry.version;
    }
    return this._lbvh;
  }

  _sampleTerrainHeightAtEcef(p) {
    if (this._terrainField && this._terrainField.sampledCount > 0) {
      const { lon, lat } = ecefToLonLatHeight(p);
      const rect = this._terrainField.rectangle;
      if (
        rect &&
        lon >= rect.west &&
        lon <= rect.east &&
        lat >= rect.south &&
        lat <= rect.north
      ) {
        const u = (lon - rect.west) / Math.max(1e-12, rect.east - rect.west);
        const v = (lat - rect.south) / Math.max(1e-12, rect.north - rect.south);
        const h = this._terrainField.sampleHeightUv(u, v);
        if (Number.isFinite(h)) {
          return h;
        }
      }
    }
    const globe = this._scene?.globe;
    if (globe && typeof globe.getHeight === "function") {
      const { Cartographic } = getCesium();
      const { lon, lat } = ecefToLonLatHeight(p);
      const h = globe.getHeight(new Cartographic(lon, lat, 0));
      if (Number.isFinite(h)) {
        return h;
      }
    }
    return null;
  }

  _sampleBuildingHeightAtEcef(p, rayHeightM, terrainHeightM) {
    const lbvh = this._ensureLbvh();
    if (!lbvh) {
      return null;
    }
    const len = Math.hypot(p.x, p.y, p.z) || 1;
    // Vertical downward unit normal toward Earth center
    const down = { x: -p.x / len, y: -p.y / len, z: -p.z / len };
    const probeOffset = 800.0;
    const probeOrigin = {
      x: p.x - down.x * probeOffset,
      y: p.y - down.y * probeOffset,
      z: p.z - down.z * probeOffset,
    };
    const maxProbeDist =
      probeOffset +
      Math.max(100, rayHeightM - (terrainHeightM ?? rayHeightM - 500));
    const hit = raycastLbvhCpu(lbvh, probeOrigin, down, maxProbeDist);
    if (!hit.hit) {
      return null;
    }
    const hitPt = {
      x: probeOrigin.x + down.x * hit.distance,
      y: probeOrigin.y + down.y * hit.distance,
      z: probeOrigin.z + down.z * hit.distance,
    };
    const h = ecefToLonLatHeight(hitPt).height;
    return Number.isFinite(h) ? h : null;
  }

  _buildProfile(origin, dir, targetDist) {
    const samples = [];
    let minClearance = Infinity;
    let minFresnelClearance = Infinity;
    let fresnelObstructed = false;
    const wavelengthM = this._frequencyGhz
      ? SPEED_OF_LIGHT_MPS / (this._frequencyGhz * 1e9)
      : null;
    const kInvDiff = 1.0 - 1.0 / this._kFactor;

    for (let i = 0; i < this._profileSamples; i++) {
      const frac = i / (this._profileSamples - 1);
      const d = targetDist * frac;
      const d2 = Math.max(0, targetDist - d);
      const pt = {
        x: origin.x + dir.x * d,
        y: origin.y + dir.y * d,
        z: origin.z + dir.z * d,
      };
      const rayHeightM = ecefToLonLatHeight(pt).height;
      // Effective Earth-curvature refraction adjustment relative to straight chord (k=1).
      const refractionDeltaM =
        kInvDiff !== 0 ? ((d * d2) / (2 * EARTH_MEAN_RADIUS_M)) * kInvDiff : 0;
      const refractedRayHeightM = rayHeightM + refractionDeltaM;
      const terrainHeightM = this._sampleTerrainHeightAtEcef(pt);
      const buildingHeightM = this._sampleBuildingHeightAtEcef(
        pt,
        refractedRayHeightM,
        terrainHeightM,
      );
      const surfaceHeightM =
        terrainHeightM !== null || buildingHeightM !== null
          ? Math.max(terrainHeightM ?? -Infinity, buildingHeightM ?? -Infinity)
          : null;
      const clearanceM =
        surfaceHeightM !== null ? refractedRayHeightM - surfaceHeightM : null;
      if (clearanceM !== null && clearanceM < minClearance) {
        minClearance = clearanceM;
      }

      const fresnelRadiusM =
        wavelengthM !== null && targetDist > 0
          ? Math.sqrt((wavelengthM * d * d2) / targetDist)
          : null;
      const fresnelRequiredM =
        fresnelRadiusM !== null
          ? fresnelRadiusM * this._fresnelClearanceRatio
          : null;
      const fresnelClearanceM =
        fresnelRequiredM !== null && surfaceHeightM !== null
          ? refractedRayHeightM - surfaceHeightM - fresnelRequiredM
          : null;
      if (fresnelClearanceM !== null) {
        if (fresnelClearanceM < minFresnelClearance) {
          minFresnelClearance = fresnelClearanceM;
        }
        if (fresnelClearanceM < 0) {
          fresnelObstructed = true;
        }
      }

      samples.push({
        distanceM: d,
        terrainHeightM,
        buildingHeightM,
        surfaceHeightM,
        rayHeightM,
        refractedRayHeightM,
        clearanceM,
        fresnelRadiusM,
        fresnelRequiredM,
        fresnelClearanceM,
      });
    }
    return {
      samples,
      minClearanceM: Number.isFinite(minClearance) ? minClearance : null,
      minFresnelClearanceM: Number.isFinite(minFresnelClearance)
        ? minFresnelClearance
        : null,
      fresnelObstructed,
    };
  }

  _finalizeTargetResult({
    index,
    target,
    dir,
    targetDist,
    hitDist,
    visible,
    occludedBy,
    obstructionPoint,
  }) {
    const needProfile =
      this._includeProfile ||
      this._frequencyGhz !== null ||
      this._kFactor !== 1.0;
    const profileData = needProfile
      ? this._buildProfile(this._origin, dir, targetDist)
      : null;

    const clearanceM = visible
      ? profileData?.minClearanceM !== null &&
        profileData?.minClearanceM !== undefined
        ? profileData.minClearanceM
        : 0
      : -(targetDist - hitDist);

    const fresnelClear =
      this._frequencyGhz !== null
        ? visible && !(profileData?.fresnelObstructed ?? false)
        : null;
    const minFresnelClearanceM =
      this._frequencyGhz !== null
        ? (profileData?.minFresnelClearanceM ?? null)
        : null;

    const result = {
      index,
      target: toPlainVec3(target),
      visible,
      obstructionPoint,
      distanceM: visible ? targetDist : hitDist,
      targetDistanceM: targetDist,
      clearanceM,
      occludedBy,
      fresnelClear,
      minFresnelClearanceM,
    };
    if (this._includeProfile && profileData) {
      result.profile = profileData.samples;
    }
    return result;
  }

  async _raycastTarget(index, target) {
    const dx = target.x - this._origin.x;
    const dy = target.y - this._origin.y;
    const dz = target.z - this._origin.z;
    const targetDist = Math.hypot(dx, dy, dz);

    if (!(targetDist > 1e-6)) {
      return {
        index,
        target: toPlainVec3(target),
        visible: true,
        obstructionPoint: null,
        distanceM: 0,
        targetDistanceM: 0,
        clearanceM: 0,
        occludedBy: "none",
      };
    }

    const dir = { x: dx / targetDist, y: dy / targetDist, z: dz / targetDist };
    let bestT = targetDist;
    let occludedBy = "none";

    if (
      (this._mode === LOS_MODE.HYBRID || this._mode === LOS_MODE.SCENE) &&
      this._scene
    ) {
      const { Cartesian3, Ray } = getCesium();
      if (typeof Ray === "function" && typeof Cartesian3 === "function") {
        const ray = new Ray(
          new Cartesian3(this._origin.x, this._origin.y, this._origin.z),
          new Cartesian3(dir.x, dir.y, dir.z),
        );
        const exclude = Array.isArray(this._objectsToExclude)
          ? [...this._objectsToExclude]
          : [];
        if (this._polylines) {
          exclude.push(this._polylines);
        }
        if (this._points) {
          exclude.push(this._points);
        }
        const hit = await pickSceneRay(
          this._scene,
          ray,
          exclude.length > 0 ? exclude : undefined,
        );
        if (hit?.position) {
          const hitDist = Math.hypot(
            hit.position.x - this._origin.x,
            hit.position.y - this._origin.y,
            hit.position.z - this._origin.z,
          );
          if (hitDist < bestT - this._toleranceM) {
            bestT = hitDist;
            occludedBy = "scene";
          }
        }
      }
    }

    if (this._mode === LOS_MODE.HYBRID || this._mode === LOS_MODE.ANALYTIC) {
      if (this._ellipsoidOcclusion) {
        const ellHit = intersectEllipsoidWgs84Cpu(this._origin, dir, bestT);
        if (ellHit.hit && ellHit.distance < bestT - this._toleranceM) {
          bestT = ellHit.distance;
          occludedBy = "ellipsoid";
        }
      }

      const lbvh = this._ensureLbvh();
      if (lbvh) {
        const lbvhHit = raycastLbvhCpu(lbvh, this._origin, dir, bestT);
        if (lbvhHit.hit && lbvhHit.distance < bestT - this._toleranceM) {
          bestT = lbvhHit.distance;
          occludedBy = kindToLabel(lbvhHit.kind);
        }
      }

      const { Cartesian3, Ray } = getCesium();
      const hasExactGlobePick =
        typeof this._scene?.globe?.pick === "function" &&
        typeof Ray === "function" &&
        typeof Cartesian3 === "function";

      if (hasExactGlobePick) {
        const ray = new Ray(
          new Cartesian3(this._origin.x, this._origin.y, this._origin.z),
          new Cartesian3(dir.x, dir.y, dir.z),
        );
        const globePos = pickGlobeRay(this._scene, ray);
        if (globePos) {
          const hitDist = Math.hypot(
            globePos.x - this._origin.x,
            globePos.y - this._origin.y,
            globePos.z - this._origin.z,
          );
          if (hitDist < bestT - this._toleranceM) {
            bestT = hitDist;
            occludedBy = "terrain";
          }
        }
      } else if (this._terrainField && this._terrainField.sampledCount > 0) {
        const terHit = this._terrainField.raycastCpu(this._origin, dir, bestT);
        if (terHit.hit && terHit.distance < bestT - this._toleranceM) {
          bestT = terHit.distance;
          occludedBy = "terrain";
        }
      }
    }

    const visible = occludedBy === "none";
    const obstructionPoint = visible
      ? null
      : {
          x: this._origin.x + dir.x * bestT,
          y: this._origin.y + dir.y * bestT,
          z: this._origin.z + dir.z * bestT,
        };

    return this._finalizeTargetResult({
      index,
      target,
      dir,
      targetDist,
      hitDist: bestT,
      visible,
      occludedBy,
      obstructionPoint,
    });
  }

  _renderResults(results) {
    if (!this._polylines && !this._points) {
      return;
    }
    const { Cartesian3, Material } = getCesium();
    this._polylines?.removeAll();
    this._points?.removeAll();
    if (this._polylines) {
      this._polylines.show = this._enabled;
    }
    if (this._points) {
      this._points.show = this._enabled;
    }

    const originC3 = new Cartesian3(
      this._origin.x,
      this._origin.y,
      this._origin.z,
    );
    const makeColorMaterial = (color) =>
      Material?.fromType ? Material.fromType("Color", { color }) : undefined;

    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      const targetC3 = new Cartesian3(r.target.x, r.target.y, r.target.z);

      if (r.visible || !r.obstructionPoint) {
        this._polylines?.add({
          positions: [originC3, targetC3],
          width: this._lineWidth,
          material: makeColorMaterial(this._visibleColor),
        });
      } else {
        const hitC3 = new Cartesian3(
          r.obstructionPoint.x,
          r.obstructionPoint.y,
          r.obstructionPoint.z,
        );
        this._polylines?.add({
          positions: [originC3, hitC3],
          width: this._lineWidth,
          material: makeColorMaterial(this._visibleColor),
        });
        this._polylines?.add({
          positions: [hitC3, targetC3],
          width: this._lineWidth,
          material: makeColorMaterial(this._occludedColor),
        });
        this._points?.add({
          position: hitC3,
          pixelSize: this._markerSize,
          color: this._markerColor,
        });
      }
    }
    this._scene?.requestRender?.();
  }

  async _analyzeWithGpuBatch() {
    const batch = await this._manager.queryVisibilityBatch(this._targets);
    const results = [];
    const n = this._targets.length;
    for (let i = 0; i < n; i++) {
      const target = this._targets[i];
      const dx = target.x - this._origin.x;
      const dy = target.y - this._origin.y;
      const dz = target.z - this._origin.z;
      const targetDist = Math.hypot(dx, dy, dz);
      const dir =
        targetDist > 1e-6
          ? { x: dx / targetDist, y: dy / targetDist, z: dz / targetDist }
          : { x: 1, y: 0, z: 0 };
      const isOccluded = Boolean(batch.occluded?.[i]);
      const hitDist =
        isOccluded && Number.isFinite(batch.hitDistance?.[i])
          ? Math.min(targetDist, Math.max(0, batch.hitDistance[i]))
          : targetDist;
      const visible = !isOccluded;
      const occludedBy = visible
        ? "none"
        : kindToLabel(batch.occludedKind?.[i] ?? 0);
      const obstructionPoint = visible
        ? null
        : {
            x: this._origin.x + dir.x * hitDist,
            y: this._origin.y + dir.y * hitDist,
            z: this._origin.z + dir.z * hitDist,
          };
      results.push(
        this._finalizeTargetResult({
          index: i,
          target,
          dir,
          targetDist,
          hitDist,
          visible,
          occludedBy,
          obstructionPoint,
        }),
      );
    }
    return results;
  }

  /**
   * Executes the Line-of-Sight analysis across all configured targets and
   * updates the 3D bicolour segments and impact markers.
   *
   * @param {object} [overrideOptions] Optional partial parameters to apply before analyzing.
   * @returns {Promise<{ origin: { x: number, y: number, z: number }, mode: string, elapsedMs: number, summary: { total: number, visible: number, occluded: number }, results: object[] }>}
   */
  async analyze(overrideOptions = undefined) {
    if (this._destroyed) {
      throw new Error(
        "Cannot run analyze() on a destroyed LineOfSightAnalysis.",
      );
    }
    if (overrideOptions) {
      this.update(overrideOptions);
    }

    // Hide and clear previously rendered LOS primitives before raycasting so
    // scene.pickFromRayMostDetailed cannot self-pick prior lines or markers.
    if (this._polylines) {
      this._polylines.show = false;
      this._polylines.removeAll();
    }
    if (this._points) {
      this._points.show = false;
      this._points.removeAll();
    }

    const t0 = performance.now();
    let results;
    if (
      this._useGpuBatch &&
      this._manager &&
      this._manager.count > 0 &&
      this._mode === LOS_MODE.ANALYTIC &&
      this._targets.length > 0
    ) {
      results = await this._analyzeWithGpuBatch();
    } else {
      results = [];
      for (let i = 0; i < this._targets.length; i++) {
        results.push(await this._raycastTarget(i, this._targets[i]));
      }
    }
    const elapsedMs = performance.now() - t0;

    let visibleCount = 0;
    let fresnelClearCount = 0;
    for (let i = 0; i < results.length; i++) {
      if (results[i].visible) {
        visibleCount++;
      }
      if (results[i].fresnelClear === true) {
        fresnelClearCount++;
      }
    }

    const summary = {
      total: results.length,
      visible: visibleCount,
      occluded: results.length - visibleCount,
      kFactor: this._kFactor,
    };
    if (this._frequencyGhz !== null) {
      summary.frequencyGhz = this._frequencyGhz;
      summary.fresnelClear = fresnelClearCount;
      summary.fresnelObstructed = results.length - fresnelClearCount;
    }

    this._renderResults(results);
    this._lastAnalysis = {
      origin: { ...this._origin },
      mode: this._mode,
      elapsedMs,
      summary,
      results,
    };
    return this._lastAnalysis;
  }

  /**
   * Updates analysis parameters in place. Call `analyze()` afterwards to
   * recompute intersections.
   *
   * @param {object} [params={}] Partial options matching constructor fields.
   * @returns {LineOfSightAnalysis}
   */
  update(params = {}) {
    if (this._destroyed || !params || typeof params !== "object") {
      return this;
    }
    if (params.origin) {
      this._origin = toPlainVec3(params.origin);
      this._lbvhVersion = -1;
    }
    if (params.sector !== undefined) {
      this._sector = params.sector ? { ...params.sector } : null;
      if (!params.targets && this._sector) {
        this._targets = generateSectorTargets(this._origin, this._sector);
      }
    }
    if (Array.isArray(params.targets)) {
      this._targets = params.targets.map(toPlainVec3);
    }
    if (params.terrainField !== undefined) {
      this._terrainField = params.terrainField;
    }
    if (params.registry !== undefined) {
      this._registry = params.registry;
      this._lbvhVersion = -1;
    }
    if (params.mode !== undefined) {
      this._mode = params.mode;
    }
    if (params.useGpuBatch !== undefined) {
      this._useGpuBatch = Boolean(params.useGpuBatch);
    }
    if (params.frequencyGhz !== undefined) {
      this._frequencyGhz =
        Number.isFinite(params.frequencyGhz) && Number(params.frequencyGhz) > 0
          ? Number(params.frequencyGhz)
          : null;
    }
    if (params.kFactor !== undefined) {
      this._kFactor =
        Number.isFinite(params.kFactor) && Number(params.kFactor) > 0
          ? Number(params.kFactor)
          : 1.0;
    }
    if (params.fresnelClearanceRatio !== undefined) {
      this._fresnelClearanceRatio = Number.isFinite(
        params.fresnelClearanceRatio,
      )
        ? Math.min(1, Math.max(0, Number(params.fresnelClearanceRatio)))
        : 0.6;
    }
    if (params.includeProfile !== undefined) {
      this._includeProfile = Boolean(params.includeProfile);
    }
    if (params.profileSamples !== undefined) {
      this._profileSamples = Math.max(2, Math.floor(params.profileSamples));
    }
    if (params.enabled !== undefined) {
      this.setEnabled(params.enabled);
    }
    return this;
  }

  /**
   * Shows or hides rendered LOS polylines and impact markers.
   *
   * @param {boolean} enabled
   */
  setEnabled(enabled) {
    if (this._destroyed) {
      return;
    }
    this._enabled = Boolean(enabled);
    if (this._polylines) {
      this._polylines.show = this._enabled;
    }
    if (this._points) {
      this._points.show = this._enabled;
    }
    this._scene?.requestRender?.();
  }

  isEnabled() {
    return this._enabled;
  }

  isDestroyed() {
    return this._destroyed;
  }

  /**
   * Returns a JSON-serializable snapshot of the latest analysis.
   *
   * @returns {object|null}
   */
  exportJson() {
    return this._lastAnalysis
      ? JSON.parse(JSON.stringify(this._lastAnalysis))
      : null;
  }

  /**
   * Exports the latest analysis as a GeoJSON `FeatureCollection` (WGS84 lon/lat
   * segments + obstruction markers) compatible with `cesium-open-analytics`.
   *
   * @returns {{ type: "FeatureCollection", features: object[] }}
   */
  toGeoJson() {
    const features = [];
    if (!this._lastAnalysis) {
      return { type: "FeatureCollection", features };
    }
    const origLLH = ecefToLonLatHeight(this._lastAnalysis.origin);
    const origCoord = [
      origLLH.lon / DEG_TO_RAD,
      origLLH.lat / DEG_TO_RAD,
      origLLH.height,
    ];

    for (const r of this._lastAnalysis.results) {
      const tgtLLH = ecefToLonLatHeight(r.target);
      const tgtCoord = [
        tgtLLH.lon / DEG_TO_RAD,
        tgtLLH.lat / DEG_TO_RAD,
        tgtLLH.height,
      ];
      features.push({
        type: "Feature",
        geometry: {
          type: "LineString",
          coordinates: [origCoord, tgtCoord],
        },
        properties: {
          index: r.index,
          visible: r.visible,
          distanceM: r.distanceM,
          targetDistanceM: r.targetDistanceM,
          clearanceM: r.clearanceM,
          occludedBy: r.occludedBy,
          ...(r.fresnelClear !== null
            ? {
                fresnelClear: r.fresnelClear,
                minFresnelClearanceM: r.minFresnelClearanceM,
              }
            : {}),
        },
      });
      if (r.obstructionPoint) {
        const hitLLH = ecefToLonLatHeight(r.obstructionPoint);
        features.push({
          type: "Feature",
          geometry: {
            type: "Point",
            coordinates: [
              hitLLH.lon / DEG_TO_RAD,
              hitLLH.lat / DEG_TO_RAD,
              hitLLH.height,
            ],
          },
          properties: {
            kind: "obstruction",
            index: r.index,
            occludedBy: r.occludedBy,
            distanceM: r.distanceM,
          },
        });
      }
    }
    return { type: "FeatureCollection", features };
  }

  /**
   * Removes all rendered primitives from the scene and releases references.
   */
  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    if (this._scene?.primitives) {
      if (this._polylines) {
        this._scene.primitives.remove(this._polylines);
      }
      if (this._points) {
        this._scene.primitives.remove(this._points);
      }
    }
    this._polylines = null;
    this._points = null;
    this._lbvh = null;
    this._lastAnalysis = null;
    this._scene = null;
    this._manager = null;
  }
}

/**
 * Samples a vertical elevation + RF Fresnel profile slice from `origin` along
 * any local ENU azimuth (`0..359` degrees), usable by any `DetailedSensor` or
 * `OpenViewshed`.
 *
 * @param {{ x: number, y: number, z: number }} origin Observer ECEF position (meters).
 * @param {object} [options]
 * @param {number} [options.azimuthDeg=0] Local ENU azimuth in degrees (`0`=North, `90`=East).
 * @param {number} [options.elevationDeg=0] Elevation angle in degrees.
 * @param {number} [options.rangeM=5000] Slice range in meters.
 * @param {number} [options.samples=24] Number of profile samples (`>= 2`).
 * @param {number|null} [options.frequencyGhz=null] RF carrier frequency in GHz for Fresnel clearance.
 * @param {number} [options.kFactor=1] Earth-curvature refraction factor (`1` optical, `4/3` RF).
 * @param {number} [options.fresnelClearanceRatio=0.6] Required Fresnel zone fraction.
 * @param {object|null} [options.manager=null] Optional `SensorManager`.
 * @param {object|null} [options.scene=null] Optional `Cesium.Scene`.
 * @param {object|null} [options.terrainField=null] Optional `TerrainGpuField`.
 * @param {object|null} [options.registry=null] Optional `OccluderRegistry`.
 * @param {boolean} [options.ellipsoidOcclusion=true] Enables WGS84 ellipsoid occlusion.
 * @param {"hybrid"|"scene"|"analytic"} [options.mode="analytic"] Raycasting mode.
 * @returns {Promise<object|null>}
 */
export async function sampleAzimuthElevationProfile(origin, options = {}) {
  if (!origin) {
    return null;
  }
  const azimuthDeg = Number.isFinite(options.azimuthDeg)
    ? ((Number(options.azimuthDeg) % 360) + 360) % 360
    : 0;
  const elevationDeg = Number.isFinite(options.elevationDeg)
    ? Number(options.elevationDeg)
    : 0;
  const rangeM =
    Number.isFinite(options.rangeM) && Number(options.rangeM) > 1
      ? Number(options.rangeM)
      : 5000;

  const m = buildViewshedModelMatrix(origin, azimuthDeg, elevationDeg, 0);
  const target = {
    x: origin.x + m[8] * rangeM,
    y: origin.y + m[9] * rangeM,
    z: origin.z + m[10] * rangeM,
  };

  const los = new LineOfSightAnalysis({
    scene: null,
    manager: options.manager || null,
    terrainField: options.terrainField || null,
    registry: options.registry || null,
    ellipsoidOcclusion: options.ellipsoidOcclusion,
    origin,
    targets: [target],
    mode: options.mode || LOS_MODE.ANALYTIC,
    includeProfile: true,
    profileSamples: options.samples || 24,
    frequencyGhz: options.frequencyGhz ?? null,
    kFactor: options.kFactor ?? 1.0,
    fresnelClearanceRatio: options.fresnelClearanceRatio ?? 0.6,
  });
  los._scene = options.scene || options.manager?.scene || null;
  try {
    const out = await los.analyze();
    const res = out.results[0];
    if (!res) {
      return null;
    }
    return {
      origin: out.origin,
      azimuthDeg,
      elevationDeg,
      rangeM,
      ...res,
    };
  } finally {
    los.destroy();
  }
}
