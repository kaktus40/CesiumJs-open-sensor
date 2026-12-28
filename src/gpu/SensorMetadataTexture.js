/**
 * Texture de métadonnées `RGBA32F` décrivant tous les senseurs actifs pour les
 * shaders WebGL2 (`SensorDeferredStage`, `InstancedSensorVolume`) et le
 * compute GPU.
 *
 * Disposition : `12` texels (`48` floats) par ligne (1 ligne = 1 senseur) :
 * - Texel 0 : `(originHi.x, originHi.y, originHi.z, maxDistance)`
 * - Texel 1 : `(originLo.x, originLo.y, originLo.z, zMin)`
 * - Texel 2 : `(atlasU0, atlasV0, atlasUSpan, atlasVSpan)`
 * - Texel 3 : `(clockMin, clockSpan, elevationMin, elevationSpan)`
 * - Texel 4 : `(invRot00, invRot01, invRot02, zMax)`
 * - Texel 5 : `(invRot10, invRot11, invRot12, attenuationRadius)`
 * - Texel 6 : `(invRot20, invRot21, invRot22, packedFlags)`
 * - Texel 7 : `(color.r, color.g, color.b, color.a)`
 * - Texel 8 : `(intersectionColor.r, g, b, intersectionWidth)`
 * - Texel 9 : `(pickColor.r, pickColor.g, pickColor.b, pickColor.a)`
 * - Texel 10 : `(weight, falloffExponent, falloffRefDist, occludedTransmission)`
 * - Texel 11 : `(angularFalloff, 0, 0, 0)`
 *
 * `packedFlags` (entier stocké en float exact < 2^24) :
 * - bit 0 : `show` (1)
 * - bit 1 : `showVolume` (2)
 * - bit 2 : `showIntersection` (4)
 * - bit 3 : `projection === "octahedral"` (8)
 *
 * @module gpu/SensorMetadataTexture
 */

import { getCesium } from "../cesium.js";
import { getNativeTextureHandle, getWebGl2Context } from "../cesiumAdapter.js";
import { ATLAS_PROJECTION } from "../core/DetailedSensor.js";
import { splitVec3 } from "./PrecisionRtcDf64.js";

export const SENSOR_METADATA_TEXELS = 12;
export const SENSOR_METADATA_FLOATS = SENSOR_METADATA_TEXELS * 4;

export const METADATA_FLAG_SHOW = 1;
export const METADATA_FLAG_SHOW_VOLUME = 2;
export const METADATA_FLAG_SHOW_INTERSECTION = 4;
export const METADATA_FLAG_OCTAHEDRAL = 8;
export const METADATA_FLAG_GAIN_LUT = 16;
export const METADATA_FLAG_GAIN_LUT_DB = 32;

/**
 * Magasin compact de métadonnées senseurs synchronisable en `Cesium.Texture`
 * `RGBA32F` (WebGL2 natif).
 */
export class SensorMetadataTexture {
  /**
   * @param {object} [options]
   * @param {number} [options.initialCapacity=64] Capacité initiale en senseurs.
   */
  constructor(options = {}) {
    const cap = Math.max(1, Math.floor(options.initialCapacity || 64));
    this._capacity = cap;
    this._count = 0;
    this._data = new Float32Array(cap * SENSOR_METADATA_FLOATS);
    this._dirty = true;
    this._context = null;
    this._texture = null;
    this._destroyed = false;

    this._scratchHi = new Float32Array(3);
    this._scratchLo = new Float32Array(3);
  }

  get capacity() {
    return this._capacity;
  }

  get count() {
    return this._count;
  }

  getData() {
    return this._data;
  }

  getCesiumTexture() {
    return this._texture;
  }

  isDestroyed() {
    return this._destroyed;
  }

  _ensureCapacity(minCount) {
    if (minCount <= this._capacity) {
      return;
    }
    let nextCap = this._capacity;
    while (nextCap < minCount) {
      nextCap *= 2;
    }
    const nextData = new Float32Array(nextCap * SENSOR_METADATA_FLOATS);
    nextData.set(this._data);
    this._data = nextData;
    this._capacity = nextCap;
    // La taille de texture change : il faudra recréer la texture WebGL2 au sync.
    this._destroyTexture();
    this._dirty = true;
  }

  /**
   * Écrit les 10 texels de métadonnées d'un senseur à la ligne `index`.
   *
   * @param {number} index Indice de ligne `[0..count-1]`.
   * @param {object} sensor Instance `DetailedSensor`.
   * @param {object|null} page Page issue de `SensorVisibilityAtlas.getPage()`.
   * @param {{red: number, green: number, blue: number, alpha: number}} [pickColor]
   */
  writeSensor(index, sensor, page, pickColor = null) {
    if (this._destroyed) {
      throw new Error("SensorMetadataTexture is destroyed.");
    }
    this._ensureCapacity(index + 1);
    if (index + 1 > this._count) {
      this._count = index + 1;
    }

    const base = index * SENSOR_METADATA_FLOATS;
    const d = this._data;
    splitVec3(sensor.origin, this._scratchHi, this._scratchLo);

    // Texel 0 : originHi + maxDistance
    d[base + 0] = this._scratchHi[0];
    d[base + 1] = this._scratchHi[1];
    d[base + 2] = this._scratchHi[2];
    d[base + 3] = sensor.bounds.maxDistance;

    // Texel 1 : originLo + zMin
    d[base + 4] = this._scratchLo[0];
    d[base + 5] = this._scratchLo[1];
    d[base + 6] = this._scratchLo[2];
    d[base + 7] = sensor.zMin;

    // Texel 2 : rectangle d'atlas
    d[base + 8] = page ? page.u0 : 0.0;
    d[base + 9] = page ? page.v0 : 0.0;
    d[base + 10] = page ? page.uSpan : 0.0;
    d[base + 11] = page ? page.vSpan : 0.0;

    // Texel 3 : domaine angulaire du motif
    d[base + 12] = sensor.pattern.clockMin;
    d[base + 13] = sensor.pattern.clockSpan;
    d[base + 14] = sensor.pattern.elevationMin;
    d[base + 15] = sensor.pattern.elevationSpan;

    // Texels 4..6 : 3 lignes de la partie linéaire de `inverseModelMatrix`
    // (Matrix4 Cesium est en column-major : col 0 = [0,1,2], col 1 = [4,5,6], col 2 = [8,9,10])
    const inv = sensor.inverseModelMatrix;
    d[base + 16] = inv[0];
    d[base + 17] = inv[4];
    d[base + 18] = inv[8];
    d[base + 19] = sensor.zMax;

    d[base + 20] = inv[1];
    d[base + 21] = inv[5];
    d[base + 22] = inv[9];
    d[base + 23] = sensor.attenuationRadius;

    const flags =
      (sensor.show ? METADATA_FLAG_SHOW : 0) |
      (sensor.showVolume ? METADATA_FLAG_SHOW_VOLUME : 0) |
      (sensor.showIntersection ? METADATA_FLAG_SHOW_INTERSECTION : 0) |
      (sensor.projection === ATLAS_PROJECTION.OCTAHEDRAL
        ? METADATA_FLAG_OCTAHEDRAL
        : 0) |
      (sensor.gainLut ? METADATA_FLAG_GAIN_LUT : 0) |
      (sensor.gainLut?.mode === "db" ? METADATA_FLAG_GAIN_LUT_DB : 0);

    d[base + 24] = inv[2];
    d[base + 25] = inv[6];
    d[base + 26] = inv[10];
    d[base + 27] = flags;

    // Texel 7 : couleur principale
    d[base + 28] = sensor.color.red;
    d[base + 29] = sensor.color.green;
    d[base + 30] = sensor.color.blue;
    d[base + 31] = sensor.color.alpha;

    // Texel 8 : couleur + largeur du liseré d'intersection
    d[base + 32] = sensor.intersectionColor.red;
    d[base + 33] = sensor.intersectionColor.green;
    d[base + 34] = sensor.intersectionColor.blue;
    d[base + 35] = sensor.intersectionWidth;

    // Texel 9 : couleur de picking unique de l'instance
    d[base + 36] = pickColor ? pickColor.red : 0.0;
    d[base + 37] = pickColor ? pickColor.green : 0.0;
    d[base + 38] = pickColor ? pickColor.blue : 0.0;
    d[base + 39] = pickColor ? pickColor.alpha : 0.0;

    // Texel 10 : generic scalar field parameters for WEIGHTED_MAX / WEIGHTED_SUM
    d[base + 40] = Number.isFinite(sensor.weight) ? sensor.weight : 1.0;
    d[base + 41] = Number.isFinite(sensor.falloffExponent)
      ? Math.max(0.0, sensor.falloffExponent)
      : 2.0;
    d[base + 42] =
      Number.isFinite(sensor.falloffRefDist) && sensor.falloffRefDist > 0.0
        ? sensor.falloffRefDist
        : 1.0;
    d[base + 43] = Number.isFinite(sensor.occludedTransmission)
      ? Math.max(0.0, sensor.occludedTransmission)
      : 0.0;

    // Texel 11 : angular lobe roll-off + Beer-Lambert media attenuation + per-sensor user scalars
    d[base + 44] = Number.isFinite(sensor.angularFalloff)
      ? Math.max(0.0, sensor.angularFalloff)
      : 0.0;
    d[base + 45] = Number.isFinite(sensor.mediaAttenuationPerMeter)
      ? Math.max(0.0, sensor.mediaAttenuationPerMeter)
      : 0.0;
    d[base + 46] = Number.isFinite(sensor.userData) ? sensor.userData : 0.0;
    d[base + 47] = Number.isFinite(sensor.userData2) ? sensor.userData2 : 0.0;

    this._dirty = true;
  }

  /**
   * Réécrit l'ensemble des senseurs actifs et ajuste `count`.
   *
   * @param {Array<object>} entries Entrées `{ sensor, page, pickColor }`.
   */
  packAll(entries) {
    this._ensureCapacity(Math.max(1, entries.length));
    this._count = entries.length;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      this.writeSensor(i, e.sensor, e.page, e.pickColor);
    }
    this._dirty = true;
  }

  /**
   * Synchronise le tampon flottant vers une `Cesium.Texture` `RGBA32F`.
   *
   * @param {object} context `scene.context` CesiumJS.
   * @returns {object|null}
   */
  syncToCesiumContext(context) {
    if (this._destroyed || !context) {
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

    if (!this._texture || this._texture.isDestroyed?.()) {
      this._texture = new Texture({
        context,
        width: SENSOR_METADATA_TEXELS,
        height: this._capacity,
        pixelFormat: PixelFormat.RGBA,
        pixelDatatype: PixelDatatype.FLOAT,
        flipY: false,
        sampler: new Sampler({
          wrapS: TextureWrap.CLAMP_TO_EDGE,
          wrapT: TextureWrap.CLAMP_TO_EDGE,
          minificationFilter: TextureMinificationFilter.NEAREST,
          magnificationFilter: TextureMagnificationFilter.NEAREST,
        }),
        source: {
          width: SENSOR_METADATA_TEXELS,
          height: this._capacity,
          arrayBufferView: this._data,
        },
      });
      this._dirty = false;
      return this._texture;
    }

    if (this._dirty) {
      const gl = getWebGl2Context(context);
      const glTex = getNativeTextureHandle(this._texture);
      if (gl && glTex) {
        gl.bindTexture(gl.TEXTURE_2D, glTex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          0,
          0,
          SENSOR_METADATA_TEXELS,
          this._capacity,
          gl.RGBA,
          gl.FLOAT,
          this._data,
        );
        gl.bindTexture(gl.TEXTURE_2D, null);
      } else if (typeof this._texture.copyFrom === "function") {
        this._texture.copyFrom({
          source: {
            width: SENSOR_METADATA_TEXELS,
            height: this._capacity,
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
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._destroyTexture();
    this._data = new Float32Array(0);
    this._count = 0;
    this._context = null;
  }
}
