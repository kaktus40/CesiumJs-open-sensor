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
import { GPU_BACKEND_LEVEL } from "../gpu/GpuDeviceManager.js";
import {
  GRID_VERT_GLSL,
  buildGridComputeWgsl,
  buildGridFragGlsl,
} from "../gpu/shaders/scalarFieldGrid.shaders.js";
import { validateCustomFieldHook } from "../render/FieldHookContract.js";
import { FALLOFF_SCALE, RENDER_MODE } from "../render/SensorDeferredStage.js";
import {
  buildMaskedMetadataSlice,
  collectCulledSensorIndices,
  computeAtlasVersionStamp,
  computeGridRtcParams,
  getCachedPolygonMask,
  normalizeExcludeSet,
  normalizeModeInt,
  runGridCpu,
  tallyGridOutput,
} from "./ScalarFieldGridCpu.js";

const DEG_TO_RAD = Math.PI / 180.0;
const EMPTY_TERRAIN_DATA = new Float32Array([-1e20]);
const EMPTY_LUT_DATA = new Float32Array(720);
const EMPTY_DUMMY_TEXEL = new Float32Array([0.0]);
const EMPTY_POLY_BITS = new Uint32Array([0]);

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
  const cache = ensureGridCache(manager);
  const excludeIds = normalizeExcludeSet(options.excludeSensorIds);
  const polyState = getCachedPolygonMask(
    boundsRad,
    width,
    height,
    options.polygon,
    toRad,
    cache,
  );
  const polyMask = polyState.mask;
  const fieldParams = manager.fieldParams || [0.0, 0.0, 0.0, 0.0];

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

  const { culledIndices, activeCount } = collectCulledSensorIndices(
    sensors,
    excludeIds,
    boundsRad,
    heightAboveGroundM,
  );
  if (activeCount === 0) {
    values.fill(0.0);
    return {
      values,
      width,
      height,
      coveredCount: 0,
      occludedCount: 0,
      outOfRangeCount: cellCount,
      bounds: { ...options.bounds },
      mode: modeStr,
      backend: requestedBackend,
      durationMs: performance.now() - tStart,
    };
  }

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
      fieldParams,
      excludeIds,
      polyState,
      culledIndices,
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
      fieldParams,
      excludeIds,
      polyState,
      culledIndices,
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
    fieldParams,
    excludeIds,
    polyMask,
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
      gpuPolyMaskBuf: null,
      gpuPolyMaskSize: 0,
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
        this.gpuPolyMaskBuf?.destroy?.();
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
        this.gpuPolyMaskBuf = null;
        this.gpuPolyMaskSize = 0;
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
          if (this.glExcludeMetaTex)
            this.gl.deleteTexture(this.glExcludeMetaTex);
          if (this.glPolyMaskTex) this.gl.deleteTexture(this.glPolyMaskTex);
        }
        this.destroyGpuBuffers();
        this.glProgs.clear();
        this.glUniforms.clear();
        this.gpuPipelines.clear();
        this.gl = null;
        this.glFbo = null;
        this.glOutTex = null;
        this.glDummyTex = null;
        this.glExcludeMetaTex = null;
        this.glPolyMaskTex = null;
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
  fieldParams,
  excludeIds,
  polyState,
  culledIndices,
) {
  const polyMask = polyState.mask;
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
    cache.gpuParamsBuf = device.createBuffer({ size: 192, usage: UNIFORM });
  }
  const paramsBuf = cache.gpuParamsBuf;
  const f32 = new Float32Array(48);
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
  u32.set([hasT ? tf.width : 1, hasT ? tf.height : 1, polyMask ? 1 : 0, 0], 16);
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
  f32.set(fieldParams, 44);
  device.queue.writeBuffer(paramsBuf, 0, f32);

  const metaSlice = buildMaskedMetadataSlice(
    manager,
    excludeIds,
    cache,
    culledIndices,
  );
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

  const polyBits = polyMask ? polyState.bits : EMPTY_POLY_BITS;
  const polyBufSize = Math.max(4, polyBits.byteLength);
  let polyUploaded = false;
  if (!cache.gpuPolyMaskBuf || cache.gpuPolyMaskSize < polyBufSize) {
    cache.gpuPolyMaskBuf?.destroy?.();
    cache.gpuPolyMaskBuf = device.createBuffer({
      size: polyBufSize,
      usage: STORAGE,
    });
    cache.gpuPolyMaskSize = polyBufSize;
    polyUploaded = true;
  }
  const polyBuf = cache.gpuPolyMaskBuf;
  if (polyMask && (polyState.changed || polyUploaded)) {
    device.queue.writeBuffer(polyBuf, 0, polyBits);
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
      { binding: 7, resource: { buffer: polyBuf } },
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
  const counts = tallyGridOutput(values, outF32, 2, polyMask);
  return {
    values,
    width,
    height,
    ...counts,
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
  fieldParams,
  excludeIds,
  polyState,
  culledIndices,
) {
  const polyMask = polyState.mask;
  const cap = Math.max(64, manager._sensors.length);
  const cache = ensureGridCache(manager);
  if (cache.gl !== gl) {
    cache.glProgs.clear();
    cache.glFbo = null;
    cache.glOutTex = null;
    cache.glDummyTex = null;
    cache.glExcludeMetaTex = null;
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
      u_fieldParams: gl.getUniformLocation(prog, "u_fieldParams"),
      u_hasPolyMask: gl.getUniformLocation(prog, "u_hasPolyMask"),
      u_polyMaskTex: gl.getUniformLocation(prog, "u_polyMaskTex"),
    };
    cache.glUniforms.set(prog, uLocs);
  }
  let boundMetaTex = metaTex;
  if (
    (excludeIds && excludeIds.size > 0) ||
    (culledIndices && culledIndices.size > 0)
  ) {
    const maskedMeta = buildMaskedMetadataSlice(
      manager,
      excludeIds,
      cache,
      culledIndices,
    );
    const rows = manager._sensors.length;
    const needAlloc =
      !cache.glExcludeMetaTex || cache.glExcludeMetaRows !== rows;
    if (!cache.glExcludeMetaTex) {
      cache.glExcludeMetaTex = gl.createTexture();
    }
    boundMetaTex = cache.glExcludeMetaTex;
    gl.bindTexture(gl.TEXTURE_2D, boundMetaTex);
    if (needAlloc) {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA32F,
        12,
        rows,
        0,
        gl.RGBA,
        gl.FLOAT,
        maskedMeta,
      );
      cache.glExcludeMetaRows = rows;
    } else {
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        12,
        rows,
        gl.RGBA,
        gl.FLOAT,
        maskedMeta,
      );
    }
  }
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, atlasTex);
  gl.uniform1i(uLocs.u_atlasTex, 0);
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, boundMetaTex);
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

  let boundPolyTex = cache.glDummyTex;
  if (polyMask) {
    const needAlloc =
      !cache.glPolyMaskTex ||
      cache.glPolyMaskW !== width ||
      cache.glPolyMaskH !== height;
    if (!cache.glPolyMaskTex) {
      cache.glPolyMaskTex = gl.createTexture();
    }
    boundPolyTex = cache.glPolyMaskTex;
    gl.activeTexture(gl.TEXTURE5);
    gl.bindTexture(gl.TEXTURE_2D, boundPolyTex);
    if (needAlloc) {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.R8,
        width,
        height,
        0,
        gl.RED,
        gl.UNSIGNED_BYTE,
        polyMask,
      );
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      cache.glPolyMaskW = width;
      cache.glPolyMaskH = height;
    } else if (polyState.changed) {
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        width,
        height,
        gl.RED,
        gl.UNSIGNED_BYTE,
        polyMask,
      );
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    }
  } else {
    gl.activeTexture(gl.TEXTURE5);
    gl.bindTexture(gl.TEXTURE_2D, boundPolyTex);
  }
  gl.uniform1i(uLocs.u_polyMaskTex, 5);
  gl.uniform1i(uLocs.u_hasPolyMask, polyMask ? 1 : 0);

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
  gl.uniform4f(
    uLocs.u_fieldParams,
    fieldParams[0],
    fieldParams[1],
    fieldParams[2],
    fieldParams[3],
  );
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

  const counts = tallyGridOutput(values, rgbaF32, 4, polyMask);
  return {
    values,
    width,
    height,
    ...counts,
  };
}
