/**
 * Pure normalization and lookup-table baking helpers for deferred scalar-field
 * rendering (`fieldOpacity`, `fieldParams`, `colorRamp`, and sampler filtering).
 *
 * @module render/FieldRampUtils
 */

import { getCesium } from "../cesium.js";

/**
 * Normalizes and clamps `fieldOpacity` to `[0.0, 1.0]` (default `0.65`).
 *
 * @param {number} [value=0.65] Requested overlay blend opacity.
 * @returns {number} Clamped opacity in `[0.0, 1.0]`.
 */
export function normalizeFieldOpacity(value) {
  return Number.isFinite(value)
    ? Math.max(0.0, Math.min(1.0, Number(value)))
    : 0.65;
}

/**
 * Normalizes a 4-element global `fieldParams` tuple (`[0, 0, 0, 0]` default).
 *
 * @param {Array<number>|Float32Array|{x:number,y:number,z:number,w:number}|null|undefined} value
 * @returns {Array<number>} 4-element array `[x, y, z, w]`.
 */
export function normalizeFieldParams(value) {
  if (!value) return [0.0, 0.0, 0.0, 0.0];
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    return [
      Number.isFinite(value[0]) ? Number(value[0]) : 0.0,
      Number.isFinite(value[1]) ? Number(value[1]) : 0.0,
      Number.isFinite(value[2]) ? Number(value[2]) : 0.0,
      Number.isFinite(value[3]) ? Number(value[3]) : 0.0,
    ];
  }
  return [
    Number.isFinite(value.x) ? Number(value.x) : 0.0,
    Number.isFinite(value.y) ? Number(value.y) : 0.0,
    Number.isFinite(value.z) ? Number(value.z) : 0.0,
    Number.isFinite(value.w) ? Number(value.w) : 0.0,
  ];
}

/**
 * Normalizes `colorRampInterpolation` (`"linear"` default, or `"nearest"`).
 *
 * @param {string|null|undefined} value Requested ramp sampling mode.
 * @returns {"linear"|"nearest"} Normalized interpolation mode.
 */
export function normalizeColorRampInterpolation(value) {
  return value === "nearest" ? "nearest" : "linear";
}

/**
 * Normalizes `pcfTaps` (`4`, `9`, or `12`, default `4`).
 *
 * @param {number|null|undefined} value Requested PCF tap count.
 * @returns {4|9|12} Normalized PCF kernel size.
 */
export function normalizePcfTaps(value) {
  if (value === 9 || value === 12) return value;
  const n = Number(value);
  if (n === 9) return 9;
  if (n === 12) return 12;
  return 4;
}

/**
 * Normalizes `pcssScale` (default `3.0`, clamped `[0.0, 20.0]`).
 *
 * @param {number|null|undefined} value Penumbra expansion factor.
 * @returns {number} Clamped PCSS scale.
 */
export function normalizePcssScale(value) {
  return Number.isFinite(value)
    ? Math.max(0.0, Math.min(20.0, Number(value)))
    : 3.0;
}

/**
 * Normalizes `observerHeightOffsetM` in meters (`>= 0`, default `0.0`).
 *
 * @param {number|null|undefined} value Height offset above surface/terrain in meters.
 * @returns {number} Clamped non-negative offset in meters.
 */
export function normalizeObserverHeightOffsetM(value) {
  return Number.isFinite(value) ? Math.max(0.0, Number(value)) : 0.0;
}

/**
 * Normalizes `observerHeightReference` (`"surface"` default, or `"terrain"`).
 *
 * @param {string|null|undefined} value Reference frame for `observerHeightOffsetM`.
 * @returns {"surface"|"terrain"} Normalized height reference.
 */
export function normalizeObserverHeightReference(value) {
  return value === "terrain" ? "terrain" : "surface";
}

function parseRampColorRgba(color) {
  const { Color } = getCesium();
  if (Array.isArray(color) || ArrayBuffer.isView(color)) {
    return [
      Math.max(0, Math.min(255, Math.round((color[0] ?? 0) * 255))),
      Math.max(0, Math.min(255, Math.round((color[1] ?? 0) * 255))),
      Math.max(0, Math.min(255, Math.round((color[2] ?? 0) * 255))),
      Math.max(0, Math.min(255, Math.round((color[3] ?? 1) * 255))),
    ];
  }
  const c =
    typeof color === "string"
      ? Color.fromCssColorString(color) || Color.WHITE
      : color && typeof color.red === "number"
        ? color
        : Color.WHITE;
  return [
    Math.max(0, Math.min(255, Math.round(c.red * 255))),
    Math.max(0, Math.min(255, Math.round(c.green * 255))),
    Math.max(0, Math.min(255, Math.round(c.blue * 255))),
    Math.max(0, Math.min(255, Math.round((c.alpha ?? 1) * 255))),
  ];
}

/**
 * Bakes an array of `{ stop, color }` entries into a `256x1` `RGBA8` LUT (`Uint8Array`).
 *
 * @param {Array<{stop: number, color: unknown}>|null|undefined} stops
 * @returns {Uint8Array|null}
 */
export function bakeColorRampBytes(stops) {
  if (!Array.isArray(stops) || stops.length === 0) {
    return null;
  }
  const sorted = stops
    .map((entry) => ({
      stop: Number.isFinite(entry?.stop)
        ? Math.max(0.0, Math.min(1.0, Number(entry.stop)))
        : 0.0,
      rgba: parseRampColorRgba(entry?.color),
    }))
    .sort((a, b) => a.stop - b.stop);

  const out = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    const t = i / 255.0;
    let lo = sorted[0];
    let hi = sorted[sorted.length - 1];
    for (let k = 0; k < sorted.length - 1; k++) {
      if (t >= sorted[k].stop && t <= sorted[k + 1].stop) {
        lo = sorted[k];
        hi = sorted[k + 1];
        break;
      }
    }
    if (t <= lo.stop) {
      hi = lo;
    } else if (t >= hi.stop) {
      lo = hi;
    }
    const span = hi.stop - lo.stop;
    const f = span > 1e-6 ? (t - lo.stop) / span : 0.0;
    const off = i * 4;
    out[off + 0] = Math.round(lo.rgba[0] + (hi.rgba[0] - lo.rgba[0]) * f);
    out[off + 1] = Math.round(lo.rgba[1] + (hi.rgba[1] - lo.rgba[1]) * f);
    out[off + 2] = Math.round(lo.rgba[2] + (hi.rgba[2] - lo.rgba[2]) * f);
    out[off + 3] = Math.round(lo.rgba[3] + (hi.rgba[3] - lo.rgba[3]) * f);
  }
  return out;
}
