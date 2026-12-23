/**
 * Lightweight Web Worker pool for asynchronous 3D Tiles (`b3dm` / `glb` / `cmpt`)
 * decoding with automatic main-thread fallback in Node.js or Worker-less hosts.
 *
 * @module gpu/Tiles3dWorkerPool
 */

import { parseB3dmTrianglesAsync } from "./Tiles3dParser.js";

/**
 * Pool of module Web Workers for off-thread 3D Tiles triangle extraction.
 */
export class Tiles3dWorkerPool {
  /**
   * @param {object} [options]
   * @param {number} [options.maxWorkers=2] Maximum concurrent Worker instances.
   * @param {boolean} [options.enabled=true] Enables Worker usage when supported.
   */
  constructor(options = {}) {
    this._maxWorkers = Math.max(1, Math.floor(options.maxWorkers || 2));
    this._enabled =
      options.enabled !== false &&
      typeof globalThis.Worker === "function" &&
      typeof globalThis.window !== "undefined";
    this._workers = [];
    this._nextWorkerIdx = 0;
    this._nextJobId = 1;
    this._pending = new Map();
    this._jobsCompleted = 0;
    this._workerFallbacks = 0;
    this._destroyed = false;
  }

  _ensureWorkers() {
    if (!this._enabled || this._destroyed || this._workers.length > 0) {
      return this._workers.length > 0;
    }
    try {
      const workerUrl = new globalThis.URL(
        "./Tiles3dParserWorker.js",
        import.meta.url,
      );
      for (let i = 0; i < this._maxWorkers; i++) {
        const w = new globalThis.Worker(workerUrl, { type: "module" });
        w.onmessage = (event) => {
          const { id, ok, result, error } = event.data || {};
          const job = this._pending.get(id);
          if (!job) {
            return;
          }
          this._pending.delete(id);
          if (ok) {
            this._jobsCompleted++;
            job.resolve(result);
          } else {
            job.reject(new Error(error || "Worker 3D Tile parse error."));
          }
        };
        w.onerror = () => {
          this._workerFallbacks++;
        };
        this._workers.push(w);
      }
      return true;
    } catch {
      this._enabled = false;
      this._workers = [];
      return false;
    }
  }

  /**
   * Decodes a `b3dm` / `glb` / `cmpt` binary buffer into triangles.
   *
   * @param {ArrayBuffer|Uint8Array} data Binary 3D Tile payload.
   * @param {object} [options] Forwarded to `parseB3dmTrianglesAsync`.
   * @returns {Promise<object>}
   */
  async decode(data, options = {}) {
    if (this._destroyed) {
      throw new Error("Tiles3dWorkerPool is destroyed.");
    }
    if (!this._ensureWorkers()) {
      this._jobsCompleted++;
      return parseB3dmTrianglesAsync(data, options);
    }

    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    // Copy into a standalone buffer so transferring does not detach caller memory.
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const id = this._nextJobId++;
    const worker = this._workers[this._nextWorkerIdx % this._workers.length];
    this._nextWorkerIdx++;

    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject });
      try {
        worker.postMessage({ id, buffer: copy.buffer, options }, [copy.buffer]);
      } catch {
        this._pending.delete(id);
        this._workerFallbacks++;
        parseB3dmTrianglesAsync(bytes, options).then(resolve, reject);
      }
    });
  }

  /**
   * Resolves and decodes a batch of 3D Tile URIs using an optional
   * `resolveTileBytes(uri)` callback (e.g. `cesium-pmtiles` OPFS/archive cache)
   * without triggering duplicate network `fetch()` requests.
   *
   * @param {string[]} uris Tile URIs to decode.
   * @param {object} [options]
   * @param {Function} [options.resolveTileBytes] Async `(uri) => ArrayBuffer|Uint8Array|null`.
   * @returns {Promise<Array<object|null>>}
   */
  async decodeFromUris(uris = [], options = {}) {
    if (this._destroyed) {
      throw new Error("Tiles3dWorkerPool is destroyed.");
    }
    const { resolveTileBytes, ...decodeOpts } = options;
    return Promise.all(
      uris.map(async (uri) => {
        if (!uri) {
          return null;
        }
        let bytes = null;
        if (typeof resolveTileBytes === "function") {
          bytes = await resolveTileBytes(uri);
        } else if (typeof globalThis.fetch === "function") {
          const resp = await globalThis.fetch(uri);
          if (resp && resp.ok !== false) {
            bytes = await resp.arrayBuffer();
          }
        }
        if (!bytes) {
          return null;
        }
        return this.decode(bytes, decodeOpts);
      }),
    );
  }

  /**
   * Returns pool diagnostic counters.
   *
   * @returns {{ workerCount: number, jobsCompleted: number, pendingJobs: number, workerFallbacks: number, usingWorkers: boolean }}
   */
  getStats() {
    return {
      workerCount: this._workers.length,
      jobsCompleted: this._jobsCompleted,
      pendingJobs: this._pending.size,
      workerFallbacks: this._workerFallbacks,
      usingWorkers: this._enabled && this._workers.length > 0,
    };
  }

  /**
   * Terminates all spawned Web Workers and rejects pending jobs.
   */
  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const job of this._pending.values()) {
      job.reject(new Error("Tiles3dWorkerPool destroyed."));
    }
    this._pending.clear();
    for (const w of this._workers) {
      w.terminate?.();
    }
    this._workers = [];
  }
}
