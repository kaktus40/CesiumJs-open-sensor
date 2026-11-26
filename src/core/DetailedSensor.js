/**
 * Modèle de senseur V2 (GPGPU-First) : 5 familles de formes (arbitraire,
 * conique, rectangulaire, antenne secteur multi-lobes, omnidirectionnel).
 *
 * Contrairement à la v1, `DetailedSensor` ne construit aucun maillage sur CPU :
 * il porte la définition géométrique, la pose `Float64`, les bornes BDV et
 * les drapeaux de fraîcheur consommés par `SensorVisibilityAtlas` et le rendu
 * GPU WebGL2.
 *
 * @module core/DetailedSensor
 */

import { getCesium } from "../cesium.js";
import { computeSensorBounds } from "./SensorBounds.js";
import { createConicPattern, createSensorPattern } from "./SensorPattern.js";

const HALF_PI = 0.5 * Math.PI;
const TWO_PI = 2.0 * Math.PI;
const TOP_ELEVATION = HALF_PI - 1e-6;
const POLAR_ELEVATION = 1e-6;
const EPSILON = 1e-9;
const LOBE_GAP = 1e-3;

const DEFAULT_HORIZONTAL_HALF_ANGLE = Math.PI / 3.0;
const DEFAULT_VERTICAL_HALF_ANGLE = (32.5 * Math.PI) / 180.0;
const DEFAULT_OMNI_VERTICAL_HALF_ANGLE = Math.PI / 6.0;
const DEFAULT_ANTENNA_TILT = HALF_PI - (5.0 * Math.PI) / 180.0;

export const SENSOR_TYPE = Object.freeze({
  ARBITRARY: "arbitrary",
  CONIC: "conic",
  RECTANGULAR: "rectangular",
  ANTENNA: "antenna",
  OMNI: "omni",
});

export const ATLAS_PROJECTION = Object.freeze({
  ANGULAR: "angular",
  OCTAHEDRAL: "octahedral",
});

function resolveZBounds(options) {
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
  if (!(tilt > 0.0) || !(tilt < HALF_PI)) {
    throw new Error("tilt must be in (0, π/2).");
  }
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

/**
 * Senseur détaillé V2 (GPGPU-First).
 */
export class DetailedSensor {
  /**
   * @param {object} options
   * @param {object} [options.pattern] Motif issu de `createSensorPattern`.
   * @param {object} [options.conic] Raccourci `{ elevationMin, elevationMax }`.
   * @param {number} [options.zMin=0] Borne inférieure projetée sur +Z.
   * @param {number} [options.zMax] Borne supérieure projetée sur +Z.
   * @param {number} [options.maximumRadius] Alias de `zMax`.
   * @param {Matrix4} [options.modelMatrix] Pose locale → monde ECEF.
   * @param {number} [options.maxRadius] Plafond optionnel du rayon de la BDV.
   * @param {number} [options.lod=2] Palier d'atlas initial (`0`=256, `1`=128, `2`=64).
   * @param {number} [options.tangencyEpsilon=1e-3] Tolérance de rejet rasant.
   * @param {number} [options.attenuationRadius=0] Rayon `r0` d'atténuation `r²` (`0`=désactivé).
   */
  constructor(options = {}) {
    const Cesium = getCesium();
    const { Cartesian3, Color, Matrix4 } = Cesium;

    if (options.pattern) {
      this.pattern = options.pattern;
    } else if (options.conic) {
      this.pattern = createConicPattern(
        options.conic.elevationMin,
        options.conic.elevationMax,
      );
    } else {
      throw new Error("DetailedSensor requires `pattern` or `conic`.");
    }

    const { zMin, zMax } = resolveZBounds(options);
    this.id = options.id;
    this.type = options._type || SENSOR_TYPE.ARBITRARY;
    this.projection = options._projection || ATLAS_PROJECTION.ANGULAR;
    this.zMin = zMin;
    this.zMax = zMax;
    this.maximumRadius = options.maximumRadius;

    this.bounds = computeSensorBounds(
      this.pattern,
      this.zMin,
      this.zMax,
      options.maxRadius,
    );

    this.modelMatrix = options.modelMatrix
      ? Matrix4.clone(options.modelMatrix)
      : Matrix4.clone(Matrix4.IDENTITY);
    this.inverseModelMatrix = Matrix4.clone(Matrix4.IDENTITY);
    this.origin = new Cartesian3();
    this.axis = new Cartesian3(0.0, 0.0, 1.0);
    this._syncPoseDerived();

    const lod = options.lod !== undefined ? options.lod : 2;
    if (lod !== 0 && lod !== 1 && lod !== 2) {
      throw new Error(`Unknown sensor LOD / atlas tier: ${lod}.`);
    }
    this._lod = lod;

    this.tangencyEpsilon =
      options.tangencyEpsilon !== undefined ? options.tangencyEpsilon : 1e-3;
    this.show = options.show !== false;
    this.showVolume = options.showVolume !== false;
    this.showIntersection = options.showIntersection === true;
    this.color = options.color
      ? Color.clone(options.color)
      : Color.WHITE.withAlpha(0.35);
    this.intersectionColor = options.intersectionColor
      ? Color.clone(options.intersectionColor)
      : Color.WHITE.clone();
    this.intersectionWidth =
      options.intersectionWidth !== undefined &&
      options.intersectionWidth >= 0.0
        ? options.intersectionWidth
        : 5.0;
    this.attenuationRadius =
      Number.isFinite(options.attenuationRadius) &&
      options.attenuationRadius > 0.0
        ? options.attenuationRadius
        : 0.0;

    this._version = 1;
    this._dirty = true;
    this._manager = null;
    this._destroyed = false;
  }

  _syncPoseDerived() {
    const { Cartesian3, Matrix4 } = getCesium();
    if (Matrix4.equals(this.modelMatrix, Matrix4.IDENTITY)) {
      Matrix4.clone(Matrix4.IDENTITY, this.inverseModelMatrix);
    } else {
      Matrix4.inverse(this.modelMatrix, this.inverseModelMatrix);
    }
    Matrix4.getTranslation(this.modelMatrix, this.origin);
    Matrix4.getColumn(this.modelMatrix, 2, this.axis);
    if (Cartesian3.magnitudeSquared(this.axis) > EPSILON * EPSILON) {
      Cartesian3.normalize(this.axis, this.axis);
    }
  }

  get lod() {
    return this._lod;
  }

  set lod(value) {
    if (value !== 0 && value !== 1 && value !== 2) {
      throw new Error(`Unknown sensor LOD / atlas tier: ${value}.`);
    }
    if (this._lod !== value) {
      this._lod = value;
      this.markDirty();
    }
  }

  get version() {
    return this._version;
  }

  get dirty() {
    return this._dirty;
  }

  /**
   * Met à jour en place la pose monde du senseur sans recréer l'objet.
   *
   * @param {Matrix4} modelMatrix Nouvelle matrice locale → monde.
   */
  setModelMatrix(modelMatrix) {
    if (this._destroyed || !modelMatrix) {
      return;
    }
    const { Matrix4 } = getCesium();
    if (Matrix4.equals(this.modelMatrix, modelMatrix)) {
      return;
    }
    Matrix4.clone(modelMatrix, this.modelMatrix);
    this._syncPoseDerived();
    this.markDirty();
  }

  markDirty() {
    if (this._destroyed) {
      return;
    }
    this._version++;
    this._dirty = true;
  }

  clearDirty() {
    this._dirty = false;
  }

  /**
   * Requête unitaire asynchrone : évalue la visibilité d'une position monde
   * `target` depuis ce senseur en exécutant le pipeline GPGPU du
   * `SensorManager` (ou un test géométrique autonome si le senseur n'est pas
   * attaché à un gestionnaire).
   *
   * @param {{x: number, y: number, z: number}} target Position monde ECEF.
   * @param {object} [options]
   * @param {string|number|null} [options.targetId] Identifiant auto-exclu.
   * @param {boolean} [options.includeHidden=false]
   * @param {boolean} [options.includeOccludedVolume=false]
   * @param {boolean} [options.flushDirty=true]
   * @param {object} [options.time]
   * @param {"webgpu"|"webgl2"|"cpu"} [options.forceBackend]
   * @returns {Promise<object|null>} Résultat `{ sensor, distance, inVolume, occluded, occludedBy, occludedKind, hitDistance, backend }` ou `null`.
   */
  async viewOf(target, options = {}) {
    if (this._destroyed || !target) {
      return null;
    }
    if (this._manager && !this._manager.isDestroyed()) {
      return this._manager.querySensorPoint(this, target, options);
    }
    if (!this.show && !options.includeHidden) {
      return null;
    }
    const rx = target.x - this.origin.x;
    const ry = target.y - this.origin.y;
    const rz = target.z - this.origin.z;
    const inv = this.inverseModelMatrix;
    const lx = inv[0] * rx + inv[4] * ry + inv[8] * rz;
    const ly = inv[1] * rx + inv[5] * ry + inv[9] * rz;
    const lz = inv[2] * rx + inv[6] * ry + inv[10] * rz;
    const dist = Math.hypot(lx, ly, lz);
    if (!(dist > 1e-4) || dist > this.bounds.maxDistance) {
      return null;
    }
    const isOct = this.projection === ATLAS_PROJECTION.OCTAHEDRAL;
    if (!isOct && (lz < this.zMin || lz > this.zMax)) {
      return null;
    }
    const elev = Math.asin(Math.max(-1.0, Math.min(1.0, lz / dist)));
    const clk = Math.atan2(ly, lx);
    if (!this.pattern.contains(clk, elev)) {
      return null;
    }
    return {
      sensor: this,
      distance: dist,
      inVolume: true,
      occluded: false,
      occludedBy: null,
      occludedKind: 0,
      hitDistance: NaN,
    };
  }

  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._dirty = false;
    this._manager = null;
  }

  isDestroyed() {
    return this._destroyed;
  }

  /**
   * Crée un senseur conique (`outerHalfAngle` et `innerHalfAngle` depuis +Z).
   */
  static conic(options = {}) {
    if (
      !(options.outerHalfAngle > 0.0) ||
      !(options.outerHalfAngle < HALF_PI)
    ) {
      throw new Error("outerHalfAngle must be in (0, π/2).");
    }
    const inner =
      options.innerHalfAngle !== undefined ? options.innerHalfAngle : 0.0;
    if (inner < 0.0 || inner >= options.outerHalfAngle) {
      throw new Error("innerHalfAngle must be in [0, outerHalfAngle).");
    }
    const lower = HALF_PI - options.outerHalfAngle;
    const upper =
      options.innerHalfAngle !== undefined
        ? Math.min(HALF_PI - inner, TOP_ELEVATION)
        : TOP_ELEVATION;
    const sensor = new DetailedSensor({
      ...options,
      pattern: createConicPattern(lower, upper),
      _type: SENSOR_TYPE.CONIC,
      _projection: ATLAS_PROJECTION.ANGULAR,
    });
    sensor.outerHalfAngle = options.outerHalfAngle;
    sensor.innerHalfAngle = inner;
    return sensor;
  }

  /**
   * Crée un senseur pyramidal rectangulaire (`xHalfAngle`, `yHalfAngle`).
   */
  static rectangular(options = {}) {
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
    const sensor = new DetailedSensor({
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

  /**
   * Crée un senseur d'antenne secteur multi-lobes.
   */
  static antenna(options = {}) {
    const horizontalHalfAngle =
      options.horizontalHalfAngle !== undefined
        ? options.horizontalHalfAngle
        : DEFAULT_HORIZONTAL_HALF_ANGLE;
    const verticalHalfAngle =
      options.verticalHalfAngle !== undefined
        ? options.verticalHalfAngle
        : DEFAULT_VERTICAL_HALF_ANGLE;
    const sideLobeCount =
      options.sideLobeCount !== undefined ? options.sideLobeCount : 1;
    const sideLobeRatio =
      options.sideLobeRatio !== undefined ? options.sideLobeRatio : 0.35;
    const frontToBackRatio =
      options.frontToBackRatio !== undefined ? options.frontToBackRatio : 0.25;
    const azimuth = options.azimuth !== undefined ? options.azimuth : 0.0;
    const tilt =
      options.tilt !== undefined ? options.tilt : DEFAULT_ANTENNA_TILT;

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
    const sensor = new DetailedSensor({
      ...options,
      modelMatrix: options.modelMatrix || orientationMatrix(azimuth, tilt),
      pattern,
      _type: SENSOR_TYPE.ANTENNA,
      _projection: ATLAS_PROJECTION.ANGULAR,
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

  /**
   * Crée un émetteur omnidirectionnel 360° (projection octaédrique dans l'atlas).
   */
  static omni(options = {}) {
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
    const tilt =
      options.tilt !== undefined ? options.tilt : DEFAULT_ANTENNA_TILT;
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
    const sensor = new DetailedSensor({
      ...options,
      maxRadius:
        options.maxRadius !== undefined ? options.maxRadius : omniRange,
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
}
