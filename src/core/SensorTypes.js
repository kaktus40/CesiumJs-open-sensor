import { getCesium } from "../cesium.js";

import { DetailedSensor } from "./DetailedSensor.js";
import { createSensorPattern } from "./SensorPattern.js";

const Cesium = getCesium();
const { Math: CesiumMath = Cesium.Math, defined = Cesium.defined } = Cesium;

const HALF_PI = CesiumMath.PI_OVER_TWO;
const TWO_PI = 2.0 * Math.PI;
const TOP_ELEVATION = HALF_PI - 1e-6;
const EPSILON = 1e-9;
const POLAR_ELEVATION = 1e-6;
const LOBE_GAP = 1e-3;
const DEFAULT_HORIZONTAL_HALF_ANGLE = Math.PI / 3.0;
const DEFAULT_VERTICAL_HALF_ANGLE = (32.5 * Math.PI) / 180.0;
const DEFAULT_OMNI_VERTICAL_HALF_ANGLE = Math.PI / 6.0;
const DEFAULT_ANTENNA_TILT = HALF_PI - (5.0 * Math.PI) / 180.0;
const DEFAULT_SIDE_LOBE_COUNT = 1;
const DEFAULT_SIDE_LOBE_RATIO = 0.35;
const DEFAULT_FRONT_TO_BACK_RATIO = 0.25;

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

function orientationMatrix(azimuth, tilt) {
  const cosA = Math.cos(azimuth);
  const sinA = Math.sin(azimuth);
  const cosT = Math.cos(tilt);
  const sinT = Math.sin(tilt);
  const e1x = -sinA;
  const e1y = cosA;
  const e2x = -sinT * cosA;
  const e2y = -sinT * sinA;
  const e2z = cosT;
  const e3x = cosT * cosA;
  const e3y = cosT * sinA;
  const e3z = sinT;
  return new Cesium.Matrix4(
    e1x,
    e2x,
    e3x,
    0.0,
    e1y,
    e2y,
    e3y,
    0.0,
    0.0,
    e2z,
    e3z,
    0.0,
    0.0,
    0.0,
    0.0,
    1.0,
  );
}

function orientationOptions(options, azimuth, tilt) {
  return Object.assign({}, options, {
    modelMatrix: defined(options.modelMatrix)
      ? options.modelMatrix
      : orientationMatrix(azimuth, tilt),
  });
}

function validateOrientation(azimuth, tilt) {
  if (!Number.isFinite(azimuth)) {
    throw new Error("azimuth must be a finite number.");
  }
  if (!(tilt > 0.0) || !(tilt < HALF_PI)) {
    throw new Error("tilt must be in (0, π/2).");
  }
}

function upperLobeElevation(verticalHalfAngle) {
  const lower = HALF_PI - verticalHalfAngle;
  if (!(lower > POLAR_ELEVATION) || !(lower < TOP_ELEVATION - EPSILON)) {
    throw new Error("verticalHalfAngle is outside the usable elevation range.");
  }
  return lower;
}

function lobeContour(center, halfWidth, verticalHalfAngle) {
  const lower = upperLobeElevation(verticalHalfAngle);
  return [
    { clock: center - halfWidth, elevation: lower },
    { clock: center + halfWidth, elevation: lower },
    { clock: center + halfWidth, elevation: TOP_ELEVATION },
    { clock: center - halfWidth, elevation: TOP_ELEVATION },
  ];
}

function wrapContours(contours) {
  const wrapped = [];
  contours.forEach(function (contour) {
    wrapped.push(contour);
    let minClock = Infinity;
    let maxClock = -Infinity;
    contour.forEach(function (pair) {
      minClock = Math.min(minClock, pair.clock);
      maxClock = Math.max(maxClock, pair.clock);
    });
    if (minClock < 0.0) {
      wrapped.push(
        contour.map(function (pair) {
          return {
            clock: pair.clock + TWO_PI,
            elevation: pair.elevation,
          };
        }),
      );
    }
    if (maxClock > TWO_PI) {
      wrapped.push(
        contour.map(function (pair) {
          return {
            clock: pair.clock - TWO_PI,
            elevation: pair.elevation,
          };
        }),
      );
    }
  });
  return wrapped;
}

function antennaContours(
  horizontalHalfAngle,
  verticalHalfAngle,
  sideLobeCount,
  sideLobeRatio,
  frontToBackRatio,
) {
  const contours = [lobeContour(0.0, horizontalHalfAngle, verticalHalfAngle)];
  const sideWidth = horizontalHalfAngle * sideLobeRatio;
  const sideVertical = verticalHalfAngle * sideLobeRatio;
  for (let i = 1; i <= sideLobeCount; i++) {
    const center = horizontalHalfAngle + i * LOBE_GAP + (2 * i - 1) * sideWidth;
    contours.push(lobeContour(center, sideWidth, sideVertical));
    contours.push(lobeContour(-center, sideWidth, sideVertical));
  }
  contours.push(
    lobeContour(
      Math.PI,
      horizontalHalfAngle * frontToBackRatio,
      verticalHalfAngle * frontToBackRatio,
    ),
  );
  return wrapContours(contours);
}

/**
 * Senseur d'antenne secteur : union d'un lobe principal, de paires de lobes
 * secondaires et d'un lobe arrière, exprimée en contours `(clock, élévation)`.
 *
 * Le type reste interne : la surface publique est `DetailedSensor.antenna()`.
 * Les rapports de lobes sont des facteurs de dimension angulaire, sans gain ni
 * niveau dB. `modelMatrix` est prioritaire sur `azimuth` et `tilt`, qui ne
 * servent qu'en l'absence de matrice fournie par l'entité.
 *
 * @alias AntennaDetailedSensor
 * @constructor
 * @extends DetailedSensor
 */
export function AntennaDetailedSensor(options = {}) {
  const horizontalHalfAngle = defined(options.horizontalHalfAngle)
    ? options.horizontalHalfAngle
    : DEFAULT_HORIZONTAL_HALF_ANGLE;
  const verticalHalfAngle = defined(options.verticalHalfAngle)
    ? options.verticalHalfAngle
    : DEFAULT_VERTICAL_HALF_ANGLE;
  const sideLobeCount = defined(options.sideLobeCount)
    ? options.sideLobeCount
    : DEFAULT_SIDE_LOBE_COUNT;
  const sideLobeRatio = defined(options.sideLobeRatio)
    ? options.sideLobeRatio
    : DEFAULT_SIDE_LOBE_RATIO;
  const frontToBackRatio = defined(options.frontToBackRatio)
    ? options.frontToBackRatio
    : DEFAULT_FRONT_TO_BACK_RATIO;
  const azimuth = defined(options.azimuth) ? options.azimuth : 0.0;
  const tilt = defined(options.tilt) ? options.tilt : DEFAULT_ANTENNA_TILT;

  if (!(horizontalHalfAngle > 0.0) || !(horizontalHalfAngle < HALF_PI)) {
    throw new Error("horizontalHalfAngle must be in (0, π/2).");
  }
  if (!(verticalHalfAngle > 0.0) || !(verticalHalfAngle < HALF_PI)) {
    throw new Error("verticalHalfAngle must be in (0, π/2).");
  }
  if (!Number.isInteger(sideLobeCount) || sideLobeCount < 0) {
    throw new Error("sideLobeCount must be an integer >= 0.");
  }
  if (!(sideLobeRatio > 0.0) || !(sideLobeRatio < 1.0)) {
    throw new Error("sideLobeRatio must be in (0, 1).");
  }
  if (!(frontToBackRatio > 0.0) || !(frontToBackRatio < 1.0)) {
    throw new Error("frontToBackRatio must be in (0, 1).");
  }
  validateOrientation(azimuth, tilt);

  const bounds = zBounds(options);
  const pattern = createSensorPattern(
    antennaContours(
      horizontalHalfAngle,
      verticalHalfAngle,
      sideLobeCount,
      sideLobeRatio,
      frontToBackRatio,
    ),
  );
  DetailedSensor.call(
    this,
    Object.assign(orientationOptions(options, azimuth, tilt), {
      pattern: pattern,
      zMin: bounds.zMin,
      zMax: bounds.zMax,
    }),
  );
  this.horizontalHalfAngle = horizontalHalfAngle;
  this.verticalHalfAngle = verticalHalfAngle;
  this.sideLobeCount = sideLobeCount;
  this.sideLobeRatio = sideLobeRatio;
  this.frontToBackRatio = frontToBackRatio;
  this.azimuth = azimuth;
  this.tilt = tilt;
  this.maximumRadius = options.maximumRadius;
}
inherit(AntennaDetailedSensor, DetailedSensor);

function horizontalBandContour(verticalHalfAngle) {
  if (
    !(verticalHalfAngle > POLAR_ELEVATION) ||
    !(verticalHalfAngle < HALF_PI)
  ) {
    throw new Error("verticalHalfAngle must be in (0, π/2).");
  }
  return [
    { clock: 0.0, elevation: POLAR_ELEVATION },
    { clock: TWO_PI, elevation: POLAR_ELEVATION },
    { clock: TWO_PI, elevation: verticalHalfAngle },
    { clock: 0.0, elevation: verticalHalfAngle },
  ];
}

/**
 * Senseur omnidirectionnel : bande de clocks couvrant tout l'azimut et
 * d'élévations bornées autour du plan X-Y.
 *
 * Le type reste interne : la surface publique est `DetailedSensor.omni()`.
 * `modelMatrix` est prioritaire sur `azimuth` et `tilt` ; le discriminant
 * `omni` doit être explicite dans le CZML et dans `DetailedSensorGraphics`.
 *
 * @alias OmniDetailedSensor
 * @constructor
 * @extends DetailedSensor
 */
export function OmniDetailedSensor(options = {}) {
  const verticalHalfAngle = defined(options.verticalHalfAngle)
    ? options.verticalHalfAngle
    : DEFAULT_OMNI_VERTICAL_HALF_ANGLE;
  const azimuth = defined(options.azimuth) ? options.azimuth : 0.0;
  const tilt = defined(options.tilt) ? options.tilt : DEFAULT_ANTENNA_TILT;
  validateOrientation(azimuth, tilt);

  const bounds = zBounds(options);
  const pattern = createSensorPattern([
    horizontalBandContour(verticalHalfAngle),
  ]);
  DetailedSensor.call(
    this,
    Object.assign(orientationOptions(options, azimuth, tilt), {
      pattern: pattern,
      zMin: bounds.zMin,
      zMax: bounds.zMax,
    }),
  );
  this.verticalHalfAngle = verticalHalfAngle;
  this.azimuth = azimuth;
  this.tilt = tilt;
  this.maximumRadius = options.maximumRadius;
}
inherit(OmniDetailedSensor, DetailedSensor);
