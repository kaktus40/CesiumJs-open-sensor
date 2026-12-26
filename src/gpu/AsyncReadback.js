/**
 * File de lectures GPU asynchrones non bloquantes (WebGPU `mapAsync` et WebGL2
 * `PIXEL_PACK_BUFFER` + `gl.fenceSync`).
 *
 * Conçue pour fonctionner sans appel à `gl.finish()` et en restant compatible
 * avec `requestRenderMode: true` de CesiumJS grâce à un polling autonome et un
 * callback `requestRender()` déclenché à chaque complétion.
 *
 * @module gpu/AsyncReadback
 */

const MAP_READ_MODE = 1; // GPUMapMode.READ
const BUFFER_USAGE_MAP_READ = 0x0001;
const BUFFER_USAGE_COPY_DST = 0x0008;

/**
 * File de readback asynchrone avec recyclage des tampons de staging.
 */
export class AsyncReadbackQueue {
  /**
   * @param {object} [options]
   * @param {Function} [options.requestRender] Callback réveillant Cesium en
   *   `requestRenderMode: true` dès qu'un résultat est disponible.
   * @param {number} [options.pollIntervalMs=1] Délai de polling WebGL2 (ms).
   * @param {number} [options.maxPollAttempts=2000] Sécurité anti-boucle infinie.
   */
  constructor(options = {}) {
    this._requestRender =
      typeof options.requestRender === "function"
        ? options.requestRender
        : null;
    this._pollIntervalMs =
      typeof options.pollIntervalMs === "number" && options.pollIntervalMs >= 0
        ? options.pollIntervalMs
        : 1;
    this._maxPollAttempts =
      typeof options.maxPollAttempts === "number" && options.maxPollAttempts > 0
        ? options.maxPollAttempts
        : 2000;

    this._pendingWebGl2 = [];
    this._pollTimer = null;
    this._pboPool = new Map();
    this._webgpuStagingPool = new Map();
    this._destroyed = false;
  }

  isDestroyed() {
    return this._destroyed;
  }

  getPendingCount() {
    return this._pendingWebGl2.length;
  }

  /**
   * Lit de façon asynchrone un `GPUBuffer` WebGPU via un staging buffer recyclé.
   *
   * @param {GPUDevice} device Device WebGPU propriétaire.
   * @param {GPUBuffer} sourceBuffer Buffer source (`COPY_SRC`).
   * @param {number} byteLength Taille en octets à lire (multiple de 4).
   * @param {number} [sourceOffset=0] Décalage en octets dans `sourceBuffer`.
   * @returns {Promise<Uint8Array>} Copie indépendante des octets lus.
   */
  async readWebGpuBuffer(device, sourceBuffer, byteLength, sourceOffset = 0) {
    if (this._destroyed) {
      throw new Error("AsyncReadbackQueue is destroyed.");
    }
    if (!device || !sourceBuffer || !(byteLength > 0)) {
      throw new Error(
        "readWebGpuBuffer requires device, buffer and byteLength > 0.",
      );
    }
    const alignedSize = Math.ceil(byteLength / 4) * 4;
    const staging = this._acquireWebGpuStaging(device, alignedSize);

    try {
      const encoder = device.createCommandEncoder();
      encoder.copyBufferToBuffer(
        sourceBuffer,
        sourceOffset,
        staging,
        0,
        alignedSize,
      );
      device.queue.submit([encoder.finish()]);

      await staging.mapAsync(MAP_READ_MODE, 0, alignedSize);
      if (this._destroyed) {
        staging.unmap();
        throw new Error("AsyncReadbackQueue is destroyed.");
      }
      const mapped = staging.getMappedRange(0, byteLength);
      const copy = new Uint8Array(byteLength);
      copy.set(new Uint8Array(mapped));
      staging.unmap();
      this._releaseWebGpuStaging(device, alignedSize, staging);
      this._notifyRender();
      return copy;
    } catch (err) {
      try {
        staging.destroy?.();
      } catch {
        // Ignorer si déjà détruit.
      }
      throw err;
    }
  }

  _acquireWebGpuStaging(device, byteLength) {
    let bySize = this._webgpuStagingPool.get(device);
    if (!bySize) {
      bySize = new Map();
      this._webgpuStagingPool.set(device, bySize);
    }
    const bucket = bySize.get(byteLength);
    if (bucket && bucket.length > 0) {
      return bucket.shift();
    }
    return device.createBuffer({
      size: byteLength,
      usage: BUFFER_USAGE_COPY_DST | BUFFER_USAGE_MAP_READ,
    });
  }

  _releaseWebGpuStaging(device, byteLength, buffer) {
    if (this._destroyed) {
      buffer.destroy?.();
      return;
    }
    let bySize = this._webgpuStagingPool.get(device);
    if (!bySize) {
      bySize = new Map();
      this._webgpuStagingPool.set(device, bySize);
    }
    let bucket = bySize.get(byteLength);
    if (!bucket) {
      bucket = [];
      bySize.set(byteLength, bucket);
    }
    if (bucket.length < 4) {
      bucket.push(buffer);
    } else {
      buffer.destroy?.();
    }
  }

  /**
   * Lit de façon asynchrone le framebuffer courant (ou fourni) en WebGL2 via
   * `PIXEL_PACK_BUFFER` + `gl.fenceSync` (zéro `gl.finish()`).
   *
   * @param {WebGL2RenderingContext} gl Contexte WebGL2.
   * @param {object} params
   * @param {WebGLFramebuffer|null} [params.framebuffer=null] Framebuffer source.
   * @param {number} [params.x=0]
   * @param {number} [params.y=0]
   * @param {number} params.width
   * @param {number} params.height
   * @param {number} [params.format=gl.RGBA]
   * @param {number} [params.type=gl.UNSIGNED_BYTE]
   * @param {Uint8Array|Float32Array} [params.output] Tampon typé de sortie.
   * @returns {Promise<Uint8Array|Float32Array>}
   */
  readWebGl2Framebuffer(gl, params) {
    if (this._destroyed) {
      return Promise.reject(new Error("AsyncReadbackQueue is destroyed."));
    }
    if (!gl || !params || !(params.width > 0) || !(params.height > 0)) {
      return Promise.reject(
        new Error(
          "readWebGl2Framebuffer requires gl, width > 0 and height > 0.",
        ),
      );
    }

    const x = params.x || 0;
    const y = params.y || 0;
    const width = params.width;
    const height = params.height;
    const format = params.format ?? gl.RGBA;
    const type = params.type ?? gl.UNSIGNED_BYTE;
    const output =
      params.output ||
      (type === gl.FLOAT
        ? new Float32Array(width * height * 4)
        : new Uint8Array(width * height * 4));
    const byteLength = output.byteLength;

    const pbo = this._acquirePbo(gl, byteLength);
    const previousFbo =
      params.framebuffer !== undefined
        ? gl.getParameter(gl.READ_FRAMEBUFFER_BINDING)
        : undefined;

    if (params.framebuffer !== undefined) {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, params.framebuffer);
    }
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
    gl.readPixels(x, y, width, height, format, type, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    if (params.framebuffer !== undefined) {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, previousFbo);
    }

    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();

    return new Promise((resolve, reject) => {
      this._pendingWebGl2.push({
        gl,
        pbo,
        byteLength,
        sync,
        output,
        attempts: 0,
        resolve,
        reject,
      });
      this._schedulePoll();
    });
  }

  _acquirePbo(gl, byteLength) {
    let bySize = this._pboPool.get(gl);
    if (!bySize) {
      bySize = new Map();
      this._pboPool.set(gl, bySize);
    }
    const bucket = bySize.get(byteLength);
    if (bucket && bucket.length > 0) {
      const reused = bucket.shift();
      // Orphan the pooled PBO so ANGLE/Chromium resets its readback shadow copy.
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, reused);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, byteLength, gl.STREAM_READ);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      return reused;
    }
    const pbo = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, byteLength, gl.STREAM_READ);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    return pbo;
  }

  _releasePbo(gl, byteLength, pbo) {
    if (this._destroyed) {
      gl.deleteBuffer?.(pbo);
      return;
    }
    let bySize = this._pboPool.get(gl);
    if (!bySize) {
      bySize = new Map();
      this._pboPool.set(gl, bySize);
    }
    let bucket = bySize.get(byteLength);
    if (!bucket) {
      bucket = [];
      bySize.set(byteLength, bucket);
    }
    if (bucket.length < 4) {
      bucket.push(pbo);
    } else {
      gl.deleteBuffer?.(pbo);
    }
  }

  _schedulePoll() {
    if (this._pollTimer !== null || this._destroyed) {
      return;
    }
    this._pollTimer = setTimeout(() => {
      this._pollTimer = null;
      this._pollWebGl2();
    }, this._pollIntervalMs);
  }

  _pollWebGl2() {
    if (this._destroyed || this._pendingWebGl2.length === 0) {
      return;
    }
    let completedAny = false;
    const remaining = [];

    for (let i = 0; i < this._pendingWebGl2.length; i++) {
      const job = this._pendingWebGl2[i];
      const { gl, sync } = job;
      job.attempts++;

      let status;
      try {
        status = gl.clientWaitSync(sync, 0, 0);
      } catch (err) {
        gl.deleteSync?.(sync);
        gl.deleteBuffer?.(job.pbo);
        job.reject(err);
        continue;
      }

      if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) {
        try {
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, job.pbo);
          gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, job.output);
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
          gl.deleteSync(sync);
          this._releasePbo(gl, job.byteLength, job.pbo);
          completedAny = true;
          job.resolve(job.output);
        } catch (err) {
          gl.deleteSync?.(sync);
          gl.deleteBuffer?.(job.pbo);
          job.reject(err);
        }
      } else if (
        status === gl.WAIT_FAILED ||
        job.attempts >= this._maxPollAttempts
      ) {
        gl.deleteSync?.(sync);
        gl.deleteBuffer?.(job.pbo);
        job.reject(
          new Error(
            status === gl.WAIT_FAILED
              ? "WebGL2 fenceSync failed."
              : "WebGL2 AsyncReadback timed out.",
          ),
        );
      } else {
        remaining.push(job);
      }
    }

    this._pendingWebGl2 = remaining;
    if (completedAny) {
      this._notifyRender();
    }
    if (this._pendingWebGl2.length > 0 && !this._destroyed) {
      this._schedulePoll();
    }
  }

  _notifyRender() {
    if (this._requestRender && !this._destroyed) {
      try {
        this._requestRender();
      } catch {
        // Ne pas faire échouer une lecture pour un callback hôte.
      }
    }
  }

  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    if (this._pollTimer !== null) {
      clearTimeout(this._pollTimer);
      this._pollTimer = null;
    }
    for (let i = 0; i < this._pendingWebGl2.length; i++) {
      const job = this._pendingWebGl2[i];
      try {
        job.gl.deleteSync?.(job.sync);
        job.gl.deleteBuffer?.(job.pbo);
      } catch {
        // Ignorer lors de la destruction.
      }
      job.reject(new Error("AsyncReadbackQueue destroyed."));
    }
    this._pendingWebGl2.length = 0;

    this._pboPool.forEach((bySize, gl) => {
      bySize.forEach((bucket) => {
        for (let i = 0; i < bucket.length; i++) {
          try {
            gl.deleteBuffer?.(bucket[i]);
          } catch {
            // Ignorer si le contexte est déjà perdu.
          }
        }
      });
    });
    this._pboPool.clear();

    this._webgpuStagingPool.forEach((bySize) => {
      bySize.forEach((bucket) => {
        for (let i = 0; i < bucket.length; i++) {
          try {
            bucket[i].destroy?.();
          } catch {
            // Ignorer si déjà détruit.
          }
        }
      });
    });
    this._webgpuStagingPool.clear();
  }
}
