import { getCesium } from "../cesium.js";

const Cesium = getCesium();
const { Math: CesiumMath = Cesium.Math, defined = Cesium.defined } = Cesium;

const TWO_PI = 2.0 * Math.PI;
const EPSILON = 1e-9;

/**
 * Motif angulaire d'un senseur détaillé.
 *
 * Un motif est une liste de contours fermés dans le plan des paramètres
 * `(clock, élévation)`, en radians. `clock` est mesuré dans le plan X-Y depuis
 * +X vers +Y ; `élévation` est mesurée depuis le plan X-Y vers +Z (0 = plan
 * X-Y, π/2 = axe Z). Le domaine angulaire du senseur est l'intérieur d'au
 * moins un contour.
 *
 * @param {Array<Array<{clock: number, elevation: number}>>} contours Contours
 *   fermés. Chaque contour comporte au moins trois couples.
 * @returns {object} Motif normalisé avec `contains`, `elevationMin`,
 *   `elevationMax`, `clockMin`, `clockMax` et `contours`.
 */
export function createSensorPattern(contours) {
  if (!Array.isArray(contours) || contours.length === 0) {
    throw new Error("A sensor pattern requires at least one contour.");
  }

  const normalized = contours.map(function (contour, index) {
    if (!Array.isArray(contour) || contour.length < 3) {
      throw new Error(
        `Contour ${index} requires at least three (clock, elevation) pairs.`,
      );
    }
    return contour.map(function (pair) {
      if (
        !defined(pair) ||
        !Number.isFinite(pair.clock) ||
        !Number.isFinite(pair.elevation)
      ) {
        throw new Error(
          `Contour ${index} contains a non-finite (clock, elevation) pair.`,
        );
      }
      const elevation = pair.elevation;
      if (
        elevation <= EPSILON ||
        elevation >= CesiumMath.PI_OVER_TWO - EPSILON
      ) {
        throw new Error(
          `Contour ${index} elevation must be in (0, π/2); got ${elevation}.`,
        );
      }
      return { clock: pair.clock, elevation: elevation };
    });
  });

  let clockMin = Infinity;
  let clockMax = -Infinity;
  let elevationMin = Infinity;
  let elevationMax = -Infinity;
  normalized.forEach(function (contour) {
    contour.forEach(function (pair) {
      clockMin = Math.min(clockMin, pair.clock);
      clockMax = Math.max(clockMax, pair.clock);
      elevationMin = Math.min(elevationMin, pair.elevation);
      elevationMax = Math.max(elevationMax, pair.elevation);
    });
  });

  return {
    contours: normalized,
    clockMin: clockMin,
    clockMax: clockMax,
    elevationMin: elevationMin,
    elevationMax: elevationMax,

    /**
     * Indique si un couple (clock, élévation) est à l'intérieur du motif.
     * Test par lancer de rayon dans le plan des paramètres, contour par
     * contour (les lobes disjoints sont l'union des intérieurs).
     *
     * @param {number} clock Angle de clock en radians.
     * @param {number} elevation Angle d'élévation en radians.
     * @returns {boolean}
     */
    contains: function (clock, elevation) {
      for (let c = 0; c < normalized.length; c++) {
        const contour = normalized[c];
        let inside = false;
        for (let i = 0, j = contour.length - 1; i < contour.length; j = i++) {
          const a = contour[i];
          const b = contour[j];
          if (
            a.elevation > elevation !== b.elevation > elevation &&
            clock <
              ((b.clock - a.clock) * (elevation - a.elevation)) /
                (b.elevation - a.elevation) +
                a.clock
          ) {
            inside = !inside;
          }
        }
        if (inside) {
          return true;
        }
      }
      return false;
    },
  };
}

/**
 * Construit le motif d'un senseur conique : bande de clocks couvrant
 * `[0, 2π]` et d'élévations couvrant `[élévation min, élévation max]`.
 *
 * @param {number} elevationMin Élévation minimale (bord du cône).
 * @param {number} [elevationMax] Élévation maximale (défaut : π/2 − ε).
 * @returns {object} Motif normalisé.
 */
export function createConicPattern(elevationMin, elevationMax) {
  const upper = defined(elevationMax)
    ? elevationMax
    : CesiumMath.PI_OVER_TWO - 1e-6;
  return createSensorPattern([
    [
      { clock: 0.0, elevation: elevationMin },
      { clock: TWO_PI, elevation: elevationMin },
      { clock: TWO_PI, elevation: upper },
      { clock: 0.0, elevation: upper },
    ],
  ]);
}

/**
 * Grille d'échantillonnage d'un motif pour un niveau de détail donné.
 *
 * La grille couvre la boîte englobante du motif dans le plan des paramètres,
 * ce qui adapte la résolution aux lobes étroits. `mask[i]` vaut 1 quand le
 * centre de la cellule est à l'intérieur du motif.
 *
 * @param {object} pattern Motif créé par {@link createSensorPattern}.
 * @param {object} grid Résolution `{ clocks, elevations }`.
 * @returns {object} Grille `{ clocks, elevations, mask, count }`.
 */
export function samplePattern(pattern, grid) {
  const clockSteps = grid.clocks;
  const elevationSteps = grid.elevations;
  if (
    !Number.isInteger(clockSteps) ||
    !Number.isInteger(elevationSteps) ||
    clockSteps < 2 ||
    elevationSteps < 2
  ) {
    throw new Error("samplePattern requires clock/elevation steps >= 2.");
  }

  const clocks = new Float64Array(clockSteps + 1);
  const elevations = new Float64Array(elevationSteps + 1);
  const clockSpan = pattern.clockMax - pattern.clockMin;
  const elevationSpan = pattern.elevationMax - pattern.elevationMin;
  for (let i = 0; i <= clockSteps; i++) {
    clocks[i] = pattern.clockMin + (clockSpan * i) / clockSteps;
  }
  for (let j = 0; j <= elevationSteps; j++) {
    elevations[j] = pattern.elevationMin + (elevationSpan * j) / elevationSteps;
  }

  const mask = new Uint8Array(clockSteps * elevationSteps);
  let count = 0;
  for (let j = 0; j < elevationSteps; j++) {
    const elevation = 0.5 * (elevations[j] + elevations[j + 1]);
    for (let i = 0; i < clockSteps; i++) {
      const clock = 0.5 * (clocks[i] + clocks[i + 1]);
      if (pattern.contains(clock, elevation)) {
        mask[j * clockSteps + i] = 1;
        count++;
      }
    }
  }

  return {
    clocks: clocks,
    elevations: elevations,
    mask: mask,
    count: count,
  };
}
