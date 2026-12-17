/**
 * Multi-sensor Viewshed Network coordinating multiple `OpenViewshed` nodes on a
 * shared `SensorManager`, supporting cumulative redundancy coverage
 * (0 = dead zone, 1 = single coverage, >= 2 = redundant overlap) and grid
 * redundancy statistics.
 *
 * @module render/OpenViewshedNetwork
 */

import { SensorManager } from "../core/SensorManager.js";
import { OpenViewshed } from "./OpenViewshed.js";
import { RENDER_MODE } from "./SensorDeferredStage.js";

/**
 * Coordinates multiple `OpenViewshed` sensors on a single `SensorManager`
 * for multi-sensor coverage and redundancy visualization.
 */
export class OpenViewshedNetwork {
  /**
   * @param {object} [options]
   * @param {object|null} [options.scene=null] `Cesium.Scene` instance.
   * @param {object|null} [options.manager=null] Optional existing `SensorManager`.
   * @param {number} [options.redundancyTarget=2] Coverage count considered full redundancy (`heatmapMax`).
   * @param {string} [options.renderMode="heatmap"] `"heatmap"` (multi-sensor redundancy) or `"viewshed"`.
   * @param {boolean} [options.pcfEnabled=true] Enables 4-tap PCF edge smoothing.
   */
  constructor(options = {}) {
    this._scene = options.scene || options.manager?.scene || null;
    this._ownsManager = !options.manager;
    this._redundancyTarget = Math.max(
      2,
      Math.floor(options.redundancyTarget || 2),
    );
    this._renderMode = options.renderMode || RENDER_MODE.HEATMAP;

    this._manager =
      options.manager ||
      new SensorManager(this._scene, {
        renderMode: this._renderMode,
        heatmapMax: this._redundancyTarget,
        showVolumes: false,
        showFootprints: true,
        pcfEnabled: options.pcfEnabled !== false,
        backend: options.backend || "auto",
        ellipsoidOcclusion: options.ellipsoidOcclusion !== false,
      });

    if (options.manager) {
      this._manager.renderMode = this._renderMode;
      this._manager.heatmapMax = this._redundancyTarget;
    }

    this._nodes = new Map(); // id -> OpenViewshed
    this._nextId = 1;
    this._destroyed = false;
  }

  getManager() {
    return this._manager;
  }

  get count() {
    return this._nodes.size;
  }

  /**
   * Adds an `OpenViewshed` node to the network.
   *
   * @param {object} params `OpenViewshed` parameters plus optional `id`.
   * @returns {OpenViewshed}
   */
  addViewshed(params = {}) {
    if (this._destroyed) {
      throw new Error("OpenViewshedNetwork is destroyed.");
    }
    const id = params.id || `viewshed_node_${this._nextId++}`;
    if (this._nodes.has(id)) {
      throw new Error(`Duplicate viewshed node id: ${id}`);
    }
    const node = new OpenViewshed({
      ...params,
      scene: this._scene,
      manager: this._manager,
    });
    // Preserve network render mode (heatmap redundancy or viewshed)
    this._manager.renderMode = this._renderMode;
    this._manager.heatmapMax = this._redundancyTarget;
    this._nodes.set(id, node);
    return node;
  }

  /**
   * Removes and destroys a viewshed node by id.
   *
   * @param {string} id
   * @returns {boolean}
   */
  removeViewshed(id) {
    const node = this._nodes.get(id);
    if (!node) {
      return false;
    }
    this._nodes.delete(id);
    node.destroy();
    return true;
  }

  /**
   * Switches between `"heatmap"` (multi-sensor redundancy) and `"viewshed"`.
   *
   * @param {"heatmap"|"viewshed"} mode
   */
  setRenderMode(mode) {
    this._renderMode = mode;
    this._manager.renderMode = mode;
    this._scene?.requestRender?.();
  }

  /**
   * Evaluates 0 / 1 / >=2 redundancy coverage across an array of ECEF sample
   * points (e.g., generated over an area of interest).
   *
   * @param {Array<{ x: number, y: number, z: number }>} samplePoints ECEF sample targets.
   * @returns {Promise<{ totalSamples: number, deadSamples: number, singleCoverageSamples: number, redundantSamples: number, deadPercent: number, singlePercent: number, redundantPercent: number, maxCoverage: number }>}
   */
  async analyzeRedundancy(samplePoints = []) {
    if (this._destroyed) {
      throw new Error("OpenViewshedNetwork is destroyed.");
    }
    const nTargets = samplePoints.length;
    if (nTargets === 0 || this._nodes.size === 0) {
      return {
        totalSamples: nTargets,
        deadSamples: nTargets,
        singleCoverageSamples: 0,
        redundantSamples: 0,
        deadPercent: nTargets > 0 ? 100 : 0,
        singlePercent: 0,
        redundantPercent: 0,
        maxCoverage: 0,
      };
    }

    const batch = await this._manager.queryVisibilityBatch(samplePoints);
    const nSensors = batch.sensorCount;
    let deadSamples = 0;
    let singleCoverageSamples = 0;
    let redundantSamples = 0;
    let maxCoverage = 0;

    for (let t = 0; t < nTargets; t++) {
      let cov = 0;
      for (let s = 0; s < nSensors; s++) {
        const idx = s * nTargets + t;
        if (batch.inVolume[idx] && !batch.occluded[idx]) {
          cov++;
        }
      }
      if (cov > maxCoverage) {
        maxCoverage = cov;
      }
      if (cov === 0) {
        deadSamples++;
      } else if (cov === 1) {
        singleCoverageSamples++;
      } else {
        redundantSamples++;
      }
    }

    return {
      totalSamples: nTargets,
      deadSamples,
      singleCoverageSamples,
      redundantSamples,
      deadPercent: (deadSamples / nTargets) * 100,
      singlePercent: (singleCoverageSamples / nTargets) * 100,
      redundantPercent: (redundantSamples / nTargets) * 100,
      maxCoverage,
    };
  }

  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const node of this._nodes.values()) {
      node.destroy();
    }
    this._nodes.clear();
    if (this._ownsManager) {
      this._manager.destroy();
    }
  }
}
