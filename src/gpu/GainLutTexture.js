/**
 * Compact 2D `R32F` Angular Gain Look-Up Table (LUT) texture storing
 * continuous horizontal (azimuth) and vertical (elevation) antenna/lobe
 * gain curves per sensor for WebGL2, WebGPU, and CPU evaluation.
 *
 * Layout: `width = 360` texels (`1°` resolution), `height = 2 * capacity` rows:
 * - Row `2 * sIdx`     : horizontal gain across `[0, 2π)` (periodic wraparound)
 * - Row `2 * sIdx + 1` : vertical gain across `[-π/2, +π/2]` (clamped endpoints)
 *
 * Uses `NEAREST` sampling with explicit 2-tap linear interpolation in GLSL,
 * WGSL, and CPU so no `OES_texture_float_linear` extension is required and all
 * backends produce identical results.
 *
 * @module gpu/GainLutTexture
 */

import { getCesium } from "../cesium.js";
import { getNativeTextureHandle, getWebGl2Context } from "../cesiumAdapter.js";

export const GAIN_LUT_WIDTH = 360;

/**
 * Shared GLSL helper sampling horizontal (periodic) & vertical (clamped) rows
 * of `u_gainLutTex` with manual 2-tap linear interpolation (zero extensions).
 */
export const SAMPLE_GAIN_LUT_GLSL = /* glsl */ `
vec2 sampleGainLutHV(int sIdx, float azRad, float elRad) {
  float azNorm = fract(azRad / 6.283185307179586);
  float elNorm = clamp((elRad + 1.5707963267948966) / 3.141592653589793, 0.0, 1.0);
  int rowH = sIdx * 2;
  int rowV = rowH + 1;
  float hf = azNorm * 360.0;
  int hi0 = int(floor(hf)) % 360;
  int hi1 = (hi0 + 1) % 360;
  float ht = fract(hf);
  float h0 = texelFetch(u_gainLutTex, ivec2(hi0, rowH), 0).r;
  float h1 = texelFetch(u_gainLutTex, ivec2(hi1, rowH), 0).r;
  float hGain = mix(h0, h1, ht);

  float vf = elNorm * 359.0;
  int vi0 = clamp(int(floor(vf)), 0, 359);
  int vi1 = min(359, vi0 + 1);
  float vt = vf - float(vi0);
  float v0 = texelFetch(u_gainLutTex, ivec2(vi0, rowV), 0).r;
  float v1 = texelFetch(u_gainLutTex, ivec2(vi1, rowV), 0).r;
  float vGain = mix(v0, v1, vt);
  return vec2(hGain, vGain);
}
`;

/**
 * Normalizes a `gainLut` descriptor `{ horizontal, vertical, mode }` into
 * fixed `360`-sample `Float32Array` curves.
 *
 * @param {object|null|undefined} gainLut
 * @returns {{horizontal: Float32Array, vertical: Float32Array, mode: "linear"|"db"}|null}
 */
export function normalizeGainLut(gainLut) {
  if (!gainLut || typeof gainLut !== "object") {
    return null;
  }
  const mode = gainLut.mode === "db" ? "db" : "linear";
  const hSrc = gainLut.horizontal;
  const vSrc = gainLut.vertical;
  if (!hSrc?.length && !vSrc?.length) {
    return null;
  }
  const defaultVal = mode === "db" ? 0.0 : 1.0;
  const horizontal = resampleCurve(hSrc, GAIN_LUT_WIDTH, true, defaultVal);
  const vertical = resampleCurve(vSrc, GAIN_LUT_WIDTH, false, defaultVal);
  return { horizontal, vertical, mode };
}

function resampleCurve(src, outLen, periodic, fallbackVal) {
  const out = new Float32Array(outLen);
  if (!src || src.length === 0) {
    out.fill(fallbackVal);
    return out;
  }
  if (src.length === 1) {
    const val = Number.isFinite(src[0]) ? Number(src[0]) : fallbackVal;
    out.fill(val);
    return out;
  }
  const n = src.length;
  for (let i = 0; i < outLen; i++) {
    const u = periodic ? i / outLen : i / (outLen - 1);
    const f = periodic ? u * n : u * (n - 1);
    const i0 = Math.floor(f);
    const t = f - i0;
    const idx0 = periodic
      ? ((i0 % n) + n) % n
      : Math.min(n - 1, Math.max(0, i0));
    const idx1 = periodic
      ? (idx0 + 1) % n
      : Math.min(n - 1, Math.max(0, i0 + 1));
    const v0 = Number.isFinite(src[idx0]) ? Number(src[idx0]) : fallbackVal;
    const v1 = Number.isFinite(src[idx1]) ? Number(src[idx1]) : fallbackVal;
    out[i] = v0 + (v1 - v0) * t;
  }
  return out;
}

/**
 * Evaluates a normalized `gainLut` on CPU at `(azimuthRad, elevationRad)`
 * using the exact same 2-tap linear interpolation as GLSL/WGSL.
 *
 * @param {{horizontal: Float32Array, vertical: Float32Array, mode: "linear"|"db"}} lut
 * @param {number} azimuthRad Local azimuth in radians `[-π, π]`.
 * @param {number} elevationRad Local elevation in radians `[-π/2, π/2]`.
 * @returns {{hGain: number, vGain: number, mode: "linear"|"db"}}
 */
export function sampleGainLutCpu(lut, azimuthRad, elevationRad) {
  let azNorm = (azimuthRad / (Math.PI * 2.0)) % 1.0;
  if (azNorm < 0.0) azNorm += 1.0;
  const elNorm = Math.max(
    0.0,
    Math.min(1.0, (elevationRad + Math.PI * 0.5) / Math.PI),
  );

  const hf = azNorm * GAIN_LUT_WIDTH;
  const hi0 = Math.floor(hf) % GAIN_LUT_WIDTH;
  const hi1 = (hi0 + 1) % GAIN_LUT_WIDTH;
  const ht = hf - Math.floor(hf);
  const hGain =
    lut.horizontal[hi0] + (lut.horizontal[hi1] - lut.horizontal[hi0]) * ht;

  const vf = elNorm * (GAIN_LUT_WIDTH - 1);
  const vi0 = Math.min(GAIN_LUT_WIDTH - 1, Math.max(0, Math.floor(vf)));
  const vi1 = Math.min(GAIN_LUT_WIDTH - 1, vi0 + 1);
  const vt = vf - vi0;
  const vGain =
    lut.vertical[vi0] + (lut.vertical[vi1] - lut.vertical[vi0]) * vt;

  return { hGain, vGain, mode: lut.mode };
}

/**
 * GPU-backed `R32F` Gain LUT texture (`360 × (2 * capacity)`).
 */
export class GainLutTexture {
  constructor(options = {}) {
    this._capacity = Math.max(1, Math.floor(options.initialCapacity || 64));
    this._count = 0;
    this._hasAny = false;
    this._data = null;
    this._dirty = false;
    this._context = null;
    this._texture = null;
    this._destroyed = false;
  }

  get hasAny() {
    return this._hasAny;
  }

  getData() {
    return this._data;
  }

  getCesiumTexture() {
    return this._texture;
  }

  _ensureCapacity(minSensors) {
    if (!this._data) {
      this._capacity = Math.max(this._capacity, minSensors);
      this._data = new Float32Array(this._capacity * 2 * GAIN_LUT_WIDTH);
      return;
    }
    if (minSensors <= this._capacity) {
      return;
    }
    let next = this._capacity;
    while (next < minSensors) {
      next *= 2;
    }
    const grown = new Float32Array(next * 2 * GAIN_LUT_WIDTH);
    grown.set(this._data);
    this._data = grown;
    this._capacity = next;
    this._destroyTexture();
  }

  packAll(sensors) {
    const n = sensors ? sensors.length : 0;
    let any = false;
    for (let i = 0; i < n; i++) {
      const lut = sensors[i]?.gainLut;
      if (lut && lut.horizontal && lut.vertical) {
        any = true;
        break;
      }
    }
    this._count = n;
    this._hasAny = any;
    if (!any) {
      return;
    }
    this._ensureCapacity(Math.max(1, n));
    for (let i = 0; i < n; i++) {
      const lut = sensors[i]?.gainLut;
      if (lut && lut.horizontal && lut.vertical) {
        const hOff = i * 2 * GAIN_LUT_WIDTH;
        const vOff = hOff + GAIN_LUT_WIDTH;
        this._data.set(lut.horizontal, hOff);
        this._data.set(lut.vertical, vOff);
      }
    }
    this._dirty = true;
  }

  syncToCesiumContext(context) {
    if (this._destroyed || !context || !this._hasAny) {
      return null;
    }
    if (this._context !== context) {
      this._destroyTexture();
      this._context = context;
      this._dirty = true;
    }
    const Cesium = getCesium();
    const {
      PixelDatatype,
      PixelFormat,
      Sampler,
      Texture,
      TextureMagnificationFilter,
      TextureMinificationFilter,
      TextureWrap,
    } = Cesium;

    const texHeight = this._capacity * 2;
    if (!this._texture || this._texture.isDestroyed?.()) {
      this._texture = new Texture({
        context,
        width: GAIN_LUT_WIDTH,
        height: texHeight,
        pixelFormat: PixelFormat.RED,
        pixelDatatype: PixelDatatype.FLOAT,
        flipY: false,
        sampler: new Sampler({
          wrapS: TextureWrap.CLAMP_TO_EDGE,
          wrapT: TextureWrap.CLAMP_TO_EDGE,
          minificationFilter: TextureMinificationFilter.NEAREST,
          magnificationFilter: TextureMagnificationFilter.NEAREST,
        }),
        source: {
          width: GAIN_LUT_WIDTH,
          height: texHeight,
          arrayBufferView: this._data,
        },
      });
      this._dirty = false;
      return this._texture;
    }

    if (this._dirty) {
      const gl = getWebGl2Context({ context });
      const handle = getNativeTextureHandle(this._texture);
      if (gl && handle) {
        gl.bindTexture(gl.TEXTURE_2D, handle);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          0,
          0,
          GAIN_LUT_WIDTH,
          texHeight,
          gl.RED,
          gl.FLOAT,
          this._data,
        );
        gl.bindTexture(gl.TEXTURE_2D, null);
      } else {
        this._texture.copyFrom({
          source: {
            width: GAIN_LUT_WIDTH,
            height: texHeight,
            arrayBufferView: this._data,
          },
        });
      }
      this._dirty = false;
    }
    return this._texture;
  }

  _destroyTexture() {
    if (this._texture && !this._texture.isDestroyed?.()) {
      this._texture.destroy();
    }
    this._texture = null;
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._destroyTexture();
    this._context = null;
    this._data = null;
  }
}
