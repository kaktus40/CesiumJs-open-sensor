/**
 * Pont de transfert WebGPU → WebGL2 (CesiumJS) pour les pages `RGBA8` de
 * `SensorVisibilityAtlas`.
 *
 * Deux voies complémentaires :
 * - `canvas-blit` : copie la texture WebGPU dans un `OffscreenCanvas` WebGPU
 *   dédié puis téléverse vers la `Cesium.Texture` WebGL2 via
 *   `atlas.uploadPageImageSource()` (`gl.texSubImage2D`, transfert côté GPU
 *   Dawn ↔ ANGLE sans passage par un tableau JS).
 * - `staging-readback` : lit le `GPUBuffer` via `AsyncReadbackQueue` (staging
 *   double-buffer `Uint8Array`) puis appelle `atlas.uploadPageBytes()`.
 *
 * @module gpu/WebGpuToWebGl2Bridge
 */

import { AsyncReadbackQueue } from "./AsyncReadback.js";

export const BRIDGE_MODE = Object.freeze({
  AUTO: "auto",
  CANVAS_BLIT: "canvas-blit",
  STAGING_READBACK: "staging-readback",
});

const BLIT_WGSL = /* wgsl */ `
@group(0) @binding(0) var src_tex: texture_2d<f32>;

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {
  let pos = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0)
  );
  return vec4<f32>(pos[idx], 0.0, 1.0);
}

@fragment
fn fs_main(@builtin(position) frag_coord: vec4<f32>) -> @location(0) vec4<f32> {
  return textureLoad(src_tex, vec2<i32>(i32(frag_coord.x), i32(frag_coord.y)), 0);
}
`;

/**
 * Pont WebGPU → WebGL2 pour transférer des pages `RGBA8` dans un
 * `SensorVisibilityAtlas`.
 */
export class WebGpuToWebGl2Bridge {
  /**
   * @param {object} options
   * @param {GPUDevice} [options.device] Device WebGPU (optionnel si tests unitaires).
   * @param {object} options.atlas Instance `SensorVisibilityAtlas`.
   * @param {AsyncReadbackQueue} [options.readbackQueue] File de readback partagée.
   * @param {"auto"|"canvas-blit"|"staging-readback"} [options.mode="auto"]
   */
  constructor(options = {}) {
    if (!options.atlas) {
      throw new Error("WebGpuToWebGl2Bridge requires an atlas.");
    }
    this._device = options.device || null;
    this._atlas = options.atlas;
    this._ownsReadback = !options.readbackQueue;
    this._readback = options.readbackQueue || new AsyncReadbackQueue();
    this._mode = options.mode || BRIDGE_MODE.AUTO;

    this._canvas = null;
    this._gpuContext = null;
    this._canvasFormat = "rgba8unorm";
    this._blitPipeline = null;
    this._destroyed = false;
  }

  getMode() {
    return this._mode;
  }

  isDestroyed() {
    return this._destroyed;
  }

  _canUseCanvasBlit() {
    if (!this._device) {
      return false;
    }
    if (this._mode === BRIDGE_MODE.STAGING_READBACK) {
      return false;
    }
    return (
      typeof globalThis.OffscreenCanvas === "function" ||
      (typeof globalThis.document !== "undefined" &&
        typeof globalThis.document.createElement === "function")
    );
  }

  _ensureBlitCanvas(width, height) {
    if (!this._canvas) {
      this._canvas =
        typeof globalThis.OffscreenCanvas === "function"
          ? new globalThis.OffscreenCanvas(width, height)
          : globalThis.document.createElement("canvas");
      this._canvas.width = width;
      this._canvas.height = height;
      this._gpuContext = this._canvas.getContext("webgpu");
      if (!this._gpuContext) {
        return false;
      }
      this._canvasFormat = "rgba8unorm";
      this._gpuContext.configure({
        device: this._device,
        format: this._canvasFormat,
        alphaMode: "premultiplied",
      });
    } else if (this._canvas.width !== width || this._canvas.height !== height) {
      this._canvas.width = width;
      this._canvas.height = height;
      this._gpuContext.configure({
        device: this._device,
        format: this._canvasFormat,
        alphaMode: "premultiplied",
      });
    }

    if (!this._blitPipeline) {
      const module = this._device.createShaderModule({ code: BLIT_WGSL });
      this._blitPipeline = this._device.createRenderPipeline({
        layout: "auto",
        vertex: { module, entryPoint: "vs_main" },
        fragment: {
          module,
          entryPoint: "fs_main",
          targets: [{ format: this._canvasFormat }],
        },
        primitive: { topology: "triangle-list" },
      });
    }
    return true;
  }

  /**
   * Transfère une `GPUTexture` WebGPU (`rgba8unorm`) vers la page d'atlas
   * WebGL2 via `OffscreenCanvas` (`canvas-blit`).
   *
   * @param {unknown} sensorKey Clé de page dans `atlas`.
   * @param {GPUTexture} gpuTexture Texture source de taille `(page.width, page.height)`.
   * @returns {Promise<{mode: string, durationMs: number}>}
   */
  async transferTexture(sensorKey, gpuTexture) {
    if (this._destroyed) {
      throw new Error("WebGpuToWebGl2Bridge is destroyed.");
    }
    const page = this._atlas.getPage(sensorKey);
    if (!page) {
      throw new Error("Atlas page must be allocated before transfer.");
    }
    if (
      !this._canUseCanvasBlit() ||
      !this._ensureBlitCanvas(page.width, page.height)
    ) {
      throw new Error(
        "WebGPU canvas-blit path is unavailable in this environment.",
      );
    }

    const t0 = performance.now();
    const bindGroup = this._device.createBindGroup({
      layout: this._blitPipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: gpuTexture.createView() }],
    });
    const encoder = this._device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: this._gpuContext.getCurrentTexture().createView(),
          loadOp: "clear",
          storeOp: "store",
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
        },
      ],
    });
    pass.setPipeline(this._blitPipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(3);
    pass.end();
    this._device.queue.submit([encoder.finish()]);

    this._atlas.uploadPageImageSource(sensorKey, this._canvas);
    return {
      mode: BRIDGE_MODE.CANVAS_BLIT,
      durationMs: performance.now() - t0,
    };
  }

  /**
   * Transfère un `GPUBuffer` WebGPU (`RGBA8` packé) vers la page d'atlas
   * WebGL2 via `AsyncReadbackQueue` (`staging-readback`).
   *
   * @param {unknown} sensorKey Clé de page dans `atlas`.
   * @param {GPUBuffer} gpuBuffer Buffer source de `page.width * page.height * 4` octets.
   * @param {number} [sourceOffset=0]
   * @returns {Promise<{mode: string, durationMs: number, bytes: Uint8Array}>}
   */
  async transferBuffer(sensorKey, gpuBuffer, sourceOffset = 0) {
    if (this._destroyed) {
      throw new Error("WebGpuToWebGl2Bridge is destroyed.");
    }
    const page = this._atlas.getPage(sensorKey);
    if (!page) {
      throw new Error("Atlas page must be allocated before transfer.");
    }
    const t0 = performance.now();
    const byteLength = page.width * page.height * 4;
    const bytes = await this._readback.readWebGpuBuffer(
      this._device,
      gpuBuffer,
      byteLength,
      sourceOffset,
    );
    // The sensor/page may have been freed or replaced while awaiting async WebGPU readback
    // (e.g. rapid ViewshedGizmo dragging or sensor removal).
    if (
      this._destroyed ||
      this._atlas.isDestroyed?.() ||
      !this._atlas.getPage(sensorKey)
    ) {
      return {
        mode: BRIDGE_MODE.STAGING_READBACK,
        durationMs: performance.now() - t0,
        bytes,
        skipped: true,
      };
    }
    this._atlas.uploadPageBytes(sensorKey, bytes);
    return {
      mode: BRIDGE_MODE.STAGING_READBACK,
      durationMs: performance.now() - t0,
      bytes,
    };
  }

  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    try {
      this._gpuContext?.unconfigure?.();
    } catch {
      // Ignorer si déjà libéré.
    }
    this._gpuContext = null;
    this._canvas = null;
    this._blitPipeline = null;
    if (this._ownsReadback) {
      this._readback.destroy();
    }
    this._device = null;
  }
}
