/**
 * Motifs angulaires `(clock, élévation)` pour les 5 familles de senseurs.
 *
 * Conventions :
 * - `clock` : angle azimutal dans le plan X-Y local, depuis +X vers +Y.
 * - `elevation` : angle depuis le plan X-Y vers l'axe principal +Z,
 *   strictement dans `(0, π/2)`.
 *
 * @module core/SensorPattern
 */

import { octDecode } from "../gpu/OctahedralMapping.js";

const TWO_PI = 2.0 * Math.PI;
const HALF_PI = 0.5 * Math.PI;
const EPSILON = 1e-9;

function pointInContour(clock, elevation, contour) {
  let inside = false;
  for (let i = 0, j = contour.length - 1; i < contour.length; j = i++) {
    const xi = contour[i].clock;
    const yi = contour[i].elevation;
    const xj = contour[j].clock;
    const yj = contour[j].elevation;

    // Inclusion directe sur un segment horizontal ou un sommet
    if (
      Math.abs(yi - elevation) <= 1e-9 &&
      Math.abs(yj - elevation) <= 1e-9 &&
      clock >= Math.min(xi, xj) - 1e-9 &&
      clock <= Math.max(xi, xj) + 1e-9
    ) {
      return true;
    }

    const crosses =
      yi > elevation !== yj > elevation &&
      clock < ((xj - xi) * (elevation - yi)) / (yj - yi) + xi;
    if (crosses) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * Crée un motif angulaire composé d'un ou plusieurs contours fermés disjoints.
 *
 * @param {Array<Array<{clock: number, elevation: number}>>} contours
 * @returns {object} Motif validé avec bornes, `contains()` et `rasterizeMask()`.
 */
export function createSensorPattern(contours) {
  if (!Array.isArray(contours) || contours.length === 0) {
    throw new Error("createSensorPattern requires at least one contour.");
  }

  let clockMin = Infinity;
  let clockMax = -Infinity;
  let elevationMin = Infinity;
  let elevationMax = -Infinity;

  const normalizedContours = contours.map((contour, contourIdx) => {
    if (!Array.isArray(contour) || contour.length < 3) {
      throw new Error(
        `Contour ${contourIdx} must contain at least 3 {clock, elevation} points.`,
      );
    }
    return contour.map((pt, ptIdx) => {
      if (!pt || !Number.isFinite(pt.clock) || !Number.isFinite(pt.elevation)) {
        throw new Error(
          `Contour ${contourIdx} point ${ptIdx} requires finite clock and elevation.`,
        );
      }
      if (!(pt.elevation > 0.0) || !(pt.elevation < HALF_PI)) {
        throw new Error(
          `Contour ${contourIdx} point ${ptIdx} elevation must be in (0, π/2).`,
        );
      }
      clockMin = Math.min(clockMin, pt.clock);
      clockMax = Math.max(clockMax, pt.clock);
      elevationMin = Math.min(elevationMin, pt.elevation);
      elevationMax = Math.max(elevationMax, pt.elevation);
      return Object.freeze({ clock: pt.clock, elevation: pt.elevation });
    });
  });

  const wrapsClock = clockMax - clockMin >= TWO_PI - 1e-5;

  function testClock(clock, elevation) {
    for (let i = 0; i < normalizedContours.length; i++) {
      if (pointInContour(clock, elevation, normalizedContours[i])) {
        return true;
      }
    }
    return false;
  }

  /**
   * Teste l'appartenance d'une direction `(clock, elevation)` au motif.
   *
   * @param {number} clock Angle azimutal en radians.
   * @param {number} elevation Élévation en radians dans `(0, π/2)`.
   * @returns {boolean}
   */
  function contains(clock, elevation) {
    if (!Number.isFinite(clock) || !Number.isFinite(elevation)) {
      return false;
    }
    const tol = 1e-6;
    if (elevation < elevationMin - tol || elevation > elevationMax + tol) {
      return false;
    }
    const clampedElev = Math.max(
      elevationMin + EPSILON,
      Math.min(elevationMax - EPSILON, elevation),
    );

    if (testClock(clock, clampedElev)) {
      return true;
    }
    // Tester les équivalents modulo 2π autour du domaine du motif
    const wrapped = ((clock % TWO_PI) + TWO_PI) % TWO_PI;
    if (testClock(wrapped, clampedElev)) {
      return true;
    }
    if (clockMin < 0.0 && testClock(wrapped - TWO_PI, clampedElev)) {
      return true;
    }
    if (clockMax > TWO_PI && testClock(wrapped + TWO_PI, clampedElev)) {
      return true;
    }
    return false;
  }

  /**
   * Rastérise le masque binaire (`0 | 1`) du motif sur une grille d'atlas.
   *
   * @param {number} width Largeur de la page en texels.
   * @param {number} height Hauteur de la page en texels.
   * @param {"angular"|"octahedral"} [projection="angular"]
   * @returns {Uint8Array}
   */
  function rasterizeMask(width, height, projection = "angular") {
    const mask = new Uint8Array(width * height);
    const clockSpan = Math.max(clockMax - clockMin, EPSILON);
    const elevSpan = Math.max(elevationMax - elevationMin, EPSILON);
    const dir = new Float32Array(3);

    for (let y = 0; y < height; y++) {
      const v = (y + 0.5) / height;
      for (let x = 0; x < width; x++) {
        const u = (x + 0.5) / width;
        let inside = false;
        if (projection === "octahedral") {
          octDecode(u, v, dir);
          if (dir[2] > EPSILON) {
            let clk = Math.atan2(dir[1], dir[0]);
            if (clk < 0.0) {
              clk += TWO_PI;
            }
            const elev = Math.asin(Math.min(1.0, dir[2]));
            inside = contains(clk, elev);
          }
        } else {
          const clk = clockMin + u * clockSpan;
          const elev = elevationMin + v * elevSpan;
          inside = contains(clk, elev);
        }
        mask[y * width + x] = inside ? 1 : 0;
      }
    }
    return mask;
  }

  return Object.freeze({
    contours: Object.freeze(normalizedContours),
    clockMin,
    clockMax,
    clockSpan: clockMax - clockMin,
    elevationMin,
    elevationMax,
    elevationSpan: elevationMax - elevationMin,
    wrapsClock,
    contains,
    rasterizeMask,
  });
}

/**
 * Raccourci pour créer un motif conique couvrant `[0, 2π]` entre deux
 * élévations.
 *
 * @param {number} elevationMin Élévation du bord externe `(0, π/2)`.
 * @param {number} [elevationMax=π/2 - 1e-6] Élévation du bord interne.
 * @returns {object}
 */
export function createConicPattern(
  elevationMin,
  elevationMax = HALF_PI - 1e-6,
) {
  if (!(elevationMin > 0.0) || !(elevationMin < elevationMax)) {
    throw new Error(
      "createConicPattern requires 0 < elevationMin < elevationMax.",
    );
  }
  return createSensorPattern([
    [
      { clock: 0.0, elevation: elevationMin },
      { clock: TWO_PI, elevation: elevationMin },
      { clock: TWO_PI, elevation: elevationMax },
      { clock: 0.0, elevation: elevationMax },
    ],
  ]);
}
