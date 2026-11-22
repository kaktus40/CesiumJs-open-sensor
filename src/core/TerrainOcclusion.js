import { getCesium } from "../cesium.js";

const Cesium = getCesium();
const {
  Cartesian3 = Cesium.Cartesian3,
  Matrix4 = Cesium.Matrix4,
  defined = Cesium.defined,
} = Cesium;

/**
 * Occlusion terrain par max-pyramid et horizon map — lot P11.11a.
 *
 * Le champ de hauteurs n'est jamais échantillonné par faisceau. Il est
 * compressé une fois en une max-pyramid conservatrice, puis réduit pour un
 * senseur donné en une carte d'horizon par azimut. Le sampler résultant
 * respecte le contrat utilisé par {@link DetailedSensor} :
 * `(apexWC, directionWC, maximumRadius) => distance | null`.
 *
 * Les cellules non échantillonnées restent inconnues (`NaN`) : la pyramid
 * n'invente aucune altitude et la carte d'horizon ignore ces cellules.
 *
 * @module TerrainOcclusion
 */

/**
 * Valeurs par défaut de la max-pyramid et de l'horizon map.
 *
 * @type {object}
 * @constant
 */
export const TERRAIN_OCCLUSION_DEFAULTS = {
  azimuthCount: 64,
  originTolerance: 1.0,
  horizonEpsilon: 1e-4,
  equatorialRadius: 6378137.0,
  flattening: 1.0 / 298.257223563,
};

/**
 * Encodage RGBA de l'horizon map envoyée au fragment shader (P11.11c).
 *
 * Rouge = élévation de l'horizon sur la plage dynamique de la carte, vert =
 * distance au point dominateur sur la portée, alpha = secteur valide. Les deux
 * canaux utilisent 1..255 ; 0 est réservé à « aucun horizon », exactement comme
 * le 0 du masque d'occlusion. Le shader décode avec les bornes remontées par
 * {@link encodeTerrainHorizonTexture}, donc la quantification reste locale à
 * chaque senseur.
 *
 * @type {object}
 * @constant
 */
export const TERRAIN_HORIZON_ENCODING = {
  invalid: 0,
  minimum: 1,
  maximum: 255,
};

const TWO_PI = 2.0 * Math.PI;

function clampInteger(value, fallback, minimum, maximum) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return fallback;
  }
  return Math.max(minimum, Math.min(maximum, Math.floor(number)));
}

function normalizeAngle(value) {
  let angle = value % TWO_PI;
  if (angle < 0.0) {
    angle += TWO_PI;
  }
  return angle;
}

function cloneVector(vector, fallback) {
  if (
    defined(vector) &&
    defined(vector.x) &&
    defined(vector.y) &&
    defined(vector.z)
  ) {
    return new Cartesian3(vector.x, vector.y, vector.z);
  }
  return fallback.clone();
}

/**
 * Construit la max-pyramid d'un champ de hauteurs.
 *
 * Le niveau 0 contient les échantillons du champ (leurs centres coïncident avec
 * les nœuds de la grille géographique). Chaque niveau supérieur stocke la
 * hauteur maximale de ses enfants et le centre moyen de ceux-ci. Une cellule
 * dont tous les enfants sont inconnus reste `NaN`.
 *
 * @param {object} field Champ issu de `createTerrainHeightField`.
 * @returns {object} Pyramid `{rectangle, levels, minimum, maximum,
 *   sampledCount}` ; `levels[0]` est le niveau le plus fin.
 */
export function createMaxPyramid(field) {
  if (
    !defined(field) ||
    !defined(field.rectangle) ||
    !defined(field.heights) ||
    !(field.width >= 2) ||
    !(field.height >= 2) ||
    field.heights.length !== field.width * field.height
  ) {
    throw new Error(
      "createMaxPyramid requires a terrain height field with width * height heights.",
    );
  }

  const rectangle = {
    west: field.rectangle.west,
    south: field.rectangle.south,
    east: field.rectangle.east,
    north: field.rectangle.north,
  };
  const width = field.width;
  const height = field.height;
  const heights = new Float32Array(width * height);
  const longitudes = new Float64Array(width);
  const latitudes = new Float64Array(height);

  for (let i = 0; i < heights.length; i++) {
    const value = Number(field.heights[i]);
    heights[i] = Number.isFinite(value) ? value : NaN;
  }
  for (let i = 0; i < width; i++) {
    longitudes[i] =
      rectangle.west + ((rectangle.east - rectangle.west) * i) / (width - 1);
  }
  for (let j = 0; j < height; j++) {
    latitudes[j] =
      rectangle.south +
      ((rectangle.north - rectangle.south) * j) / (height - 1);
  }

  const levels = [
    {
      width,
      height,
      heights,
      longitudes,
      latitudes,
    },
  ];

  let current = levels[0];
  while (current.width > 1 || current.height > 1) {
    const nextWidth = Math.max(1, Math.ceil(current.width / 2));
    const nextHeight = Math.max(1, Math.ceil(current.height / 2));
    const nextHeights = new Float32Array(nextWidth * nextHeight);
    const nextLongitudes = new Float64Array(nextWidth);
    const nextLatitudes = new Float64Array(nextHeight);

    for (let i = 0; i < nextWidth; i++) {
      let sum = 0.0;
      let count = 0;
      for (let ci = 2 * i; ci < Math.min(2 * i + 2, current.width); ci++) {
        sum += current.longitudes[ci];
        count++;
      }
      nextLongitudes[i] = count > 0 ? sum / count : current.longitudes[0];
    }
    for (let j = 0; j < nextHeight; j++) {
      let sum = 0.0;
      let count = 0;
      for (let cj = 2 * j; cj < Math.min(2 * j + 2, current.height); cj++) {
        sum += current.latitudes[cj];
        count++;
      }
      nextLatitudes[j] = count > 0 ? sum / count : current.latitudes[0];
    }

    for (let j = 0; j < nextHeight; j++) {
      for (let i = 0; i < nextWidth; i++) {
        let maximum = -Infinity;
        for (let cj = 2 * j; cj < Math.min(2 * j + 2, current.height); cj++) {
          for (let ci = 2 * i; ci < Math.min(2 * i + 2, current.width); ci++) {
            const value = current.heights[cj * current.width + ci];
            if (Number.isFinite(value)) {
              maximum = Math.max(maximum, value);
            }
          }
        }
        nextHeights[j * nextWidth + i] = maximum === -Infinity ? NaN : maximum;
      }
    }

    current = {
      width: nextWidth,
      height: nextHeight,
      heights: nextHeights,
      longitudes: nextLongitudes,
      latitudes: nextLatitudes,
    };
    levels.push(current);
  }

  return {
    rectangle,
    levels,
    minimum: defined(field.minimum) ? field.minimum : 0.0,
    maximum: defined(field.maximum) ? field.maximum : 0.0,
    sampledCount: defined(field.sampledCount) ? field.sampledCount : 0,
  };
}

/**
 * Convertit une position géodétique en coordonnées monde.
 *
 * Le convertisseur Cesium est utilisé quand il est fourni ; sinon une
 * approximation WGS84 autosuffisante garde le module testable en Node.
 *
 * @private
 */
function cartesianAt(longitude, latitude, height, options, target) {
  if (typeof options.cartographicToCartesian === "function") {
    const point = options.cartographicToCartesian(longitude, latitude, height);
    target.x = point.x;
    target.y = point.y;
    target.z = point.z;
    return target;
  }

  const equatorialRadius = defined(options.equatorialRadius)
    ? options.equatorialRadius
    : TERRAIN_OCCLUSION_DEFAULTS.equatorialRadius;
  const flattening = defined(options.flattening)
    ? options.flattening
    : TERRAIN_OCCLUSION_DEFAULTS.flattening;
  const eccentricitySquared = flattening * (2.0 - flattening);
  const sinLatitude = Math.sin(latitude);
  const cosLatitude = Math.cos(latitude);
  const primeVertical =
    equatorialRadius /
    Math.sqrt(1.0 - eccentricitySquared * sinLatitude * sinLatitude);
  const radial = (primeVertical + height) * cosLatitude;
  target.x = radial * Math.cos(longitude);
  target.y = radial * Math.sin(longitude);
  target.z =
    (primeVertical * (1.0 - eccentricitySquared) + height) * sinLatitude;
  return target;
}

/**
 * Résout la base locale (X = azimut 0, Y = azimut π/2, Z = élévation).
 *
 * @private
 */
function resolveBasis(options) {
  const axes = [
    new Cartesian3(
      Cartesian3.UNIT_X.x,
      Cartesian3.UNIT_X.y,
      Cartesian3.UNIT_X.z,
    ),
    new Cartesian3(
      Cartesian3.UNIT_Y.x,
      Cartesian3.UNIT_Y.y,
      Cartesian3.UNIT_Y.z,
    ),
    new Cartesian3(
      Cartesian3.UNIT_Z.x,
      Cartesian3.UNIT_Z.y,
      Cartesian3.UNIT_Z.z,
    ),
  ];
  if (Array.isArray(options.basis) && options.basis.length === 3) {
    for (let i = 0; i < 3; i++) {
      axes[i] = cloneVector(options.basis[i], axes[i]);
      Cartesian3.normalize(axes[i], axes[i]);
    }
    return axes;
  }
  if (defined(options.modelMatrix) && defined(Matrix4)) {
    for (let i = 0; i < 3; i++) {
      axes[i] = Matrix4.getColumn(options.modelMatrix, i, new Cartesian3());
      Cartesian3.normalize(axes[i], axes[i]);
    }
  }
  return axes;
}

function localComponents(vector, basis, target) {
  target.x = Cartesian3.dot(vector, basis[0]);
  target.y = Cartesian3.dot(vector, basis[1]);
  target.z = Cartesian3.dot(vector, basis[2]);
  return target;
}

/**
 * Construit l'horizon map d'un senseur à partir d'une max-pyramid.
 *
 * Pour chaque azimut, la carte retient l'élévation maximale du relief connu et
 * la distance au point dominateur. Les niveaux grossiers servent de borne
 * supérieure : si l'altitude maximale d'un ancêtre ne peut pas dépasser
 * l'horizon courant pour une cellule, ses descendants sont ignorés.
 *
 * @param {object} pyramid Pyramid issue de {@link createMaxPyramid}.
 * @param {Cartesian3} origin Sommet du senseur, en monde.
 * @param {object} [options]
 * @param {number} [options.azimuthCount=64] Nombre de secteurs azimuthaux.
 * @param {number} [options.maximumRadius=Infinity] Portée maximale en mètres.
 * @param {Cartesian3[]} [options.basis] Base locale (X, Y, Z) en monde.
 * @param {Matrix4} [options.modelMatrix] Base locale déduite du senseur.
 * @param {Function} [options.cartographicToCartesian] Convertisseur géodétique.
 * @returns {object} Carte `{origin, basis, azimuthCount, binWidth,
 *   elevations, distances, maximumRadius, visitedCells, skippedCells}`.
 */
export function buildTerrainHorizonMap(pyramid, origin, options = {}) {
  if (
    !defined(pyramid) ||
    !Array.isArray(pyramid.levels) ||
    pyramid.levels.length === 0
  ) {
    throw new Error("buildTerrainHorizonMap requires a max-pyramid.");
  }
  if (!defined(origin)) {
    throw new Error("buildTerrainHorizonMap requires an origin.");
  }

  const azimuthCount = clampInteger(
    options.azimuthCount,
    TERRAIN_OCCLUSION_DEFAULTS.azimuthCount,
    1,
    1024,
  );
  const binWidth = TWO_PI / azimuthCount;
  const epsilon = defined(options.horizonEpsilon)
    ? options.horizonEpsilon
    : TERRAIN_OCCLUSION_DEFAULTS.horizonEpsilon;
  const maximumRadius = defined(options.maximumRadius)
    ? options.maximumRadius
    : Infinity;
  const basis = resolveBasis(options);
  const elevations = new Float64Array(azimuthCount);
  const distances = new Float64Array(azimuthCount);
  elevations.fill(-Infinity);
  distances.fill(Infinity);

  const finest = pyramid.levels[0];
  const worldPoint = new Cartesian3();
  const boundPoint = new Cartesian3();
  const delta = new Cartesian3();
  const local = new Cartesian3();
  let visitedCells = 0;
  let skippedCells = 0;

  for (let j = 0; j < finest.height; j++) {
    const latitude = finest.latitudes[j];
    for (let i = 0; i < finest.width; i++) {
      const longitude = finest.longitudes[i];
      const height = finest.heights[j * finest.width + i];
      if (!Number.isFinite(height)) {
        skippedCells++;
        continue;
      }

      cartesianAt(longitude, latitude, height, options, worldPoint);
      Cartesian3.subtract(worldPoint, origin, delta);
      localComponents(delta, basis, local);
      const azimuth = normalizeAngle(Math.atan2(local.y, local.x));
      const bin = Math.min(azimuthCount - 1, Math.floor(azimuth / binWidth));

      let bounded = false;
      let fineI = i;
      let fineJ = j;
      for (let level = 1; level < pyramid.levels.length; level++) {
        fineI = Math.floor(fineI / 2);
        fineJ = Math.floor(fineJ / 2);
        const ancestor = pyramid.levels[level];
        const boundHeight = ancestor.heights[fineJ * ancestor.width + fineI];
        if (!Number.isFinite(boundHeight)) {
          continue;
        }
        cartesianAt(longitude, latitude, boundHeight, options, boundPoint);
        Cartesian3.subtract(boundPoint, origin, delta);
        localComponents(delta, basis, local);
        const boundRho = Math.hypot(local.x, local.y);
        const boundElevation = Math.atan2(local.z, boundRho);
        if (boundElevation <= elevations[bin] + epsilon) {
          bounded = true;
          break;
        }
      }
      if (bounded) {
        skippedCells++;
        continue;
      }

      cartesianAt(longitude, latitude, height, options, worldPoint);
      Cartesian3.subtract(worldPoint, origin, delta);
      localComponents(delta, basis, local);
      const rho = Math.hypot(local.x, local.y);
      if (!(rho > 1e-6)) {
        skippedCells++;
        continue;
      }
      const distance = Cartesian3.magnitude(delta);
      if (!(distance <= maximumRadius)) {
        skippedCells++;
        continue;
      }
      const elevation = Math.atan2(local.z, rho);
      if (
        elevation > elevations[bin] ||
        (elevation === elevations[bin] && distance < distances[bin])
      ) {
        elevations[bin] = elevation;
        distances[bin] = distance;
      }
      visitedCells++;
    }
  }

  return {
    origin: new Cartesian3(origin.x, origin.y, origin.z),
    basis: basis.map(function (axis) {
      return new Cartesian3(axis.x, axis.y, axis.z);
    }),
    azimuthCount,
    binWidth,
    elevations,
    distances,
    maximumRadius,
    epsilon,
    visitedCells,
    skippedCells,
  };
}

/**
 * Crée le sampler terrain conforme au contrat des samplers d'occlusion.
 *
 * L'horizon est interpolé entre les deux secteurs voisins. Un rayon est bloqué
 * seulement si son élévation est inférieure à l'horizon ; la distance du point
 * dominateur est alors retournée, bornée par la portée demandée.
 *
 * @param {object} map Carte issue de {@link buildTerrainHorizonMap}.
 * @param {object} [options]
 * @param {number} [options.originTolerance=1] Écart maximal accepté entre le
 *   sommet de la carte et le sommet passé au sampler (mètres).
 * @returns {Function} `(apexWC, directionWC, maximumRadius) => distance | null`.
 */
export function createTerrainFirstHitSampler(map, options = {}) {
  if (
    !defined(map) ||
    !defined(map.elevations) ||
    !defined(map.distances) ||
    !(map.azimuthCount > 0)
  ) {
    throw new Error("createTerrainFirstHitSampler requires a horizon map.");
  }

  const tolerance = defined(options.originTolerance)
    ? options.originTolerance
    : TERRAIN_OCCLUSION_DEFAULTS.originTolerance;
  const epsilon = defined(map.epsilon)
    ? map.epsilon
    : TERRAIN_OCCLUSION_DEFAULTS.horizonEpsilon;
  const azimuthCount = map.azimuthCount;
  const binWidth = map.binWidth > 0 ? map.binWidth : TWO_PI / azimuthCount;
  const local = new Cartesian3();

  return function terrainFirstHitSampler(apex, direction, maximumRadius) {
    if (!defined(apex) || !defined(direction)) {
      return null;
    }
    if (Cartesian3.distance(apex, map.origin) > tolerance) {
      return null;
    }
    localComponents(direction, map.basis, local);
    const magnitude = Math.hypot(local.x, local.y, local.z);
    if (!(magnitude > 0.0)) {
      return null;
    }
    const elevation = Math.asin(
      Math.max(-1.0, Math.min(1.0, local.z / magnitude)),
    );
    const azimuth = normalizeAngle(Math.atan2(local.y, local.x));
    const coordinate = azimuth / binWidth - 0.5;
    const lower = Math.floor(coordinate);
    const fraction = coordinate - lower;
    const first = ((lower % azimuthCount) + azimuthCount) % azimuthCount;
    const second = (first + 1) % azimuthCount;
    const elevation0 = map.elevations[first];
    const elevation1 = map.elevations[second];
    let horizon;
    let dominant;
    if (!Number.isFinite(elevation0)) {
      horizon = elevation1;
      dominant = second;
    } else if (!Number.isFinite(elevation1) || azimuthCount === 1) {
      horizon = elevation0;
      dominant = first;
    } else {
      horizon = elevation0 + (elevation1 - elevation0) * fraction;
      dominant = elevation0 >= elevation1 ? first : second;
    }
    if (!Number.isFinite(horizon)) {
      return null;
    }
    if (elevation + epsilon < horizon) {
      const distance = map.distances[dominant];
      if (
        Number.isFinite(distance) &&
        distance >= 0.0 &&
        distance <= maximumRadius
      ) {
        return distance;
      }
    }
    return null;
  };
}

/**
 * Raccourci : champ de hauteurs → pyramid → horizon map → sampler.
 *
 * Les propriétés `pyramid` et `map` sont exposées sur le sampler pour le
 * débogage et les tests.
 *
 * @param {object} field Champ issu de `createTerrainHeightField`.
 * @param {Cartesian3} origin Sommet du senseur.
 * @param {object} [options] Options transmises à {@link buildTerrainHorizonMap}.
 * @returns {Function} Sampler terrain.
 */
export function createTerrainSampler(field, origin, options = {}) {
  const pyramid = createMaxPyramid(field);
  const map = buildTerrainHorizonMap(pyramid, origin, options);
  const sampler = createTerrainFirstHitSampler(map, options);
  sampler.pyramid = pyramid;
  sampler.map = map;
  return sampler;
}

/**
 * Encode une horizon map en texture 1D prête pour `u_maskTexture`.
 *
 * Un secteur sans hauteur connue reste invalide (alpha 0) : le shader ne doit
 * pas inventer d'horizon là où le champ de hauteurs n'a pas été échantillonné.
 * La plage d'élévation et la portée sont retournées avec les octets pour que le
 * fragment shader recoive exactement la même quantification que la passe CPU.
 *
 * @param {object} map Carte issue de {@link buildTerrainHorizonMap}.
 * @param {object} [options]
 * @param {number} [options.maximumRadius] Portée de quantification ; la carte
 *   fournit la valeur par défaut.
 * @returns {object} `{width, height, data, minElevation, maxElevation,
 *   maximumRadius, epsilon}`.
 */
export function encodeTerrainHorizonTexture(map, options = {}) {
  if (
    !defined(map) ||
    !Number.isFinite(map.azimuthCount) ||
    map.azimuthCount < 1
  ) {
    throw new Error("encodeTerrainHorizonTexture requires a horizon map.");
  }
  const count = Math.floor(map.azimuthCount);
  const data = new Uint8Array(count * 4);

  let minimum = Infinity;
  let maximum = -Infinity;
  let maximumDistance = 0.0;
  for (let i = 0; i < count; i++) {
    const elevation = map.elevations ? map.elevations[i] : undefined;
    const distance = map.distances ? map.distances[i] : undefined;
    if (Number.isFinite(elevation)) {
      minimum = Math.min(minimum, elevation);
      maximum = Math.max(maximum, elevation);
    }
    if (Number.isFinite(distance) && distance > 0.0) {
      maximumDistance = Math.max(maximumDistance, distance);
    }
  }

  const minElevation = Number.isFinite(minimum) ? minimum : 0.0;
  let maxElevation = Number.isFinite(maximum) ? maximum : 0.0;
  if (maxElevation - minElevation < 1e-9) {
    maxElevation = minElevation + 1e-9;
  }

  let maximumRadius = defined(options.maximumRadius)
    ? options.maximumRadius
    : map.maximumRadius;
  if (!Number.isFinite(maximumRadius) || maximumRadius <= 0.0) {
    maximumRadius = maximumDistance;
  }
  if (!(maximumRadius > 0.0)) {
    maximumRadius = 1.0;
  }

  const span = maxElevation - minElevation;
  const levels =
    TERRAIN_HORIZON_ENCODING.maximum - TERRAIN_HORIZON_ENCODING.minimum;
  for (let i = 0; i < count; i++) {
    const elevation = map.elevations ? map.elevations[i] : undefined;
    const distance = map.distances ? map.distances[i] : undefined;
    if (
      !Number.isFinite(elevation) ||
      !Number.isFinite(distance) ||
      distance <= 0.0
    ) {
      continue;
    }
    const encodedElevation = Math.max(
      0.0,
      Math.min(1.0, (elevation - minElevation) / span),
    );
    const encodedDistance = Math.max(
      0.0,
      Math.min(1.0, distance / maximumRadius),
    );
    const offset = i * 4;
    data[offset] =
      TERRAIN_HORIZON_ENCODING.minimum + Math.round(encodedElevation * levels);
    data[offset + 1] =
      TERRAIN_HORIZON_ENCODING.minimum + Math.round(encodedDistance * levels);
    data[offset + 2] = 0;
    data[offset + 3] = 255;
  }

  return {
    width: count,
    height: 1,
    data: data,
    minElevation: minElevation,
    maxElevation: maxElevation,
    maximumRadius: maximumRadius,
    epsilon: defined(map.epsilon)
      ? map.epsilon
      : TERRAIN_OCCLUSION_DEFAULTS.horizonEpsilon,
  };
}
