import { getCesium } from "../cesium.js";

import { DetailedSensor } from "./DetailedSensor.js";
import { createSensorPattern } from "./SensorPattern.js";

const Cesium = getCesium();
const { Math: CesiumMath = Cesium.Math, defined = Cesium.defined } = Cesium;

const HALF_PI = CesiumMath.PI_OVER_TWO;
const TOP_ELEVATION = HALF_PI - 1e-6;
const EPSILON = 1e-9;

function inherit(Child, Parent) {
  Child.prototype = Object.create(Parent.prototype);
  Child.prototype.constructor = Child;
}

function zBounds(options) {
  if (!defined(options.zMax) && !defined(options.maximumRadius)) {
    throw new Error("A specialized sensor requires zMax or maximumRadius.");
  }
  if (!defined(options.zMax)) {
    // passerelle de migration depuis l'ancien modèle à portée radiale
    return { zMin: options.zMin, zMax: options.maximumRadius };
  }
  return { zMin: options.zMin, zMax: options.zMax };
}

/**
 * Senseur conique : cas particulier du senseur détaillé dont le motif est une
 * bande circulaire autour de l'axe Z.
 *
 * Les demi-angles sont exprimés depuis l'axe +Z, comme dans le legacy. La
 * conversion vers l'élévation du modèle détaillé est `élévation = π/2 − cone`
 * (spec § 2.1). Le motif couvre tous les clocks entre `0` et `2π` ; le bord
 * externe du cône fixe l'élévation minimale, donc le rayon de la BDV.
 *
 * @alias ConicDetailedSensor
 * @constructor
 * @extends DetailedSensor
 *
 * @param {object} options Options du senseur détaillé.
 * @param {number} options.outerHalfAngle Demi-angle externe depuis +Z.
 * @param {number} [options.innerHalfAngle] Demi-angle interne depuis +Z.
 * @param {number} [options.zMin=0] Borne inférieure sur Z.
 * @param {number} [options.zMax] Borne supérieure sur Z.
 * @param {number} [options.maximumRadius] Passerelle legacy vers `zMax`.
 */
export function ConicDetailedSensor(options = {}) {
  if (!defined(options.outerHalfAngle)) {
    throw new Error("ConicDetailedSensor requires outerHalfAngle.");
  }
  if (!(options.outerHalfAngle > 0.0) || !(options.outerHalfAngle < HALF_PI)) {
    throw new Error("outerHalfAngle must be in (0, π/2).");
  }
  const inner = defined(options.innerHalfAngle) ? options.innerHalfAngle : 0.0;
  if (inner < 0.0 || inner >= options.outerHalfAngle) {
    throw new Error("innerHalfAngle must be in [0, outerHalfAngle).");
  }
  const bounds = zBounds(options);
  const lower = HALF_PI - options.outerHalfAngle;
  const upper = defined(options.innerHalfAngle)
    ? Math.min(HALF_PI - inner, TOP_ELEVATION)
    : TOP_ELEVATION;
  const pattern = createSensorPattern([
    [
      { clock: 0.0, elevation: lower },
      { clock: 2.0 * Math.PI, elevation: lower },
      { clock: 2.0 * Math.PI, elevation: upper },
      { clock: 0.0, elevation: upper },
    ],
  ]);
  DetailedSensor.call(
    this,
    Object.assign({}, options, {
      pattern: pattern,
      zMin: bounds.zMin,
      zMax: bounds.zMax,
    }),
  );
  this.outerHalfAngle = options.outerHalfAngle;
  this.innerHalfAngle = inner;
  this.maximumRadius = options.maximumRadius;
}
inherit(ConicDetailedSensor, DetailedSensor);

/**
 * Senseur rectangulaire : cas particulier du senseur détaillé dont le motif
 * est la projection angulaire d'une pyramide à base rectangulaire.
 *
 * Le motif est une bande de clocks couvrant `[0, 2π]` dont l'élévation
 * minimale, pour chaque clock, est celle du bord du rectangle dans le plan
 * `z = 1` ; l'élévation maximale est celle de l'axe `+Z`. Cette écriture évite
 * la couture de `2π` qu'aurait produit l'échantillonnage direct du périmètre
 * dans le plan `(clock, élévation)`. Les quatre azimuths des coins sont
 * échantillonnés explicitement pour conserver l'élévation minimale exacte.
 *
 * @alias RectangularDetailedSensor
 * @constructor
 * @extends DetailedSensor
 *
 * @param {object} options Options du senseur détaillé.
 * @param {number} options.xHalfAngle Demi-angle selon l'axe local X.
 * @param {number} options.yHalfAngle Demi-angle selon l'axe local Y.
 * @param {number} [options.samplesPerSide=16] Résolution angulaire par côté
 *   (au moins `4 × samplesPerSide` échantillons de clock, plus les coins).
 */
export function RectangularDetailedSensor(options = {}) {
  if (
    !(options.xHalfAngle > 0.0) ||
    !(options.xHalfAngle < HALF_PI) ||
    !(options.yHalfAngle > 0.0) ||
    !(options.yHalfAngle < HALF_PI)
  ) {
    throw new Error("xHalfAngle and yHalfAngle must be in (0, π/2).");
  }
  const bounds = zBounds(options);
  const samplesPerSide = defined(options.samplesPerSide)
    ? options.samplesPerSide
    : 16;
  if (!Number.isInteger(samplesPerSide) || samplesPerSide < 2) {
    throw new Error("samplesPerSide must be an integer >= 2.");
  }
  const contour = rectangularContour(
    options.xHalfAngle,
    options.yHalfAngle,
    samplesPerSide,
  );
  DetailedSensor.call(
    this,
    Object.assign({}, options, {
      pattern: createSensorPattern([contour]),
      zMin: bounds.zMin,
      zMax: bounds.zMax,
    }),
  );
  this.xHalfAngle = options.xHalfAngle;
  this.yHalfAngle = options.yHalfAngle;
  this.samplesPerSide = samplesPerSide;
}
inherit(RectangularDetailedSensor, DetailedSensor);

function rectangularContour(xHalfAngle, yHalfAngle, samplesPerSide) {
  const tanX = Math.tan(xHalfAngle);
  const tanY = Math.tan(yHalfAngle);
  const count = 4 * samplesPerSide;
  const clocks = [];
  for (let i = 0; i <= count; i++) {
    clocks.push((2.0 * Math.PI * i) / count);
  }
  // Les coins portent l'élévation minimale : ils doivent être échantillonnés
  // explicitement, sinon la BDV serait très légèrement sous-estimée.
  const corner = Math.atan2(tanY, tanX);
  clocks.push(
    corner,
    Math.PI - corner,
    Math.PI + corner,
    2.0 * Math.PI - corner,
  );
  clocks.sort(function (a, b) {
    return a - b;
  });

  const lower = [];
  const upper = [];
  let previous = -Infinity;
  for (let i = 0; i < clocks.length; i++) {
    const clock = clocks[i];
    if (clock - previous <= EPSILON) {
      continue;
    }
    previous = clock;
    const c = Math.cos(clock);
    const s = Math.sin(clock);
    const radialX = Math.abs(c) > EPSILON ? tanX / Math.abs(c) : Infinity;
    const radialY = Math.abs(s) > EPSILON ? tanY / Math.abs(s) : Infinity;
    lower.push({
      clock: clock,
      elevation: Math.atan2(1.0, Math.min(radialX, radialY)),
    });
    upper.push({ clock: clock, elevation: TOP_ELEVATION });
  }
  return lower.concat(upper.reverse());
}
