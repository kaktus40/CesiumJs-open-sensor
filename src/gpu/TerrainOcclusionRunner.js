/**
 * Exécuteur GPGPU d'occlusion terrain (Max-Pyramid Hi-Z + ray-marching
 * hiérarchique) sur WebGPU, WebGL2 (copie VRAM-à-VRAM sans readback CPU) et
 * repli CPU.
 *
 * Prend en charge :
 * - le mode autonome (`mergeExisting: false`) écrivant une page terrain seule ;
 * - le mode fusion (`mergeExisting: true`) conservant le minimum entre les
 *   hits déjà présents dans la page d'atlas (L2 entités / L4 3D Tiles) et le
 *   premier hit terrain.
 *
 * @module gpu/TerrainOcclusionRunner
 */

import { getNativeTextureHandle, getWebGl2Context } from "../cesiumAdapter.js";
import { ATLAS_PROJECTION } from "../core/DetailedSensor.js";
import {
  OCCLUDED_KIND,
  decodeAtlasTexel,
  encodeAtlasTexel,
} from "./AtlasEncoding.js";
import { GPU_BACKEND_LEVEL } from "./GpuDeviceManager.js";
import { octDecode } from "./OctahedralMapping.js";
import { splitVec3 } from "./PrecisionRtcDf64.js";
import {
  OCCLUSION_TERRAIN_FRAG_GLSL,
  OCCLUSION_TERRAIN_VERT_GLSL,
} from "./shaders/occlusionTerrain.glsl.js";
import { OCCLUSION_TERRAIN_WGSL } from "./shaders/occlusionTerrain.wgsl.js";
import { TerrainGpuField } from "./TerrainGpuField.js";
import { WebGpuToWebGl2Bridge } from "./WebGpuToWebGl2Bridge.js";

const GPU_USAGE_COPY_SRC = 0x0004;
const GPU_USAGE_COPY_DST = 0x0008;
const GPU_USAGE_UNIFORM = 0x0040;
const GPU_USAGE_STORAGE = 0x0080;

function packMaskBitset(maskBytes) {
  const words = new Uint32Array(Math.max(1, Math.ceil(maskBytes.length / 32)));
  for (let i = 0; i < maskBytes.length; i++) {
    if (maskBytes[i]) {
      words[i >>> 5] |= 1 << (i & 31);
    }
  }
  return words;
}

function compileGlProgram(gl, vsSrc, fsSrc) {
  const compile = (type, src) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader) || "Terrain shader compile error";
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
    const log = gl.getProgramInfoLog(prog) || "Terrain program link error";
    gl.deleteProgram(prog);
    throw new Error(log);
  }
  return prog;
}

/**
 * Exécuteur GPGPU d'occlusion terrain Hi-Z.
 */
export class TerrainOcclusionRunner {
  /**
   * @param {object} options
   * @param {object} options.atlas Instance `SensorVisibilityAtlas`.
   * @param {object} [options.gpuManager] Instance `GpuDeviceManager`.
   * @param {object} [options.bridge] Instance `WebGpuToWebGl2Bridge`.
   * @param {WebGL2RenderingContext} [options.webgl2Context] Contexte WebGL2 Cesium.
   */
  constructor(options = {}) {
    if (!options.atlas) {
      throw new Error("TerrainOcclusionRunner requires an atlas.");
    }
    this._atlas = options.atlas;
    this._gpuManager = options.gpuManager || null;
    this._externalGl = options.webgl2Context || null;
    this._ownsBridge = !options.bridge;
    this._bridge = options.bridge || null;

    this._terrainField = null;
    this._destroyed = false;

    // Ressources WebGL2
    this._gl = null;
    this._glProgram = null;
    this._glUniforms = null;
    this._glMaskTex = null;
    this._glFbo = null;
    this._glScratchTex = null;
    this._glScratchSize = 0;

    // Ressources WebGPU
    this._gpuPipeline = null;
    this._gpuParamsBuf = null;
    this._gpuMaskBuf = null;
    this._gpuOutBuf = null;
    this._gpuOutSize = 0;
  }

  isDestroyed() {
    return this._destroyed;
  }

  setTerrainField(terrainField) {
    this._terrainField = terrainField || null;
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
      OCCLUSION_TERRAIN_VERT_GLSL,
      OCCLUSION_TERRAIN_FRAG_GLSL,
    );
    const loc = (name) => gl.getUniformLocation(this._glProgram, name);
    this._glUniforms = {
      originHi: loc("u_originHi"),
      originLo: loc("u_originLo"),
      maxDistance: loc("u_maxDistance"),
      zMax: loc("u_zMax"),
      ellip: loc("u_ellip"),
      rect: loc("u_rect"),
      grid: loc("u_grid"),
      rotMat: loc("u_rotMat"),
      projection: loc("u_projection"),
      domain: loc("u_domain"),
      mergeExisting: loc("u_mergeExisting"),
      hasMask: loc("u_hasMask"),
      maxSteps: loc("u_maxSteps"),
      atlasPageRect: loc("u_atlasPageRect"),
      terrainPyramid: loc("u_terrainPyramid"),
      patternMaskTex: loc("u_patternMaskTex"),
      existingAtlasTex: loc("u_existingAtlasTex"),
    };
    this._glFbo = gl.createFramebuffer();
    this._glMaskTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this._glMaskTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  _ensureWebGpu(device) {
    if (this._gpuDevice === device && this._gpuPipeline) {
      return;
    }
    this._gpuParamsBuf?.destroy?.();
    this._gpuOutBuf?.destroy?.();
    this._bridge?.destroy?.();
    this._gpuOutBuf = null;
    this._gpuOutSize = 0;
    this._gpuDevice = device;

    const module = device.createShaderModule({ code: OCCLUSION_TERRAIN_WGSL });
    this._gpuPipeline = device.createComputePipeline({
      layout: "auto",
      compute: { module, entryPoint: "main" },
    });
    this._gpuParamsBuf = device.createBuffer({
      size: 10 * 16, // 10 vec4 = 160 octets
      usage: GPU_USAGE_UNIFORM | GPU_USAGE_COPY_DST,
    });
    this._bridge = new WebGpuToWebGl2Bridge({
      device,
      atlas: this._atlas,
    });
  }

  /**
   * Calcule (ou fusionne par `min(t)`) l'occlusion terrain Hi-Z d'un senseur
   * dans sa page `SensorVisibilityAtlas`.
   *
   * @param {object} sensor Instance `DetailedSensor`.
   * @param {object} [options]
   * @param {boolean} [options.mergeExisting=false] Fusionne par `min(t)` avec
   *   le contenu déjà présent dans la page (ex. après `EntityOcclusionRunner`).
   * @param {number} [options.epsilon=0.05] Tolérance verticale (m).
   * @param {number} [options.maxSteps=512] Limite de pas Hi-Z.
   * @param {"webgpu"|"webgl2"|"cpu"} [options.forceBackend] Forçage interne pour tests.
   * @returns {Promise<{backend: string, page: object}>}
   */
  async computeSensorPage(sensor, options = {}) {
    if (this._destroyed) {
      throw new Error("TerrainOcclusionRunner is destroyed.");
    }
    const page = this._atlas.allocate(sensor, sensor.lod);
    if (!this._terrainField || this._terrainField.sampledCount === 0) {
      return { backend: GPU_BACKEND_LEVEL.CPU, page };
    }

    const mergeExisting = options.mergeExisting === true;
    const existingBytes = options.existingBytes || null;
    const epsilon = options.epsilon !== undefined ? options.epsilon : 0.05;
    const defaultMaxSteps = Math.max(
      512,
      Math.max(this._terrainField.width, this._terrainField.height) * 2,
    );
    const maxSteps = options.maxSteps || defaultMaxSteps;

    const level =
      options.forceBackend ||
      this._gpuManager?.getLevel?.() ||
      (this._resolveGl() ? GPU_BACKEND_LEVEL.WEBGL2 : GPU_BACKEND_LEVEL.CPU);

    if (level === GPU_BACKEND_LEVEL.WEBGPU) {
      const device = this._gpuManager?.getWebGpuDevice?.();
      if (device) {
        await this._runWebGpu(
          device,
          sensor,
          page,
          mergeExisting,
          existingBytes,
          epsilon,
          maxSteps,
        );
        return { backend: GPU_BACKEND_LEVEL.WEBGPU, page };
      }
    }

    if (level === GPU_BACKEND_LEVEL.WEBGL2) {
      const gl = this._resolveGl();
      if (gl) {
        this._runWebGl2(gl, sensor, page, mergeExisting, epsilon, maxSteps);
        return { backend: GPU_BACKEND_LEVEL.WEBGL2, page };
      }
    }

    this._runCpu(sensor, page, mergeExisting, existingBytes, epsilon, maxSteps);
    return { backend: GPU_BACKEND_LEVEL.CPU, page };
  }

  _runWebGl2(gl, sensor, page, mergeExisting, epsilon, maxSteps) {
    this._ensureWebGl2(gl);
    const u = this._glUniforms;
    const field = this._terrainField;
    const pyramidTex = field.syncWebGl2(gl);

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
    const { c0, rScale } = TerrainGpuField.computeOriginEllipsoidParams(
      sensor.origin,
    );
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
    const canSampleAtlas =
      Boolean(atlasGlTex) && getWebGl2Context(this._atlas._context) === gl;
    // En mode fusion, on rend dans le scratch FBO (pour éviter toute boucle
    // lecture/écriture sur la même texture) puis on copie en VRAM via
    // `copyTexSubImage2D` sans aucun readback CPU !
    const directIntoAtlas = canSampleAtlas && !mergeExisting && !page.cpuMirror;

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
    gl.uniform4f(u.ellip, c0, rScale, epsilon, field.maxHeight);
    gl.uniform4f(
      u.rect,
      field.rectangle.west,
      field.rectangle.south,
      1.0 / field.lonSpan,
      1.0 / field.latSpan,
    );
    gl.uniform4f(
      u.grid,
      field.width,
      field.height,
      field.maxMip,
      field.baseCellMeters,
    );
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
    gl.uniform1i(u.mergeExisting, mergeExisting && canSampleAtlas ? 1 : 0);
    gl.uniform1i(u.hasMask, 1);
    gl.uniform1i(u.maxSteps, maxSteps);
    gl.uniform4f(u.atlasPageRect, page.u0, page.v0, page.uSpan, page.vSpan);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, pyramidTex);
    gl.uniform1i(u.terrainPyramid, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this._glMaskTex);
    gl.uniform1i(u.patternMaskTex, 1);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(
      gl.TEXTURE_2D,
      mergeExisting && canSampleAtlas ? atlasGlTex : this._glMaskTex,
    );
    gl.uniform1i(u.existingAtlasTex, 2);

    gl.drawArrays(gl.TRIANGLES, 0, 3);

    if (directIntoAtlas) {
      page.version++;
      this._atlas._dirtyQueue.delete(sensor);
    } else if (canSampleAtlas && !page.cpuMirror) {
      // Copie VRAM → VRAM directe sans readback CPU
      gl.bindTexture(gl.TEXTURE_2D, atlasGlTex);
      gl.copyTexSubImage2D(
        gl.TEXTURE_2D,
        0,
        page.x,
        page.y,
        0,
        0,
        page.width,
        page.height,
      );
      gl.bindTexture(gl.TEXTURE_2D, null);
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

  async _runWebGpu(
    device,
    sensor,
    page,
    mergeExisting,
    existingBytes,
    epsilon,
    maxSteps,
  ) {
    this._ensureWebGpu(device);
    const field = this._terrainField;
    const { pyramidBuffer, offsetsBuffer } = field.syncWebGpu(device);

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
        usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_SRC | GPU_USAGE_COPY_DST,
      });
      this._gpuOutSize = outBytes;
    }

    const prevBytes = existingBytes || page.cpuMirror || null;
    const canMerge =
      mergeExisting && Boolean(prevBytes) && prevBytes.byteLength >= outBytes;
    if (canMerge) {
      device.queue.writeBuffer(this._gpuOutBuf, 0, prevBytes, 0, outBytes);
    }

    const originSplit = splitVec3(sensor.origin);
    const { c0, rScale } = TerrainGpuField.computeOriginEllipsoidParams(
      sensor.origin,
    );
    const m = sensor.modelMatrix;

    const uniformBuf = new ArrayBuffer(10 * 16);
    const f32 = new Float32Array(uniformBuf);
    const u32 = new Uint32Array(uniformBuf);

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
    f32.set([c0, rScale, epsilon, field.maxHeight], 8);
    f32.set(
      [
        field.rectangle.west,
        field.rectangle.south,
        1.0 / field.lonSpan,
        1.0 / field.latSpan,
      ],
      12,
    );
    f32.set(
      [field.width, field.height, field.maxMip, field.baseCellMeters],
      16,
    );
    f32.set([m[0], m[1], m[2], page.width], 20);
    f32.set([m[4], m[5], m[6], page.height], 24);
    f32.set(
      [
        m[8],
        m[9],
        m[10],
        sensor.projection === ATLAS_PROJECTION.OCTAHEDRAL ? 1 : 0,
      ],
      28,
    );
    f32.set(
      [
        sensor.pattern.clockMin,
        sensor.pattern.clockSpan,
        sensor.pattern.elevationMin,
        sensor.pattern.elevationSpan,
      ],
      32,
    );
    u32.set([canMerge ? 1 : 0, 1, maxSteps, 0], 36);

    device.queue.writeBuffer(this._gpuParamsBuf, 0, uniformBuf);

    const bindGroup = device.createBindGroup({
      layout: this._gpuPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this._gpuParamsBuf } },
        { binding: 1, resource: { buffer: pyramidBuffer } },
        { binding: 2, resource: { buffer: offsetsBuffer } },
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

    await this._bridge.transferBuffer(sensor, this._gpuOutBuf);
  }

  _runCpu(sensor, page, mergeExisting, existingBytes, epsilon, maxSteps) {
    const width = page.width;
    const height = page.height;
    const field = this._terrainField;
    const mask = sensor.pattern.rasterizeMask(width, height, sensor.projection);
    const prevBytes = existingBytes || page.cpuMirror || null;
    const canMerge = mergeExisting && Boolean(prevBytes);
    const out = canMerge
      ? new Uint8Array(prevBytes)
      : new Uint8Array(width * height * 4);
    const m = sensor.modelMatrix;
    const maxDist = sensor.bounds.maxDistance;
    const dirBuf = new Float32Array(3);

    for (let y = 0; y < height; y++) {
      const v = (y + 0.5) / height;
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        const off = idx * 4;
        let existingT = maxDist;
        let existingKind = OCCLUDED_KIND.NONE;

        if (canMerge) {
          const prev = decodeAtlasTexel(
            out[off],
            out[off + 1],
            out[off + 2],
            out[off + 3],
            maxDist,
          );
          if (!prev.inPattern) {
            continue;
          }
          if (prev.valid) {
            existingT = prev.distance;
            existingKind = prev.occludedKind;
          }
        } else if (!mask[idx]) {
          encodeAtlasTexel(
            0.0,
            maxDist,
            { valid: true, inPattern: false, occludedKind: OCCLUDED_KIND.NONE },
            out,
            off,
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
        const tMax = mergeExisting ? Math.min(tBound, existingT) : tBound;

        const hit = field.raycastCpu(sensor.origin, worldDir, tMax, {
          epsilon,
          maxSteps,
        });

        if (hit.hit) {
          encodeAtlasTexel(
            hit.distance,
            maxDist,
            {
              valid: true,
              inPattern: true,
              occludedKind: OCCLUDED_KIND.TERRAIN,
            },
            out,
            off,
          );
        } else if (!mergeExisting) {
          encodeAtlasTexel(
            tBound,
            maxDist,
            { valid: true, inPattern: true, occludedKind: existingKind },
            out,
            off,
          );
        }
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
      if (this._glMaskTex) gl.deleteTexture(this._glMaskTex);
      if (this._glScratchTex) gl.deleteTexture(this._glScratchTex);
      if (this._glFbo) gl.deleteFramebuffer(this._glFbo);
    }
    this._gpuParamsBuf?.destroy?.();
    this._gpuMaskBuf?.destroy?.();
    this._gpuOutBuf?.destroy?.();
    if (this._ownsBridge && this._bridge) {
      this._bridge.destroy();
    }
    this._gl = null;
    this._glProgram = null;
    this._terrainField = null;
  }
}
