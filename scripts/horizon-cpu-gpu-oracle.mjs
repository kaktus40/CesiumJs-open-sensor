import { Cartesian3, Transforms } from "cesium";
import {
  buildTerrainHorizonMap,
  createMaxPyramid,
  createTerrainFirstHitSampler,
  encodeTerrainHorizonTexture,
} from "../src/core/TerrainOcclusion.js";
import { createTerrainHeightField } from "../src/core/TerrainHeightField.js";

// Oracle de qualification : reproduit en JavaScript la lecture GPU de la carte
// d'horizon (filtre NEAREST, alpha nul = aucun blocage, décodage 1..255) et la
// confronte au sampler CPU réel. Il expose aussi une comparaison générique
// référence CPU / candidat, utilisée pour préparer l'alignement ADR-0014.
// Ce module ne modifie aucun chemin de production.

const TWO_PI = 2.0 * Math.PI;
const FRACTIONS = [0.001, 0.1, 0.25, 0.49, 0.5, 0.51, 0.75, 0.99];

export const FIVE_CAUSES = Object.freeze([
  "demi-secteur",
  "repli-voisin-invalide",
  "couture-0-2pi",
  "seuil-epsilon",
  "quantification-1-255",
]);

/**
 * Reproduit `decodeHorizonByte()` du fragment shader : l'octet 0 est réservé à
 * « aucun horizon », les octets 1..255 couvrent la fraction 0..1.
 *
 * @param {number} byte Octet R ou G de la texture.
 * @returns {number} Fraction décodée.
 */
export function decodeHorizonByte(byte) {
  return Math.min(254, Math.max(0, byte - 1)) / 254;
}

function clamp(value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value));
}

function wrapIndex(index, count) {
  return ((index % count) + count) % count;
}

function percentile(values, fraction) {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[
    Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))
  ];
}

function statistics(values) {
  const sum = values.reduce((total, value) => total + value, 0);
  return {
    samples: values.length,
    max: values.length > 0 ? Math.max(...values) : 0,
    p95: percentile(values, 0.95),
    mean: values.length > 0 ? sum / values.length : 0,
  };
}

/**
 * Construit une direction monde depuis les angles locaux et la base du senseur.
 *
 * @param {Cartesian3[]} basis Base locale (X, Y, Z).
 * @param {number} azimuth Azimut local en radians.
 * @param {number} elevation Élévation locale en radians.
 * @returns {Cartesian3} Direction normalisée.
 */
export function directionFromLocal(basis, azimuth, elevation) {
  const horizontal = Math.cos(elevation);
  const components = [
    horizontal * Math.cos(azimuth),
    horizontal * Math.sin(azimuth),
    Math.sin(elevation),
  ];
  const direction = new Cartesian3();
  for (let axis = 0; axis < 3; axis++) {
    const component = components[axis];
    direction.x += basis[axis].x * component;
    direction.y += basis[axis].y * component;
    direction.z += basis[axis].z * component;
  }
  return Cartesian3.normalize(direction, direction);
}

/**
 * Horizon tel que le calcule le sampler CPU : interpolation entre centres de
 * secteurs avec repli sur un voisin valide.
 *
 * @param {object} map Carte d'horizon.
 * @param {number} azimuth Azimut local normalisé.
 * @returns {{horizon: number, dominant: number, touchesInvalid: boolean}}
 */
export function cpuHorizonAt(map, azimuth) {
  const count = map.azimuthCount;
  const coordinate = azimuth / map.binWidth - 0.5;
  const lower = Math.floor(coordinate);
  const fraction = coordinate - lower;
  const first = wrapIndex(lower, count);
  const second = wrapIndex(lower + 1, count);
  const elevation0 = map.elevations[first];
  const elevation1 = map.elevations[second];
  const touchesInvalid =
    !Number.isFinite(elevation0) || !Number.isFinite(elevation1);

  if (!Number.isFinite(elevation0)) {
    return { horizon: elevation1, dominant: second, touchesInvalid };
  }
  if (!Number.isFinite(elevation1) || count === 1) {
    return { horizon: elevation0, dominant: first, touchesInvalid };
  }
  return {
    horizon: elevation0 + (elevation1 - elevation0) * fraction,
    dominant: elevation0 >= elevation1 ? first : second,
    touchesInvalid,
  };
}

/**
 * Secteur tel que le lit le fragment shader : index `floor(u * N)`, sans
 * interpolation ni repli, sur l'octet encodé.
 *
 * @param {object} encoded Texture issue de `encodeTerrainHorizonTexture`.
 * @param {number} azimuth Azimut local normalisé.
 * @returns {{index: number, valid: boolean, horizon: number,
 *   dominantDistance: number}}
 */
export function gpuCellAt(encoded, azimuth) {
  const width = encoded.width;
  const index = Math.min(width - 1, Math.floor((azimuth / TWO_PI) * width));
  const offset = index * 4;
  return {
    index,
    valid: encoded.data[offset + 3] >= 128,
    horizon:
      encoded.minElevation +
      decodeHorizonByte(encoded.data[offset]) *
        (encoded.maxElevation - encoded.minElevation),
    dominantDistance:
      decodeHorizonByte(encoded.data[offset + 1]) * encoded.maximumRadius,
  };
}

/**
 * Sampler fidèle au shader, pour comparaison direction par direction avec le
 * sampler CPU. La portée de l'appelant n'est pas vérifiée par le shader ; elle
 * est appliquée ici pour rester comparable au contrat `(apex, direction,
 * maximumRadius) => distance | null`.
 *
 * @param {object} map Carte d'horizon.
 * @param {object} encoded Texture encodée correspondante.
 * @returns {Function} Sampler `(apex, direction, maximumRadius) => distance | null`.
 */
export function createGpuLikeSampler(map, encoded) {
  const local = new Cartesian3();
  const epsilon = map.epsilon;

  return function gpuLikeSampler(apex, directionWC, maximumRadius) {
    const direction = Cartesian3.normalize(directionWC, new Cartesian3());
    local.x = Cartesian3.dot(direction, map.basis[0]);
    local.y = Cartesian3.dot(direction, map.basis[1]);
    local.z = Cartesian3.dot(direction, map.basis[2]);
    const elevation = Math.asin(clamp(local.z, -1.0, 1.0));
    let azimuth = Math.atan2(local.y, local.x);
    if (azimuth < 0.0) {
      azimuth += TWO_PI;
    }

    const cell = gpuCellAt(encoded, azimuth);
    if (!cell.valid) {
      return null;
    }
    if (
      elevation - cell.horizon >= -epsilon ||
      cell.dominantDistance <= 0.0 ||
      cell.dominantDistance > maximumRadius
    ) {
      return null;
    }
    return cell.dominantDistance;
  };
}

function sampleElevations(base, epsilon) {
  const offsets = [
    -10.0 * epsilon,
    -epsilon,
    -epsilon / 10.0,
    0.0,
    epsilon / 10.0,
    epsilon,
    10.0 * epsilon,
  ];
  return offsets.map((offset) => base + offset);
}

/**
 * Compare le sampler CPU de référence à un sampler candidat de même interface.
 * Le candidat représente le chemin GPU à valider (oracle actuel, shader aligné
 * futur, ou tout autre implémentation). La comparaison porte sur la
 * classification bloqué/non bloqué et la distance de premier hit.
 *
 * @param {object} map Carte d'horizon.
 * @param {Function} candidateSampler `(apex, directionWC, maximumRadius) => distance|null`.
 * @param {object} [options]
 * @param {string} [options.name] Nom du scénario.
 * @param {string[]} [options.causes] Causes ciblées par le scénario.
 * @param {number[]} [options.fractions] Fractions de secteur balayées.
 * @param {Function} [options.candidateHorizonAt] `(azimuth) => {horizon, valid}`.
 * @returns {object} Métriques du scénario.
 */
export function compareCpuToCandidate(map, candidateSampler, options = {}) {
  const cpuSampler = createTerrainFirstHitSampler(map);
  const origin = map.origin;
  const fractions = options.fractions || FRACTIONS;
  const epsilon = map.epsilon;

  let compared = 0;
  let disagreements = 0;
  let invalidDisagreements = 0;
  let seamDisagreements = 0;
  const horizonErrors = [];
  const distanceErrors = [];

  for (let sector = 0; sector < map.azimuthCount; sector++) {
    for (const fraction of fractions) {
      const azimuth = (sector + fraction) * map.binWidth;
      const cpu = cpuHorizonAt(map, azimuth);
      const candidateHorizon = options.candidateHorizonAt
        ? options.candidateHorizonAt(azimuth)
        : null;
      const candidateValid =
        candidateHorizon && typeof candidateHorizon.valid === "boolean"
          ? candidateHorizon.valid
          : Number.isFinite(cpu.horizon);

      if (
        candidateHorizon &&
        candidateHorizon.valid &&
        Number.isFinite(cpu.horizon) &&
        Number.isFinite(candidateHorizon.horizon)
      ) {
        horizonErrors.push(
          Math.abs(cpu.horizon - candidateHorizon.horizon) * (180.0 / Math.PI),
        );
      }

      const bases = (
        candidateHorizon &&
        candidateHorizon.valid &&
        Number.isFinite(candidateHorizon.horizon)
          ? [
              cpu.horizon,
              candidateHorizon.horizon,
              (cpu.horizon + candidateHorizon.horizon) / 2.0,
            ]
          : [cpu.horizon]
      ).filter(Number.isFinite);
      for (const base of bases) {
        for (const elevation of sampleElevations(base, epsilon)) {
          const direction = directionFromLocal(map.basis, azimuth, elevation);
          const cpuHit = cpuSampler(origin, direction, map.maximumRadius);
          const candidateHit = candidateSampler(
            origin,
            direction,
            map.maximumRadius,
          );
          compared++;
          if ((cpuHit === null) !== (candidateHit === null)) {
            disagreements++;
            if (cpu.touchesInvalid || !candidateValid) {
              invalidDisagreements++;
            }
            if (azimuth < map.binWidth || azimuth > TWO_PI - map.binWidth) {
              seamDisagreements++;
            }
          } else if (cpuHit !== null && candidateHit !== null) {
            distanceErrors.push(Math.abs(cpuHit - candidateHit));
          }
        }
      }
    }
  }

  let invalidSectors = 0;
  for (let i = 0; i < map.azimuthCount; i++) {
    if (
      !Number.isFinite(map.elevations[i]) ||
      !Number.isFinite(map.distances[i]) ||
      map.distances[i] <= 0.0
    ) {
      invalidSectors++;
    }
  }

  return {
    scenario: options.name || map.name || "sans-nom",
    causes: options.causes || map.causes || [],
    azimuthCount: map.azimuthCount,
    comparedDirections: compared,
    disagreements,
    disagreementRate: compared > 0 ? disagreements / compared : 0,
    horizonErrorDeg: statistics(horizonErrors),
    distanceErrorMeters: statistics(distanceErrors),
    invalidSectors,
    disagreementsInInvalidSectors: invalidDisagreements,
    disagreementsAtSeam: seamDisagreements,
  };
}

/**
 * Balaye une carte et compare les deux classifications, les horizons et les
 * distances dominantes. Les élévations testées sont centrées sur l'horizon CPU,
 * sur l'horizon GPU et sur leur milieu afin d'exercer les frontières.
 *
 * @param {object} map Carte d'horizon.
 * @param {object} [options]
 * @param {string} [options.name] Nom du scénario.
 * @param {number[]} [options.fractions] Fractions de secteur balayées.
 * @returns {object} Métriques du scénario.
 */
export function compareHorizonSamplers(map, options = {}) {
  const encoded = encodeTerrainHorizonTexture(map);
  const cpuSampler = createTerrainFirstHitSampler(map);
  const gpuSampler = createGpuLikeSampler(map, encoded);
  const origin = map.origin;
  const fractions = options.fractions || FRACTIONS;
  const epsilon = map.epsilon;
  const offsets = [
    -10.0 * epsilon,
    -epsilon,
    -epsilon / 10.0,
    0.0,
    epsilon / 10.0,
    epsilon,
    10.0 * epsilon,
  ];

  let compared = 0;
  let disagreements = 0;
  let invalidDisagreements = 0;
  let seamDisagreements = 0;
  const horizonErrors = [];
  const distanceErrors = [];

  for (let sector = 0; sector < map.azimuthCount; sector++) {
    for (const fraction of fractions) {
      const azimuth = (sector + fraction) * map.binWidth;
      const cpu = cpuHorizonAt(map, azimuth);
      const gpu = gpuCellAt(encoded, azimuth);
      if (!Number.isFinite(cpu.horizon) && !gpu.valid) {
        continue;
      }
      if (gpu.valid && Number.isFinite(cpu.horizon)) {
        horizonErrors.push(
          Math.abs(cpu.horizon - gpu.horizon) * (180.0 / Math.PI),
        );
      }

      const bases = (
        gpu.valid
          ? [cpu.horizon, gpu.horizon, (cpu.horizon + gpu.horizon) / 2.0]
          : [cpu.horizon]
      ).filter(Number.isFinite);
      for (const base of bases) {
        for (const offset of offsets) {
          const elevation = base + offset;
          const direction = directionFromLocal(map.basis, azimuth, elevation);
          const cpuHit = cpuSampler(origin, direction, map.maximumRadius);
          const gpuHit = gpuSampler(origin, direction, map.maximumRadius);
          compared++;
          if ((cpuHit === null) !== (gpuHit === null)) {
            disagreements++;
            if (cpu.touchesInvalid || !gpu.valid) {
              invalidDisagreements++;
            }
            if (azimuth < map.binWidth || azimuth > TWO_PI - map.binWidth) {
              seamDisagreements++;
            }
          } else if (cpuHit !== null && gpuHit !== null) {
            distanceErrors.push(Math.abs(cpuHit - gpuHit));
          }
        }
      }
    }
  }

  let invalidSectors = 0;
  for (let i = 0; i < map.azimuthCount; i++) {
    if (
      !Number.isFinite(map.elevations[i]) ||
      !Number.isFinite(map.distances[i]) ||
      map.distances[i] <= 0.0
    ) {
      invalidSectors++;
    }
  }

  const span = encoded.maxElevation - encoded.minElevation;
  return {
    scenario: options.name || map.name || "sans-nom",
    causes: options.causes || map.causes || [],
    azimuthCount: map.azimuthCount,
    comparedDirections: compared,
    disagreements,
    disagreementRate: compared > 0 ? disagreements / compared : 0,
    horizonErrorDeg: statistics(horizonErrors),
    distanceErrorMeters: statistics(distanceErrors),
    invalidSectors,
    disagreementsInInvalidSectors: invalidDisagreements,
    disagreementsAtSeam: seamDisagreements,
    quantizationBounds: {
      elevationRad: span / (2.0 * 254),
      distanceMeters: encoded.maximumRadius / (2.0 * 254),
    },
  };
}

/**
 * Carte synthétique déterministe, sans champ de hauteur : les élévations et
 * distances sont fixées directement pour isoler un mécanisme de divergence.
 *
 * @param {string} name Nom du scénario.
 * @param {number[]} elevations Élévations par secteur (radians).
 * @param {number[]} distances Distances par secteur (mètres).
 * @param {object} [options]
 * @param {string[]} [options.causes] Causes ciblées par le scénario.
 * @returns {object} Carte d'horizon.
 */
export function syntheticMap(name, elevations, distances, options = {}) {
  const azimuthCount = elevations.length;
  return {
    name,
    causes: options.causes || [],
    origin: new Cartesian3(0.0, 0.0, 0.0),
    basis: [
      new Cartesian3(1.0, 0.0, 0.0),
      new Cartesian3(0.0, 1.0, 0.0),
      new Cartesian3(0.0, 0.0, 1.0),
    ],
    azimuthCount,
    binWidth: TWO_PI / azimuthCount,
    elevations: Float64Array.from(elevations),
    distances: Float64Array.from(distances),
    maximumRadius: 2000.0,
    epsilon: 1e-4,
  };
}

/**
 * Scénarios synthétiques couvrant l'interpolation, la crête, les secteurs
 * invalides, la couture 0/2π et le cas d'un secteur unique.
 *
 * @returns {object[]} Cartes d'horizon.
 */
export function syntheticScenarios() {
  const count = 64;
  const constant = Array.from({ length: count }, () => 0.1);
  const distance = Array.from({ length: count }, () => 1000.0);
  const ramp = Array.from({ length: count }, (_, i) => 0.04 + i * 0.002);
  const crest = Array.from({ length: count }, (_, i) =>
    i === 10 ? 0.2 : 0.05,
  );
  const oneInvalid = [...constant];
  oneInvalid[20] = -Infinity;
  const oneInvalidDistance = [...distance];
  oneInvalidDistance[20] = Infinity;
  const twoInvalid = [...oneInvalid];
  twoInvalid[21] = -Infinity;
  const twoInvalidDistance = [...oneInvalidDistance];
  twoInvalidDistance[21] = Infinity;
  const seam = Array.from({ length: count }, (_, i) =>
    i === 0 || i === count - 1 ? 0.2 : 0.05,
  );

  return [
    syntheticMap("constante", constant, distance, {
      causes: ["seuil-epsilon", "quantification-1-255"],
    }),
    syntheticMap("rampe", ramp, distance, { causes: ["demi-secteur"] }),
    syntheticMap("crete-isolee", crest, distance, {
      causes: ["demi-secteur", "quantification-1-255"],
    }),
    syntheticMap("secteur-invalide", oneInvalid, oneInvalidDistance, {
      causes: ["repli-voisin-invalide"],
    }),
    syntheticMap("deux-secteurs-invalides", twoInvalid, twoInvalidDistance, {
      causes: ["repli-voisin-invalide"],
    }),
    syntheticMap("couture-0-2pi", seam, distance, {
      causes: ["couture-0-2pi"],
    }),
    syntheticMap("secteur-unique", [0.1], [1000.0], {
      causes: ["seuil-epsilon", "quantification-1-255"],
    }),
  ];
}

/**
 * Campagne réaliste Node, sans GPU : champ synthétique 96x96 avec crête,
 * origines réparties sur un disque et carte 64 secteurs par origine.
 *
 * @param {number} originCount Nombre d'origines.
 * @returns {{field: object, maps: object[], origins: Cartesian3[]}}
 */
export function realisticMaps(originCount = 24) {
  const width = 96;
  const height = 96;
  const rectangle = {
    west: -0.0065,
    south: -0.0065,
    east: 0.0065,
    north: 0.0065,
  };
  const heights = new Float64Array(width * height);
  for (let j = 0; j < height; j++) {
    const v = j / (height - 1);
    for (let i = 0; i < width; i++) {
      const u = i / (width - 1);
      const crest = 0.5 + 0.18 * Math.sin(4.0 * Math.PI * u);
      const ridge = 650.0 * Math.exp(-Math.pow((v - crest) / 0.06, 2.0));
      const peak =
        900.0 *
        Math.exp(-(Math.pow(u - 0.7, 2.0) + Math.pow(v - 0.3, 2.0)) / 0.005);
      heights[j * width + i] = 40.0 + ridge + peak;
    }
  }
  const field = createTerrainHeightField({
    rectangle,
    width,
    height,
    heights,
  });
  const pyramid = createMaxPyramid(field);
  const origins = [];
  const goldenAngle = Math.PI * (3.0 - Math.sqrt(5.0));
  for (let i = 0; i < originCount; i++) {
    const radius = 35000.0 * Math.sqrt((i + 0.5) / originCount);
    const angle = i * goldenAngle;
    origins.push(
      Cartesian3.fromRadians(
        (radius * Math.cos(angle)) / 6378137.0,
        (radius * Math.sin(angle)) / 6378137.0,
        120.0,
      ),
    );
  }
  const maps = origins.map((origin) =>
    buildTerrainHorizonMap(pyramid, origin, {
      azimuthCount: 64,
      maximumRadius: 120000.0,
      modelMatrix: Transforms.eastNorthUpToFixedFrame(origin),
    }),
  );
  return { field, maps, origins };
}
