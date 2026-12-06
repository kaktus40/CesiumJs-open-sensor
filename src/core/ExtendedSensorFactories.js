/**
 * Extended geometric and spherical sensor factories for `DetailedSensor`:
 * `elliptical`, `fanBeam` (SAR), `torus`, `lidar`, and `dome`.
 *
 * @module core/ExtendedSensorFactories
 */

import { getCesium } from "../cesium.js";
import { createConicPattern, createSensorPattern } from "./SensorPattern.js";

const HALF_PI = 0.5 * Math.PI;
const TWO_PI = 2.0 * Math.PI;
const DEG_TO_RAD = Math.PI / 180.0;
const TOP_ELEVATION = HALF_PI - 1e-6;
const POLAR_ELEVATION = 1e-6;
const EPSILON = 1e-9;
const DEFAULT_TILT = HALF_PI - 5.0 * DEG_TO_RAD;

/**
 * Validates azimuthal clock range `[minimumClockAngle, maximumClockAngle]`.
 *
 * @param {number} minimumClockAngle Start clock angle in radians.
 * @param {number} maximumClockAngle End clock angle in radians.
 */
export function validateClockRange(minimumClockAngle, maximumClockAngle) {
  if (
    !Number.isFinite(minimumClockAngle) ||
    !Number.isFinite(maximumClockAngle) ||
    !(maximumClockAngle > minimumClockAngle) ||
    maximumClockAngle - minimumClockAngle > TWO_PI + 1e-6
  ) {
    throw new Error(
      "minimumClockAngle and maximumClockAngle must satisfy 0 < max - min <= 2π.",
    );
  }
}

/**
 * Builds a local-to-world orientation matrix from `(azimuth, tilt)`.
 *
 * @param {number} azimuth Azimuth angle in radians.
 * @param {number} tilt Elevation tilt in `[-π/2, π/2]`.
 * @returns {object} Cesium `Matrix4`.
 */
function buildOrientationMatrix(azimuth, tilt) {
  if (!Number.isFinite(azimuth)) {
    throw new Error("azimuth must be a finite number.");
  }
  if (!Number.isFinite(tilt) || tilt < -HALF_PI || tilt > HALF_PI) {
    throw new Error("tilt must be in [-π/2, π/2].");
  }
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

/**
 * Wraps contours whose clock range crosses `0` or `2π` for seamless lookup.
 *
 * @param {Array<Array<{clock: number, elevation: number}>>} contours
 * @returns {Array<Array<{clock: number, elevation: number}>>}
 */
function wrapClockContours(contours) {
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
        contour.map((pt) => ({
          clock: pt.clock + TWO_PI,
          elevation: pt.elevation,
        })),
      );
    }
    if (maxC > TWO_PI) {
      wrapped.push(
        contour.map((pt) => ({
          clock: pt.clock - TWO_PI,
          elevation: pt.elevation,
        })),
      );
    }
  }
  return wrapped;
}

function buildEllipticalContour(xHalfAngle, yHalfAngle, samples) {
  const tanX = Math.tan(xHalfAngle);
  const tanY = Math.tan(yHalfAngle);
  const lower = [];
  for (let i = 0; i <= samples; i++) {
    const theta = (TWO_PI * i) / samples;
    const x = tanX * Math.cos(theta);
    const y = tanY * Math.sin(theta);
    let clock = Math.atan2(y, x);
    if (clock < 0.0) {
      clock += TWO_PI;
    }
    lower.push({ clock, elevation: Math.atan2(1.0, Math.hypot(x, y)) });
  }
  lower.sort((a, b) => a.clock - b.clock);
  const deduped = [];
  for (let i = 0; i < lower.length; i++) {
    if (
      deduped.length === 0 ||
      lower[i].clock - deduped[deduped.length - 1].clock > EPSILON
    ) {
      deduped.push(lower[i]);
    }
  }
  const upper = deduped.map((pt) => ({
    clock: pt.clock,
    elevation: TOP_ELEVATION,
  }));
  return deduped.concat(upper.reverse());
}

/**
 * Creates a smooth elliptical cone sensor (`xHalfAngle`, `yHalfAngle`).
 *
 * @param {Function} SensorClass `DetailedSensor` constructor.
 * @param {object} [options]
 * @returns {object}
 */
export function createEllipticalSensor(SensorClass, options = {}) {
  if (
    !(options.xHalfAngle > 0.0) ||
    !(options.xHalfAngle < HALF_PI) ||
    !(options.yHalfAngle > 0.0) ||
    !(options.yHalfAngle < HALF_PI)
  ) {
    throw new Error("xHalfAngle and yHalfAngle must be in (0, π/2).");
  }
  const samples = options.samples !== undefined ? options.samples : 64;
  if (!Number.isInteger(samples) || samples < 8) {
    throw new Error("samples must be an integer >= 8.");
  }
  const contour = buildEllipticalContour(
    options.xHalfAngle,
    options.yHalfAngle,
    samples,
  );
  const sensor = new SensorClass({
    ...options,
    pattern: createSensorPattern([contour]),
    _type: "elliptical",
    _projection: "angular",
  });
  sensor.xHalfAngle = options.xHalfAngle;
  sensor.yHalfAngle = options.yHalfAngle;
  sensor.samples = samples;
  return sensor;
}

/**
 * Creates a fan-beam / SAR radar swath sensor.
 *
 * @param {Function} SensorClass `DetailedSensor` constructor.
 * @param {object} [options]
 * @returns {object}
 */
export function createFanBeamSensor(SensorClass, options = {}) {
  const horizontalHalfAngle =
    options.horizontalHalfAngle !== undefined
      ? options.horizontalHalfAngle
      : 2.0 * DEG_TO_RAD;
  const verticalHalfAngle =
    options.verticalHalfAngle !== undefined
      ? options.verticalHalfAngle
      : 30.0 * DEG_TO_RAD;
  const innerVerticalHalfAngle =
    options.innerVerticalHalfAngle !== undefined
      ? options.innerVerticalHalfAngle
      : 0.0;
  const azimuth = options.azimuth !== undefined ? options.azimuth : 0.0;
  const tilt = options.tilt !== undefined ? options.tilt : DEFAULT_TILT;

  if (!(horizontalHalfAngle > 0.0) || !(horizontalHalfAngle < HALF_PI)) {
    throw new Error("horizontalHalfAngle must be in (0, π/2).");
  }
  if (!(verticalHalfAngle > 0.0) || !(verticalHalfAngle < HALF_PI)) {
    throw new Error("verticalHalfAngle must be in (0, π/2).");
  }
  if (
    innerVerticalHalfAngle < 0.0 ||
    innerVerticalHalfAngle >= verticalHalfAngle
  ) {
    throw new Error(
      "innerVerticalHalfAngle must be in [0, verticalHalfAngle).",
    );
  }

  const modelMatrix =
    options.modelMatrix || buildOrientationMatrix(azimuth, tilt);
  const lower = Math.max(POLAR_ELEVATION, HALF_PI - verticalHalfAngle);
  const upper =
    innerVerticalHalfAngle > 0.0
      ? Math.min(HALF_PI - innerVerticalHalfAngle, TOP_ELEVATION)
      : TOP_ELEVATION;
  const contour = [
    { clock: -horizontalHalfAngle, elevation: lower },
    { clock: horizontalHalfAngle, elevation: lower },
    { clock: horizontalHalfAngle, elevation: upper },
    { clock: -horizontalHalfAngle, elevation: upper },
  ];
  const sensor = new SensorClass({
    ...options,
    modelMatrix,
    pattern: createSensorPattern(wrapClockContours([contour])),
    _type: "fan_beam",
    projection: options.projection || "angular",
  });
  sensor.horizontalHalfAngle = horizontalHalfAngle;
  sensor.verticalHalfAngle = verticalHalfAngle;
  sensor.innerVerticalHalfAngle = innerVerticalHalfAngle;
  sensor.azimuth = azimuth;
  sensor.tilt = tilt;
  return sensor;
}

/**
 * Creates a 360° or sectorial torus sensor spanning `[elevationMin, elevationMax]`
 * around the local equatorial plane (compatible with `TorusSensor` / `agi_torusSensor`).
 *
 * @param {Function} SensorClass `DetailedSensor` constructor.
 * @param {object} [options]
 * @returns {object}
 */
export function createTorusSensor(SensorClass, options = {}) {
  const verticalHalfAngle =
    options.verticalHalfAngle !== undefined
      ? options.verticalHalfAngle
      : 15.0 * DEG_TO_RAD;
  const elevationMin =
    options.elevationMin !== undefined
      ? options.elevationMin
      : -verticalHalfAngle;
  const elevationMax =
    options.elevationMax !== undefined
      ? options.elevationMax
      : verticalHalfAngle;
  const minimumClockAngle =
    options.minimumClockAngle !== undefined ? options.minimumClockAngle : 0.0;
  const maximumClockAngle =
    options.maximumClockAngle !== undefined
      ? options.maximumClockAngle
      : TWO_PI;

  if (
    !Number.isFinite(elevationMin) ||
    !Number.isFinite(elevationMax) ||
    !(elevationMin > -HALF_PI) ||
    !(elevationMax < HALF_PI) ||
    !(elevationMax > elevationMin)
  ) {
    throw new Error("torus requires -π/2 < elevationMin < elevationMax < π/2.");
  }
  validateClockRange(minimumClockAngle, maximumClockAngle);

  const azimuth = options.azimuth !== undefined ? options.azimuth : 0.0;
  const tilt = options.tilt !== undefined ? options.tilt : DEFAULT_TILT;
  const modelMatrix =
    options.modelMatrix || buildOrientationMatrix(azimuth, tilt);

  const range =
    options.zMax !== undefined && options.zMax !== null
      ? options.zMax
      : options.maximumRadius;
  const pattern = createSensorPattern(
    wrapClockContours([
      [
        { clock: minimumClockAngle, elevation: elevationMin },
        { clock: maximumClockAngle, elevation: elevationMin },
        { clock: maximumClockAngle, elevation: elevationMax },
        { clock: minimumClockAngle, elevation: elevationMax },
      ],
    ]),
  );
  const sensor = new SensorClass({
    ...options,
    maxRadius: options.maxRadius !== undefined ? options.maxRadius : range,
    modelMatrix,
    pattern,
    _type: "torus",
    projection: options.projection || "octahedral",
  });
  sensor.elevationMin = elevationMin;
  sensor.elevationMax = elevationMax;
  sensor.minimumClockAngle = minimumClockAngle;
  sensor.maximumClockAngle = maximumClockAngle;
  sensor.azimuth = azimuth;
  sensor.tilt = tilt;
  return sensor;
}

/**
 * Creates a 3D LiDAR sensor (`360°` or sector × `[-lowerHalfAngle, +upperHalfAngle]`).
 *
 * @param {Function} SensorClass `DetailedSensor` constructor.
 * @param {object} [options]
 * @returns {object}
 */
export function createLidarSensor(SensorClass, options = {}) {
  const lowerHalfAngle =
    options.lowerHalfAngle !== undefined
      ? options.lowerHalfAngle
      : 15.0 * DEG_TO_RAD;
  const upperHalfAngle =
    options.upperHalfAngle !== undefined
      ? options.upperHalfAngle
      : 15.0 * DEG_TO_RAD;
  if (
    !(lowerHalfAngle >= 0.0) ||
    !(lowerHalfAngle < HALF_PI) ||
    !(upperHalfAngle >= 0.0) ||
    !(upperHalfAngle < HALF_PI) ||
    !(lowerHalfAngle + upperHalfAngle > 0.0)
  ) {
    throw new Error(
      "lidar requires lowerHalfAngle and upperHalfAngle in [0, π/2) with positive sum.",
    );
  }
  const sensor = createTorusSensor(SensorClass, {
    ...options,
    elevationMin: -lowerHalfAngle,
    elevationMax: upperHalfAngle,
  });
  sensor.type = "lidar";
  sensor.lowerHalfAngle = lowerHalfAngle;
  sensor.upperHalfAngle = upperHalfAngle;
  return sensor;
}

/**
 * Creates a hemispherical, wide-angle, or full-sphere dome sensor
 * (`outerHalfAngle` in `(0, π]`, octahedral projection).
 *
 * @param {Function} SensorClass `DetailedSensor` constructor.
 * @param {object} [options]
 * @returns {object}
 */
export function createDomeSensor(SensorClass, options = {}) {
  const outerHalfAngle =
    options.outerHalfAngle !== undefined ? options.outerHalfAngle : HALF_PI;
  const innerHalfAngle =
    options.innerHalfAngle !== undefined ? options.innerHalfAngle : 0.0;
  if (!(outerHalfAngle > 0.0) || !(outerHalfAngle <= Math.PI)) {
    throw new Error("dome outerHalfAngle must be in (0, π].");
  }
  if (innerHalfAngle < 0.0 || innerHalfAngle >= outerHalfAngle) {
    throw new Error("dome innerHalfAngle must be in [0, outerHalfAngle).");
  }
  const elevMin = Math.max(-TOP_ELEVATION, HALF_PI - outerHalfAngle);
  const elevMax = Math.min(TOP_ELEVATION, HALF_PI - innerHalfAngle);
  const range =
    options.zMax !== undefined && options.zMax !== null
      ? options.zMax
      : options.maximumRadius;
  const sensor = new SensorClass({
    ...options,
    maxRadius: options.maxRadius !== undefined ? options.maxRadius : range,
    pattern: createConicPattern(elevMin, elevMax),
    _type: "dome",
    projection: options.projection || "octahedral",
  });
  sensor.outerHalfAngle = outerHalfAngle;
  sensor.innerHalfAngle = innerHalfAngle;
  return sensor;
}

/**
 * Creates a coupled Field-of-Regard (envelope) + animated Field-of-View
 * (active scanning beam) pair for rotating radars or gimbals.
 *
 * @param {Function} SensorClass `DetailedSensor` constructor.
 * @param {object} [options]
 * @returns {object} `{ fieldOfRegard, fieldOfView, updateScan(azimuth, tilt), destroy() }`.
 */
export function createScanningPair(SensorClass, options = {}) {
  const { Color, Matrix4, Transforms } = getCesium();
  const origin = options.origin || null;
  const baseMatrix = options.modelMatrix
    ? Matrix4.clone(options.modelMatrix)
    : origin && Transforms?.eastNorthUpToFixedFrame
      ? Transforms.eastNorthUpToFixedFrame(origin)
      : Matrix4.clone(Matrix4.IDENTITY);

  const azimuth = options.azimuth !== undefined ? options.azimuth : 0.0;
  const tilt = options.tilt !== undefined ? options.tilt : DEFAULT_TILT;
  const fovHorizontalHalfAngle =
    options.fovHorizontalHalfAngle !== undefined
      ? options.fovHorizontalHalfAngle
      : 4.0 * DEG_TO_RAD;
  const fovVerticalHalfAngle =
    options.fovVerticalHalfAngle !== undefined
      ? options.fovVerticalHalfAngle
      : 4.0 * DEG_TO_RAD;

  const computeBeamMatrix = (az, tl) => {
    const rot = buildOrientationMatrix(az, tl);
    return Matrix4.multiply(baseMatrix, rot, new Matrix4());
  };

  const fieldOfRegard = createTorusSensor(SensorClass, {
    ...options,
    id: options.forId || (options.id ? `${options.id}-for` : undefined),
    modelMatrix: baseMatrix,
    verticalHalfAngle:
      options.forVerticalHalfAngle !== undefined
        ? options.forVerticalHalfAngle
        : 20.0 * DEG_TO_RAD,
    color: options.forColor || Color.CYAN.withAlpha(0.15),
  });

  const fieldOfView = SensorClass.rectangular({
    ...options,
    id: options.fovId || (options.id ? `${options.id}-fov` : undefined),
    modelMatrix: computeBeamMatrix(azimuth, tilt),
    xHalfAngle: fovHorizontalHalfAngle,
    yHalfAngle: fovVerticalHalfAngle,
    color: options.fovColor || Color.YELLOW.withAlpha(0.45),
  });

  return {
    fieldOfRegard,
    fieldOfView,
    updateScan(nextAzimuth, nextTilt = tilt) {
      fieldOfView.setModelMatrix(computeBeamMatrix(nextAzimuth, nextTilt));
    },
    destroy() {
      fieldOfRegard.destroy();
      fieldOfView.destroy();
    },
  };
}
