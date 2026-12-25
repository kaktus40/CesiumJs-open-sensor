/**
 * Clustering écran sur grille `16 × 16` pixels des volumes englobants (BDV)
 * de senseurs actifs pour le rendu différé anti-overdraw (`SensorDeferredStage`).
 *
 * Produit deux textures WebGL2 `RGBA32F` (`u_tileMetaTex` et `u_tileIndicesTex`)
 * listant uniquement les senseurs recouvrant chaque tuile écran (typiquement
 * 0 à 8 au lieu de 500), avec réutilisation des tampons mémoire (zéro
 * allocation par frame après amorçage).
 *
 * @module render/ScreenTileClusterer
 */

import { getCesium } from "../cesium.js";
import { getNativeTextureHandle, getWebGl2Context } from "../cesiumAdapter.js";

export const DEFAULT_TILE_SIZE = 16;
export const DEFAULT_MAX_SENSORS_PER_TILE = 64;
const INDEX_TEX_WIDTH = 1024;

function transformPointMat4(m, x, y, z, out) {
  out[0] = m[0] * x + m[4] * y + m[8] * z + m[12];
  out[1] = m[1] * x + m[5] * y + m[9] * z + m[13];
  out[2] = m[2] * x + m[6] * y + m[10] * z + m[14];
  out[3] = m[3] * x + m[7] * y + m[11] * z + m[15];
}

/**
 * Projette une sphère englobante monde `(center, radius)` sur le viewport
 * écran `(width, height)` et retourne les indices de tuiles recouverts, ou
 * `null` si la sphère est totalement hors frustum.
 *
 * @param {{x: number, y: number, z: number}} center Centre monde ECEF.
 * @param {number} radius Rayon englobant (m).
 * @param {ArrayLike<number>} viewMatrix Matrice vue 4×4 column-major.
 * @param {ArrayLike<number>} projMatrix Matrice projection 4×4 column-major.
 * @param {number} viewportWidth Largeur viewport en pixels.
 * @param {number} viewportHeight Hauteur viewport en pixels.
 * @param {number} tileSize Taille d'une tuile écran en pixels (ex. 16).
 * @param {number} [near=1.0] Plan proche caméra (m).
 * @param {Float64Array} [scratch] Tampon temporaire de 8 nombres.
 * @returns {{tx0: number, ty0: number, tx1: number, ty1: number}|null}
 */
export function projectSphereToTileRange(
  center,
  radius,
  viewMatrix,
  projMatrix,
  viewportWidth,
  viewportHeight,
  tileSize,
  near = 1.0,
  scratch = null,
) {
  const tilesX = Math.max(1, Math.ceil(viewportWidth / tileSize));
  const tilesY = Math.max(1, Math.ceil(viewportHeight / tileSize));
  if (!(radius > 0) || !Number.isFinite(radius)) {
    return null;
  }

  const eye = scratch || new Float64Array(8);
  transformPointMat4(viewMatrix, center.x, center.y, center.z, eye);
  const ex = eye[0];
  const ey = eye[1];
  const ez = eye[2]; // En repère vue OpenGL/Cesium, la caméra regarde vers -Z

  // Complètement derrière le plan proche
  if (ez - radius > -near) {
    return null;
  }

  // La caméra est à l'intérieur (ou touche) la sphère englobante → couvre tout l'écran
  const distSq = ex * ex + ey * ey + ez * ez;
  const coverR = radius + near * 1.5;
  if (distSq <= coverR * coverR || ez + radius >= -near) {
    return { tx0: 0, ty0: 0, tx1: tilesX - 1, ty1: tilesY - 1 };
  }

  // Projection conservative des 8 sommets de la boîte englobante en espace vue
  let minNdcX = Infinity;
  let maxNdcX = -Infinity;
  let minNdcY = Infinity;
  let maxNdcY = -Infinity;

  const clip = eye.subarray(4, 8);
  for (let sx = -1; sx <= 1; sx += 2) {
    const px = ex + sx * radius;
    for (let sy = -1; sy <= 1; sy += 2) {
      const py = ey + sy * radius;
      for (let sz = -1; sz <= 1; sz += 2) {
        const pz = Math.min(-near, ez + sz * radius);
        transformPointMat4(projMatrix, px, py, pz, clip);
        const w = Math.abs(clip[3]) > 1e-9 ? clip[3] : 1e-9;
        const nx = clip[0] / w;
        const ny = clip[1] / w;
        if (nx < minNdcX) minNdcX = nx;
        if (nx > maxNdcX) maxNdcX = nx;
        if (ny < minNdcY) minNdcY = ny;
        if (ny > maxNdcY) maxNdcY = ny;
      }
    }
  }

  if (maxNdcX < -1.0 || minNdcX > 1.0 || maxNdcY < -1.0 || minNdcY > 1.0) {
    return null;
  }

  const u0 = Math.max(0.0, Math.min(1.0, minNdcX * 0.5 + 0.5));
  const u1 = Math.max(0.0, Math.min(1.0, maxNdcX * 0.5 + 0.5));
  const v0 = Math.max(0.0, Math.min(1.0, minNdcY * 0.5 + 0.5));
  const v1 = Math.max(0.0, Math.min(1.0, maxNdcY * 0.5 + 0.5));

  const tx0 = Math.max(
    0,
    Math.min(tilesX - 1, Math.floor((u0 * viewportWidth) / tileSize)),
  );
  const tx1 = Math.max(
    0,
    Math.min(tilesX - 1, Math.floor((u1 * viewportWidth) / tileSize)),
  );
  const ty0 = Math.max(
    0,
    Math.min(tilesY - 1, Math.floor((v0 * viewportHeight) / tileSize)),
  );
  const ty1 = Math.max(
    0,
    Math.min(tilesY - 1, Math.floor((v1 * viewportHeight) / tileSize)),
  );

  return { tx0, ty0, tx1, ty1 };
}

/**
 * Clusterer de tuiles écran `16 × 16` px pour `SensorDeferredStage`.
 */
export class ScreenTileClusterer {
  /**
   * @param {object} [options]
   * @param {number} [options.tileSize=16] Taille de tuile écran en pixels.
   * @param {number} [options.maxSensorsPerTile=64] Cap de senseurs par tuile.
   */
  constructor(options = {}) {
    this.tileSize = Math.max(
      4,
      Math.floor(options.tileSize || DEFAULT_TILE_SIZE),
    );
    this.maxSensorsPerTile = Math.max(
      1,
      Math.min(
        256,
        Math.floor(options.maxSensorsPerTile || DEFAULT_MAX_SENSORS_PER_TILE),
      ),
    );

    this.viewportWidth = 1;
    this.viewportHeight = 1;
    this.tilesX = 1;
    this.tilesY = 1;
    this.totalEntries = 0;

    // Tampons CPU réutilisés sans réallocation par frame
    this._tileCounts = new Uint32Array(1);
    this._tileOffsets = new Uint32Array(1);
    this._tileCursors = new Uint32Array(1);
    this._tileMetaData = new Float32Array(4); // RGBA32F : (offset, count, 0, 0)
    this._tileIndicesData = new Float32Array(INDEX_TEX_WIDTH * 4);
    this._indexTexHeight = 1;

    // Intervalles pré-calculés par senseur pour le double-passage comptage/remplissage
    this._sensorRanges = new Int32Array(64 * 4);
    this._sortedOrder = [];
    this._scratch = new Float64Array(8);
    this._sphereCenterScratch = { x: 0, y: 0, z: 0 };

    this._context = null;
    this._metaTex = null;
    this._indicesTex = null;
    this._destroyed = false;
  }

  get metaTexture() {
    return this._metaTex;
  }

  get indicesTexture() {
    return this._indicesTex;
  }

  get indexTextureWidth() {
    return INDEX_TEX_WIDTH;
  }

  get indexTextureHeight() {
    return this._indexTexHeight;
  }

  getTileMetaData() {
    return this._tileMetaData;
  }

  getTileIndicesData() {
    return this._tileIndicesData;
  }

  isDestroyed() {
    return this._destroyed;
  }

  _ensureGrid(viewportWidth, viewportHeight) {
    const w = Math.max(1, Math.floor(viewportWidth));
    const h = Math.max(1, Math.floor(viewportHeight));
    const tx = Math.max(1, Math.ceil(w / this.tileSize));
    const ty = Math.max(1, Math.ceil(h / this.tileSize));
    this.viewportWidth = w;
    this.viewportHeight = h;

    if (tx !== this.tilesX || ty !== this.tilesY) {
      this.tilesX = tx;
      this.tilesY = ty;
      const numTiles = tx * ty;
      this._tileCounts = new Uint32Array(numTiles);
      this._tileOffsets = new Uint32Array(numTiles);
      this._tileCursors = new Uint32Array(numTiles);
      this._tileMetaData = new Float32Array(numTiles * 4);
      if (this._metaTex && !this._metaTex.isDestroyed?.()) {
        this._metaTex.destroy();
      }
      this._metaTex = null;
    }
  }

  _ensureSensorCapacity(count) {
    const needed = count * 4;
    if (needed > this._sensorRanges.length) {
      let next = this._sensorRanges.length;
      while (next < needed) {
        next *= 2;
      }
      this._sensorRanges = new Int32Array(next);
    }
  }

  _ensureIndexCapacity(totalIndices) {
    const texelsNeeded = Math.max(1, Math.ceil(totalIndices / 4));
    const rowsNeeded = Math.max(1, Math.ceil(texelsNeeded / INDEX_TEX_WIDTH));
    if (rowsNeeded > this._indexTexHeight) {
      let nextRows = this._indexTexHeight;
      while (nextRows < rowsNeeded) {
        nextRows *= 2;
      }
      this._indexTexHeight = nextRows;
      this._tileIndicesData = new Float32Array(INDEX_TEX_WIDTH * nextRows * 4);
      if (this._indicesTex && !this._indicesTex.isDestroyed?.()) {
        this._indicesTex.destroy();
      }
      this._indicesTex = null;
    }
  }

  /**
   * Calcule la table de tuiles pour un ensemble de senseurs et un état caméra.
   *
   * @param {object[]} sensors Liste ordonnée de `DetailedSensor` (indices = lignes de `SensorMetadataTexture`).
   * @param {object} cameraState `{ viewMatrix, projectionMatrix, viewportWidth, viewportHeight, near }`.
   * @returns {{tilesX: number, tilesY: number, totalEntries: number, activeSensors: number}}
   */
  cluster(sensors, cameraState) {
    if (this._destroyed) {
      throw new Error("ScreenTileClusterer is destroyed.");
    }
    const vw = cameraState.viewportWidth;
    const vh = cameraState.viewportHeight;
    const viewMat = cameraState.viewMatrix;
    const projMat = cameraState.projectionMatrix;
    const near = cameraState.near || 1.0;

    this._ensureGrid(vw, vh);
    const numTiles = this.tilesX * this.tilesY;
    this._tileCounts.fill(0);

    const n = sensors ? sensors.length : 0;
    this._ensureSensorCapacity(n);

    let activeSensors = 0;

    // Build priority order (descending weight, stable by original index)
    const order = this._sortedOrder;
    order.length = n;
    let hasCustomWeights = false;
    for (let i = 0; i < n; i++) {
      order[i] = i;
      const w = sensors[i]?.weight;
      if (Number.isFinite(w) && w !== 1.0) {
        hasCustomWeights = true;
      }
    }
    if (hasCustomWeights && n > 1) {
      order.sort((a, b) => {
        const wa = Number.isFinite(sensors[a]?.weight)
          ? sensors[a].weight
          : 1.0;
        const wb = Number.isFinite(sensors[b]?.weight)
          ? sensors[b].weight
          : 1.0;
        if (wb !== wa) {
          return wb - wa;
        }
        return a - b;
      });
    }

    // Pass 1: BDV projection & per-tile counting in priority order
    for (let oi = 0; oi < n; oi++) {
      const i = order[oi];
      const s = sensors[i];
      const base = i * 4;
      if (!s || !s.show) {
        this._sensorRanges[base] = -1;
        continue;
      }
      const bounds = s.bounds;
      const m = s.modelMatrix;
      if (!bounds || !m) {
        this._sensorRanges[base] = -1;
        continue;
      }
      const isOct = s.projection === "octahedral";
      const cz = isOct ? 0.0 : bounds.centerZ;
      const sphereCenter = this._sphereCenterScratch;
      sphereCenter.x = m[12] + m[8] * cz;
      sphereCenter.y = m[13] + m[9] * cz;
      sphereCenter.z = m[14] + m[10] * cz;
      const sphereRadius = isOct
        ? bounds.maxDistance
        : bounds.boundingSphereRadius;
      const range = projectSphereToTileRange(
        sphereCenter,
        sphereRadius,
        viewMat,
        projMat,
        vw,
        vh,
        this.tileSize,
        near,
        this._scratch,
      );
      if (!range) {
        this._sensorRanges[base] = -1;
        continue;
      }
      activeSensors++;
      this._sensorRanges[base] = range.tx0;
      this._sensorRanges[base + 1] = range.ty0;
      this._sensorRanges[base + 2] = range.tx1;
      this._sensorRanges[base + 3] = range.ty1;

      for (let ty = range.ty0; ty <= range.ty1; ty++) {
        const rowOff = ty * this.tilesX;
        for (let tx = range.tx0; tx <= range.tx1; tx++) {
          const tIdx = rowOff + tx;
          if (this._tileCounts[tIdx] < this.maxSensorsPerTile) {
            this._tileCounts[tIdx]++;
          }
        }
      }
    }

    // Somme préfixe des offsets
    let total = 0;
    for (let t = 0; t < numTiles; t++) {
      const c = this._tileCounts[t];
      this._tileOffsets[t] = total;
      this._tileCursors[t] = total;
      const mOff = t * 4;
      this._tileMetaData[mOff] = total;
      this._tileMetaData[mOff + 1] = c;
      this._tileMetaData[mOff + 2] = 0.0;
      this._tileMetaData[mOff + 3] = 0.0;
      total += c;
    }

    this.totalEntries = total;
    this._ensureIndexCapacity(total);

    // Pass 2: contiguous write of original sensor indices per tile in priority order
    for (let oi = 0; oi < n; oi++) {
      const i = order[oi];
      const base = i * 4;
      const tx0 = this._sensorRanges[base];
      if (tx0 < 0) {
        continue;
      }
      const ty0 = this._sensorRanges[base + 1];
      const tx1 = this._sensorRanges[base + 2];
      const ty1 = this._sensorRanges[base + 3];

      for (let ty = ty0; ty <= ty1; ty++) {
        const rowOff = ty * this.tilesX;
        for (let tx = tx0; tx <= tx1; tx++) {
          const tIdx = rowOff + tx;
          const end = this._tileOffsets[tIdx] + this._tileCounts[tIdx];
          const slot = this._tileCursors[tIdx];
          if (slot < end) {
            this._tileIndicesData[slot] = i;
            this._tileCursors[tIdx] = slot + 1;
          }
        }
      }
    }

    return {
      tilesX: this.tilesX,
      tilesY: this.tilesY,
      totalEntries: total,
      activeSensors,
    };
  }

  /**
   * Synchronise `u_tileMetaTex` et `u_tileIndicesTex` sur le contexte WebGL2
   * CesiumJS.
   *
   * @param {object} context `scene.context` CesiumJS.
   * @returns {{metaTexture: object, indicesTexture: object}|null}
   */
  syncToCesiumContext(context) {
    if (this._destroyed || !context) {
      return null;
    }
    if (this._context !== context) {
      this._destroyTextures();
      this._context = context;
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

    const sampler = new Sampler({
      wrapS: TextureWrap.CLAMP_TO_EDGE,
      wrapT: TextureWrap.CLAMP_TO_EDGE,
      minificationFilter: TextureMinificationFilter.NEAREST,
      magnificationFilter: TextureMagnificationFilter.NEAREST,
    });

    const gl = getWebGl2Context(context);
    const metaGlTex = getNativeTextureHandle(this._metaTex);

    if (!this._metaTex || this._metaTex.isDestroyed?.()) {
      this._metaTex = new Texture({
        context,
        width: this.tilesX,
        height: this.tilesY,
        pixelFormat: PixelFormat.RGBA,
        pixelDatatype: PixelDatatype.FLOAT,
        flipY: false,
        sampler,
        source: {
          width: this.tilesX,
          height: this.tilesY,
          arrayBufferView: this._tileMetaData,
        },
      });
    } else if (gl && metaGlTex) {
      gl.bindTexture(gl.TEXTURE_2D, metaGlTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        this.tilesX,
        this.tilesY,
        gl.RGBA,
        gl.FLOAT,
        this._tileMetaData,
      );
      gl.bindTexture(gl.TEXTURE_2D, null);
    }

    const indicesGlTex = getNativeTextureHandle(this._indicesTex);
    if (!this._indicesTex || this._indicesTex.isDestroyed?.()) {
      this._indicesTex = new Texture({
        context,
        width: INDEX_TEX_WIDTH,
        height: this._indexTexHeight,
        pixelFormat: PixelFormat.RGBA,
        pixelDatatype: PixelDatatype.FLOAT,
        flipY: false,
        sampler,
        source: {
          width: INDEX_TEX_WIDTH,
          height: this._indexTexHeight,
          arrayBufferView: this._tileIndicesData,
        },
      });
    } else if (gl && indicesGlTex) {
      const usedRows = Math.min(
        this._indexTexHeight,
        Math.max(1, Math.ceil(this.totalEntries / (INDEX_TEX_WIDTH * 4))),
      );
      gl.bindTexture(gl.TEXTURE_2D, indicesGlTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        INDEX_TEX_WIDTH,
        usedRows,
        gl.RGBA,
        gl.FLOAT,
        this._tileIndicesData,
      );
      gl.bindTexture(gl.TEXTURE_2D, null);
    }

    return {
      metaTexture: this._metaTex,
      indicesTexture: this._indicesTex,
    };
  }

  _destroyTextures() {
    if (this._metaTex && !this._metaTex.isDestroyed?.()) {
      this._metaTex.destroy();
    }
    if (this._indicesTex && !this._indicesTex.isDestroyed?.()) {
      this._indicesTex.destroy();
    }
    this._metaTex = null;
    this._indicesTex = null;
  }

  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._destroyTextures();
    this._context = null;
  }
}
