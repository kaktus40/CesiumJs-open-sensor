/**
 * Continuous Line-of-Sight (LOS) coverage analysis along a 3D trajectory
 * (polyline waypoints or time-dynamic CZML `SampledPositionProperty`),
 * computing visibility percentage, radio/optical outage segments, 3D path
 * visualization, and GeoJSON/CSV export.
 *
 * @module queries/TrajectoryLosAnalysis
 */

import { getCesium } from "../cesium.js";
import { LOS_MODE, LineOfSightAnalysis } from "./LineOfSightAnalysis.js";

function interpolateVec3(a, b, t) {
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
    z: a.z + (b.z - a.z) * t,
  };
}

function normalizeSample(entry) {
  if (entry && entry.position) {
    return {
      position: {
        x: Number(entry.position.x),
        y: Number(entry.position.y),
        z: Number(entry.position.z),
      },
      time: entry.time !== undefined ? String(entry.time) : null,
    };
  }
  return {
    position: {
      x: Number(entry.x),
      y: Number(entry.y),
      z: Number(entry.z),
    },
    time: null,
  };
}

/**
 * Samples a polyline or Cesium `SampledPositionProperty` into evenly spaced
 * trajectory points.
 *
 * @param {object} options
 * @param {Array<object>} [options.waypoints] Array of ECEF positions or `{ position, time }`.
 * @param {object} [options.positionProperty] Optional Cesium `SampledPositionProperty` / `PositionProperty`.
 * @param {object} [options.startTime] Cesium `JulianDate` start time (when using `positionProperty`).
 * @param {object} [options.stopTime] Cesium `JulianDate` stop time (when using `positionProperty`).
 * @param {number} [options.samples=24] Number of trajectory samples (`>= 2`).
 * @returns {Array<{ position: { x: number, y: number, z: number }, time: string|null }>}
 */
export function sampleTrajectory(options = {}) {
  const count = Math.max(2, Math.floor(options.samples || 24));
  const { JulianDate } = getCesium();

  if (
    options.positionProperty &&
    typeof options.positionProperty.getValue === "function" &&
    options.startTime &&
    options.stopTime &&
    typeof JulianDate?.secondsDifference === "function"
  ) {
    const totalSec = Math.max(
      0,
      JulianDate.secondsDifference(options.stopTime, options.startTime),
    );
    const out = [];
    for (let i = 0; i < count; i++) {
      const frac = i / (count - 1);
      const t = JulianDate.addSeconds(
        options.startTime,
        totalSec * frac,
        new JulianDate(),
      );
      const pos = options.positionProperty.getValue(t);
      if (pos) {
        out.push({
          position: { x: Number(pos.x), y: Number(pos.y), z: Number(pos.z) },
          time: JulianDate.toIso8601 ? JulianDate.toIso8601(t) : String(frac),
        });
      }
    }
    return out;
  }

  const raw = Array.isArray(options.waypoints)
    ? options.waypoints.map(normalizeSample)
    : [];
  if (raw.length < 2) {
    return raw;
  }

  // Compute cumulative arc length and resample at uniform intervals
  const cumLen = [0];
  for (let i = 1; i < raw.length; i++) {
    const a = raw[i - 1].position;
    const b = raw[i].position;
    cumLen.push(cumLen[i - 1] + Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z));
  }
  const totalLen = cumLen[cumLen.length - 1];
  if (!(totalLen > 1e-6)) {
    return raw;
  }

  const out = [];
  let seg = 0;
  for (let i = 0; i < count; i++) {
    const targetD = (totalLen * i) / (count - 1);
    while (seg < cumLen.length - 2 && cumLen[seg + 1] < targetD) {
      seg++;
    }
    const segLen = Math.max(1e-9, cumLen[seg + 1] - cumLen[seg]);
    const localT = Math.min(1, Math.max(0, (targetD - cumLen[seg]) / segLen));
    out.push({
      position: interpolateVec3(
        raw[seg].position,
        raw[seg + 1].position,
        localT,
      ),
      time: raw[seg].time || raw[seg + 1].time || null,
    });
  }
  return out;
}

/**
 * Analyzes continuous Line-of-Sight visibility along a 3D trajectory.
 */
export class TrajectoryLosAnalysis {
  /**
   * @param {object} options
   * @param {object} options.origin Observer ECEF `Cartesian3`.
   * @param {object|null} [options.scene=null] Optional `Cesium.Scene`.
   * @param {object|null} [options.manager=null] Optional `SensorManager`.
   * @param {object|null} [options.terrainField=null] Optional `TerrainGpuField`.
   * @param {object|null} [options.registry=null] Optional `OccluderRegistry`.
   * @param {Array<object>} [options.waypoints=[]] Polyline waypoints.
   * @param {object} [options.positionProperty=null] Optional Cesium `SampledPositionProperty`.
   * @param {object} [options.startTime=null] Start `JulianDate`.
   * @param {object} [options.stopTime=null] Stop `JulianDate`.
   * @param {number} [options.samples=24] Number of samples along trajectory.
   * @param {"hybrid"|"scene"|"analytic"} [options.mode="analytic"] LOS raycasting strategy.
   * @param {boolean} [options.useGpuBatch=false] Enables GPU batch raycasting via `SensorManager`.
   * @param {boolean} [options.renderPath=true] Renders green/red trajectory segments in `scene.primitives`.
   */
  constructor(options = {}) {
    if (!options.origin) {
      throw new Error("TrajectoryLosAnalysis requires an `origin` Cartesian3.");
    }
    this._scene = options.scene || options.manager?.scene || null;
    this._positionProperty = options.positionProperty || null;
    this._startTime = options.startTime || null;
    this._stopTime = options.stopTime || null;
    this._samples = sampleTrajectory(options);
    this._renderPath = options.renderPath !== false;
    this._destroyed = false;
    this._lastResult = null;
    this._pathPolylines = null;
    this._clockRemover = null;
    this._lastClockKey = null;

    this._los = new LineOfSightAnalysis({
      scene: null, // trajectory renders its own path polylines
      manager: options.manager || null,
      origin: options.origin,
      targets: this._samples.map((s) => s.position),
      terrainField: options.terrainField || null,
      registry: options.registry || null,
      ellipsoidOcclusion: options.ellipsoidOcclusion,
      mode: options.mode || LOS_MODE.ANALYTIC,
      useGpuBatch: Boolean(options.useGpuBatch),
    });
    // Keep scene reference for globe.pick terrain accuracy without drawing radial spokes
    this._los._scene = this._scene;

    this._liveLos = new LineOfSightAnalysis({
      scene: null,
      manager: options.manager || null,
      origin: options.origin,
      targets: [],
      terrainField: options.terrainField || null,
      registry: options.registry || null,
      ellipsoidOcclusion: options.ellipsoidOcclusion,
      mode: options.mode || LOS_MODE.ANALYTIC,
    });
    this._liveLos._scene = this._scene;

    if (this._scene?.primitives && this._renderPath) {
      const { PolylineCollection } = getCesium();
      if (typeof PolylineCollection === "function") {
        this._pathPolylines = new PolylineCollection();
        this._scene.primitives.add(this._pathPolylines);
      }
    }
  }

  /**
   * Executes trajectory visibility analysis and computes outage segments.
   *
   * @returns {Promise<{ totalSamples: number, visibleSamples: number, occludedSamples: number, coverageRatio: number, coveragePercent: number, outageSegments: object[], samples: object[], elapsedMs: number }>}
   */
  async analyze() {
    if (this._destroyed) {
      throw new Error("TrajectoryLosAnalysis is destroyed.");
    }
    const out = await this._los.analyze();
    const samples = out.results.map((r, i) => ({
      index: i,
      time: this._samples[i]?.time || null,
      position: r.target,
      visible: r.visible,
      distanceM: r.distanceM,
      targetDistanceM: r.targetDistanceM,
      clearanceM: r.clearanceM,
      occludedBy: r.occludedBy,
      obstructionPoint: r.obstructionPoint,
    }));

    const outageSegments = [];
    let currentOutage = null;
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      if (!s.visible) {
        if (!currentOutage) {
          currentOutage = {
            startIndex: i,
            endIndex: i,
            startTime: s.time,
            endTime: s.time,
            lengthM: 0,
            dominantOccluder: s.occludedBy,
          };
        } else {
          const prev = samples[i - 1].position;
          const cur = s.position;
          currentOutage.lengthM += Math.hypot(
            cur.x - prev.x,
            cur.y - prev.y,
            cur.z - prev.z,
          );
          currentOutage.endIndex = i;
          currentOutage.endTime = s.time;
        }
      } else if (currentOutage) {
        outageSegments.push(currentOutage);
        currentOutage = null;
      }
    }
    if (currentOutage) {
      outageSegments.push(currentOutage);
    }

    this._renderTrajectoryPath(samples);

    const totalSamples = samples.length;
    const visibleSamples = out.summary.visible;
    const occludedSamples = out.summary.occluded;
    const coverageRatio = totalSamples > 0 ? visibleSamples / totalSamples : 0;

    this._lastResult = {
      totalSamples,
      visibleSamples,
      occludedSamples,
      coverageRatio,
      coveragePercent: coverageRatio * 100,
      outageSegments,
      samples,
      elapsedMs: out.elapsedMs,
    };
    return this._lastResult;
  }

  _renderTrajectoryPath(samples) {
    if (!this._pathPolylines || samples.length < 2) {
      return;
    }
    const { Cartesian3, Color, Material } = getCesium();
    this._pathPolylines.removeAll();
    const visibleColor = Color?.fromCssColorString?.("#22c55e");
    const occludedColor = Color?.fromCssColorString?.("#ef4444");
    for (let i = 1; i < samples.length; i++) {
      const a = samples[i - 1];
      const b = samples[i];
      const vis = a.visible && b.visible;
      this._pathPolylines.add({
        positions: [
          new Cartesian3(a.position.x, a.position.y, a.position.z),
          new Cartesian3(b.position.x, b.position.y, b.position.z),
        ],
        width: 4,
        material: Material?.fromType?.("Color", {
          color: vis ? visibleColor : occludedColor,
        }),
      });
    }
    this._scene?.requestRender?.();
  }

  /**
   * Exports trajectory samples as RFC 4180 CSV.
   *
   * @returns {string}
   */
  exportCsv() {
    const header = "index,time,x,y,z,visible,distanceM,clearanceM,occludedBy";
    const rows = (this._lastResult?.samples || []).map((s) =>
      [
        s.index,
        s.time || "",
        s.position.x.toFixed(3),
        s.position.y.toFixed(3),
        s.position.z.toFixed(3),
        s.visible,
        s.distanceM.toFixed(2),
        s.clearanceM.toFixed(2),
        s.occludedBy,
      ].join(","),
    );
    return [header, ...rows].join("\n");
  }

  /**
   * Exports trajectory visibility segments as GeoJSON.
   *
   * @returns {object}
   */
  toGeoJson() {
    const features = [];
    const samples = this._lastResult?.samples || [];
    const toLonLatH = (p) => {
      const lon = (Math.atan2(p.y, p.x) * 180) / Math.PI;
      const pxy = Math.hypot(p.x, p.y);
      const lat = (Math.atan2(p.z, pxy) * 180) / Math.PI;
      const h = Math.hypot(p.x, p.y, p.z) - 6378137.0;
      return [lon, lat, h];
    };
    for (let i = 1; i < samples.length; i++) {
      const a = samples[i - 1];
      const b = samples[i];
      features.push({
        type: "Feature",
        geometry: {
          type: "LineString",
          coordinates: [toLonLatH(a.position), toLonLatH(b.position)],
        },
        properties: {
          segmentIndex: i - 1,
          visible: a.visible && b.visible,
          occludedBy: a.visible ? b.occludedBy : a.occludedBy,
          time: a.time,
        },
      });
    }
    return { type: "FeatureCollection", features };
  }

  /**
   * Evaluates single-ray live visibility at a specific `JulianDate` (or
   * normalized progress `[0, 1]`) without re-running the full trajectory batch.
   *
   * @param {object|number} julianDateOrProgress Cesium `JulianDate` or normalized `[0, 1]` progress.
   * @returns {Promise<object|null>}
   */
  async evaluateAtTime(julianDateOrProgress) {
    if (this._destroyed || this._samples.length === 0) {
      return null;
    }
    const { JulianDate } = getCesium();
    let pos = null;
    let timeLabel = null;

    if (
      typeof julianDateOrProgress === "object" &&
      julianDateOrProgress !== null &&
      this._positionProperty &&
      typeof this._positionProperty.getValue === "function"
    ) {
      const p = this._positionProperty.getValue(julianDateOrProgress);
      if (p) {
        pos = { x: Number(p.x), y: Number(p.y), z: Number(p.z) };
      }
      timeLabel = JulianDate?.toIso8601
        ? JulianDate.toIso8601(julianDateOrProgress)
        : null;
    }

    if (!pos) {
      let tNorm = 0;
      if (typeof julianDateOrProgress === "number") {
        tNorm = Math.min(1, Math.max(0, julianDateOrProgress));
      } else if (
        this._startTime &&
        this._stopTime &&
        typeof JulianDate?.secondsDifference === "function"
      ) {
        const total = JulianDate.secondsDifference(
          this._stopTime,
          this._startTime,
        );
        const cur = JulianDate.secondsDifference(
          julianDateOrProgress,
          this._startTime,
        );
        tNorm = total > 0 ? Math.min(1, Math.max(0, cur / total)) : 0;
        timeLabel = JulianDate.toIso8601
          ? JulianDate.toIso8601(julianDateOrProgress)
          : String(tNorm);
      }
      const fIdx = tNorm * (this._samples.length - 1);
      const i0 = Math.floor(fIdx);
      const i1 = Math.min(this._samples.length - 1, i0 + 1);
      const frac = fIdx - i0;
      pos = interpolateVec3(
        this._samples[i0].position,
        this._samples[i1].position,
        frac,
      );
      if (!timeLabel) {
        timeLabel = this._samples[i0]?.time || tNorm.toFixed(3);
      }
    }

    this._liveLos.update({ targets: [pos] });
    const out = await this._liveLos.analyze();
    const r = out.results[0];
    if (!r) {
      return null;
    }
    return {
      time: timeLabel,
      position: r.target,
      visible: r.visible,
      distanceM: r.distanceM,
      targetDistanceM: r.targetDistanceM,
      clearanceM: r.clearanceM,
      occludedBy: r.occludedBy,
      obstructionPoint: r.obstructionPoint,
    };
  }

  /**
   * Attaches a `Cesium.Clock` to run single-ray live LOS evaluation on each
   * `clock.onTick` without re-analyzing the full trajectory.
   *
   * @param {object} clock CesiumJS `Clock` instance.
   * @param {Function} [onUpdate] Callback receiving the live sample result.
   * @returns {Function} Detach callback.
   */
  attachClock(clock, onUpdate) {
    this.detachClock();
    if (this._destroyed || !clock?.onTick?.addEventListener) {
      return () => {};
    }
    let inFlight = false;
    this._clockRemover = clock.onTick.addEventListener(async (clk) => {
      if (this._destroyed || inFlight || !clk?.currentTime) {
        return;
      }
      const key = `${clk.currentTime.dayNumber}:${clk.currentTime.secondsOfDay?.toFixed?.(3)}`;
      if (key === this._lastClockKey) {
        return;
      }
      this._lastClockKey = key;
      inFlight = true;
      try {
        const res = await this.evaluateAtTime(clk.currentTime);
        if (res && typeof onUpdate === "function" && !this._destroyed) {
          onUpdate(res);
        }
      } finally {
        inFlight = false;
      }
    });
    return () => this.detachClock();
  }

  /**
   * Detaches any active `Cesium.Clock` listener.
   */
  detachClock() {
    if (this._clockRemover) {
      this._clockRemover();
      this._clockRemover = null;
    }
    this._lastClockKey = null;
  }

  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this.detachClock();
    if (this._pathPolylines && this._scene?.primitives) {
      try {
        this._scene.primitives.remove(this._pathPolylines);
      } catch {
        // Already removed
      }
    }
    this._pathPolylines = null;
    this._los.destroy();
    this._liveLos.destroy();
  }
}
