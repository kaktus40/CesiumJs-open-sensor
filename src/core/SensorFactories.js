/**
 * Fabriques de senseurs géométriques et d'antennes RF pour `DetailedSensor`.
 *
 * @module core/SensorFactories
 */

import { getCesium } from "../cesium.js";
import { validateClockRange } from "./ExtendedSensorFactories.js";
import { createConicPattern, createSensorPattern } from "./SensorPattern.js";

export {
  createDomeSensor,
  createEllipticalSensor,
  createFanBeamSensor,
  createLidarSensor,
  createScanningPair,
  createTorusSensor,
} from "./ExtendedSensorFactories.js";

const HALF_PI = 0.5 * Math.PI;
const TWO_PI = 2.0 * Math.PI;
const DEG_TO_RAD = Math.PI / 180.0;
const TOP_ELEVATION = HALF_PI - 1e-6;
const POLAR_ELEVATION = 1e-6;
const EPSILON = 1e-9;
const LOBE_GAP = 1e-3;
const OCTAHEDRAL_AUTO_HALF_ANGLE = 80.0 * DEG_TO_RAD;

const DEFAULT_HORIZONTAL_HALF_ANGLE = Math.PI / 3.0;
const DEFAULT_VERTICAL_HALF_ANGLE = 32.5 * DEG_TO_RAD;
const DEFAULT_OMNI_VERTICAL_HALF_ANGLE = Math.PI / 6.0;
const DEFAULT_ANTENNA_TILT = HALF_PI - 5.0 * DEG_TO_RAD;
const DEFAULT_PARABOLIC_HALF_ANGLE = 2.0 * DEG_TO_RAD;
const DEFAULT_YAGI_HALF_ANGLE = 22.5 * DEG_TO_RAD;
const DEFAULT_BIDIRECTIONAL_H_HALF_ANGLE = 35.0 * DEG_TO_RAD;
const DEFAULT_BIDIRECTIONAL_V_HALF_ANGLE = 25.0 * DEG_TO_RAD;
const DEFAULT_CARDIOID_H_HALF_ANGLE = 120.0 * DEG_TO_RAD;
const DEFAULT_CARDIOID_V_HALF_ANGLE = 25.0 * DEG_TO_RAD;
const DEFAULT_BF_MAX_H_SCAN = 60.0 * DEG_TO_RAD;
const DEFAULT_BF_MAX_V_SCAN_UP = 10.0 * DEG_TO_RAD;
const DEFAULT_BF_MAX_V_SCAN_DOWN = 20.0 * DEG_TO_RAD;
const DEFAULT_BF_BEAM_H_HALF = 6.0 * DEG_TO_RAD;
const DEFAULT_BF_BEAM_V_HALF = 4.0 * DEG_TO_RAD;

export const SENSOR_TYPE = Object.freeze({
  ARBITRARY: "arbitrary",
  CONIC: "conic",
  RECTANGULAR: "rectangular",
  ELLIPTICAL: "elliptical",
  FAN_BEAM: "fan_beam",
  TORUS: "torus",
  LIDAR: "lidar",
  DOME: "dome",
  ANTENNA: "antenna",
  OMNI: "omni",
  BEAMFORMING: "beamforming",
  PARABOLIC: "parabolic",
  BIDIRECTIONAL: "bidirectional",
  YAGI: "yagi",
  CARDIOID: "cardioid",
  RADIATION_PATTERN: "radiation_pattern",
});

export const ATLAS_PROJECTION = Object.freeze({
  ANGULAR: "angular",
  OCTAHEDRAL: "octahedral",
});

export function resolveZBounds(options) {
  const hasZMax = options.zMax !== undefined && options.zMax !== null;
  const hasMaxRadius =
    options.maximumRadius !== undefined && options.maximumRadius !== null;
  if (!hasZMax && !hasMaxRadius) {
    throw new Error("A sensor requires `zMax` or `maximumRadius`.");
  }
  return {
    zMin:
      options.zMin !== undefined && options.zMin !== null ? options.zMin : 0.0,
    zMax: hasZMax ? options.zMax : options.maximumRadius,
  };
}

function orientationMatrix(azimuth, tilt) {
  const { Matrix4 } = getCesium();
  const cosA = Math.cos(azimuth);
  const sinA = Math.sin(azimuth);
  const cosT = Math.cos(tilt);
  const sinT = Math.sin(tilt);
  return new Matrix4(
    -sinA,
    -sinT * cosA,
    cosT * cosA,
    0.0,
    cosA,
    -sinT * sinA,
    cosT * sinA,
    0.0,
    0.0,
    cosT,
    sinT,
    0.0,
    0.0,
    0.0,
    0.0,
    1.0,
  );
}

function validateAzimuthTilt(azimuth, tilt) {
  if (!Number.isFinite(azimuth)) {
    throw new Error("azimuth must be a finite number.");
  }
  if (!Number.isFinite(tilt) || tilt < -HALF_PI || tilt > HALF_PI) {
    throw new Error("tilt must be in [-π/2, π/2].");
  }
}

function lookAtMatrix(origin, target) {
  const { Cartesian3, Matrix4 } = getCesium();
  const dir = Cartesian3.subtract(target, origin, new Cartesian3());
  const dist = Cartesian3.magnitude(dir);
  if (!(dist > EPSILON)) {
    throw new Error("parabolic target must be distinct from origin.");
  }
  Cartesian3.divideByScalar(dir, dist, dir);
  const originLen = Cartesian3.magnitude(origin);
  let refUp =
    originLen > 1.0
      ? Cartesian3.divideByScalar(origin, originLen, new Cartesian3())
      : new Cartesian3(0.0, 0.0, 1.0);
  if (Math.abs(Cartesian3.dot(dir, refUp)) > 0.995) {
    refUp =
      Math.abs(dir.z) < 0.9
        ? new Cartesian3(0.0, 0.0, 1.0)
        : new Cartesian3(1.0, 0.0, 0.0);
  }
  const right = Cartesian3.normalize(
    Cartesian3.cross(dir, refUp, new Cartesian3()),
    new Cartesian3(),
  );
  const up = Cartesian3.cross(right, dir, new Cartesian3());
  return {
    distance: dist,
    matrix: new Matrix4(
      right.x,
      up.x,
      dir.x,
      origin.x,
      right.y,
      up.y,
      dir.y,
      origin.y,
      right.z,
      up.z,
      dir.z,
      origin.z,
      0.0,
      0.0,
      0.0,
      1.0,
    ),
  };
}

function rectangularContour(xHalfAngle, yHalfAngle, samplesPerSide) {
  const tanX = Math.tan(xHalfAngle);
  const tanY = Math.tan(yHalfAngle);
  const count = 4 * samplesPerSide;
  const clocks = [];
  for (let i = 0; i <= count; i++) {
    clocks.push((TWO_PI * i) / count);
  }
  const corner = Math.atan2(tanY, tanX);
  clocks.push(corner, Math.PI - corner, Math.PI + corner, TWO_PI - corner);
  clocks.sort((a, b) => a - b);

  const lower = [];
  const upper = [];
  let prev = -Infinity;
  for (let i = 0; i < clocks.length; i++) {
    const clk = clocks[i];
    if (clk - prev <= EPSILON) {
      continue;
    }
    prev = clk;
    const c = Math.cos(clk);
    const s = Math.sin(clk);
    const rx = Math.abs(c) > EPSILON ? tanX / Math.abs(c) : Infinity;
    const ry = Math.abs(s) > EPSILON ? tanY / Math.abs(s) : Infinity;
    lower.push({ clock: clk, elevation: Math.atan2(1.0, Math.min(rx, ry)) });
    upper.push({ clock: clk, elevation: TOP_ELEVATION });
  }
  return lower.concat(upper.reverse());
}

function lobeContour(center, halfWidth, verticalHalfAngle) {
  const lower = HALF_PI - verticalHalfAngle;
  if (!(lower > POLAR_ELEVATION) || !(lower < TOP_ELEVATION - EPSILON)) {
    throw new Error("verticalHalfAngle is outside the usable elevation range.");
  }
  return [
    { clock: center - halfWidth, elevation: lower },
    { clock: center + halfWidth, elevation: lower },
    { clock: center + halfWidth, elevation: TOP_ELEVATION },
    { clock: center - halfWidth, elevation: TOP_ELEVATION },
  ];
}

function wrapContours(contours) {
  const wrapped = [];
  for (let i = 0; i < contours.length; i++) {
    const contour = contours[i];
    wrapped.push(contour);
    let minC = Infinity;
    let maxC = -Infinity;
    for (let j = 0; j < contour.length; j++) {
      minC = Math.min(minC, contour[j].clock);
      maxC = Math.max(maxC, contour[j].clock);
    }
    if (minC < 0.0) {
      wrapped.push(
        contour.map((p) => ({
          clock: p.clock + TWO_PI,
          elevation: p.elevation,
        })),
      );
    }
    if (maxC > TWO_PI) {
      wrapped.push(
        contour.map((p) => ({
          clock: p.clock - TWO_PI,
          elevation: p.elevation,
        })),
      );
    }
  }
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
  const sideW = horizontalHalfAngle * sideLobeRatio;
  const sideV = verticalHalfAngle * sideLobeRatio;
  for (let i = 1; i <= sideLobeCount; i++) {
    const center = horizontalHalfAngle + i * LOBE_GAP + (2 * i - 1) * sideW;
    contours.push(lobeContour(center, sideW, sideV));
    contours.push(lobeContour(-center, sideW, sideV));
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

function createDirectionalLobeAntenna(SensorClass, type, defaults, options) {
  const horizontalHalfAngle =
    options.horizontalHalfAngle !== undefined
      ? options.horizontalHalfAngle
      : defaults.horizontalHalfAngle;
  const verticalHalfAngle =
    options.verticalHalfAngle !== undefined
      ? options.verticalHalfAngle
      : defaults.verticalHalfAngle;
  const sideLobeCount =
    options.sideLobeCount !== undefined
      ? options.sideLobeCount
      : defaults.sideLobeCount;
  const sideLobeRatio =
    options.sideLobeRatio !== undefined
      ? options.sideLobeRatio
      : defaults.sideLobeRatio;
  const frontToBackRatio =
    options.frontToBackRatio !== undefined
      ? options.frontToBackRatio
      : defaults.frontToBackRatio;
  const azimuth = options.azimuth !== undefined ? options.azimuth : 0.0;
  const tilt = options.tilt !== undefined ? options.tilt : DEFAULT_ANTENNA_TILT;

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
  validateAzimuthTilt(azimuth, tilt);

  const pattern = createSensorPattern(
    antennaContours(
      horizontalHalfAngle,
      verticalHalfAngle,
      sideLobeCount,
      sideLobeRatio,
      frontToBackRatio,
    ),
  );
  const sensor = new SensorClass({
    ...options,
    modelMatrix: options.modelMatrix || orientationMatrix(azimuth, tilt),
    pattern,
    _type: type,
    projection: options.projection || ATLAS_PROJECTION.ANGULAR,
  });
  sensor.horizontalHalfAngle = horizontalHalfAngle;
  sensor.verticalHalfAngle = verticalHalfAngle;
  sensor.sideLobeCount = sideLobeCount;
  sensor.sideLobeRatio = sideLobeRatio;
  sensor.frontToBackRatio = frontToBackRatio;
  sensor.azimuth = azimuth;
  sensor.tilt = tilt;
  return sensor;
}

export function createConicSensor(SensorClass, options = {}) {
  if (!(options.outerHalfAngle > 0.0) || !(options.outerHalfAngle < HALF_PI)) {
    throw new Error("outerHalfAngle must be in (0, π/2).");
  }
  const inner =
    options.innerHalfAngle !== undefined ? options.innerHalfAngle : 0.0;
  if (inner < 0.0 || inner >= options.outerHalfAngle) {
    throw new Error("innerHalfAngle must be in [0, outerHalfAngle).");
  }
  const minClock =
    options.minimumClockAngle !== undefined ? options.minimumClockAngle : 0.0;
  const maxClock =
    options.maximumClockAngle !== undefined
      ? options.maximumClockAngle
      : TWO_PI;
  validateClockRange(minClock, maxClock);
  const lower = HALF_PI - options.outerHalfAngle;
  const upper =
    options.innerHalfAngle !== undefined
      ? Math.min(HALF_PI - inner, TOP_ELEVATION)
      : TOP_ELEVATION;
  const isFullCircle = maxClock - minClock >= TWO_PI - 1e-6;
  const pattern = isFullCircle
    ? createConicPattern(lower, upper)
    : createSensorPattern(
        wrapContours([
          [
            { clock: minClock, elevation: lower },
            { clock: maxClock, elevation: lower },
            { clock: maxClock, elevation: upper },
            { clock: minClock, elevation: upper },
          ],
        ]),
      );
  const sensor = new SensorClass({
    ...options,
    pattern,
    _type: SENSOR_TYPE.CONIC,
    _projection: ATLAS_PROJECTION.ANGULAR,
  });
  sensor.outerHalfAngle = options.outerHalfAngle;
  sensor.innerHalfAngle = inner;
  sensor.minimumClockAngle = minClock;
  sensor.maximumClockAngle = maxClock;
  return sensor;
}

export function createRectangularSensor(SensorClass, options = {}) {
  if (
    !(options.xHalfAngle > 0.0) ||
    !(options.xHalfAngle < HALF_PI) ||
    !(options.yHalfAngle > 0.0) ||
    !(options.yHalfAngle < HALF_PI)
  ) {
    throw new Error("xHalfAngle and yHalfAngle must be in (0, π/2).");
  }
  const samplesPerSide =
    options.samplesPerSide !== undefined ? options.samplesPerSide : 16;
  if (!Number.isInteger(samplesPerSide) || samplesPerSide < 2) {
    throw new Error("samplesPerSide must be an integer >= 2.");
  }
  const contour = rectangularContour(
    options.xHalfAngle,
    options.yHalfAngle,
    samplesPerSide,
  );
  const sensor = new SensorClass({
    ...options,
    pattern: createSensorPattern([contour]),
    _type: SENSOR_TYPE.RECTANGULAR,
    _projection: ATLAS_PROJECTION.ANGULAR,
  });
  sensor.xHalfAngle = options.xHalfAngle;
  sensor.yHalfAngle = options.yHalfAngle;
  sensor.samplesPerSide = samplesPerSide;
  return sensor;
}

export function createAntennaSensor(SensorClass, options = {}) {
  return createDirectionalLobeAntenna(
    SensorClass,
    SENSOR_TYPE.ANTENNA,
    {
      horizontalHalfAngle: DEFAULT_HORIZONTAL_HALF_ANGLE,
      verticalHalfAngle: DEFAULT_VERTICAL_HALF_ANGLE,
      sideLobeCount: 1,
      sideLobeRatio: 0.35,
      frontToBackRatio: 0.25,
    },
    options,
  );
}

export function createOmniSensor(SensorClass, options = {}) {
  const verticalHalfAngle =
    options.verticalHalfAngle !== undefined
      ? options.verticalHalfAngle
      : DEFAULT_OMNI_VERTICAL_HALF_ANGLE;
  if (
    !(verticalHalfAngle > POLAR_ELEVATION) ||
    !(verticalHalfAngle < HALF_PI)
  ) {
    throw new Error("verticalHalfAngle must be in (0, π/2).");
  }
  const azimuth = options.azimuth !== undefined ? options.azimuth : 0.0;
  const tilt = options.tilt !== undefined ? options.tilt : DEFAULT_ANTENNA_TILT;
  validateAzimuthTilt(azimuth, tilt);

  const pattern = createSensorPattern([
    [
      { clock: 0.0, elevation: POLAR_ELEVATION },
      { clock: TWO_PI, elevation: POLAR_ELEVATION },
      { clock: TWO_PI, elevation: verticalHalfAngle },
      { clock: 0.0, elevation: verticalHalfAngle },
    ],
  ]);
  const { zMax: omniRange } = resolveZBounds(options);
  const sensor = new SensorClass({
    ...options,
    maxRadius: options.maxRadius !== undefined ? options.maxRadius : omniRange,
    modelMatrix: options.modelMatrix || orientationMatrix(azimuth, tilt),
    pattern,
    _type: SENSOR_TYPE.OMNI,
    _projection: ATLAS_PROJECTION.OCTAHEDRAL,
  });
  sensor.verticalHalfAngle = verticalHalfAngle;
  sensor.azimuth = azimuth;
  sensor.tilt = tilt;
  return sensor;
}

export function createBeamformingSensor(SensorClass, options = {}) {
  const azimuth = options.azimuth !== undefined ? options.azimuth : 0.0;
  const tilt = options.tilt !== undefined ? options.tilt : DEFAULT_ANTENNA_TILT;
  const maxHorizontalScan =
    options.maxHorizontalScan !== undefined
      ? options.maxHorizontalScan
      : DEFAULT_BF_MAX_H_SCAN;
  const maxVerticalScanUp =
    options.maxVerticalScanUp !== undefined
      ? options.maxVerticalScanUp
      : DEFAULT_BF_MAX_V_SCAN_UP;
  const maxVerticalScanDown =
    options.maxVerticalScanDown !== undefined
      ? options.maxVerticalScanDown
      : DEFAULT_BF_MAX_V_SCAN_DOWN;
  const beamHorizontalHalfAngle =
    options.beamHorizontalHalfAngle !== undefined
      ? options.beamHorizontalHalfAngle
      : DEFAULT_BF_BEAM_H_HALF;
  const beamVerticalHalfAngle =
    options.beamVerticalHalfAngle !== undefined
      ? options.beamVerticalHalfAngle
      : DEFAULT_BF_BEAM_V_HALF;
  const frontToBackRatio =
    options.frontToBackRatio !== undefined ? options.frontToBackRatio : 0.15;

  validateAzimuthTilt(azimuth, tilt);
  if (
    !Number.isFinite(maxHorizontalScan) ||
    maxHorizontalScan < 0.0 ||
    maxHorizontalScan >= Math.PI
  ) {
    throw new Error("maxHorizontalScan must be in [0, π).");
  }
  if (
    !Number.isFinite(maxVerticalScanUp) ||
    maxVerticalScanUp < 0.0 ||
    maxVerticalScanUp >= HALF_PI ||
    !Number.isFinite(maxVerticalScanDown) ||
    maxVerticalScanDown < 0.0 ||
    maxVerticalScanDown >= HALF_PI
  ) {
    throw new Error(
      "maxVerticalScanUp and maxVerticalScanDown must be in [0, π/2).",
    );
  }
  if (
    !(beamHorizontalHalfAngle > 0.0) ||
    !(beamHorizontalHalfAngle < HALF_PI) ||
    !(beamVerticalHalfAngle > 0.0) ||
    !(beamVerticalHalfAngle < HALF_PI)
  ) {
    throw new Error(
      "beamHorizontalHalfAngle and beamVerticalHalfAngle must be in (0, π/2).",
    );
  }
  if (
    !Number.isFinite(frontToBackRatio) ||
    frontToBackRatio < 0.0 ||
    frontToBackRatio >= 1.0
  ) {
    throw new Error("frontToBackRatio must be in [0, 1).");
  }

  const effH = Math.min(
    Math.PI - LOBE_GAP,
    maxHorizontalScan + beamHorizontalHalfAngle,
  );
  const effV = Math.min(
    HALF_PI - 1e-3,
    0.5 * (maxVerticalScanUp + maxVerticalScanDown) + beamVerticalHalfAngle,
  );
  const verticalBias = 0.5 * (maxVerticalScanUp - maxVerticalScanDown);
  const effectiveTilt = Math.max(
    -HALF_PI,
    Math.min(HALF_PI, tilt + verticalBias),
  );

  const useOctahedral =
    options.projection === ATLAS_PROJECTION.OCTAHEDRAL ||
    effH >= OCTAHEDRAL_AUTO_HALF_ANGLE;

  const contours = [lobeContour(0.0, effH, effV)];
  if (frontToBackRatio > 0.0) {
    contours.push(
      lobeContour(
        Math.PI,
        Math.min(HALF_PI - LOBE_GAP, effH * frontToBackRatio),
        Math.max(0.02, effV * frontToBackRatio),
      ),
    );
  }
  const { zMax: range } = resolveZBounds(options);
  const sensor = new SensorClass({
    ...options,
    maxRadius:
      options.maxRadius !== undefined
        ? options.maxRadius
        : useOctahedral
          ? range
          : undefined,
    modelMatrix:
      options.modelMatrix || orientationMatrix(azimuth, effectiveTilt),
    pattern: createSensorPattern(wrapContours(contours)),
    _type: SENSOR_TYPE.BEAMFORMING,
    projection:
      options.projection ||
      (useOctahedral ? ATLAS_PROJECTION.OCTAHEDRAL : ATLAS_PROJECTION.ANGULAR),
  });
  sensor.azimuth = azimuth;
  sensor.tilt = tilt;
  sensor.effectiveTilt = effectiveTilt;
  sensor.maxHorizontalScan = maxHorizontalScan;
  sensor.maxVerticalScanUp = maxVerticalScanUp;
  sensor.maxVerticalScanDown = maxVerticalScanDown;
  sensor.beamHorizontalHalfAngle = beamHorizontalHalfAngle;
  sensor.beamVerticalHalfAngle = beamVerticalHalfAngle;
  sensor.effectiveHorizontalHalfAngle = effH;
  sensor.effectiveVerticalHalfAngle = effV;
  sensor.frontToBackRatio = frontToBackRatio;
  return sensor;
}

export function createParabolicSensor(SensorClass, options = {}) {
  const beamHalfAngle =
    options.beamHalfAngle !== undefined
      ? options.beamHalfAngle
      : options.halfAngle !== undefined
        ? options.halfAngle
        : DEFAULT_PARABOLIC_HALF_ANGLE;
  const sideLobeHalfAngle =
    options.sideLobeHalfAngle !== undefined ? options.sideLobeHalfAngle : 0.0;
  const frontToBackRatio =
    options.frontToBackRatio !== undefined ? options.frontToBackRatio : 0.0;
  const azimuth = options.azimuth !== undefined ? options.azimuth : 0.0;
  const tilt = options.tilt !== undefined ? options.tilt : 0.0;

  if (!(beamHalfAngle > 0.0) || !(beamHalfAngle < HALF_PI)) {
    throw new Error("beamHalfAngle must be in (0, π/2).");
  }
  if (
    !Number.isFinite(sideLobeHalfAngle) ||
    sideLobeHalfAngle < 0.0 ||
    sideLobeHalfAngle >= HALF_PI
  ) {
    throw new Error("sideLobeHalfAngle must be in [0, π/2).");
  }
  if (
    !Number.isFinite(frontToBackRatio) ||
    frontToBackRatio < 0.0 ||
    frontToBackRatio >= 1.0
  ) {
    throw new Error("frontToBackRatio must be in [0, 1).");
  }

  let modelMatrix = options.modelMatrix;
  let resolvedZMax = options.zMax;
  let linkDistance = null;
  if (!modelMatrix && options.origin && options.target) {
    const look = lookAtMatrix(options.origin, options.target);
    modelMatrix = look.matrix;
    linkDistance = look.distance;
    if (resolvedZMax === undefined && options.maximumRadius === undefined) {
      resolvedZMax = linkDistance;
    }
  } else {
    validateAzimuthTilt(azimuth, tilt);
    modelMatrix = modelMatrix || orientationMatrix(azimuth, tilt);
  }

  const mainLower = Math.max(POLAR_ELEVATION, HALF_PI - beamHalfAngle);
  let pattern;
  if (sideLobeHalfAngle > beamHalfAngle + LOBE_GAP) {
    const sideLower = Math.max(POLAR_ELEVATION, HALF_PI - sideLobeHalfAngle);
    const sideUpper = Math.max(sideLower + EPSILON, mainLower - LOBE_GAP);
    pattern = createSensorPattern([
      [
        { clock: 0.0, elevation: mainLower },
        { clock: TWO_PI, elevation: mainLower },
        { clock: TWO_PI, elevation: TOP_ELEVATION },
        { clock: 0.0, elevation: TOP_ELEVATION },
      ],
      [
        { clock: 0.0, elevation: sideLower },
        { clock: TWO_PI, elevation: sideLower },
        { clock: TWO_PI, elevation: sideUpper },
        { clock: 0.0, elevation: sideUpper },
      ],
    ]);
  } else {
    pattern = createConicPattern(mainLower, TOP_ELEVATION);
  }

  const sensor = new SensorClass({
    ...options,
    zMax: resolvedZMax,
    modelMatrix,
    pattern,
    _type: SENSOR_TYPE.PARABOLIC,
    projection: options.projection || ATLAS_PROJECTION.ANGULAR,
  });
  sensor.beamHalfAngle = beamHalfAngle;
  sensor.sideLobeHalfAngle = sideLobeHalfAngle;
  sensor.frontToBackRatio = frontToBackRatio;
  sensor.azimuth = azimuth;
  sensor.tilt = tilt;
  sensor.linkDistance = linkDistance;
  return sensor;
}

export function createBidirectionalSensor(SensorClass, options = {}) {
  const azimuth = options.azimuth !== undefined ? options.azimuth : 0.0;
  const tilt = options.tilt !== undefined ? options.tilt : DEFAULT_ANTENNA_TILT;
  const horizontalHalfAngle =
    options.horizontalHalfAngle !== undefined
      ? options.horizontalHalfAngle
      : DEFAULT_BIDIRECTIONAL_H_HALF_ANGLE;
  const verticalHalfAngle =
    options.verticalHalfAngle !== undefined
      ? options.verticalHalfAngle
      : DEFAULT_BIDIRECTIONAL_V_HALF_ANGLE;
  const lobeSeparation =
    options.lobeSeparation !== undefined ? options.lobeSeparation : Math.PI;
  const backLobeScale =
    options.backLobeScale !== undefined ? options.backLobeScale : 1.0;

  validateAzimuthTilt(azimuth, tilt);
  if (!(horizontalHalfAngle > 0.0) || !(horizontalHalfAngle < HALF_PI)) {
    throw new Error("horizontalHalfAngle must be in (0, π/2).");
  }
  if (
    !(verticalHalfAngle > POLAR_ELEVATION) ||
    !(verticalHalfAngle < HALF_PI)
  ) {
    throw new Error("verticalHalfAngle must be in (0, π/2).");
  }
  if (
    !Number.isFinite(lobeSeparation) ||
    lobeSeparation <= 0.0 ||
    lobeSeparation >= TWO_PI
  ) {
    throw new Error("lobeSeparation must be in (0, 2π).");
  }
  if (
    !Number.isFinite(backLobeScale) ||
    backLobeScale <= 0.0 ||
    backLobeScale > 1.0
  ) {
    throw new Error("backLobeScale must be in (0, 1].");
  }

  const h2 = horizontalHalfAngle * backLobeScale;
  const v2 = Math.max(
    POLAR_ELEVATION * 10.0,
    verticalHalfAngle * backLobeScale,
  );
  const contours = wrapContours([
    [
      { clock: -horizontalHalfAngle, elevation: POLAR_ELEVATION },
      { clock: horizontalHalfAngle, elevation: POLAR_ELEVATION },
      { clock: horizontalHalfAngle, elevation: verticalHalfAngle },
      { clock: -horizontalHalfAngle, elevation: verticalHalfAngle },
    ],
    [
      { clock: lobeSeparation - h2, elevation: POLAR_ELEVATION },
      { clock: lobeSeparation + h2, elevation: POLAR_ELEVATION },
      { clock: lobeSeparation + h2, elevation: v2 },
      { clock: lobeSeparation - h2, elevation: v2 },
    ],
  ]);
  const { zMax: range } = resolveZBounds(options);
  const sensor = new SensorClass({
    ...options,
    maxRadius: options.maxRadius !== undefined ? options.maxRadius : range,
    modelMatrix: options.modelMatrix || orientationMatrix(azimuth, tilt),
    pattern: createSensorPattern(contours),
    _type: SENSOR_TYPE.BIDIRECTIONAL,
    projection: options.projection || ATLAS_PROJECTION.OCTAHEDRAL,
  });
  sensor.azimuth = azimuth;
  sensor.tilt = tilt;
  sensor.horizontalHalfAngle = horizontalHalfAngle;
  sensor.verticalHalfAngle = verticalHalfAngle;
  sensor.lobeSeparation = lobeSeparation;
  sensor.backLobeScale = backLobeScale;
  return sensor;
}

export function createYagiSensor(SensorClass, options = {}) {
  return createDirectionalLobeAntenna(
    SensorClass,
    SENSOR_TYPE.YAGI,
    {
      horizontalHalfAngle: DEFAULT_YAGI_HALF_ANGLE,
      verticalHalfAngle: DEFAULT_YAGI_HALF_ANGLE,
      sideLobeCount: 2,
      sideLobeRatio: 0.35,
      frontToBackRatio: 0.3,
    },
    options,
  );
}

export function createCardioidSensor(SensorClass, options = {}) {
  const azimuth = options.azimuth !== undefined ? options.azimuth : 0.0;
  const tilt = options.tilt !== undefined ? options.tilt : DEFAULT_ANTENNA_TILT;
  const horizontalHalfAngle =
    options.horizontalHalfAngle !== undefined
      ? options.horizontalHalfAngle
      : DEFAULT_CARDIOID_H_HALF_ANGLE;
  const verticalHalfAngle =
    options.verticalHalfAngle !== undefined
      ? options.verticalHalfAngle
      : DEFAULT_CARDIOID_V_HALF_ANGLE;

  validateAzimuthTilt(azimuth, tilt);
  if (!(horizontalHalfAngle > 0.0) || !(horizontalHalfAngle < Math.PI)) {
    throw new Error("horizontalHalfAngle must be in (0, π).");
  }
  if (
    !(verticalHalfAngle > POLAR_ELEVATION) ||
    !(verticalHalfAngle < HALF_PI)
  ) {
    throw new Error("verticalHalfAngle must be in (0, π/2).");
  }

  const steps = 32;
  const contour = [];
  contour.push({ clock: -horizontalHalfAngle, elevation: POLAR_ELEVATION });
  contour.push({ clock: horizontalHalfAngle, elevation: POLAR_ELEVATION });
  for (let i = steps; i >= 0; i--) {
    const frac = (i / steps) * 2.0 - 1.0;
    const clk = frac * horizontalHalfAngle;
    const taper = 0.25 + 0.75 * Math.cos(0.5 * Math.PI * frac);
    const elev =
      POLAR_ELEVATION + (verticalHalfAngle - POLAR_ELEVATION) * taper;
    contour.push({ clock: clk, elevation: elev });
  }

  const { zMax: range } = resolveZBounds(options);
  const sensor = new SensorClass({
    ...options,
    maxRadius: options.maxRadius !== undefined ? options.maxRadius : range,
    modelMatrix: options.modelMatrix || orientationMatrix(azimuth, tilt),
    pattern: createSensorPattern(wrapContours([contour])),
    _type: SENSOR_TYPE.CARDIOID,
    projection: options.projection || ATLAS_PROJECTION.OCTAHEDRAL,
  });
  sensor.azimuth = azimuth;
  sensor.tilt = tilt;
  sensor.horizontalHalfAngle = horizontalHalfAngle;
  sensor.verticalHalfAngle = verticalHalfAngle;
  return sensor;
}

export function createRadiationPatternSensor(SensorClass, options = {}) {
  if (
    !Array.isArray(options.horizontalPattern) ||
    options.horizontalPattern.length < 3
  ) {
    throw new Error(
      "fromRadiationPattern requires horizontalPattern with at least 3 samples.",
    );
  }
  if (
    !Array.isArray(options.verticalPattern) ||
    options.verticalPattern.length < 2
  ) {
    throw new Error(
      "fromRadiationPattern requires verticalPattern with at least 2 samples.",
    );
  }
  const cutoffDb =
    options.cutoffDb !== undefined ? Number(options.cutoffDb) : -3.0;
  if (!Number.isFinite(cutoffDb) || Math.abs(cutoffDb) <= 0.0) {
    throw new Error("cutoffDb must be a non-zero finite number.");
  }
  const cutoffMag = Math.abs(cutoffDb);
  const azimuth = options.azimuth !== undefined ? options.azimuth : 0.0;
  const tilt = options.tilt !== undefined ? options.tilt : DEFAULT_ANTENNA_TILT;
  validateAzimuthTilt(azimuth, tilt);

  let vSpanMin = Infinity;
  let vSpanMax = -Infinity;
  for (let i = 0; i < options.verticalPattern.length; i++) {
    const s = options.verticalPattern[i];
    if (!s || !Number.isFinite(s.angle) || !Number.isFinite(s.attenuationDb)) {
      throw new Error(`Invalid verticalPattern sample at index ${i}.`);
    }
    if (Math.abs(s.attenuationDb) <= cutoffMag) {
      vSpanMin = Math.min(vSpanMin, s.angle);
      vSpanMax = Math.max(vSpanMax, s.angle);
    }
  }
  if (!(vSpanMax >= vSpanMin)) {
    throw new Error(
      "No verticalPattern sample falls within cutoffDb threshold.",
    );
  }
  const verticalHalfAngle = Math.max(
    0.02,
    Math.min(HALF_PI - 1e-3, Math.max(0.5 * (vSpanMax - vSpanMin), 0.04)),
  );

  const hSamples = options.horizontalPattern
    .map((s, i) => {
      if (
        !s ||
        !Number.isFinite(s.angle) ||
        !Number.isFinite(s.attenuationDb)
      ) {
        throw new Error(`Invalid horizontalPattern sample at index ${i}.`);
      }
      const a = ((s.angle % TWO_PI) + TWO_PI) % TWO_PI;
      return { angle: a, inside: Math.abs(s.attenuationDb) <= cutoffMag };
    })
    .sort((a, b) => a.angle - b.angle);

  const n = hSamples.length;
  const allInside = hSamples.every((s) => s.inside);
  const anyInside = hSamples.some((s) => s.inside);
  if (!anyInside) {
    throw new Error(
      "No horizontalPattern sample falls within cutoffDb threshold.",
    );
  }

  let rawContours = [];
  let totalAngularCoverage = 0.0;
  let isMultiLobe = false;

  if (allInside) {
    totalAngularCoverage = TWO_PI;
    rawContours.push([
      { clock: 0.0, elevation: POLAR_ELEVATION },
      { clock: TWO_PI, elevation: POLAR_ELEVATION },
      { clock: TWO_PI, elevation: verticalHalfAngle },
      { clock: 0.0, elevation: verticalHalfAngle },
    ]);
  } else {
    let firstOut = 0;
    while (firstOut < n && hSamples[firstOut].inside) {
      firstOut++;
    }
    const lobes = [];
    let inLobe = false;
    let startAngle = 0.0;
    let prevAngle = 0.0;
    for (let step = 0; step <= n; step++) {
      const idx = (firstOut + step) % n;
      const wrapOffset = firstOut + step >= n ? TWO_PI : 0.0;
      const cur = hSamples[idx];
      const ang = cur.angle + wrapOffset;
      if (cur.inside && !inLobe) {
        inLobe = true;
        startAngle = ang;
        prevAngle = ang;
      } else if (cur.inside && inLobe) {
        prevAngle = ang;
      } else if (!cur.inside && inLobe) {
        inLobe = false;
        const span = Math.max(prevAngle - startAngle, 0.02);
        const halfPad = span <= 0.02 ? 0.01 : 0.0;
        lobes.push({
          start: startAngle - halfPad,
          end: prevAngle + halfPad,
        });
      }
    }

    for (let i = 0; i < lobes.length; i++) {
      const l = lobes[i];
      totalAngularCoverage += l.end - l.start;
    }

    isMultiLobe = lobes.length > 1;
    const wideOrMulti =
      isMultiLobe || totalAngularCoverage >= 2.0 * OCTAHEDRAL_AUTO_HALF_ANGLE;
    const elevLow = wideOrMulti
      ? POLAR_ELEVATION
      : Math.max(POLAR_ELEVATION, HALF_PI - verticalHalfAngle);
    const elevHigh = wideOrMulti ? verticalHalfAngle : TOP_ELEVATION;

    rawContours = wrapContours(
      lobes.map((l) => [
        { clock: l.start, elevation: elevLow },
        { clock: l.end, elevation: elevLow },
        { clock: l.end, elevation: elevHigh },
        { clock: l.start, elevation: elevHigh },
      ]),
    );
  }

  const useOctahedral =
    options.projection === ATLAS_PROJECTION.OCTAHEDRAL ||
    (options.projection !== ATLAS_PROJECTION.ANGULAR &&
      (allInside ||
        isMultiLobe ||
        totalAngularCoverage >= 2.0 * OCTAHEDRAL_AUTO_HALF_ANGLE));

  const { zMax: range } = resolveZBounds(options);
  const sensor = new SensorClass({
    ...options,
    maxRadius:
      options.maxRadius !== undefined
        ? options.maxRadius
        : useOctahedral
          ? range
          : undefined,
    modelMatrix: options.modelMatrix || orientationMatrix(azimuth, tilt),
    pattern: createSensorPattern(rawContours),
    _type: SENSOR_TYPE.RADIATION_PATTERN,
    projection:
      options.projection ||
      (useOctahedral ? ATLAS_PROJECTION.OCTAHEDRAL : ATLAS_PROJECTION.ANGULAR),
  });
  sensor.azimuth = azimuth;
  sensor.tilt = tilt;
  sensor.cutoffDb = cutoffDb;
  sensor.verticalHalfAngle = verticalHalfAngle;
  sensor.horizontalCoverage = totalAngularCoverage;
  return sensor;
}
