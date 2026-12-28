/**
 * CPU fallback evaluator, RTC geodetic projection helpers, metadata masking,
 * and polygon rasterization masks for `ScalarFieldGrid`.
 *
 * @module queries/ScalarFieldGridCpu
 */

import { ATLAS_PROJECTION } from "../core/DetailedSensor.js";
import { sampleGainLutCpu } from "../gpu/GainLutTexture.js";
import { SENSOR_METADATA_FLOATS } from "../gpu/SensorMetadataTexture.js";
import { TERRAIN_UNKNOWN_THRESHOLD } from "../gpu/TerrainGpuField.js";
import { evaluateDefaultFieldCpu } from "../render/FieldHookContract.js";
import { RENDER_MODE } from "../render/SensorDeferredStage.js";
import { evaluateSensorTargetCpu } from "./GpuVisibilityQuery.js";

const TWO_PI = Math.PI * 2.0;
const WGS84_A = 6378137.0;
const WGS84_B = 6356752.314245179;
const WGS84_E2 = 0.0066943799901413165;
const WGS84_EP2 = 0.006739496742276434;

export function normalizeModeInt(mode) {
  if (mode === RENDER_MODE.WEIGHTED_SUM) return 1;
  if (mode === "coverageCount" || mode === RENDER_MODE.HEATMAP) return 2;
  return 0;
}

export function normalizeExcludeSet(excludeSensorIds) {
  if (!excludeSensorIds) return null;
  if (excludeSensorIds instanceof Set) {
    return excludeSensorIds.size > 0 ? excludeSensorIds : null;
  }
  if (Array.isArray(excludeSensorIds) && excludeSensorIds.length > 0) {
    return new Set(excludeSensorIds);
  }
  return null;
}

/**
 * Builds a sensor metadata slice with excluded sensor IDs disabled (`flags & ~1`),
 * reusing a staging `Float32Array` on `cache` when available to avoid per-call allocations.
 *
 * @param {object} manager
 * @param {Set<string|number>|null} excludeIds
 * @param {object|null} [cache=null]
 * @returns {Float32Array}
 */
export function buildMaskedMetadataSlice(
  manager,
  excludeIds,
  cache = null,
  culledIndices = null,
) {
  const raw = manager._metadata
    .getData()
    .subarray(0, manager._sensors.length * SENSOR_METADATA_FLOATS);
  const hasIds = Boolean(excludeIds && excludeIds.size > 0);
  const hasCulled = Boolean(culledIndices && culledIndices.size > 0);
  if (!hasIds && !hasCulled) {
    return raw;
  }
  let copy;
  if (cache) {
    if (
      !cache.excludeMetaStaging ||
      cache.excludeMetaStaging.length < raw.length
    ) {
      cache.excludeMetaStaging = new Float32Array(raw.length);
    }
    copy = cache.excludeMetaStaging.subarray(0, raw.length);
    copy.set(raw);
  } else {
    copy = new Float32Array(raw);
  }
  const sensors = manager._sensors;
  for (let i = 0; i < sensors.length; i++) {
    if (
      (hasIds && excludeIds.has(sensors[i]?.id)) ||
      (hasCulled && culledIndices.has(i))
    ) {
      const idx = i * SENSOR_METADATA_FLOATS + 27;
      const flags = Math.round(copy[idx]);
      copy[idx] = flags & ~1;
    }
  }
  return copy;
}

/**
 * Computes a conservative bounding sphere around `boundsRad` and collects
 * indices of sensors that are either excluded or strictly out of reach.
 *
 * @param {Array<object>} sensors
 * @param {Set<string|number>|null} excludeIds
 * @param {object} boundsRad
 * @param {number} heightAboveGroundM
 * @returns {{culledIndices: Set<number>|null, activeCount: number}}
 */
export function collectCulledSensorIndices(
  sensors,
  excludeIds,
  boundsRad,
  heightAboveGroundM,
) {
  if (!sensors || sensors.length === 0) {
    return { culledIndices: null, activeCount: 0 };
  }
  const lon0 = 0.5 * (boundsRad.west + boundsRad.east);
  const lat0 = 0.5 * (boundsRad.south + boundsRad.north);
  const center = geodeticToEcefCpu(lon0, lat0, heightAboveGroundM);
  const corners = [
    geodeticToEcefCpu(boundsRad.west, boundsRad.south, heightAboveGroundM),
    geodeticToEcefCpu(boundsRad.east, boundsRad.south, heightAboveGroundM),
    geodeticToEcefCpu(boundsRad.west, boundsRad.north, heightAboveGroundM),
    geodeticToEcefCpu(boundsRad.east, boundsRad.north, heightAboveGroundM),
  ];
  let radius = 0;
  for (let c = 0; c < corners.length; c++) {
    const d = Math.hypot(
      corners[c].x - center.x,
      corners[c].y - center.y,
      corners[c].z - center.z,
    );
    if (d > radius) radius = d;
  }
  // Margin covering up to 10 km terrain relief above/below reference height
  radius += 10000.0;

  let culledIndices = null;
  let activeCount = 0;
  for (let i = 0; i < sensors.length; i++) {
    const s = sensors[i];
    if (!s || !s.show || (excludeIds && excludeIds.has(s.id))) {
      if (!culledIndices) culledIndices = new Set();
      culledIndices.add(i);
      continue;
    }
    const maxD = s.bounds?.maxDistance ?? s.zMax ?? Infinity;
    if (s.origin && Number.isFinite(maxD)) {
      const distToCenter = Math.hypot(
        s.origin.x - center.x,
        s.origin.y - center.y,
        s.origin.z - center.z,
      );
      if (distToCenter > maxD + radius) {
        if (!culledIndices) culledIndices = new Set();
        culledIndices.add(i);
        continue;
      }
    }
    activeCount++;
  }
  return { culledIndices, activeCount };
}

function normalizePolygonRingRad(polygon, toRad) {
  if (!polygon) return null;
  const pts = Array.isArray(polygon) ? polygon : polygon.positions;
  if (!Array.isArray(pts) || pts.length < 3) return null;
  const ring = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (Array.isArray(p) && p.length >= 2) {
      ring.push([Number(p[0]) * toRad, Number(p[1]) * toRad]);
    } else if (p && typeof p.longitude === "number") {
      ring.push([p.longitude, p.latitude]);
    } else if (p && typeof p.lon === "number") {
      ring.push([p.lon * toRad, p.lat * toRad]);
    }
  }
  return ring.length >= 3 ? ring : null;
}

function pointInRingRad(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersect =
      yi > lat !== yj > lat &&
      lon < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-30) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Rasterizes a geographic polygon ring into a `Uint8Array` cell mask (`1` = inside, `0` = outside).
 *
 * @param {object} boundsRad
 * @param {number} width
 * @param {number} height
 * @param {Array|object|null} polygon
 * @param {number} toRad
 * @returns {Uint8Array|null}
 */
export function buildPolygonMask(boundsRad, width, height, polygon, toRad) {
  const ring = normalizePolygonRingRad(polygon, toRad);
  if (!ring) return null;
  const mask = new Uint8Array(width * height);
  const lonSpan = boundsRad.east - boundsRad.west;
  const latSpan = boundsRad.north - boundsRad.south;
  for (let y = 0; y < height; y++) {
    const lat = boundsRad.north - ((y + 0.5) / height) * latSpan;
    for (let x = 0; x < width; x++) {
      const lon = boundsRad.west + ((x + 0.5) / width) * lonSpan;
      mask[y * width + x] = pointInRingRad(lon, lat, ring) ? 1 : 0;
    }
  }
  return mask;
}

/**
 * Packs a `Uint8Array` cell mask into a `Uint32Array` bitset (1 bit per cell) for WebGPU.
 *
 * @param {Uint8Array} mask
 * @returns {Uint32Array}
 */
export function packPolygonMaskBits(mask) {
  const wordCount = Math.max(1, Math.ceil(mask.length / 32));
  const words = new Uint32Array(wordCount);
  for (let i = 0; i < mask.length; i++) {
    if (mask[i]) {
      words[i >> 5] |= 1 << (i & 31);
    }
  }
  return words;
}

/**
 * Memoizes `buildPolygonMask` and `packPolygonMaskBits` on `cache` for repeated
 * queries over the same bounds, dimensions, and polygon reference.
 *
 * @param {object} boundsRad
 * @param {number} width
 * @param {number} height
 * @param {Array|object|null} polygon
 * @param {number} toRad
 * @param {object|null} cache
 * @returns {{mask: Uint8Array|null, bits: Uint32Array|null, changed: boolean}}
 */
export function getCachedPolygonMask(
  boundsRad,
  width,
  height,
  polygon,
  toRad,
  cache,
) {
  if (!polygon) {
    if (cache) {
      cache.polyKey = null;
      cache.polyRef = null;
      cache.polyMask = null;
      cache.polyBits = null;
    }
    return { mask: null, bits: null, changed: false };
  }
  const key = `${boundsRad.west}:${boundsRad.south}:${boundsRad.east}:${boundsRad.north}:${width}x${height}:${toRad}`;
  if (
    cache &&
    cache.polyRef === polygon &&
    cache.polyKey === key &&
    cache.polyMask
  ) {
    return { mask: cache.polyMask, bits: cache.polyBits, changed: false };
  }
  const mask = buildPolygonMask(boundsRad, width, height, polygon, toRad);
  const bits = mask ? packPolygonMaskBits(mask) : null;
  if (cache) {
    cache.polyRef = polygon;
    cache.polyKey = key;
    cache.polyMask = mask;
    cache.polyBits = bits;
  }
  return { mask, bits, changed: Boolean(mask) };
}

export function tallyGridOutput(values, rawF32, stride, polyMask) {
  let coveredCount = 0;
  let occludedCount = 0;
  let outOfRangeCount = 0;
  for (let i = 0; i < values.length; i++) {
    if (polyMask && polyMask[i] === 0) {
      values[i] = 0.0;
      outOfRangeCount++;
      continue;
    }
    values[i] = rawF32[i * stride];
    const flag = rawF32[i * stride + 1];
    if (flag === 1) coveredCount++;
    else if (flag === 2) occludedCount++;
    else outOfRangeCount++;
  }
  return { coveredCount, occludedCount, outOfRangeCount };
}

function geodeticToEcefCpu(lon, lat, h) {
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const n = WGS84_A / Math.sqrt(1.0 - WGS84_E2 * sinLat * sinLat);
  return {
    x: (n + h) * cosLat * Math.cos(lon),
    y: (n + h) * cosLat * Math.sin(lon),
    z: (n * (1.0 - WGS84_E2) + h) * sinLat,
  };
}

export function computeGridRtcParams(boundsRad) {
  const lon0 = 0.5 * (boundsRad.west + boundsRad.east);
  const lat0 = 0.5 * (boundsRad.south + boundsRad.north);
  const halfLonSpan = 0.5 * (boundsRad.east - boundsRad.west);
  const halfLatSpan = 0.5 * (boundsRad.north - boundsRad.south);
  const sinLat0 = Math.sin(lat0);
  const cosLat0 = Math.cos(lat0);
  const sinLon0 = Math.sin(lon0);
  const cosLon0 = Math.cos(lon0);
  const n0 = WGS84_A / Math.sqrt(1.0 - WGS84_E2 * sinLat0 * sinLat0);
  const n0Hi = Math.fround(n0);
  const n0Lo = n0 - n0Hi;
  const center = geodeticToEcefCpu(lon0, lat0, 0.0);
  const cxHi = Math.fround(center.x);
  const cyHi = Math.fround(center.y);
  const czHi = Math.fround(center.z);
  return {
    lon0,
    lat0,
    halfLonSpan,
    halfLatSpan,
    sinLat0,
    cosLat0,
    sinLon0,
    cosLon0,
    n0Hi,
    n0Lo,
    centerHi: [cxHi, cyHi, czHi],
    centerLo: [center.x - cxHi, center.y - cyHi, center.z - czHi],
  };
}

export function computeAtlasVersionStamp(atlas) {
  if (!atlas?._pages) return 0;
  let sum = atlas.size * 131;
  for (const page of atlas._pages.values()) {
    sum = (sum + (page.version || 0) * 31 + (page.x || 0) + (page.y || 0)) | 0;
  }
  return sum;
}

function wrapAngleNearCpu(a, minA, spanA) {
  let d = (a - minA) % TWO_PI;
  if (d < 0.0) d += TWO_PI;
  if (d > spanA && spanA < TWO_PI - 1e-4) {
    const alt = d - TWO_PI;
    if (Math.abs(alt) < Math.abs(d - spanA)) return alt;
  }
  return d;
}

function ecefToGeodeticApproxCpu(x, y, z) {
  const rxy = Math.hypot(x, y);
  const lon = Math.atan2(y, x);
  const theta = Math.atan2(z * WGS84_A, Math.max(rxy, 1e-6) * WGS84_B);
  const st = Math.sin(theta);
  const ct = Math.cos(theta);
  const lat = Math.atan2(
    z + WGS84_EP2 * WGS84_B * st * st * st,
    rxy - WGS84_E2 * WGS84_A * ct * ct * ct,
  );
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const h =
    rxy * cosLat +
    z * sinLat -
    WGS84_A * Math.sqrt(1.0 - WGS84_E2 * sinLat * sinLat);
  return { lon, lat, h };
}

function sampleFieldHeightGeoCpu(field, lon, lat) {
  if (!field || field.sampledCount <= 0) return -1e20;
  const tu = (lon - field.rectangle.west) / Math.max(1e-9, field.lonSpan);
  const tv = (lat - field.rectangle.south) / Math.max(1e-9, field.latSpan);
  if (tu < 0.0 || tu > 1.0 || tv < 0.0 || tv > 1.0) return -1e20;
  return field.sampleHeightUv(tu, tv);
}

function computeMediaPathLengthCpu(
  origin,
  dirX,
  dirY,
  dirZ,
  dist,
  attenField,
  terrainField,
  attenSteps,
) {
  if (!attenField || attenField.sampledCount <= 0 || dist <= 1e-3) {
    return 0.0;
  }
  const steps = Math.max(1, Math.min(32, Math.floor(attenSteps || 12)));
  const stepLen = dist / steps;
  let totalLen = 0.0;
  for (let i = 0; i < steps; i++) {
    const t = (i + 0.5) * stepLen;
    const geo = ecefToGeodeticApproxCpu(
      origin.x + dirX * t,
      origin.y + dirY * t,
      origin.z + dirZ * t,
    );
    const thick = sampleFieldHeightGeoCpu(attenField, geo.lon, geo.lat);
    if (thick > 0.0) {
      let groundH = 0.0;
      if (terrainField && terrainField.sampledCount > 0) {
        const gh = sampleFieldHeightGeoCpu(terrainField, geo.lon, geo.lat);
        if (gh > TERRAIN_UNKNOWN_THRESHOLD) groundH = gh;
      }
      if (geo.h >= groundH - 0.5 && geo.h <= groundH + thick) {
        totalLen += stepLen;
      }
    }
  }
  return totalLen;
}

function octEncodeCpu(x, y, z) {
  const sum = Math.abs(x) + Math.abs(y) + Math.abs(z);
  let ox = x / Math.max(sum, 1e-12);
  let oy = y / Math.max(sum, 1e-12);
  if (z < 0.0) {
    const sx = ox >= 0.0 ? 1.0 : -1.0;
    const sy = oy >= 0.0 ? 1.0 : -1.0;
    const nx = (1.0 - Math.abs(oy)) * sx;
    const ny = (1.0 - Math.abs(ox)) * sy;
    ox = nx;
    oy = ny;
  }
  return [ox * 0.5 + 0.5, oy * 0.5 + 0.5];
}

function computeShadowGrazingCpu(
  sensor,
  page,
  ldx,
  ldy,
  ldz,
  dist,
  terrainField,
  lbvh,
  registry,
  ellipsoid,
) {
  const elev0 = Math.asin(Math.max(-1.0, Math.min(1.0, ldz)));
  const clk = Math.atan2(ldy, ldx);
  const cosClk = Math.cos(clk);
  const sinClk = Math.sin(clk);
  const isOct = sensor.projection === ATLAS_PROJECTION.OCTAHEDRAL;
  const bias = Math.max(0.75, dist * 0.0025);
  const maxScan = 0.45;
  const cpuMirror = page?.cpuMirror;
  const pageSize = page?.size || 0;
  const m = !cpuMirror ? sensor.modelMatrix : null;

  for (let k = 1; k <= 16; k++) {
    const dAng = (k / 16.0) * maxScan;
    const elev = elev0 + dAng;
    if (elev >= 1.5707) {
      return [dAng, dist * Math.tan(Math.min(dAng, 1.4))];
    }
    if (
      !isOct &&
      elev > sensor.pattern.elevationMin + sensor.pattern.elevationSpan
    ) {
      return [dAng, dist * Math.tan(Math.min(dAng, 1.4))];
    }
    const ce = Math.cos(elev);
    const px = ce * cosClk;
    const py = ce * sinClk;
    const pz = Math.sin(elev);

    if (cpuMirror && pageSize > 0) {
      let lUv;
      if (isOct) {
        lUv = octEncodeCpu(px, py, pz);
      } else {
        const dClk = wrapAngleNearCpu(
          clk,
          sensor.pattern.clockMin,
          sensor.pattern.clockSpan,
        );
        lUv = [
          sensor.pattern.clockSpan > 1e-6
            ? Math.max(0.0, Math.min(1.0, dClk / sensor.pattern.clockSpan))
            : 0.5,
          sensor.pattern.elevationSpan > 1e-6
            ? Math.max(
                0.0,
                Math.min(
                  1.0,
                  (elev - sensor.pattern.elevationMin) /
                    sensor.pattern.elevationSpan,
                ),
              )
            : 0.5,
        ];
      }
      const ix = Math.max(
        0,
        Math.min(pageSize - 1, Math.floor(lUv[0] * pageSize)),
      );
      const iy = Math.max(
        0,
        Math.min(pageSize - 1, Math.floor(lUv[1] * pageSize)),
      );
      const off = (iy * pageSize + ix) * 4;
      const a = cpuMirror[off + 3];
      if ((a & 0x80) === 0 || (a & 0x40) === 0) {
        return [dAng, dist * Math.tan(Math.min(dAng, 1.4))];
      }
      const qDist =
        (cpuMirror[off] << 16) | (cpuMirror[off + 1] << 8) | cpuMirror[off + 2];
      const occDist = (qDist / 16777215.0) * sensor.zMax;
      if (dist <= occDist + bias) {
        return [dAng, dist * Math.tan(Math.min(dAng, 1.4))];
      }
    } else if (m) {
      const wx = m[0] * px + m[4] * py + m[8] * pz;
      const wy = m[1] * px + m[5] * py + m[9] * pz;
      const wz = m[2] * px + m[6] * py + m[10] * pz;
      const probeTarget = {
        x: sensor.origin.x + wx * dist,
        y: sensor.origin.y + wy * dist,
        z: sensor.origin.z + wz * dist,
      };
      const probeRes = evaluateSensorTargetCpu(sensor, probeTarget, {
        page,
        lbvh,
        terrainField,
        registry,
        ellipsoid,
        includeOccludedVolume: false,
      });
      if (!probeRes.occluded) {
        return [dAng, dist * Math.tan(Math.min(dAng, 1.4))];
      }
    }
  }
  return [maxScan, dist * Math.tan(maxScan)];
}

/**
 * Evaluates a regular geographic scalar-field grid on the CPU with 100% parity
 * against the WebGPU and WebGL2 shaders.
 */
export function runGridCpu(
  manager,
  sensors,
  terrainField,
  boundsRad,
  width,
  height,
  heightAboveGroundM,
  modeInt,
  falloffScaleInt,
  customField,
  values,
  fieldParams,
  excludeIds,
  polyMask,
) {
  const lonSpan = boundsRad.east - boundsRad.west;
  const latSpan = boundsRad.north - boundsRad.south;
  const evalFn = customField?.cpu || evaluateDefaultFieldCpu;

  let coveredCount = 0;
  let occludedCount = 0;
  let outOfRangeCount = 0;

  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height;
    const lat = boundsRad.north - v * latSpan;
    for (let x = 0; x < width; x++) {
      if (polyMask && polyMask[y * width + x] === 0) {
        values[y * width + x] = 0.0;
        outOfRangeCount++;
        continue;
      }
      const u = (x + 0.5) / width;
      const lon = boundsRad.west + u * lonSpan;

      let groundH = 0.0;
      if (terrainField && terrainField.sampledCount > 0) {
        const tu =
          (lon - terrainField.rectangle.west) /
          Math.max(1e-9, terrainField.lonSpan);
        const tv =
          (lat - terrainField.rectangle.south) /
          Math.max(1e-9, terrainField.latSpan);
        if (tu >= 0.0 && tu <= 1.0 && tv >= 0.0 && tv <= 1.0) {
          const th = terrainField.sampleHeightUv(tu, tv);
          if (th > TERRAIN_UNKNOWN_THRESHOLD) {
            groundH = th;
          }
        }
      }
      const targetWorld = geodeticToEcefCpu(
        lon,
        lat,
        groundH + heightAboveGroundM,
      );

      let anyWeighted = false;
      let anyOccluded = false;
      let acc = modeInt === 0 ? -Infinity : 0.0;
      let covCount = 0;

      for (let sIdx = 0; sIdx < sensors.length; sIdx++) {
        const sensor = sensors[sIdx];
        if (!sensor || !sensor.show) continue;
        if (excludeIds && excludeIds.has(sensor.id)) continue;
        const page = manager._atlas.getPage(sensor);
        const evalRes = evaluateSensorTargetCpu(sensor, targetWorld, {
          page,
          lbvh: manager._lbvh,
          terrainField,
          registry: manager._registry,
          ellipsoid: manager._ellipsoidOcclusion,
          includeOccludedVolume: false,
        });
        if (!evalRes.inVolume && !evalRes.occluded) continue;

        const visible = !evalRes.occluded;
        if (visible) covCount++;
        else anyOccluded = true;
        if (modeInt === 2) continue;

        const occTrans = Number.isFinite(sensor.occludedTransmission)
          ? Math.max(0.0, sensor.occludedTransmission)
          : 0.0;
        if (!visible && occTrans <= 0.0) continue;

        const dx = targetWorld.x - sensor.origin.x;
        const dy = targetWorld.y - sensor.origin.y;
        const dz = targetWorld.z - sensor.origin.z;
        const inv = sensor.inverseModelMatrix;
        const lx = inv[0] * dx + inv[4] * dy + inv[8] * dz;
        const ly = inv[1] * dx + inv[5] * dy + inv[9] * dz;
        const lz = inv[2] * dx + inv[6] * dy + inv[10] * dz;
        const dist = Math.hypot(lx, ly, lz);
        if (dist < 1e-3) continue;
        const invD = 1.0 / dist;
        const ldx = lx * invD;
        const ldy = ly * invD;
        const ldz = lz * invD;
        const isOct = sensor.projection === ATLAS_PROJECTION.OCTAHEDRAL;
        let localUv;
        if (isOct) {
          localUv = [
            0.5 +
              0.5 * (Math.acos(Math.max(-1.0, Math.min(1.0, ldz))) / Math.PI),
            0.5,
          ];
        } else {
          const elev = Math.asin(Math.max(-1.0, Math.min(1.0, ldz)));
          const clk = Math.atan2(ldy, ldx);
          const dClk = wrapAngleNearCpu(
            clk,
            sensor.pattern.clockMin,
            sensor.pattern.clockSpan,
          );
          localUv = [
            sensor.pattern.clockSpan > 1e-6
              ? Math.max(0.0, Math.min(1.0, dClk / sensor.pattern.clockSpan))
              : 0.5,
            sensor.pattern.elevationSpan > 1e-6
              ? Math.max(
                  0.0,
                  Math.min(
                    1.0,
                    (elev - sensor.pattern.elevationMin) /
                      sensor.pattern.elevationSpan,
                  ),
                )
              : 0.5,
          ];
        }

        const occluderDist = Number.isFinite(evalRes.hitDistance)
          ? evalRes.hitDistance
          : sensor.zMax;
        const shadowDepthM = visible ? 0.0 : Math.max(0.0, dist - occluderDist);
        const mediaAttenPerMeter = Number.isFinite(
          sensor.mediaAttenuationPerMeter,
        )
          ? Math.max(0.0, sensor.mediaAttenuationPerMeter)
          : 0.0;
        let grazingAngleRad = 0.0;
        let shadowClearanceM = 0.0;
        if (customField && !visible) {
          const gz = computeShadowGrazingCpu(
            sensor,
            page,
            ldx,
            ldy,
            ldz,
            dist,
            terrainField,
            manager._lbvh,
            manager._registry,
            manager._ellipsoidOcclusion,
          );
          grazingAngleRad = gz[0];
          shadowClearanceM = gz[1];
        }
        const mediaPathLength =
          customField || mediaAttenPerMeter > 0.0
            ? computeMediaPathLengthCpu(
                sensor.origin,
                dx * invD,
                dy * invD,
                dz * invD,
                dist,
                manager._attenuationField,
                terrainField,
                manager._attenuationSteps,
              )
            : 0.0;

        let c = evalFn({
          dist,
          maxDist: sensor.zMax,
          localDir: [ldx, ldy, ldz],
          localUv,
          azimuthRad: Math.atan2(ldy, ldx),
          elevationRad: Math.asin(Math.max(-1.0, Math.min(1.0, ldz))),
          visible,
          occludedKind: evalRes.occludedKind,
          occluderDist,
          weight: Number.isFinite(sensor.weight) ? sensor.weight : 1.0,
          falloffExponent: Number.isFinite(sensor.falloffExponent)
            ? Math.max(0.0, sensor.falloffExponent)
            : 2.0,
          falloffRefDist:
            Number.isFinite(sensor.falloffRefDist) &&
            sensor.falloffRefDist > 0.0
              ? sensor.falloffRefDist
              : 1.0,
          occludedTransmission: occTrans,
          angularFalloff: Number.isFinite(sensor.angularFalloff)
            ? Math.max(0.0, sensor.angularFalloff)
            : 0.0,
          mediaAttenuationPerMeter: Number.isFinite(
            sensor.mediaAttenuationPerMeter,
          )
            ? Math.max(0.0, sensor.mediaAttenuationPerMeter)
            : 0.0,
          userData: Number.isFinite(sensor.userData) ? sensor.userData : 0.0,
          userData2: Number.isFinite(sensor.userData2) ? sensor.userData2 : 0.0,
          fieldParams: [
            fieldParams[0],
            fieldParams[1],
            fieldParams[2],
            fieldParams[3],
          ],
          falloffScale: falloffScaleInt,
          shadowDepthM,
          grazingAngleRad,
          shadowClearanceM,
          mediaPathLength,
        });
        if (sensor.gainLut) {
          const azRad = Math.atan2(ldy, ldx);
          const elRad = Math.asin(Math.max(-1.0, Math.min(1.0, ldz)));
          const {
            hGain,
            vGain,
            mode: lutMode,
          } = sampleGainLutCpu(sensor.gainLut, azRad, elRad);
          if (lutMode === "db") {
            const dbSum = hGain + vGain;
            c =
              falloffScaleInt === 1
                ? c + dbSum
                : c * Math.pow(10.0, dbSum * 0.1);
          } else {
            const linProd = Math.max(0.0, hGain * vGain);
            c =
              falloffScaleInt === 1
                ? c + 10.0 * Math.log10(Math.max(linProd, 1e-6))
                : c * linProd;
          }
        }
        acc = modeInt === 0 ? (anyWeighted ? Math.max(acc, c) : c) : acc + c;
        anyWeighted = true;
      }

      const idx = y * width + x;
      values[idx] = modeInt === 2 ? covCount : anyWeighted ? acc : 0.0;
      if (modeInt === 2) {
        if (covCount > 0) coveredCount++;
        else if (anyOccluded) occludedCount++;
        else outOfRangeCount++;
      } else {
        if (anyWeighted) coveredCount++;
        else if (anyOccluded) occludedCount++;
        else outOfRangeCount++;
      }
    }
  }

  return {
    values,
    width,
    height,
    coveredCount,
    occludedCount,
    outOfRangeCount,
  };
}
