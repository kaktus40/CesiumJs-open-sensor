/**
 * Offscreen GPU/CPU regular-grid evaluator for continuous scalar fields
 * (`WEIGHTED_MAX`, `WEIGHTED_SUM`, `coverageCount`) with asynchronous
 * `Float32Array` readback.
 *
 * Uses the resident VRAM `TerrainGpuField`, `SensorVisibilityAtlas`, and
 * `SensorMetadataTexture` directly without coupling to the camera frustum or
 * CesiumJS screen `PostProcessStage`. Supports symmetric GLSL + WGSL + CPU
 * `customField` hooks via `FieldHookContract`.
 *
 * @module queries/ScalarFieldGrid
 */

import { getNativeTextureHandle, getWebGl2Context } from "../cesiumAdapter.js";
import { ATLAS_PROJECTION } from "../core/DetailedSensor.js";
import { sampleGainLutCpu } from "../gpu/GainLutTexture.js";
import { GPU_BACKEND_LEVEL } from "../gpu/GpuDeviceManager.js";
import { SENSOR_METADATA_FLOATS } from "../gpu/SensorMetadataTexture.js";
import {
  GRID_VERT_GLSL,
  buildGridComputeWgsl,
  buildGridFragGlsl,
} from "../gpu/shaders/scalarFieldGrid.shaders.js";
import { TERRAIN_UNKNOWN_THRESHOLD } from "../gpu/TerrainGpuField.js";
import {
  evaluateDefaultFieldCpu,
  validateCustomFieldHook,
} from "../render/FieldHookContract.js";
import { FALLOFF_SCALE, RENDER_MODE } from "../render/SensorDeferredStage.js";
import { evaluateSensorTargetCpu } from "./GpuVisibilityQuery.js";

const DEG_TO_RAD = Math.PI / 180.0;
const TWO_PI = Math.PI * 2.0;
const WGS84_A = 6378137.0;
const WGS84_E2 = 0.0066943799901413165;
const EMPTY_TERRAIN_DATA = new Float32Array([-1e20]);
const EMPTY_LUT_DATA = new Float32Array(720);
const EMPTY_DUMMY_TEXEL = new Float32Array([0.0]);

function normalizeModeInt(mode) {
  if (mode === RENDER_MODE.WEIGHTED_SUM) return 1;
  if (mode === "coverageCount" || mode === RENDER_MODE.HEATMAP) return 2;
  return 0;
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

function computeGridRtcParams(boundsRad) {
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

function computeAtlasVersionStamp(atlas) {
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

const WGS84_B = 6356752.314245179;
const WGS84_EP2 = 0.006739496742276434;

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
 * Evaluates a regular geographic grid over `options.bounds` across `sensors`.
 *
 * @param {object} manager `SensorManager` instance.
 * @param {object} options
 * @returns {Promise<{values: Float32Array, width: number, height: number, bounds: object, mode: string, coveredCount: number, occludedCount: number, outOfRangeCount: number, backend: string, durationMs: number}>}
 */
export async function evaluateScalarFieldGridOnManager(manager, options = {}) {
  const tStart = performance.now();
  if (!options.bounds) {
    throw new Error("evaluateScalarFieldGrid requires `bounds`.");
  }
  const toRad = options.units === "radians" ? 1.0 : DEG_TO_RAD;
  const boundsRad = {
    west: Number(options.bounds.west) * toRad,
    south: Number(options.bounds.south) * toRad,
    east: Number(options.bounds.east) * toRad,
    north: Number(options.bounds.north) * toRad,
  };
  const width = Math.max(1, Math.floor(options.width || 256));
  const height = Math.max(1, Math.floor(options.height || 256));
  const heightAboveGroundM = Number.isFinite(options.heightAboveGroundM)
    ? Number(options.heightAboveGroundM)
    : 1.5;
  const modeStr = options.mode || RENDER_MODE.WEIGHTED_MAX;
  const modeInt = normalizeModeInt(modeStr);
  const falloffScaleInt =
    (options.falloffScale || manager.falloffScale) === FALLOFF_SCALE.LOG
      ? 1
      : 0;
  const customField = validateCustomFieldHook(
    options.customField !== undefined
      ? options.customField
      : manager._customField,
  );
  const cellCount = width * height;
  const values =
    options.outValues instanceof Float32Array &&
    options.outValues.length === cellCount
      ? options.outValues
      : new Float32Array(cellCount);

  if (options.flushDirty !== false) {
    await manager.updateDirtyPages({
      time: options.time,
      forceBackend: options.forceBackend,
    });
  } else {
    manager._ensureLbvh(options.time);
    manager._syncMetadata();
  }

  const sensors = manager._sensors;
  const terrainField = manager._terrainField;
  const requestedBackend =
    options.forceBackend ||
    manager._gpuManager?.getLevel?.() ||
    (getWebGl2Context(manager._scene)
      ? GPU_BACKEND_LEVEL.WEBGL2
      : GPU_BACKEND_LEVEL.CPU);

  // Path 1: WebGPU Compute
  if (
    requestedBackend === GPU_BACKEND_LEVEL.WEBGPU &&
    manager._gpuManager?.getWebGpuDevice?.() &&
    sensors.length > 0
  ) {
    const device = manager._gpuManager.getWebGpuDevice();
    const res = await runGridWebGpu(
      device,
      manager,
      boundsRad,
      width,
      height,
      heightAboveGroundM,
      modeInt,
      falloffScaleInt,
      customField,
      values,
    );
    if (res) {
      return {
        ...res,
        bounds: { ...options.bounds },
        mode: modeStr,
        backend: GPU_BACKEND_LEVEL.WEBGPU,
        durationMs: performance.now() - tStart,
      };
    }
  }

  // Path 2: WebGL2 Offscreen RGBA32F FBO
  const gl = getWebGl2Context(manager._scene);
  const atlasTex = getNativeTextureHandle(manager._atlas?.getCesiumTexture?.());
  const metaTex = getNativeTextureHandle(
    manager._metadata?.getCesiumTexture?.(),
  );
  if (
    requestedBackend !== GPU_BACKEND_LEVEL.CPU &&
    gl &&
    atlasTex &&
    metaTex &&
    sensors.length > 0 &&
    gl.getExtension("EXT_color_buffer_float")
  ) {
    const res = await runGridWebGl2(
      gl,
      manager,
      atlasTex,
      metaTex,
      boundsRad,
      width,
      height,
      heightAboveGroundM,
      modeInt,
      falloffScaleInt,
      customField,
      values,
    );
    if (res) {
      return {
        ...res,
        bounds: { ...options.bounds },
        mode: modeStr,
        backend: GPU_BACKEND_LEVEL.WEBGL2,
        durationMs: performance.now() - tStart,
      };
    }
  }

  // Path 3: CPU Fallback (100% parity)
  const cpuRes = runGridCpu(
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
  );
  return {
    ...cpuRes,
    bounds: { ...options.bounds },
    mode: modeStr,
    backend: GPU_BACKEND_LEVEL.CPU,
    durationMs: performance.now() - tStart,
  };
}

function ensureGridCache(manager) {
  if (!manager._gridEvalCache) {
    manager._gridEvalCache = {
      gl: null,
      glProgs: new Map(),
      glUniforms: new Map(),
      glFbo: null,
      glOutTex: null,
      glDummyTex: null,
      glWidth: 0,
      glHeight: 0,
      gpuDevice: null,
      gpuPipelines: new Map(),
      gpuParamsBuf: null,
      gpuMetaBuf: null,
      gpuMetaSize: 0,
      gpuAtlasBuf: null,
      gpuAtlasSize: 0,
      gpuAtlasStamp: null,
      gpuTerrainBuf: null,
      gpuTerrainSize: 0,
      gpuTerrainRef: null,
      gpuTerrainVersion: -1,
      gpuAttenBuf: null,
      gpuAttenSize: 0,
      gpuAttenRef: null,
      gpuAttenVersion: -1,
      gpuLutBuf: null,
      gpuLutSize: 0,
      gpuOutBuf: null,
      gpuOutSize: 0,
      destroyGpuBuffers() {
        this.gpuParamsBuf?.destroy?.();
        this.gpuMetaBuf?.destroy?.();
        this.gpuAtlasBuf?.destroy?.();
        this.gpuTerrainBuf?.destroy?.();
        this.gpuAttenBuf?.destroy?.();
        this.gpuLutBuf?.destroy?.();
        this.gpuOutBuf?.destroy?.();
        this.gpuParamsBuf = null;
        this.gpuMetaBuf = null;
        this.gpuMetaSize = 0;
        this.gpuAtlasBuf = null;
        this.gpuAtlasSize = 0;
        this.gpuAtlasStamp = null;
        this.gpuTerrainBuf = null;
        this.gpuTerrainSize = 0;
        this.gpuTerrainRef = null;
        this.gpuTerrainVersion = -1;
        this.gpuAttenBuf = null;
        this.gpuAttenSize = 0;
        this.gpuAttenRef = null;
        this.gpuAttenVersion = -1;
        this.gpuLutBuf = null;
        this.gpuLutSize = 0;
        this.gpuOutBuf = null;
        this.gpuOutSize = 0;
      },
      destroy() {
        if (this.gl) {
          for (const p of this.glProgs.values()) {
            this.gl.deleteProgram(p);
          }
          if (this.glFbo) this.gl.deleteFramebuffer(this.glFbo);
          if (this.glOutTex) this.gl.deleteTexture(this.glOutTex);
          if (this.glDummyTex) this.gl.deleteTexture(this.glDummyTex);
        }
        this.destroyGpuBuffers();
        this.glProgs.clear();
        this.glUniforms.clear();
        this.gpuPipelines.clear();
        this.gl = null;
        this.glFbo = null;
        this.glOutTex = null;
        this.glDummyTex = null;
        this.gpuDevice = null;
      },
    };
  }
  return manager._gridEvalCache;
}

async function runGridWebGpu(
  device,
  manager,
  boundsRad,
  width,
  height,
  heightAboveGroundM,
  modeInt,
  falloffScaleInt,
  customField,
  values,
) {
  const cache = ensureGridCache(manager);
  const stamp = computeAtlasVersionStamp(manager._atlas);
  let atlasBytes = manager._atlas.getCpuMirrorBytes?.();
  if (!atlasBytes) {
    if (cache.atlasMirror && cache.atlasStamp === stamp) {
      atlasBytes = cache.atlasMirror;
    } else {
      const gl = getWebGl2Context(manager._scene);
      const atlasTex = getNativeTextureHandle(
        manager._atlas?.getCesiumTexture?.(),
      );
      if (gl && atlasTex) {
        const sz = manager._atlas.size;
        const prevFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING);
        const tmpFbo = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, tmpFbo);
        gl.framebufferTexture2D(
          gl.FRAMEBUFFER,
          gl.COLOR_ATTACHMENT0,
          gl.TEXTURE_2D,
          atlasTex,
          0,
        );
        if (
          gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE
        ) {
          if (
            !cache.atlasMirror ||
            cache.atlasMirror.byteLength !== sz * sz * 4
          ) {
            cache.atlasMirror = new Uint8Array(sz * sz * 4);
          }
          gl.readPixels(
            0,
            0,
            sz,
            sz,
            gl.RGBA,
            gl.UNSIGNED_BYTE,
            cache.atlasMirror,
          );
          cache.atlasStamp = stamp;
          atlasBytes = cache.atlasMirror;
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo);
        gl.deleteFramebuffer(tmpFbo);
      }
    }
  }
  if (!atlasBytes) {
    return null;
  }
  if (cache.gpuDevice !== device) {
    cache.destroyGpuBuffers();
    cache.gpuPipelines.clear();
    cache.gpuDevice = device;
  }
  const wgslKey = customField ? customField.wgsl : "__default__";
  let pipeline = cache.gpuPipelines.get(wgslKey);
  if (!pipeline) {
    const wgsl = buildGridComputeWgsl(customField);
    const module = device.createShaderModule({ code: wgsl });
    pipeline = device.createComputePipeline({
      layout: "auto",
      compute: { module, entryPoint: "main" },
    });
    cache.gpuPipelines.set(wgslKey, pipeline);
  }

  const UNIFORM = 0x0040 | 0x0008;
  const STORAGE = 0x0080 | 0x0008;
  const STORAGE_SRC = 0x0080 | 0x0004;

  const rtc = computeGridRtcParams(boundsRad);
  if (!cache.gpuParamsBuf) {
    cache.gpuParamsBuf = device.createBuffer({ size: 176, usage: UNIFORM });
  }
  const paramsBuf = cache.gpuParamsBuf;
  const f32 = new Float32Array(44);
  const u32 = new Uint32Array(f32.buffer);
  const tf = manager._terrainField;
  const hasT = tf && tf.sampledCount > 0;
  const af = manager._attenuationField;
  const hasA = af && af.sampledCount > 0;
  const attenSteps = Math.max(
    1,
    Math.min(32, Math.floor(manager._attenuationSteps || 12)),
  );
  f32.set(
    [boundsRad.west, boundsRad.south, boundsRad.east, boundsRad.north],
    0,
  );
  if (hasT) {
    f32.set(
      [
        tf.rectangle.west,
        tf.rectangle.south,
        tf.rectangle.east,
        tf.rectangle.north,
      ],
      4,
    );
  }
  u32.set([width, height, manager._sensors.length, modeInt], 8);
  f32.set(
    [heightAboveGroundM, manager._atlas.size, falloffScaleInt, hasT ? 1 : 0],
    12,
  );
  u32.set([hasT ? tf.width : 1, hasT ? tf.height : 1, 0, 0], 16);
  f32.set([...rtc.centerHi, rtc.n0Hi], 20);
  f32.set([...rtc.centerLo, rtc.n0Lo], 24);
  f32.set([rtc.lon0, rtc.lat0, rtc.halfLonSpan, rtc.halfLatSpan], 28);
  f32.set([rtc.sinLat0, rtc.cosLat0, rtc.sinLon0, rtc.cosLon0], 32);
  if (hasA) {
    f32.set(
      [
        af.rectangle.west,
        af.rectangle.south,
        af.rectangle.east,
        af.rectangle.north,
      ],
      36,
    );
  }
  u32.set(
    [hasA ? af.width : 1, hasA ? af.height : 1, hasA ? 1 : 0, attenSteps],
    40,
  );
  device.queue.writeBuffer(paramsBuf, 0, f32);

  const metaSlice = manager._metadata
    .getData()
    .subarray(0, manager._sensors.length * SENSOR_METADATA_FLOATS);
  const metaSize = Math.max(16, metaSlice.byteLength);
  if (!cache.gpuMetaBuf || cache.gpuMetaSize < metaSize) {
    cache.gpuMetaBuf?.destroy?.();
    cache.gpuMetaBuf = device.createBuffer({ size: metaSize, usage: STORAGE });
    cache.gpuMetaSize = metaSize;
  }
  const metaBuf = cache.gpuMetaBuf;
  device.queue.writeBuffer(metaBuf, 0, metaSlice);

  const atlasSize = Math.max(4, atlasBytes.byteLength);
  if (!cache.gpuAtlasBuf || cache.gpuAtlasSize !== atlasSize) {
    cache.gpuAtlasBuf?.destroy?.();
    cache.gpuAtlasBuf = device.createBuffer({
      size: atlasSize,
      usage: STORAGE,
    });
    cache.gpuAtlasSize = atlasSize;
    cache.gpuAtlasStamp = null;
  }
  const atlasBuf = cache.gpuAtlasBuf;
  if (cache.gpuAtlasStamp !== stamp) {
    device.queue.writeBuffer(atlasBuf, 0, atlasBytes);
    cache.gpuAtlasStamp = stamp;
  }

  const tData = hasT ? tf.levels[0].data : EMPTY_TERRAIN_DATA;
  const tSize = Math.max(4, tData.byteLength);
  const tVer = hasT ? tf.version || 0 : -1;
  if (!cache.gpuTerrainBuf || cache.gpuTerrainSize !== tSize) {
    cache.gpuTerrainBuf?.destroy?.();
    cache.gpuTerrainBuf = device.createBuffer({ size: tSize, usage: STORAGE });
    cache.gpuTerrainSize = tSize;
    cache.gpuTerrainRef = null;
  }
  const tBuf = cache.gpuTerrainBuf;
  if (
    cache.gpuTerrainRef !== (hasT ? tf : null) ||
    cache.gpuTerrainVersion !== tVer
  ) {
    device.queue.writeBuffer(tBuf, 0, tData);
    cache.gpuTerrainRef = hasT ? tf : null;
    cache.gpuTerrainVersion = tVer;
  }

  const outBytesLen = width * height * 8;
  if (!cache.gpuOutBuf || cache.gpuOutSize !== outBytesLen) {
    cache.gpuOutBuf?.destroy?.();
    cache.gpuOutBuf = device.createBuffer({
      size: outBytesLen,
      usage: STORAGE_SRC,
    });
    cache.gpuOutSize = outBytesLen;
  }
  const outBuf = cache.gpuOutBuf;

  const lutData =
    manager._gainLut?.hasAny && manager._gainLut.getData()
      ? manager._gainLut.getData()
      : EMPTY_LUT_DATA;
  const lutSize = Math.max(4, lutData.byteLength);
  if (!cache.gpuLutBuf || cache.gpuLutSize < lutSize) {
    cache.gpuLutBuf?.destroy?.();
    cache.gpuLutBuf = device.createBuffer({ size: lutSize, usage: STORAGE });
    cache.gpuLutSize = lutSize;
  }
  const lutBuf = cache.gpuLutBuf;
  device.queue.writeBuffer(lutBuf, 0, lutData);

  const aData = hasA ? af.levels[0].data : EMPTY_TERRAIN_DATA;
  const aSize = Math.max(4, aData.byteLength);
  const aVer = hasA ? af.version || 0 : -1;
  if (!cache.gpuAttenBuf || cache.gpuAttenSize !== aSize) {
    cache.gpuAttenBuf?.destroy?.();
    cache.gpuAttenBuf = device.createBuffer({ size: aSize, usage: STORAGE });
    cache.gpuAttenSize = aSize;
    cache.gpuAttenRef = null;
  }
  const attenBuf = cache.gpuAttenBuf;
  if (
    cache.gpuAttenRef !== (hasA ? af : null) ||
    cache.gpuAttenVersion !== aVer
  ) {
    device.queue.writeBuffer(attenBuf, 0, aData);
    cache.gpuAttenRef = hasA ? af : null;
    cache.gpuAttenVersion = aVer;
  }

  const bg = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: paramsBuf } },
      { binding: 1, resource: { buffer: metaBuf } },
      { binding: 2, resource: { buffer: atlasBuf } },
      { binding: 3, resource: { buffer: tBuf } },
      { binding: 4, resource: { buffer: outBuf } },
      { binding: 5, resource: { buffer: lutBuf } },
      { binding: 6, resource: { buffer: attenBuf } },
    ],
  });

  const enc = device.createCommandEncoder();
  const pass = enc.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bg);
  pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8), 1);
  pass.end();
  device.queue.submit([enc.finish()]);

  const raw = await manager._readback.readWebGpuBuffer(
    device,
    outBuf,
    outBytesLen,
  );

  const outF32 = new Float32Array(
    raw.buffer,
    raw.byteOffset,
    width * height * 2,
  );
  let coveredCount = 0;
  let occludedCount = 0;
  let outOfRangeCount = 0;
  for (let i = 0; i < width * height; i++) {
    values[i] = outF32[i * 2];
    const flag = outF32[i * 2 + 1];
    if (flag === 1) coveredCount++;
    else if (flag === 2) occludedCount++;
    else outOfRangeCount++;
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

async function runGridWebGl2(
  gl,
  manager,
  atlasTex,
  metaTex,
  boundsRad,
  width,
  height,
  heightAboveGroundM,
  modeInt,
  falloffScaleInt,
  customField,
  values,
) {
  const cap = Math.max(64, manager._sensors.length);
  const cache = ensureGridCache(manager);
  if (cache.gl !== gl) {
    cache.glProgs.clear();
    cache.glFbo = null;
    cache.glOutTex = null;
    cache.glDummyTex = null;
    cache.glWidth = 0;
    cache.glHeight = 0;
    cache.gl = gl;
  }
  if (!cache.glDummyTex) {
    const dummy = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, dummy);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.R32F,
      1,
      1,
      0,
      gl.RED,
      gl.FLOAT,
      EMPTY_DUMMY_TEXEL,
    );
    cache.glDummyTex = dummy;
  }
  const progKey = `${cap}:${customField ? customField.glsl : "__default__"}`;
  let prog = cache.glProgs.get(progKey);
  if (!prog) {
    const fragSrc = buildGridFragGlsl(cap, customField);
    const vs = gl.createShader(gl.VERTEX_SHADER);
    gl.shaderSource(vs, GRID_VERT_GLSL);
    gl.compileShader(vs);
    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    gl.shaderSource(fs, fragSrc);
    gl.compileShader(fs);
    if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return null;
    }
    prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      return null;
    }
    cache.glProgs.set(progKey, prog);
  }

  if (
    !cache.glOutTex ||
    !cache.glFbo ||
    cache.glWidth !== width ||
    cache.glHeight !== height
  ) {
    if (cache.glFbo) gl.deleteFramebuffer(cache.glFbo);
    if (cache.glOutTex) gl.deleteTexture(cache.glOutTex);
    const outTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, outTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA32F,
      width,
      height,
      0,
      gl.RGBA,
      gl.FLOAT,
      null,
    );
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      outTex,
      0,
    );
    cache.glOutTex = outTex;
    cache.glFbo = fbo;
    cache.glWidth = width;
    cache.glHeight = height;
  } else {
    gl.bindFramebuffer(gl.FRAMEBUFFER, cache.glFbo);
  }
  const fbo = cache.glFbo;

  const tf = manager._terrainField;
  const hasT = tf && tf.sampledCount > 0;
  const tTex = hasT ? tf.syncWebGl2(gl) : cache.glDummyTex;
  const af = manager._attenuationField;
  const hasA = af && af.sampledCount > 0;
  const aTex = hasA ? af.syncWebGl2(gl) : cache.glDummyTex;
  const attenSteps = Math.max(
    1,
    Math.min(32, Math.floor(manager._attenuationSteps || 12)),
  );
  const lutTex =
    getNativeTextureHandle(manager._gainLut?.getCesiumTexture?.()) ||
    cache.glDummyTex;

  const prevFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING);
  const prevProgram = gl.getParameter(gl.CURRENT_PROGRAM);
  const prevVao = gl.getParameter(gl.VERTEX_ARRAY_BINDING);
  const prevViewport = gl.getParameter(gl.VIEWPORT);
  const prevDepth = gl.isEnabled(gl.DEPTH_TEST);
  const prevScissor = gl.isEnabled(gl.SCISSOR_TEST);
  const prevCull = gl.isEnabled(gl.CULL_FACE);
  const prevStencil = gl.isEnabled(gl.STENCIL_TEST);
  const prevBlend = gl.isEnabled(gl.BLEND);

  gl.bindVertexArray(null);
  gl.disable(gl.DEPTH_TEST);
  gl.disable(gl.SCISSOR_TEST);
  gl.disable(gl.CULL_FACE);
  gl.disable(gl.STENCIL_TEST);
  gl.disable(gl.BLEND);
  gl.colorMask(true, true, true, true);
  gl.viewport(0, 0, width, height);
  gl.useProgram(prog);
  let uLocs = cache.glUniforms.get(prog);
  if (!uLocs) {
    uLocs = {
      u_atlasTex: gl.getUniformLocation(prog, "u_atlasTex"),
      u_metadataTex: gl.getUniformLocation(prog, "u_metadataTex"),
      u_terrainTex: gl.getUniformLocation(prog, "u_terrainTex"),
      u_gainLutTex: gl.getUniformLocation(prog, "u_gainLutTex"),
      u_attenuationTex: gl.getUniformLocation(prog, "u_attenuationTex"),
      u_hasTerrain: gl.getUniformLocation(prog, "u_hasTerrain"),
      u_terrainRect: gl.getUniformLocation(prog, "u_terrainRect"),
      u_hasAttenuation: gl.getUniformLocation(prog, "u_hasAttenuation"),
      u_attenuationSteps: gl.getUniformLocation(prog, "u_attenuationSteps"),
      u_attenuationRect: gl.getUniformLocation(prog, "u_attenuationRect"),
      u_gridRect: gl.getUniformLocation(prog, "u_gridRect"),
      u_heightAboveGroundM: gl.getUniformLocation(prog, "u_heightAboveGroundM"),
      u_sensorCount: gl.getUniformLocation(prog, "u_sensorCount"),
      u_mode: gl.getUniformLocation(prog, "u_mode"),
      u_falloffScale: gl.getUniformLocation(prog, "u_falloffScale"),
      u_atlasTexelSize: gl.getUniformLocation(prog, "u_atlasTexelSize"),
      u_rtcCenterHi: gl.getUniformLocation(prog, "u_rtcCenterHi"),
      u_rtcCenterLo: gl.getUniformLocation(prog, "u_rtcCenterLo"),
      u_rtcGeo: gl.getUniformLocation(prog, "u_rtcGeo"),
      u_rtcTrig: gl.getUniformLocation(prog, "u_rtcTrig"),
      u_rtcN0: gl.getUniformLocation(prog, "u_rtcN0"),
    };
    cache.glUniforms.set(prog, uLocs);
  }
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, atlasTex);
  gl.uniform1i(uLocs.u_atlasTex, 0);
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, metaTex);
  gl.uniform1i(uLocs.u_metadataTex, 1);
  gl.activeTexture(gl.TEXTURE2);
  gl.bindTexture(gl.TEXTURE_2D, tTex);
  gl.uniform1i(uLocs.u_terrainTex, 2);
  gl.activeTexture(gl.TEXTURE3);
  gl.bindTexture(gl.TEXTURE_2D, lutTex);
  gl.uniform1i(uLocs.u_gainLutTex, 3);
  gl.activeTexture(gl.TEXTURE4);
  gl.bindTexture(gl.TEXTURE_2D, aTex);
  gl.uniform1i(uLocs.u_attenuationTex, 4);

  gl.uniform1i(uLocs.u_hasTerrain, hasT ? 1 : 0);
  if (hasT) {
    gl.uniform4f(
      uLocs.u_terrainRect,
      tf.rectangle.west,
      tf.rectangle.south,
      tf.rectangle.east,
      tf.rectangle.north,
    );
  }
  gl.uniform1i(uLocs.u_hasAttenuation, hasA ? 1 : 0);
  gl.uniform1i(uLocs.u_attenuationSteps, attenSteps);
  if (hasA) {
    gl.uniform4f(
      uLocs.u_attenuationRect,
      af.rectangle.west,
      af.rectangle.south,
      af.rectangle.east,
      af.rectangle.north,
    );
  }
  gl.uniform4f(
    uLocs.u_gridRect,
    boundsRad.west,
    boundsRad.south,
    boundsRad.east,
    boundsRad.north,
  );
  gl.uniform1f(uLocs.u_heightAboveGroundM, heightAboveGroundM);
  gl.uniform1i(uLocs.u_sensorCount, manager._sensors.length);
  gl.uniform1i(uLocs.u_mode, modeInt);
  gl.uniform1i(uLocs.u_falloffScale, falloffScaleInt);
  gl.uniform1f(uLocs.u_atlasTexelSize, 1.0 / Math.max(1, manager._atlas.size));
  const rtc = computeGridRtcParams(boundsRad);
  gl.uniform3f(
    uLocs.u_rtcCenterHi,
    rtc.centerHi[0],
    rtc.centerHi[1],
    rtc.centerHi[2],
  );
  gl.uniform3f(
    uLocs.u_rtcCenterLo,
    rtc.centerLo[0],
    rtc.centerLo[1],
    rtc.centerLo[2],
  );
  gl.uniform4f(
    uLocs.u_rtcGeo,
    rtc.lon0,
    rtc.lat0,
    rtc.halfLonSpan,
    rtc.halfLatSpan,
  );
  gl.uniform4f(
    uLocs.u_rtcTrig,
    rtc.sinLat0,
    rtc.cosLat0,
    rtc.sinLon0,
    rtc.cosLon0,
  );
  gl.uniform2f(uLocs.u_rtcN0, rtc.n0Hi, rtc.n0Lo);
  gl.drawArrays(gl.TRIANGLES, 0, 3);

  const expectedLen = width * height * 4;
  if (!cache.glReadbackBuf || cache.glReadbackBuf.length !== expectedLen) {
    cache.glReadbackBuf = new Float32Array(expectedLen);
  }
  const rgbaF32 = cache.glReadbackBuf;
  await manager._readback.readWebGl2Framebuffer(gl, {
    framebuffer: fbo,
    width,
    height,
    format: gl.RGBA,
    type: gl.FLOAT,
    output: rgbaF32,
  });

  gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo);
  gl.useProgram(prevProgram);
  gl.bindVertexArray(prevVao);
  if (prevViewport) {
    gl.viewport(
      prevViewport[0],
      prevViewport[1],
      prevViewport[2],
      prevViewport[3],
    );
  }
  if (prevDepth) gl.enable(gl.DEPTH_TEST);
  if (prevScissor) gl.enable(gl.SCISSOR_TEST);
  if (prevCull) gl.enable(gl.CULL_FACE);
  if (prevStencil) gl.enable(gl.STENCIL_TEST);
  if (prevBlend) gl.enable(gl.BLEND);

  let coveredCount = 0;
  let occludedCount = 0;
  let outOfRangeCount = 0;
  for (let i = 0; i < width * height; i++) {
    values[i] = rgbaF32[i * 4];
    const flag = rgbaF32[i * 4 + 1];
    if (flag === 1) coveredCount++;
    else if (flag === 2) occludedCount++;
    else outOfRangeCount++;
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

function runGridCpu(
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
) {
  const lonSpan = boundsRad.east - boundsRad.west;
  const latSpan = boundsRad.north - boundsRad.south;
  const evalFn = customField?.cpu || evaluateDefaultFieldCpu;

  let coveredCount = 0;
  let occludedCount = 0;
  let outOfRangeCount = 0;

  for (let y = 0; y < height; y++) {
    // Row 0 = north
    const v = (y + 0.5) / height;
    const lat = boundsRad.north - v * latSpan;
    for (let x = 0; x < width; x++) {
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
