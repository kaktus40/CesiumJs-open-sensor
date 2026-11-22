import { getCesium } from "../cesium.js";

const Cesium = getCesium();
const {
  Cartographic = Cesium.Cartographic,
  defined = Cesium.defined,
  sampleTerrain = Cesium.sampleTerrain,
  sampleTerrainMostDetailed = Cesium.sampleTerrainMostDetailed,
} = Cesium;

/**
 * Champ de hauteurs du terrain échantillonné sur une grille régulière.
 *
 * Utilisé par le prototype pour cuire le relief local : les hauteurs servent
 * aux samplers d'occlusion et à la carte d'horizon, injectés ensuite dans les
 * senseurs détaillés. Le champ est encodé en 8 bits entre `minimum` et
 * `maximum`, soit une précision de `(maximum - minimum) / 255` (environ 15 m
 * pour les Écrins).
 *
 * @module TerrainHeightField
 */

/**
 * Résolution par défaut du champ.
 *
 * 128 × 128 pour un disque de 70 km donne une maille d'environ 550 m, assez
 * fine pour que le tracé suive les vallées sans saturer `sampleTerrainMostDetailed`.
 *
 * @type {object}
 * @constant
 */
export const TERRAIN_HEIGHT_FIELD_DEFAULTS = {
  width: 128,
  height: 128,
};

function clampInteger(value, fallback, minimum, maximum) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return fallback;
  }
  return Math.max(minimum, Math.min(maximum, Math.floor(number)));
}

/**
 * Construit un champ à partir d'hauteurs déjà échantillonnées.
 *
 * @param {object} options
 * @param {object} options.rectangle Rectangle géographique en radians
 *   (`west`, `south`, `east`, `north`).
 * @param {number} options.width Nombre de colonnes (au moins 2).
 * @param {number} options.height Nombre de lignes (au moins 2).
 * @param {number[]|Float32Array} options.heights Hauteurs, ligne par ligne du
 *   sud au nord. Les valeurs non finies marquent une tuile non chargée.
 * @returns {object} Champ `{rectangle, width, height, heights, minimum,
 *   maximum, sampledCount}`.
 */
export function createTerrainHeightField(options = {}) {
  const rectangle = options.rectangle;
  const width = clampInteger(options.width, 0, 2, 4096);
  const height = clampInteger(options.height, 0, 2, 4096);
  if (
    !defined(rectangle) ||
    !(width >= 2) ||
    !(height >= 2) ||
    !defined(options.heights) ||
    options.heights.length !== width * height
  ) {
    throw new Error(
      "createTerrainHeightField requires a rectangle and width * height heights.",
    );
  }

  const heights = new Float32Array(width * height);
  let minimum = Infinity;
  let maximum = -Infinity;
  let sampledCount = 0;
  for (let i = 0; i < heights.length; i++) {
    const value = Number(options.heights[i]);
    if (!Number.isFinite(value)) {
      heights[i] = NaN;
      continue;
    }
    heights[i] = value;
    minimum = Math.min(minimum, value);
    maximum = Math.max(maximum, value);
    sampledCount++;
  }

  if (sampledCount === 0) {
    minimum = 0.0;
    maximum = 0.0;
  }

  return {
    rectangle: {
      west: rectangle.west,
      south: rectangle.south,
      east: rectangle.east,
      north: rectangle.north,
    },
    width,
    height,
    heights,
    minimum,
    maximum,
    sampledCount,
  };
}

/**
 * Échantillonne le terrain sur une grille et renvoie le champ correspondant.
 *
 * @param {TerrainProvider} terrainProvider Provider quantized-mesh.
 * @param {object} rectangle Rectangle géographique en radians.
 * @param {object} [options]
 * @param {number} [options.width=128]
 * @param {number} [options.height=128]
 * @param {number} [options.level] Niveau de tuile fixe à échantillonner. Le
 *   niveau le plus détaillé charge un grand nombre de tuiles sur 140 km ; un
 *   niveau fixe (par exemple 10) suffit pour un tracé au sol et reste borné.
 * @returns {Promise<object>} Champ prêt à être échantillonné ou encodé.
 */
export function bakeTerrainHeightField(
  terrainProvider,
  rectangle,
  options = {},
) {
  const width = clampInteger(
    options.width,
    TERRAIN_HEIGHT_FIELD_DEFAULTS.width,
    2,
    4096,
  );
  const height = clampInteger(
    options.height,
    TERRAIN_HEIGHT_FIELD_DEFAULTS.height,
    2,
    4096,
  );
  const heights = new Float32Array(width * height);
  const samples = [];

  for (let j = 0; j < height; j++) {
    const latitude =
      rectangle.south +
      ((rectangle.north - rectangle.south) * j) / (height - 1);
    for (let i = 0; i < width; i++) {
      const longitude =
        rectangle.west + ((rectangle.east - rectangle.west) * i) / (width - 1);
      samples.push(new Cartographic(longitude, latitude, 0.0));
    }
  }

  const sampled = Number.isFinite(options.level)
    ? sampleTerrain(
        terrainProvider,
        Math.max(0, Math.floor(options.level)),
        samples,
      )
    : sampleTerrainMostDetailed(terrainProvider, samples);

  return Promise.resolve(sampled).then(function () {
    for (let i = 0; i < samples.length; i++) {
      heights[i] = samples[i].height;
    }
    return createTerrainHeightField({ rectangle, width, height, heights });
  });
}

/**
 * Hauteur du terrain à une position, par interpolation bilinéaire.
 *
 * Les cellules non échantillonnées renvoient `null` : aucun sampler ne déduit
 * d'altitude là où le relief est inconnu.
 *
 * @param {object} field Champ issu de `createTerrainHeightField`.
 * @param {number} longitude Longitude en radians.
 * @param {number} latitude Latitude en radians.
 * @returns {number|null}
 */
export function sampleTerrainHeightField(field, longitude, latitude) {
  const { rectangle, width, height, heights } = field;
  if (!(width >= 2) || !(height >= 2)) {
    return null;
  }
  const u = (longitude - rectangle.west) / (rectangle.east - rectangle.west);
  const v = (latitude - rectangle.south) / (rectangle.north - rectangle.south);
  if (!(u >= 0.0 && u <= 1.0 && v >= 0.0 && v <= 1.0)) {
    return null;
  }

  const x = u * (width - 1);
  const y = v * (height - 1);
  const x0 = Math.min(Math.floor(x), width - 2);
  const y0 = Math.min(Math.floor(y), height - 2);
  const fx = x - x0;
  const fy = y - y0;

  const h00 = heights[y0 * width + x0];
  const h10 = heights[y0 * width + x0 + 1];
  const h01 = heights[(y0 + 1) * width + x0];
  const h11 = heights[(y0 + 1) * width + x0 + 1];
  if (
    !Number.isFinite(h00) ||
    !Number.isFinite(h10) ||
    !Number.isFinite(h01) ||
    !Number.isFinite(h11)
  ) {
    return null;
  }

  const south = h00 + (h10 - h00) * fx;
  const north = h01 + (h11 - h01) * fx;
  return south + (north - south) * fy;
}

/**
 * Encode le champ en texture 8 bits (canal rouge).
 *
 * `0` représente `minimum`, `255` représente `maximum` : le décodeur
 * reconstruit l'altitude sur cette plage.
 *
 * @param {object} field Champ issu de `createTerrainHeightField`.
 * @returns {{width: number, height: number, data: Uint8Array}} Texture prête
 *   pour `Texture` (`PixelFormat.RED`, `PixelDatatype.UNSIGNED_BYTE`).
 */
export function encodeTerrainHeightField(field) {
  const { width, height, heights, minimum, maximum } = field;
  const span = maximum - minimum;
  const data = new Uint8Array(width * height);
  for (let i = 0; i < data.length; i++) {
    const value = heights[i];
    if (!Number.isFinite(value) || span <= 0.0) {
      data[i] = 0;
      continue;
    }
    data[i] = Math.max(
      0,
      Math.min(255, Math.round(((value - minimum) / span) * 255.0)),
    );
  }
  return { width, height, data };
}
