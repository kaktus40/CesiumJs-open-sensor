/**
 * Exécuteur GPGPU des kernels d'occlusion (Ellipsoïde `DF64` + LBVH entités /
 * glTF concaves / 3D Tiles) sur WebGPU, WebGL2 (render-direct-into-atlas zéro
 * copie) et repli CPU.
 *
 * @module gpu/EntityOcclusionRunner
 */

import { getNativeTextureHandle, getWebGl2Context } from "../cesiumAdapter.js";
import { ATLAS_PROJECTION } from "../core/DetailedSensor.js";
import { encodeAtlasTexel } from "./AtlasEncoding.js";
import { GPU_BACKEND_LEVEL } from "./GpuDeviceManager.js";
import {
  LBVH_NODE_FLOATS,
  LBVH_PRIM_FLOATS,
  raycastLbvhCpu,
} from "./LbvhBuilder.js";
import { octDecode } from "./OctahedralMapping.js";
import { splitVec3 } from "./PrecisionRtcDf64.js";
import {
  LBVH_NODE_TEX_WIDTH,
  LBVH_PRIM_TEX_WIDTH,
  OCCLUSION_ENTITIES_FRAG_GLSL,
  OCCLUSION_ENTITIES_VERT_GLSL,
} from "./shaders/occlusionEntities.glsl.js";
import { OCCLUSION_ENTITIES_WGSL } from "./shaders/occlusionEntities.wgsl.js";
import { WebGpuToWebGl2Bridge } from "./WebGpuToWebGl2Bridge.js";

const GPU_USAGE_COPY_SRC = 0x0004;
const GPU_USAGE_COPY_DST = 0x0008;
const GPU_USAGE_UNIFORM = 0x0040;
const GPU_USAGE_STORAGE = 0x0080;

function packMaskBitset(maskBytes) {
  const wordCount = Math.max(1, Math.ceil(maskBytes.length / 32));
  const words = new Uint32Array(wordCount);
  for (let i = 0; i < maskBytes.length; i++) {
    if (maskBytes[i]) {
      words[i >>> 5] |= 1 << (i & 31);
    }
  }
  return words;
}

function normalizeExcludedTags(excludedTags) {
  const arr = new Int32Array(16);
  if (!excludedTags) {
    return arr;
  }
  let idx = 0;
  for (const tag of excludedTags) {
    if (idx >= 16) {
      break;
    }
    if (Number.isInteger(tag) && tag > 0) {
      arr[idx++] = tag;
    }
  }
  return arr;
}

function compileGlProgram(gl, vsSrc, fsSrc) {
  const compile = (type, src) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader) || "Shader compilation failed";
      gl.deleteShader(shader);
      throw new Error(log);
    }
    return shader;
  };
  const vs = compile(gl.VERTEX_SHADER, vsSrc);
  const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) || "Program link failed";
    gl.deleteProgram(prog);
    throw new Error(log);
  }
  return prog;
}

function uploadPackedFloatTexture(
  gl,
  existingTex,
  data,
  texWidth,
  floatsPerTexel = 4,
) {
  const texelCount = Math.max(1, Math.ceil(data.length / floatsPerTexel));
  const height = Math.max(1, Math.ceil(texelCount / texWidth));
  const padded = new Float32Array(texWidth * height * floatsPerTexel);
  if (data.length > 0) {
    padded.set(data);
  }

  const tex = existingTex || gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA32F,
    texWidth,
    height,
    0,
    gl.RGBA,
    gl.FLOAT,
    padded,
  );
  gl.bindTexture(gl.TEXTURE_2D, null);
  return tex;
}

/**
 * Exécuteur GPGPU des kernels d'occlusion d'entités, glTF concaves et
 * ellipsoïde WGS84.
 */
export class EntityOcclusionRunner {
  /**
   * @param {object} options
   * @param {object} options.atlas Instance `SensorVisibilityAtlas`.
   * @param {object} [options.gpuManager] Instance `GpuDeviceManager`.
   * @param {object} [options.bridge] Instance `WebGpuToWebGl2Bridge`.
   * @param {WebGL2RenderingContext} [options.webgl2Context] Contexte WebGL2
   *   partagé avec CesiumJS (autorise le rendu direct dans l'atlas sans copie).
   */
  constructor(options = {}) {
    if (!options.atlas) {
      throw new Error("EntityOcclusionRunner requires an atlas.");
    }
    this._atlas = options.atlas;
    this._gpuManager = options.gpuManager || null;
    this._externalGl = options.webgl2Context || null;
    this._ownsBridge = !options.bridge;
    this._bridge = options.bridge || null;

    this._lbvh = null;
    this._destroyed = false;

    // Ressources WebGL2
    this._gl = null;
    this._glProgram = null;
    this._glUniforms = null;
    this._glNodesTex = null;
    this._glPrimsTex = null;
    this._glMaskTex = null;
    this._glFbo = null;
    this._glScratchTex = null;
    this._glScratchSize = 0;

    // Ressources WebGPU
    this._gpuPipeline = null;
    this._gpuNodesBuf = null;
    this._gpuPrimsBuf = null;
    this._gpuParamsBuf = null;
    this._gpuMaskBuf = null;
    this._gpuOutBuf = null;
    this._gpuOutSize = 0;
  }

  isDestroyed() {
    return this._destroyed;
  }

  /**
   * Charge un LBVH plat pour les prochains dispatches (partagé entre tous les
   * senseurs de la scène).
   *
   * @param {object} lbvh Résultat de `buildLbvh()`.
   */
  setLbvh(lbvh) {
    if (this._destroyed) {
      return;
    }
    this._lbvh = lbvh;

    // Synchroniser côté WebGL2 si initialisé
    const gl = this._resolveGl();
    if (gl && this._glProgram) {
      this._uploadLbvhWebGl2(gl, lbvh);
    }

    // Synchroniser côté WebGPU si initialisé
    const device = this._gpuManager?.getWebGpuDevice?.();
    if (device && this._gpuPipeline) {
      this._uploadLbvhWebGpu(device, lbvh);
    }
  }

  _resolveGl() {
    if (this._externalGl) {
      return this._externalGl;
    }
    const cesiumGl = getWebGl2Context(this._atlas._context);
    if (cesiumGl) {
      return cesiumGl;
    }
    return this._gpuManager?.getWebGl2Context?.() || null;
  }

  _ensureWebGl2(gl) {
    if (this._gl === gl && this._glProgram) {
      return;
    }
    this._gl = gl;
    this._glProgram = compileGlProgram(
      gl,
      OCCLUSION_ENTITIES_VERT_GLSL,
      OCCLUSION_ENTITIES_FRAG_GLSL,
    );
    const loc = (name) => gl.getUniformLocation(this._glProgram, name);
    this._glUniforms = {
      originHi: loc("u_originHi"),
      originLo: loc("u_originLo"),
      maxDistance: loc("u_maxDistance"),
      zMax: loc("u_zMax"),
      lbvhOriginHi: loc("u_lbvhOriginHi"),
      lbvhOriginLo: loc("u_lbvhOriginLo"),
      tangencyEpsilon: loc("u_tangencyEpsilon"),
      nodeCount: loc("u_nodeCount"),
      rotMat: loc("u_rotMat"),
      projection: loc("u_projection"),
      domain: loc("u_domain"),
      useEllipsoid: loc("u_useEllipsoid"),
      hasMask: loc("u_hasMask"),
      excludedTags: loc("u_excludedTags"),
      nodesTex: loc("u_nodesTex"),
      primsTex: loc("u_primsTex"),
      patternMaskTex: loc("u_patternMaskTex"),
    };
    this._glFbo = gl.createFramebuffer();
    this._glMaskTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this._glMaskTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);

    this._uploadLbvhWebGl2(gl, this._lbvh);
  }

  _uploadLbvhWebGl2(gl, lbvh) {
    const nodes =
      lbvh && lbvh.nodeCount > 0
        ? lbvh.nodes
        : new Float32Array(LBVH_NODE_FLOATS);
    const prims =
      lbvh && lbvh.primitiveCount > 0
        ? lbvh.primitives
        : new Float32Array(LBVH_PRIM_FLOATS);
    this._glNodesTex = uploadPackedFloatTexture(
      gl,
      this._glNodesTex,
      nodes,
      LBVH_NODE_TEX_WIDTH,
    );
    this._glPrimsTex = uploadPackedFloatTexture(
      gl,
      this._glPrimsTex,
      prims,
      LBVH_PRIM_TEX_WIDTH,
    );
  }

  _ensureWebGpu(device) {
    if (this._gpuDevice === device && this._gpuPipeline) {
      return;
    }
    this._gpuParamsBuf?.destroy?.();
    this._gpuNodesBuf?.destroy?.();
    this._gpuPrimsBuf?.destroy?.();
    this._gpuOutBuf?.destroy?.();
    this._bridge?.destroy?.();
    this._gpuOutBuf = null;
    this._gpuOutSize = 0;
    this._gpuDevice = device;

    const module = device.createShaderModule({ code: OCCLUSION_ENTITIES_WGSL });
    this._gpuPipeline = device.createComputePipeline({
      layout: "auto",
      compute: { module, entryPoint: "main" },
    });
    this._gpuParamsBuf = device.createBuffer({
      size: 13 * 16, // 13 vec4 = 208 octets
      usage: GPU_USAGE_UNIFORM | GPU_USAGE_COPY_DST,
    });
    this._bridge = new WebGpuToWebGl2Bridge({
      device,
      atlas: this._atlas,
    });
    this._uploadLbvhWebGpu(device, this._lbvh);
  }

  _uploadLbvhWebGpu(device, lbvh) {
    const nodes =
      lbvh && lbvh.nodeCount > 0
        ? lbvh.nodes
        : new Float32Array(LBVH_NODE_FLOATS);
    const prims =
      lbvh && lbvh.primitiveCount > 0
        ? lbvh.primitives
        : new Float32Array(LBVH_PRIM_FLOATS);

    this._gpuNodesBuf?.destroy?.();
    this._gpuPrimsBuf?.destroy?.();

    this._gpuNodesBuf = device.createBuffer({
      size: Math.max(32, nodes.byteLength),
      usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_DST,
    });
    device.queue.writeBuffer(this._gpuNodesBuf, 0, nodes);

    this._gpuPrimsBuf = device.createBuffer({
      size: Math.max(80, prims.byteLength),
      usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_DST,
    });
    device.queue.writeBuffer(this._gpuPrimsBuf, 0, prims);
  }

  /**
   * Calcule la page d'atlas `RGBA8` d'un senseur et la publie dans
   * `SensorVisibilityAtlas`.
   *
   * @param {object} sensor Instance `DetailedSensor`.
   * @param {object} [options]
   * @param {boolean} [options.ellipsoid=true] Activer l'occlusion WGS84.
   * @param {Set<number>|number[]} [options.excludedTags] Tags d'entités exclues.
   * @param {"webgpu"|"webgl2"|"cpu"} [options.forceBackend] Forçage interne pour tests.
   * @returns {Promise<{backend: string, page: object}>}
   */
  async computeSensorPage(sensor, options = {}) {
    if (this._destroyed) {
      throw new Error("EntityOcclusionRunner is destroyed.");
    }
    const page = this._atlas.allocate(sensor, sensor.lod);
    const useEllipsoid = options.ellipsoid !== false;
    const excludedTags = normalizeExcludedTags(options.excludedTags);

    const level =
      options.forceBackend ||
      this._gpuManager?.getLevel?.() ||
      (this._resolveGl() ? GPU_BACKEND_LEVEL.WEBGL2 : GPU_BACKEND_LEVEL.CPU);

    if (level === GPU_BACKEND_LEVEL.WEBGPU) {
      const device = this._gpuManager?.getWebGpuDevice?.();
      if (device) {
        const rgbaBytes = await this._runWebGpu(
          device,
          sensor,
          page,
          useEllipsoid,
          excludedTags,
        );
        return { backend: GPU_BACKEND_LEVEL.WEBGPU, page, rgbaBytes };
      }
    }

    if (level === GPU_BACKEND_LEVEL.WEBGL2) {
      const gl = this._resolveGl();
      if (gl) {
        this._runWebGl2(gl, sensor, page, useEllipsoid, excludedTags);
        return { backend: GPU_BACKEND_LEVEL.WEBGL2, page };
      }
    }

    this._runCpu(sensor, page, useEllipsoid, new Set(excludedTags));
    return { backend: GPU_BACKEND_LEVEL.CPU, page };
  }

  _runWebGl2(gl, sensor, page, useEllipsoid, excludedTags) {
    this._ensureWebGl2(gl);
    const u = this._glUniforms;

    const maskBytes = sensor.pattern.rasterizeMask(
      page.width,
      page.height,
      sensor.projection,
    );
    const maskUnorm = new Uint8Array(maskBytes.length);
    for (let i = 0; i < maskBytes.length; i++) {
      maskUnorm[i] = maskBytes[i] ? 255 : 0;
    }
    gl.bindTexture(gl.TEXTURE_2D, this._glMaskTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.R8,
      page.width,
      page.height,
      0,
      gl.RED,
      gl.UNSIGNED_BYTE,
      maskUnorm,
    );
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);

    const originSplit = splitVec3(sensor.origin);
    const lbvhOrigin = this._lbvh
      ? this._lbvh.rtcOrigin
      : { x: 0.0, y: 0.0, z: 0.0 };
    const lbvhSplit = splitVec3(lbvhOrigin);

    const m = sensor.modelMatrix;
    const rotMat3 = new Float32Array([
      m[0],
      m[1],
      m[2],
      m[4],
      m[5],
      m[6],
      m[8],
      m[9],
      m[10],
    ]);

    const atlasGlTex = getNativeTextureHandle(this._atlas.getCesiumTexture());
    const directIntoAtlas =
      Boolean(atlasGlTex) &&
      getWebGl2Context(this._atlas._context) === gl &&
      !page.cpuMirror;

    const prevFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING);
    const prevProgram = gl.getParameter(gl.CURRENT_PROGRAM);
    const prevActiveTex = gl.getParameter(gl.ACTIVE_TEXTURE);
    const prevVao = gl.getParameter(gl.VERTEX_ARRAY_BINDING);
    gl.activeTexture(gl.TEXTURE0);
    const prevTex0 = gl.getParameter(gl.TEXTURE_BINDING_2D);
    gl.activeTexture(gl.TEXTURE1);
    const prevTex1 = gl.getParameter(gl.TEXTURE_BINDING_2D);
    gl.activeTexture(gl.TEXTURE2);
    const prevTex2 = gl.getParameter(gl.TEXTURE_BINDING_2D);
    const prevViewport = gl.getParameter(gl.VIEWPORT);
    const prevScissorEnabled = gl.isEnabled(gl.SCISSOR_TEST);
    const prevScissorBox = gl.getParameter(gl.SCISSOR_BOX);
    const prevBlend = gl.isEnabled(gl.BLEND);
    const prevDepth = gl.isEnabled(gl.DEPTH_TEST);

    gl.bindVertexArray(null);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this._glFbo);

    if (directIntoAtlas) {
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D,
        atlasGlTex,
        0,
      );
      gl.viewport(page.x, page.y, page.width, page.height);
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(page.x, page.y, page.width, page.height);
    } else {
      if (!this._glScratchTex || this._glScratchSize !== page.width) {
        if (this._glScratchTex) {
          gl.deleteTexture(this._glScratchTex);
        }
        this._glScratchTex = gl.createTexture();
        this._glScratchSize = page.width;
        gl.bindTexture(gl.TEXTURE_2D, this._glScratchTex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA8,
          page.width,
          page.height,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          null,
        );
      }
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D,
        this._glScratchTex,
        0,
      );
      gl.viewport(0, 0, page.width, page.height);
      gl.disable(gl.SCISSOR_TEST);
    }

    gl.useProgram(this._glProgram);
    gl.uniform3fv(u.originHi, originSplit.hi);
    gl.uniform3fv(u.originLo, originSplit.lo);
    gl.uniform1f(u.maxDistance, sensor.bounds.maxDistance);
    gl.uniform1f(u.zMax, sensor.zMax);
    gl.uniform3fv(u.lbvhOriginHi, lbvhSplit.hi);
    gl.uniform3fv(u.lbvhOriginLo, lbvhSplit.lo);
    gl.uniform1f(u.tangencyEpsilon, sensor.tangencyEpsilon);
    gl.uniform1i(u.nodeCount, this._lbvh ? this._lbvh.nodeCount : 0);
    gl.uniformMatrix3fv(u.rotMat, false, rotMat3);
    gl.uniform1i(
      u.projection,
      sensor.projection === ATLAS_PROJECTION.OCTAHEDRAL ? 1 : 0,
    );
    gl.uniform4f(
      u.domain,
      sensor.pattern.clockMin,
      sensor.pattern.clockSpan,
      sensor.pattern.elevationMin,
      sensor.pattern.elevationSpan,
    );
    gl.uniform1i(u.useEllipsoid, useEllipsoid ? 1 : 0);
    gl.uniform1i(u.hasMask, 1);
    gl.uniform4iv(u.excludedTags, excludedTags);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this._glNodesTex);
    gl.uniform1i(u.nodesTex, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this._glPrimsTex);
    gl.uniform1i(u.primsTex, 1);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this._glMaskTex);
    gl.uniform1i(u.patternMaskTex, 2);

    gl.drawArrays(gl.TRIANGLES, 0, 3);

    if (directIntoAtlas) {
      page.version++;
      this._atlas._dirtyQueue.delete(sensor);
    } else {
      const pixels = new Uint8Array(page.width * page.height * 4);
      gl.readPixels(
        0,
        0,
        page.width,
        page.height,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        pixels,
      );
      this._atlas.uploadPageBytes(sensor, pixels);
    }

    // Restauration propre de l'état WebGL2 de CesiumJS
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, prevTex0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, prevTex1);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, prevTex2);
    gl.activeTexture(prevActiveTex);
    gl.useProgram(prevProgram);
    gl.bindVertexArray(prevVao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo);
    gl.viewport(
      prevViewport[0],
      prevViewport[1],
      prevViewport[2],
      prevViewport[3],
    );
    if (prevScissorEnabled) {
      gl.enable(gl.SCISSOR_TEST);
    } else {
      gl.disable(gl.SCISSOR_TEST);
    }
    gl.scissor(
      prevScissorBox[0],
      prevScissorBox[1],
      prevScissorBox[2],
      prevScissorBox[3],
    );
    if (prevBlend) gl.enable(gl.BLEND);
    if (prevDepth) gl.enable(gl.DEPTH_TEST);
  }

  async _runWebGpu(device, sensor, page, useEllipsoid, excludedTags) {
    this._ensureWebGpu(device);

    const maskBytes = sensor.pattern.rasterizeMask(
      page.width,
      page.height,
      sensor.projection,
    );
    const maskWords = packMaskBitset(maskBytes);

    this._gpuMaskBuf?.destroy?.();
    this._gpuMaskBuf = device.createBuffer({
      size: Math.max(4, maskWords.byteLength),
      usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_DST,
    });
    device.queue.writeBuffer(this._gpuMaskBuf, 0, maskWords);

    const outBytes = page.width * page.height * 4;
    if (!this._gpuOutBuf || this._gpuOutSize !== outBytes) {
      this._gpuOutBuf?.destroy?.();
      this._gpuOutBuf = device.createBuffer({
        size: outBytes,
        usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_SRC,
      });
      this._gpuOutSize = outBytes;
    }

    const originSplit = splitVec3(sensor.origin);
    const lbvhOrigin = this._lbvh
      ? this._lbvh.rtcOrigin
      : { x: 0.0, y: 0.0, z: 0.0 };
    const lbvhSplit = splitVec3(lbvhOrigin);
    const m = sensor.modelMatrix;

    const uniformBuf = new ArrayBuffer(13 * 16);
    const f32 = new Float32Array(uniformBuf);
    const u32 = new Uint32Array(uniformBuf);
    const i32 = new Int32Array(uniformBuf);

    f32.set(
      [
        originSplit.hi[0],
        originSplit.hi[1],
        originSplit.hi[2],
        sensor.bounds.maxDistance,
      ],
      0,
    );
    f32.set(
      [originSplit.lo[0], originSplit.lo[1], originSplit.lo[2], sensor.zMax],
      4,
    );
    f32.set(
      [
        lbvhSplit.hi[0],
        lbvhSplit.hi[1],
        lbvhSplit.hi[2],
        sensor.tangencyEpsilon,
      ],
      8,
    );
    f32.set(
      [
        lbvhSplit.lo[0],
        lbvhSplit.lo[1],
        lbvhSplit.lo[2],
        this._lbvh ? this._lbvh.nodeCount : 0,
      ],
      12,
    );
    f32.set([m[0], m[1], m[2], page.width], 16);
    f32.set([m[4], m[5], m[6], page.height], 20);
    f32.set(
      [
        m[8],
        m[9],
        m[10],
        sensor.projection === ATLAS_PROJECTION.OCTAHEDRAL ? 1 : 0,
      ],
      24,
    );
    f32.set(
      [
        sensor.pattern.clockMin,
        sensor.pattern.clockSpan,
        sensor.pattern.elevationMin,
        sensor.pattern.elevationSpan,
      ],
      28,
    );
    u32.set([useEllipsoid ? 1 : 0, 1, 0, 0], 32);
    i32.set(excludedTags, 36);

    device.queue.writeBuffer(this._gpuParamsBuf, 0, uniformBuf);

    const bindGroup = device.createBindGroup({
      layout: this._gpuPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this._gpuParamsBuf } },
        { binding: 1, resource: { buffer: this._gpuNodesBuf } },
        { binding: 2, resource: { buffer: this._gpuPrimsBuf } },
        { binding: 3, resource: { buffer: this._gpuMaskBuf } },
        { binding: 4, resource: { buffer: this._gpuOutBuf } },
      ],
    });

    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(this._gpuPipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(
      Math.ceil(page.width / 8),
      Math.ceil(page.height / 8),
      1,
    );
    pass.end();
    device.queue.submit([enc.finish()]);

    const transfer = await this._bridge.transferBuffer(sensor, this._gpuOutBuf);
    return transfer.bytes;
  }

  _runCpu(sensor, page, useEllipsoid, excludedTagsSet) {
    const width = page.width;
    const height = page.height;
    const mask = sensor.pattern.rasterizeMask(width, height, sensor.projection);
    const out = new Uint8Array(width * height * 4);
    const m = sensor.modelMatrix;
    const maxDist = sensor.bounds.maxDistance;
    const dirBuf = new Float32Array(3);

    for (let y = 0; y < height; y++) {
      const v = (y + 0.5) / height;
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        if (!mask[idx]) {
          encodeAtlasTexel(
            0.0,
            maxDist,
            { valid: true, inPattern: false, occludedKind: 0 },
            out,
            idx * 4,
          );
          continue;
        }
        const u = (x + 0.5) / width;
        let lx;
        let ly;
        let lz;
        if (sensor.projection === ATLAS_PROJECTION.OCTAHEDRAL) {
          octDecode(u, v, dirBuf);
          lx = dirBuf[0];
          ly = dirBuf[1];
          lz = dirBuf[2];
        } else {
          const clk = sensor.pattern.clockMin + u * sensor.pattern.clockSpan;
          const elev =
            sensor.pattern.elevationMin + v * sensor.pattern.elevationSpan;
          const ce = Math.cos(elev);
          lx = ce * Math.cos(clk);
          ly = ce * Math.sin(clk);
          lz = Math.sin(elev);
        }

        const wx = m[0] * lx + m[4] * ly + m[8] * lz;
        const wy = m[1] * lx + m[5] * ly + m[9] * lz;
        const wz = m[2] * lx + m[6] * ly + m[10] * lz;
        const wLen = Math.hypot(wx, wy, wz) || 1.0;
        const worldDir = { x: wx / wLen, y: wy / wLen, z: wz / wLen };

        const tBound =
          lz > 1e-6
            ? Math.min(maxDist, sensor.zMax / Math.max(lz, 1e-6))
            : maxDist;

        const hit = raycastLbvhCpu(
          this._lbvh,
          sensor.origin,
          worldDir,
          tBound,
          {
            ellipsoid: useEllipsoid,
            tangencyEpsilon: sensor.tangencyEpsilon,
            excludedTags: excludedTagsSet,
          },
        );

        encodeAtlasTexel(
          hit.distance,
          maxDist,
          { valid: true, inPattern: true, occludedKind: hit.kind },
          out,
          idx * 4,
        );
      }
    }

    this._atlas.uploadPageBytes(sensor, out);
  }

  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    const gl = this._gl;
    if (gl) {
      if (this._glProgram) gl.deleteProgram(this._glProgram);
      if (this._glNodesTex) gl.deleteTexture(this._glNodesTex);
      if (this._glPrimsTex) gl.deleteTexture(this._glPrimsTex);
      if (this._glMaskTex) gl.deleteTexture(this._glMaskTex);
      if (this._glScratchTex) gl.deleteTexture(this._glScratchTex);
      if (this._glFbo) gl.deleteFramebuffer(this._glFbo);
    }
    this._gpuNodesBuf?.destroy?.();
    this._gpuPrimsBuf?.destroy?.();
    this._gpuParamsBuf?.destroy?.();
    this._gpuMaskBuf?.destroy?.();
    this._gpuOutBuf?.destroy?.();
    if (this._ownsBridge && this._bridge) {
      this._bridge.destroy();
    }
    this._gl = null;
    this._glProgram = null;
    this._lbvh = null;
  }
}
