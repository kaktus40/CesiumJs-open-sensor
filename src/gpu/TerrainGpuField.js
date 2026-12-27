/**
 * Champ de hauteurs terrain et Max-Pyramid Hi-Z résidente en VRAM (WebGL2
 * `R32F` mipmapée + WebGPU storage buffer), avec oracle CPU partageant le
 * même algorithme de ray-marching hiérarchique.
 *
 * Les cellules non échantillonnées sont encodées par `TERRAIN_UNKNOWN_HEIGHT`
 * (`-1e20`) : la pyramide n'invente aucune altitude et les cellules inconnues
 * ne bloquent jamais un faisceau.
 *
 * @module gpu/TerrainGpuField
 */

import { getCesium } from "../cesium.js";
import { sampleTerrainGrid } from "../cesiumAdapter.js";
import { OCCLUDED_KIND } from "./AtlasEncoding.js";

export const TERRAIN_UNKNOWN_HEIGHT = -1e20;
export const TERRAIN_UNKNOWN_THRESHOLD = -1e10;

const WGS84_A = 6378137.0;
const WGS84_B = 6356752.314245179;
const WGS84_INV_A = 1.0 / WGS84_A;
const WGS84_INV_B = 1.0 / WGS84_B;
const WGS84_A2_OVER_B2 = (WGS84_A * WGS84_A) / (WGS84_B * WGS84_B);

function nextPow2(n) {
  let p = 1;
  while (p < n) {
    p <<= 1;
  }
  return p;
}

function normalizeHeightValue(h) {
  return Number.isFinite(h) && h > TERRAIN_UNKNOWN_THRESHOLD
    ? h
    : TERRAIN_UNKNOWN_HEIGHT;
}

/**
 * Construit une chaîne de niveaux Max-Pyramid conservatrice sur CPU à partir
 * d'une grille `width × height` (puissances de 2). Chaque texel du niveau
 * `k+1` vaut le maximum de ses 4 enfants valides au niveau `k`, ou
 * `TERRAIN_UNKNOWN_HEIGHT` si tous sont inconnus.
 *
 * @param {Float32Array} level0 Hauteurs niveau 0 (`width * height`).
 * @param {number} width Largeur puissance de 2.
 * @param {number} height Hauteur puissance de 2.
 * @returns {Array<{level: number, width: number, height: number, data: Float32Array}>}
 */
export function buildTerrainMaxPyramidCpu(
  level0,
  width,
  height,
  existingLevels = null,
) {
  const levels = [{ level: 0, width, height, data: level0 }];
  let prev = level0;
  let pw = width;
  let ph = height;
  let lvl = 0;

  while (pw > 1 || ph > 1) {
    const nw = Math.max(1, pw >>> 1);
    const nh = Math.max(1, ph >>> 1);
    const existing = existingLevels?.[lvl + 1];
    const next =
      existing &&
      existing.width === nw &&
      existing.height === nh &&
      existing.data?.length === nw * nh
        ? existing.data
        : new Float32Array(nw * nh);

    for (let y = 0; y < nh; y++) {
      const y0 = y * 2;
      const y1 = Math.min(ph - 1, y0 + 1);
      for (let x = 0; x < nw; x++) {
        const x0 = x * 2;
        const x1 = Math.min(pw - 1, x0 + 1);
        const h00 = prev[y0 * pw + x0];
        const h10 = prev[y0 * pw + x1];
        const h01 = prev[y1 * pw + x0];
        const h11 = prev[y1 * pw + x1];

        let maxH = TERRAIN_UNKNOWN_HEIGHT;
        if (h00 > TERRAIN_UNKNOWN_THRESHOLD && h00 > maxH) maxH = h00;
        if (h10 > TERRAIN_UNKNOWN_THRESHOLD && h10 > maxH) maxH = h10;
        if (h01 > TERRAIN_UNKNOWN_THRESHOLD && h01 > maxH) maxH = h01;
        if (h11 > TERRAIN_UNKNOWN_THRESHOLD && h11 > maxH) maxH = h11;
        next[y * nw + x] = maxH;
      }
    }

    lvl++;
    levels.push({ level: lvl, width: nw, height: nh, data: next });
    prev = next;
    pw = nw;
    ph = nh;
  }

  return levels;
}

/**
 * Échantillonne le relief courant d'un `Globe` Cesium sur un rectangle
 * géographique. Les tuiles non encore chargées restent à
 * `TERRAIN_UNKNOWN_HEIGHT` (aucune altitude inventée).
 *
 * @param {object} globe `viewer.scene.globe` CesiumJS.
 * @param {{west: number, south: number, east: number, north: number}} rectangle
 *   Bornes en radians.
 * @param {object} [options]
 * @param {number} [options.width=128] Résolution longitudinale (puissance de 2).
 * @param {number} [options.height=128] Résolution latitudinale (puissance de 2).
 * @returns {TerrainGpuField}
 */
export function bakeTerrainFromGlobe(globe, rectangle, options = {}) {
  const { Cartographic } = getCesium();
  const width = nextPow2(Math.max(2, Math.floor(options.width || 128)));
  const height = nextPow2(Math.max(2, Math.floor(options.height || 128)));
  const minValidHeight =
    options.minValidHeight !== undefined ? options.minValidHeight : -12000.0;
  const maxValidHeight =
    options.maxValidHeight !== undefined ? options.maxValidHeight : 10000.0;
  const heights = new Float32Array(width * height);
  const scratch = new Cartographic(0, 0, 0);

  const lonSpan = rectangle.east - rectangle.west;
  const latSpan = rectangle.north - rectangle.south;

  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height;
    scratch.latitude = rectangle.south + v * latSpan;
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      scratch.longitude = rectangle.west + u * lonSpan;
      const rawH =
        globe && typeof globe.getHeight === "function"
          ? globe.getHeight(scratch)
          : undefined;
      const h =
        Number.isFinite(rawH) &&
        rawH >= minValidHeight &&
        rawH <= maxValidHeight
          ? rawH
          : undefined;
      heights[y * width + x] = normalizeHeightValue(h);
    }
  }

  return new TerrainGpuField({ rectangle, width, height, heights });
}

/**
 * Computes a tight geographic bounding rectangle (in radians) centered on an
 * ECEF `originWorld` with radius `maxRangeM`, suitable for a high-resolution
 * local Hi-Z terrain clipmap.
 *
 * @param {{ x: number, y: number, z: number }} originWorld Observer ECEF position (meters).
 * @param {number} maxRangeM Maximum sensor range in meters.
 * @returns {{ west: number, south: number, east: number, north: number }}
 */
export function computeLocalClipmapRectangle(originWorld, maxRangeM) {
  const range = Math.max(50, Number(maxRangeM) || 1000);
  const lon = Math.atan2(originWorld.y, originWorld.x);
  const pxy = Math.hypot(originWorld.x, originWorld.y);
  const lat = Math.atan2(originWorld.z, pxy);
  const earthR = 6371000.0;
  const dLat = Math.min(Math.PI * 0.45, range / earthR);
  const cosLat = Math.max(0.15, Math.cos(lat));
  const dLon = Math.min(Math.PI * 0.9, range / (earthR * cosLat));
  const halfPi = Math.PI * 0.5 - 1e-4;
  return {
    west: Math.max(-Math.PI, lon - dLon),
    south: Math.max(-halfPi, lat - dLat),
    east: Math.min(Math.PI, lon + dLon),
    north: Math.min(halfPi, lat + dLat),
  };
}

/**
 * Bakes a sensor-centered local Hi-Z terrain clipmap from a Cesium `Globe`,
 * yielding fine cell resolution around the sensor's range instead of coarse
 * whole-viewport cells.
 *
 * @param {object} globe `viewer.scene.globe` CesiumJS instance.
 * @param {{ x: number, y: number, z: number }} originWorld Observer ECEF position (meters).
 * @param {number} maxRangeM Maximum sensor range in meters.
 * @param {object} [options] Forwarded to `bakeTerrainFromGlobe` (defaults to `256x256`).
 * @returns {TerrainGpuField}
 */
export function bakeLocalClipmapFromGlobe(
  globe,
  originWorld,
  maxRangeM,
  options = {},
) {
  const rect = computeLocalClipmapRectangle(originWorld, maxRangeM);
  return bakeTerrainFromGlobe(globe, rect, {
    width: options.width || 256,
    height: options.height || 256,
    ...options,
  });
}

const localClipmapLruCache = new Map();
const MAX_LOCAL_CLIPMAP_CACHE = 8;

function getClipmapCacheKey(rect, width, height) {
  const q = (v) => Math.round(v * 1e5);
  return `${q(rect.west)}:${q(rect.south)}:${q(rect.east)}:${q(rect.north)}:${width}x${height}`;
}

function setClipmapLru(key, entry) {
  if (localClipmapLruCache.has(key)) {
    localClipmapLruCache.delete(key);
  }
  localClipmapLruCache.set(key, entry);
  while (localClipmapLruCache.size > MAX_LOCAL_CLIPMAP_CACHE) {
    const oldestKey = localClipmapLruCache.keys().next().value;
    localClipmapLruCache.delete(oldestKey);
  }
}

/**
 * Clears the internal LRU cache used by `bakeLocalClipmapFromTerrainProvider`.
 */
export function clearLocalClipmapCache() {
  localClipmapLruCache.clear();
}

/**
 * Bakes a frustum-independent, sensor-centered local Hi-Z terrain clipmap
 * directly from a Cesium `TerrainProvider` via `sampleTerrainMostDetailed`,
 * using a `64x64` default grid (4,096 samples) and an LRU region cache.
 *
 * @param {object} terrainProvider CesiumJS `TerrainProvider` instance.
 * @param {{ x: number, y: number, z: number }} originWorld Observer ECEF position (meters).
 * @param {number} maxRangeM Maximum sensor range in meters.
 * @param {object} [options]
 * @param {number} [options.width=64] Grid width (`>= 2`).
 * @param {number} [options.height=64] Grid height (`>= 2`).
 * @param {number} [options.level] Optional fixed terrain LOD level.
 * @param {boolean} [options.useCache=true] Enables LRU caching of sampled height grids.
 * @returns {Promise<TerrainGpuField>}
 */
export async function bakeLocalClipmapFromTerrainProvider(
  terrainProvider,
  originWorld,
  maxRangeM,
  options = {},
) {
  const width = Math.max(2, Math.floor(options.width || 64));
  const height = Math.max(2, Math.floor(options.height || 64));
  const rect = computeLocalClipmapRectangle(originWorld, maxRangeM);
  const useCache = options.useCache !== false;
  const cacheKey = getClipmapCacheKey(rect, width, height);

  if (useCache && localClipmapLruCache.has(cacheKey)) {
    const cached = localClipmapLruCache.get(cacheKey);
    // Refresh LRU recency.
    localClipmapLruCache.delete(cacheKey);
    localClipmapLruCache.set(cacheKey, cached);
    return new TerrainGpuField({
      rectangle: rect,
      width,
      height,
      heights: cached.heights,
    });
  }

  const positions = new Array(width * height);
  const lonSpan = rect.east - rect.west;
  const latSpan = rect.north - rect.south;
  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height;
    const latitude = rect.north - v * latSpan;
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const longitude = rect.west + u * lonSpan;
      positions[y * width + x] = { longitude, latitude, height: 0 };
    }
  }

  const sampled = await sampleTerrainGrid(terrainProvider, positions, {
    level: options.level,
  });
  const heights = new Float32Array(width * height);
  for (let i = 0; i < heights.length; i++) {
    const h = sampled[i]?.height;
    heights[i] =
      typeof h === "number" && Number.isFinite(h) && Math.abs(h) < 1e6
        ? h
        : TERRAIN_UNKNOWN_HEIGHT;
  }

  if (useCache) {
    setClipmapLru(cacheKey, { heights });
  }
  return new TerrainGpuField({
    rectangle: rect,
    width,
    height,
    heights,
  });
}

const DEG_TO_RAD = Math.PI / 180.0;

/**
 * Builds a `TerrainGpuField` (Hi-Z Max-Pyramid) directly from a pre-sampled
 * row-major north-to-south elevation grid (e.g. `cesium-pmtiles`
 * `sampleElevationGrid()`), with zero WebGL/Globe readback.
 *
 * @param {object} grid
 * @param {ArrayLike<number>} grid.heights Row-major north-to-south heights in meters (`WGS84`).
 * @param {number} grid.width Grid width (`>= 2`).
 * @param {number} grid.height Grid height (`>= 2`).
 * @param {number} grid.west West bound in degrees (or radians when `options.units === "radians"`).
 * @param {number} grid.south South bound in degrees (or radians).
 * @param {number} grid.east East bound in degrees (or radians).
 * @param {number} grid.north North bound in degrees (or radians).
 * @param {object} [options]
 * @param {"degrees"|"radians"} [options.units="degrees"] Coordinate units of `grid` bounds.
 * @returns {TerrainGpuField}
 */
export function bakeTerrainFromHeightGrid(grid, options = {}) {
  if (!grid || !grid.heights) {
    throw new Error(
      "bakeTerrainFromHeightGrid requires a `grid` with `heights`.",
    );
  }
  const width = Math.floor(grid.width);
  const height = Math.floor(grid.height);
  const toRad = options.units === "radians" ? 1.0 : DEG_TO_RAD;
  const rectangle = {
    west: Number(grid.west) * toRad,
    south: Number(grid.south) * toRad,
    east: Number(grid.east) * toRad,
    north: Number(grid.north) * toRad,
  };
  const len = width * height;
  const heights = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const h = grid.heights[i];
    heights[i] =
      typeof h === "number" && Number.isFinite(h) && Math.abs(h) < 1e6
        ? h
        : TERRAIN_UNKNOWN_HEIGHT;
  }
  return new TerrainGpuField({
    rectangle,
    width,
    height,
    heights,
  });
}

/**
 * Champ de hauteurs terrain + Max-Pyramid Hi-Z synchronisable sur WebGL2 et
 * WebGPU.
 */
export class TerrainGpuField {
  /**
   * @param {object} options
   * @param {{west: number, south: number, east: number, north: number}} options.rectangle
   *   Bornes géographiques en radians.
   * @param {number} options.width Largeur de la grille d'entrée (>= 2).
   * @param {number} options.height Hauteur de la grille d'entrée (>= 2).
   * @param {ArrayLike<number>} options.heights Hauteurs en mètres (`NaN` ou
   *   `< -1e10` = cellule inconnue).
   */
  constructor(options = {}) {
    if (!options.rectangle) {
      throw new Error("TerrainGpuField requires a geographic rectangle.");
    }
    const { west, south, east, north } = options.rectangle;
    if (!(east > west) || !(north > south)) {
      throw new Error(
        "TerrainGpuField rectangle must have east > west and north > south.",
      );
    }
    const srcW = Math.floor(options.width);
    const srcH = Math.floor(options.height);
    if (!(srcW >= 2) || !(srcH >= 2)) {
      throw new Error("TerrainGpuField requires width >= 2 and height >= 2.");
    }
    if (!options.heights || options.heights.length < srcW * srcH) {
      throw new Error("TerrainGpuField heights buffer is too small.");
    }

    this.rectangle = Object.freeze({ west, south, east, north });
    this.width = nextPow2(srcW);
    this.height = nextPow2(srcH);
    this.lonSpan = east - west;
    this.latSpan = north - south;

    const midLat = 0.5 * (south + north);
    const cellLonMeters =
      (this.lonSpan * WGS84_A * Math.max(Math.cos(midLat), 0.1)) / this.width;
    const cellLatMeters = (this.latSpan * WGS84_B) / this.height;
    this.baseCellMeters = Math.min(cellLonMeters, cellLatMeters);

    const level0 = new Float32Array(this.width * this.height);
    level0.fill(TERRAIN_UNKNOWN_HEIGHT);
    let sampledCount = 0;
    let minHeight = Infinity;
    let maxHeight = -Infinity;

    for (let y = 0; y < srcH; y++) {
      for (let x = 0; x < srcW; x++) {
        const h = normalizeHeightValue(options.heights[y * srcW + x]);
        level0[y * this.width + x] = h;
        if (h > TERRAIN_UNKNOWN_THRESHOLD) {
          sampledCount++;
          if (h < minHeight) minHeight = h;
          if (h > maxHeight) maxHeight = h;
        }
      }
    }

    this.sampledCount = sampledCount;
    this.minHeight = sampledCount > 0 ? minHeight : TERRAIN_UNKNOWN_HEIGHT;
    this.maxHeight = sampledCount > 0 ? maxHeight : TERRAIN_UNKNOWN_HEIGHT;

    this.levels = buildTerrainMaxPyramidCpu(level0, this.width, this.height);
    this.maxMip = this.levels.length - 1;
    this._version = 1;

    // Empaquetage plat des niveaux pour WebGPU storage buffer
    this._flatPyramid = null;
    this._levelOffsets = null;

    // Ressources GPU cachées par contexte
    this._gl = null;
    this._glTexture = null;
    this._cesiumContext = null;
    this._cesiumTexture = null;
    this._cesiumDirty = true;
    this._gpuDevice = null;
    this._gpuPyramidBuf = null;
    this._gpuOffsetsBuf = null;
    this._globeRemovers = [];
    this._destroyed = false;
  }

  get version() {
    return this._version;
  }

  isDestroyed() {
    return this._destroyed;
  }

  /**
   * Retourne le tampon plat concaténé de tous les niveaux de la pyramide et
   * leurs offsets (pour WebGPU compute).
   */
  getFlatPyramid() {
    if (!this._flatPyramid) {
      let total = 0;
      const offsets = new Uint32Array(this.levels.length * 4);
      for (let i = 0; i < this.levels.length; i++) {
        const lvl = this.levels[i];
        offsets[i * 4 + 0] = total;
        offsets[i * 4 + 1] = lvl.width;
        offsets[i * 4 + 2] = lvl.height;
        offsets[i * 4 + 3] = 0;
        total += lvl.data.length;
      }
      const flat = new Float32Array(total);
      let cursor = 0;
      for (let i = 0; i < this.levels.length; i++) {
        flat.set(this.levels[i].data, cursor);
        cursor += this.levels[i].data.length;
      }
      this._flatPyramid = flat;
      this._levelOffsets = offsets;
    }
    return {
      data: this._flatPyramid,
      levelOffsets: this._levelOffsets,
    };
  }

  /**
   * Lit un texel de la Max-Pyramid au niveau `mip` et coordonnée `(cx, cy)`.
   */
  fetchMip(mip, cx, cy) {
    const lvl = this.levels[Math.max(0, Math.min(this.maxMip, mip))];
    const x = Math.max(0, Math.min(lvl.width - 1, cx));
    const y = Math.max(0, Math.min(lvl.height - 1, cy));
    return lvl.data[y * lvl.width + x];
  }

  /**
   * Échantillonne la hauteur terrain au niveau 0 par interpolation bilinéaire
   * (en ignorant les voisins inconnus ; renvoie `TERRAIN_UNKNOWN_HEIGHT` si
   * aucun des 4 voisins n'est connu).
   *
   * @param {number} u Coordonnée longitudinale normalisée `[0, 1]`.
   * @param {number} v Coordonnée latitudinale normalisée `[0, 1]`.
   * @returns {number}
   */
  sampleHeightUv(u, v) {
    if (u < 0.0 || u > 1.0 || v < 0.0 || v > 1.0) {
      return TERRAIN_UNKNOWN_HEIGHT;
    }
    const lvl = this.levels[0];
    const fx = u * lvl.width - 0.5;
    const fy = v * lvl.height - 0.5;
    const x0 = Math.max(0, Math.min(lvl.width - 1, Math.floor(fx)));
    const y0 = Math.max(0, Math.min(lvl.height - 1, Math.floor(fy)));
    const x1 = Math.min(lvl.width - 1, x0 + 1);
    const y1 = Math.min(lvl.height - 1, y0 + 1);
    const tx = Math.max(0.0, Math.min(1.0, fx - x0));
    const ty = Math.max(0.0, Math.min(1.0, fy - y0));

    const h00 = lvl.data[y0 * lvl.width + x0];
    const h10 = lvl.data[y0 * lvl.width + x1];
    const h01 = lvl.data[y1 * lvl.width + x0];
    const h11 = lvl.data[y1 * lvl.width + x1];

    const w00 = (1.0 - tx) * (1.0 - ty);
    const w10 = tx * (1.0 - ty);
    const w01 = (1.0 - tx) * ty;
    const w11 = tx * ty;

    let sum = 0.0;
    let wSum = 0.0;
    if (h00 > TERRAIN_UNKNOWN_THRESHOLD) {
      sum += h00 * w00;
      wSum += w00;
    }
    if (h10 > TERRAIN_UNKNOWN_THRESHOLD) {
      sum += h10 * w10;
      wSum += w10;
    }
    if (h01 > TERRAIN_UNKNOWN_THRESHOLD) {
      sum += h01 * w01;
      wSum += w01;
    }
    if (h11 > TERRAIN_UNKNOWN_THRESHOLD) {
      sum += h11 * w11;
      wSum += w11;
    }
    return wSum > 1e-6 ? sum / wSum : TERRAIN_UNKNOWN_HEIGHT;
  }

  /**
   * Updates elevation data and optional geographic bounds in-place without
   * reallocating GPU textures or buffers when grid dimensions are unchanged.
   *
   * @param {Float32Array} heights Row-major south-to-north level-0 heights (`width * height`).
   * @param {{west: number, south: number, east: number, north: number}} [rectangle] Optional updated bounds in radians.
   * @param {number} [sampledCount] Optional count of valid samples.
   */
  updateHeightsInPlace(heights, rectangle, sampledCount) {
    if (this._destroyed) {
      throw new Error("TerrainGpuField is destroyed.");
    }
    if (!heights || heights.length !== this.width * this.height) {
      throw new Error(
        `updateHeightsInPlace requires ${this.width * this.height} heights (got ${heights?.length}).`,
      );
    }
    if (rectangle) {
      this.rectangle = {
        west: rectangle.west,
        south: rectangle.south,
        east: rectangle.east,
        north: rectangle.north,
      };
      this.lonSpan = Math.max(1e-9, this.rectangle.east - this.rectangle.west);
      this.latSpan = Math.max(
        1e-9,
        this.rectangle.north - this.rectangle.south,
      );
    }
    let count = 0;
    let minH = Infinity;
    let maxH = -Infinity;
    for (let i = 0; i < heights.length; i++) {
      const h = heights[i];
      if (h > TERRAIN_UNKNOWN_THRESHOLD) {
        count++;
        if (h < minH) minH = h;
        if (h > maxH) maxH = h;
      }
    }
    this.sampledCount = sampledCount !== undefined ? sampledCount : count;
    this.minHeight = count > 0 ? minH : TERRAIN_UNKNOWN_HEIGHT;
    this.maxHeight = count > 0 ? maxH : TERRAIN_UNKNOWN_HEIGHT;
    if (this.levels[0]?.data && this.levels[0].data !== heights) {
      this.levels[0].data.set(heights);
    }
    this.levels = buildTerrainMaxPyramidCpu(
      this.levels[0].data,
      this.width,
      this.height,
      this.levels,
    );
    this._version++;
    this._flatPyramid = null;
    this._levelOffsets = null;
    this._glDirty = true;
    this._cesiumDirty = true;
    this._gpuDirty = true;
  }

  /**
   * Téléverse la chaîne complète de mipmaps Max-Pyramid dans une texture
   * WebGL2 `R32F` (sans extension obligatoire : `texelFetch(..., mip)` natif
   * WebGL2).
   *
   * @param {WebGL2RenderingContext} gl
   * @returns {WebGLTexture}
   */
  syncWebGl2(gl) {
    if (this._destroyed) {
      throw new Error("TerrainGpuField is destroyed.");
    }
    if (this._gl === gl && this._glTexture) {
      if (this._glDirty) {
        gl.bindTexture(gl.TEXTURE_2D, this._glTexture);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
        for (let i = 0; i < this.levels.length; i++) {
          const lvl = this.levels[i];
          gl.texSubImage2D(
            gl.TEXTURE_2D,
            lvl.level,
            0,
            0,
            lvl.width,
            lvl.height,
            gl.RED,
            gl.FLOAT,
            lvl.data,
          );
        }
        gl.bindTexture(gl.TEXTURE_2D, null);
        this._glDirty = false;
      }
      return this._glTexture;
    }
    if (this._gl && this._glTexture) {
      this._gl.deleteTexture(this._glTexture);
    }
    this._gl = gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 0);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, this.maxMip);
    gl.texParameteri(
      gl.TEXTURE_2D,
      gl.TEXTURE_MIN_FILTER,
      gl.NEAREST_MIPMAP_NEAREST,
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);

    for (let i = 0; i < this.levels.length; i++) {
      const lvl = this.levels[i];
      gl.texImage2D(
        gl.TEXTURE_2D,
        lvl.level,
        gl.R32F,
        lvl.width,
        lvl.height,
        0,
        gl.RED,
        gl.FLOAT,
        lvl.data,
      );
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
    this._glTexture = tex;
    this._glDirty = false;
    return tex;
  }

  /**
   * Returns the Cesium `R32F` `Texture` handle if already synced.
   *
   * @returns {object|null}
   */
  getCesiumTexture() {
    return this._cesiumTexture && !this._cesiumTexture.isDestroyed?.()
      ? this._cesiumTexture
      : null;
  }

  /**
   * Lazily creates or updates a Cesium `R32F` `Texture` for `PostProcessStage`
   * sampling (e.g. `SensorDeferredStage` `u_terrainTex` / `u_attenuationTex`).
   *
   * @param {object} context Cesium `Context`.
   * @returns {object|null}
   */
  syncToCesiumContext(context) {
    if (this._destroyed || !context) {
      return null;
    }
    if (this._cesiumContext !== context) {
      if (this._cesiumTexture && !this._cesiumTexture.isDestroyed?.()) {
        this._cesiumTexture.destroy();
      }
      this._cesiumTexture = null;
      this._cesiumContext = context;
      this._cesiumDirty = true;
    }
    const lvl0 = this.levels?.[0];
    if (!lvl0) {
      return null;
    }
    const {
      PixelDatatype,
      PixelFormat,
      Sampler,
      Texture,
      TextureMagnificationFilter,
      TextureMinificationFilter,
      TextureWrap,
    } = getCesium();
    if (
      !this._cesiumTexture ||
      this._cesiumTexture.isDestroyed?.() ||
      this._cesiumTexture.width !== lvl0.width ||
      this._cesiumTexture.height !== lvl0.height
    ) {
      if (this._cesiumTexture && !this._cesiumTexture.isDestroyed?.()) {
        this._cesiumTexture.destroy();
      }
      this._cesiumTexture = new Texture({
        context,
        width: lvl0.width,
        height: lvl0.height,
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
          width: lvl0.width,
          height: lvl0.height,
          arrayBufferView: lvl0.data,
        },
      });
      this._cesiumDirty = false;
      return this._cesiumTexture;
    }
    if (this._cesiumDirty) {
      this._cesiumTexture.copyFrom({
        source: {
          width: lvl0.width,
          height: lvl0.height,
          arrayBufferView: lvl0.data,
        },
      });
      this._cesiumDirty = false;
    }
    return this._cesiumTexture;
  }

  /**
   * Téléverse la pyramide plate dans des storage buffers WebGPU.
   *
   * @param {GPUDevice} device
   * @returns {{pyramidBuffer: GPUBuffer, offsetsBuffer: GPUBuffer}}
   */
  syncWebGpu(device) {
    if (this._destroyed) {
      throw new Error("TerrainGpuField is destroyed.");
    }
    if (this._gpuDevice === device && this._gpuPyramidBuf) {
      if (this._gpuDirty) {
        const { data } = this.getFlatPyramid();
        device.queue.writeBuffer(this._gpuPyramidBuf, 0, data);
        this._gpuDirty = false;
      }
      return {
        pyramidBuffer: this._gpuPyramidBuf,
        offsetsBuffer: this._gpuOffsetsBuf,
      };
    }
    this._gpuPyramidBuf?.destroy?.();
    this._gpuOffsetsBuf?.destroy?.();
    this._gpuDevice = device;

    const { data, levelOffsets } = this.getFlatPyramid();
    const USAGE_STORAGE_DST = 0x0080 | 0x0008;

    this._gpuPyramidBuf = device.createBuffer({
      size: Math.max(4, data.byteLength),
      usage: USAGE_STORAGE_DST,
    });
    device.queue.writeBuffer(this._gpuPyramidBuf, 0, data);

    this._gpuOffsetsBuf = device.createBuffer({
      size: Math.max(16, levelOffsets.byteLength),
      usage: USAGE_STORAGE_DST,
    });
    device.queue.writeBuffer(this._gpuOffsetsBuf, 0, levelOffsets);
    this._gpuDirty = false;

    return {
      pyramidBuffer: this._gpuPyramidBuf,
      offsetsBuffer: this._gpuOffsetsBuf,
    };
  }

  /**
   * Abonne un callback aux événements de chargement/changement du relief d'un
   * `Globe` CesiumJS.
   *
   * @param {object} globe `viewer.scene.globe`.
   * @param {Function} onChanged Callback déclenché quand la file de tuiles se vide.
   * @returns {Function} Fonction de désabonnement.
   */
  attachGlobe(globe, onChanged) {
    if (!globe || typeof onChanged !== "function") {
      return () => {};
    }
    const removers = [];
    if (globe.tileLoadProgressEvent?.addEventListener) {
      removers.push(
        globe.tileLoadProgressEvent.addEventListener((remaining) => {
          if (remaining === 0 && !this._destroyed) {
            onChanged();
          }
        }),
      );
    }
    if (globe.terrainProviderChanged?.addEventListener) {
      removers.push(
        globe.terrainProviderChanged.addEventListener(() => {
          if (!this._destroyed) {
            onChanged();
          }
        }),
      );
    }
    this._globeRemovers.push(...removers);
    return () => {
      removers.forEach((fn) => fn?.());
    };
  }

  /**
   * Calcule les paramètres ellipsoïdaux pré-calculés en `Float64` pour une
   * origine ECEF (supprime toute annulation catastrophique en `float32`).
   *
   * @param {{x: number, y: number, z: number}} originWorld
   * @returns {{c0: number, rScale: number}}
   */
  static computeOriginEllipsoidParams(originWorld) {
    const sox = originWorld.x * WGS84_INV_A;
    const soy = originWorld.y * WGS84_INV_A;
    const soz = originWorld.z * WGS84_INV_B;
    const c0 = sox * sox + soy * soy + soz * soz - 1.0;

    const rXY = Math.hypot(originWorld.x, originWorld.y);
    const lat = Math.atan2(
      originWorld.z * WGS84_A2_OVER_B2,
      Math.max(rXY, 1.0),
    );
    const cosL = Math.cos(lat);
    const sinL = Math.sin(lat);
    const rScale = 1.0 / Math.hypot(cosL * WGS84_INV_A, sinL * WGS84_INV_B);
    return { c0, rScale };
  }

  /**
   * Ray-marching hiérarchique Hi-Z sur CPU (oracle exact des kernels WGSL et
   * GLSL ES 300).
   *
   * @param {{x: number, y: number, z: number}} originWorld Origine ECEF (m).
   * @param {{x: number, y: number, z: number}} dirWorld Direction unitaire monde.
   * @param {number} maxT Distance maximale (m).
   * @param {object} [options]
   * @param {number} [options.epsilon=0.05] Tolérance altitude (m).
   * @param {number} [options.maxSteps=512] Limite de pas de sécurité.
   * @returns {{hit: boolean, distance: number, kind: number}}
   */
  raycastCpu(originWorld, dirWorld, maxT, options = {}) {
    if (this.sampledCount === 0 || !(maxT > 0.0)) {
      return { hit: false, distance: maxT, kind: OCCLUDED_KIND.NONE };
    }

    const eps = options.epsilon !== undefined ? options.epsilon : 0.05;
    const defaultMaxSteps = Math.max(
      512,
      Math.max(this.width, this.height) * 2,
    );
    const maxSteps = options.maxSteps || defaultMaxSteps;
    const { c0, rScale } =
      TerrainGpuField.computeOriginEllipsoidParams(originWorld);

    const sox = originWorld.x * WGS84_INV_A;
    const soy = originWorld.y * WGS84_INV_A;
    const soz = originWorld.z * WGS84_INV_B;
    const sdx = dirWorld.x * WGS84_INV_A;
    const sdy = dirWorld.y * WGS84_INV_A;
    const sdz = dirWorld.z * WGS84_INV_B;
    const b0 = sox * sdx + soy * sdy + soz * sdz;
    const a0 = sdx * sdx + sdy * sdy + sdz * sdz;
    const tApex = a0 > 1e-24 ? -b0 / a0 : -1.0;

    const rayAlt = (t) => {
      const u = c0 + t * (2.0 * b0 + t * a0);
      return (u / (Math.sqrt(Math.max(0.0, 1.0 + u)) + 1.0)) * rScale;
    };

    const minRayAlt = (t0, t1) => {
      let m = Math.min(rayAlt(t0), rayAlt(t1));
      if (tApex > t0 && tApex < t1) {
        m = Math.min(m, rayAlt(tApex));
      }
      return m;
    };

    // Rejet global ultra-rapide si tout le rayon reste au-dessus du sommet maximal du MNT
    if (minRayAlt(0.0, maxT) > this.maxHeight + eps) {
      return { hit: false, distance: maxT, kind: OCCLUDED_KIND.NONE };
    }

    const { west, south } = this.rectangle;
    const invLonSpan = 1.0 / this.lonSpan;
    const invLatSpan = 1.0 / this.latSpan;
    const pointUv = (t) => {
      const px = originWorld.x + t * dirWorld.x;
      const py = originWorld.y + t * dirWorld.y;
      const pz = originWorld.z + t * dirWorld.z;
      const rXY = Math.max(Math.hypot(px, py), 1.0);
      const lon = Math.atan2(py, px);
      const lat = Math.atan2(pz * WGS84_A2_OVER_B2, rXY);
      return {
        u: (lon - west) * invLonSpan,
        v: (lat - south) * invLatSpan,
        px,
        py,
        pz,
        rXY,
      };
    };

    const startMip = Math.min(this.maxMip, 4);
    let mip = startMip;
    let t = Math.min(0.5, maxT * 1e-4);
    let entered = false;

    for (let step = 0; step < maxSteps && t < maxT; step++) {
      const p = pointUv(t);
      const { u, v } = p;
      const inside = u >= 0.0 && u <= 1.0 && v >= 0.0 && v <= 1.0;

      // Dérivée locale exacte (du/dt, dv/dt)
      const rXY2 = p.rXY * p.rXY;
      const dLonDt = (p.px * dirWorld.y - p.py * dirWorld.x) / rXY2;
      const r2 = rXY2 + p.pz * p.pz;
      const dRxyDt = (p.px * dirWorld.x + p.py * dirWorld.y) / p.rXY;
      const dLatDt = (dirWorld.z * p.rXY - p.pz * dRxyDt) / Math.max(r2, 1.0);
      const duDt = dLonDt * invLonSpan;
      const dvDt = dLatDt * invLatSpan;

      if (!inside) {
        if (entered) {
          break; // Le rayon est sorti définitivement du rectangle MNT
        }
        // Saut vers l'entrée du rectangle [0,1]²
        const tEnterU =
          u < 0.0
            ? duDt > 1e-12
              ? -u / duDt
              : Infinity
            : u > 1.0
              ? duDt < -1e-12
                ? (1.0 - u) / duDt
                : Infinity
              : 0.0;
        const tEnterV =
          v < 0.0
            ? dvDt > 1e-12
              ? -v / dvDt
              : Infinity
            : v > 1.0
              ? dvDt < -1e-12
                ? (1.0 - v) / dvDt
                : Infinity
              : 0.0;
        const dtJump = Math.max(tEnterU, tEnterV);
        if (!Number.isFinite(dtJump) || t + dtJump >= maxT) {
          break;
        }
        t += Math.max(dtJump, this.baseCellMeters * 0.25) + 1e-2;
        continue;
      }
      entered = true;

      const lvl = this.levels[mip];
      const cx = Math.min(
        lvl.width - 1,
        Math.max(0, Math.floor(u * lvl.width)),
      );
      const cy = Math.min(
        lvl.height - 1,
        Math.max(0, Math.floor(v * lvl.height)),
      );

      const uMin = cx / lvl.width;
      const uMax = (cx + 1) / lvl.width;
      const vMin = cy / lvl.height;
      const vMax = (cy + 1) / lvl.height;

      const dtU =
        duDt > 1e-12
          ? (uMax - u) / duDt
          : duDt < -1e-12
            ? (uMin - u) / duDt
            : Infinity;
      const dtV =
        dvDt > 1e-12
          ? (vMax - v) / dvDt
          : dvDt < -1e-12
            ? (vMin - v) / dvDt
            : Infinity;

      const cellMeters = this.baseCellMeters * (1 << mip);
      const rawDt = Math.min(dtU, dtV);
      const dtCell = Math.min(
        maxT - t,
        Math.max(
          Math.min(cellMeters * 0.1, maxT - t),
          Number.isFinite(rawDt) ? rawDt + cellMeters * 0.002 : maxT - t,
        ),
      );
      const tNext = Math.min(maxT, t + dtCell);

      const hCellMax = lvl.data[cy * lvl.width + cx];
      const hRayMin = minRayAlt(t, tNext);

      if (hCellMax < TERRAIN_UNKNOWN_THRESHOLD || hRayMin > hCellMax + eps) {
        // Saut conservatif : toute la cellule est strictement sous le rayon
        t = tNext;
        if (mip < this.maxMip) {
          mip++;
        }
        continue;
      }

      if (mip > 0) {
        // Descente hiérarchique sans avancer t
        mip--;
        continue;
      }

      // Niveau 0 : test fin avec raffinement par dichotomie (5 itérations)
      const hT0 = this.sampleHeightUv(u, v);
      if (hT0 > TERRAIN_UNKNOWN_THRESHOLD && rayAlt(t) <= hT0 + eps) {
        return { hit: true, distance: t, kind: OCCLUDED_KIND.TERRAIN };
      }

      const pNext = pointUv(tNext);
      const hT1 = this.sampleHeightUv(pNext.u, pNext.v);
      const tMid = 0.5 * (t + tNext);
      const pMid = pointUv(tMid);
      const hTMid = this.sampleHeightUv(pMid.u, pMid.v);

      let hitEnd = -1.0;
      if (hTMid > TERRAIN_UNKNOWN_THRESHOLD && rayAlt(tMid) <= hTMid + eps) {
        hitEnd = tMid;
      } else if (
        hT1 > TERRAIN_UNKNOWN_THRESHOLD &&
        rayAlt(tNext) <= hT1 + eps
      ) {
        hitEnd = tNext;
      }

      if (hitEnd >= 0.0) {
        let lo = t;
        let hi = hitEnd;
        for (let k = 0; k < 5; k++) {
          const mid = 0.5 * (lo + hi);
          const pm = pointUv(mid);
          const hm = this.sampleHeightUv(pm.u, pm.v);
          if (hm > TERRAIN_UNKNOWN_THRESHOLD && rayAlt(mid) <= hm + eps) {
            hi = mid;
          } else {
            lo = mid;
          }
        }
        return { hit: true, distance: hi, kind: OCCLUDED_KIND.TERRAIN };
      }

      t = tNext;
    }

    return { hit: false, distance: maxT, kind: OCCLUDED_KIND.NONE };
  }

  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._globeRemovers.forEach((fn) => fn?.());
    this._globeRemovers.length = 0;
    if (this._gl && this._glTexture) {
      this._gl.deleteTexture(this._glTexture);
    }
    if (this._cesiumTexture && !this._cesiumTexture.isDestroyed?.()) {
      this._cesiumTexture.destroy();
    }
    this._gpuPyramidBuf?.destroy?.();
    this._gpuOffsetsBuf?.destroy?.();
    this._gl = null;
    this._glTexture = null;
    this._cesiumContext = null;
    this._cesiumTexture = null;
    this._gpuDevice = null;
    this._gpuPyramidBuf = null;
    this._gpuOffsetsBuf = null;
  }
}
