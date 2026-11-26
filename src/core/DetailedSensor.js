/**
 * Modèle de senseur V2 (GPGPU-First) : familles géométriques génériques
 * (`arbitrary`, `conic`, `rectangular`) et fabriques d'antennes RF couvrant
 * tous les modèles courants (`antenna`, `omni`, `beamforming` 5G, `parabolic`
 * FH/satellite, `bidirectional`, `yagi`, `cardioid`, `fromRadiationPattern`).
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
  // Axe vertical de référence : normale locale radiale (ou +Z si origine proche du centre)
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

function resolveProjection(explicitProjection, pattern) {
  if (explicitProjection !== undefined && explicitProjection !== null) {
    if (
      explicitProjection !== ATLAS_PROJECTION.ANGULAR &&
      explicitProjection !== ATLAS_PROJECTION.OCTAHEDRAL
    ) {
      throw new Error(`Unknown atlas projection: ${explicitProjection}.`);
    }
    return explicitProjection;
  }
  if (
    pattern &&
    pattern.elevationMin <= POLAR_ELEVATION * 10.0 &&
    pattern.clockSpan >= TWO_PI - 1e-4
  ) {
    return ATLAS_PROJECTION.OCTAHEDRAL;
  }
  return ATLAS_PROJECTION.ANGULAR;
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
   * @param {"angular"|"octahedral"} [options.projection] Projection de page dans le Méga-Atlas (`"angular"` par défaut, `"octahedral"` pour 360° sans couture).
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
    this.projection = resolveProjection(
      options.projection !== undefined
        ? options.projection
        : options._projection,
      this.pattern,
    );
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

  /**
   * Crée une antenne active 5G à faisceau orientable (*Massive MIMO / AESA*)
   * modélisée par son **gabarit enveloppe balayant les orientations maximales**
   * (dépointage azimutal `±maxHorizontalScan`, dépointage vertical asymétrique
   * haut/bas + demi-ouverture du faisceau élémentaire).
   *
   * @param {object} [options]
   * @param {number} [options.azimuth=0] Azimut mécanique du panneau (rad).
   * @param {number} [options.tilt] Inclinaison mécanique de référence (rad, défaut `85°`).
   * @param {number} [options.maxHorizontalScan] Dépointage azimutal maximal `±` (rad, défaut `60°`).
   * @param {number} [options.maxVerticalScanUp] Dépointage vertical haut maximal (rad, défaut `10°`).
   * @param {number} [options.maxVerticalScanDown] Dépointage vertical bas maximal (rad, défaut `20°`).
   * @param {number} [options.beamHorizontalHalfAngle] Demi-largeur H du faisceau élémentaire (rad, défaut `6°`).
   * @param {number} [options.beamVerticalHalfAngle] Demi-largeur V du faisceau élémentaire (rad, défaut `4°`).
   * @param {number} [options.frontToBackRatio=0.15] Lobe arrière résiduel (`0` = aucun).
   */
  static beamforming(options = {}) {
    const azimuth = options.azimuth !== undefined ? options.azimuth : 0.0;
    const tilt =
      options.tilt !== undefined ? options.tilt : DEFAULT_ANTENNA_TILT;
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
    const sensor = new DetailedSensor({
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
        (useOctahedral
          ? ATLAS_PROJECTION.OCTAHEDRAL
          : ATLAS_PROJECTION.ANGULAR),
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

  /**
   * Crée une antenne parabolique / faisceau hertzien (FH) / station satellite :
   * faisceau pinceau étroit orientable par `(azimuth, tilt)` ou directement en
   * point-à-point `(origin, target)`.
   *
   * @param {object} [options]
   * @param {object} [options.origin] Position `Cartesian3` de l'émetteur (mode point-à-point).
   * @param {object} [options.target] Position `Cartesian3` du récepteur (oriente automatiquement et fixe `zMax = distance` si absent).
   * @param {number} [options.azimuth=0] Azimut de visée (rad).
   * @param {number} [options.tilt=0] Élévation de visée (rad, `[-π/2, π/2]`, `0` = horizontal).
   * @param {number} [options.beamHalfAngle] Demi-angle d'ouverture du faisceau principal (rad, défaut `2°`).
   * @param {number} [options.halfAngle] Alias de `beamHalfAngle`.
   * @param {number} [options.sideLobeHalfAngle=0] Demi-angle optionnel d'un anneau de débordement concentrique (rad).
   * @param {number} [options.frontToBackRatio=0] Ratio optionnel de lobe arrière.
   */
  static parabolic(options = {}) {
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

    const sensor = new DetailedSensor({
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

  /**
   * Crée une antenne bi-directionnelle (dos-à-dos en tunnel / voie ferrée /
   * autoroute ou double faisceau en V) en un seul senseur octaédrique 360°.
   *
   * @param {object} [options]
   * @param {number} [options.azimuth=0] Azimut du premier lobe (rad).
   * @param {number} [options.tilt] Inclinaison (rad, défaut `85°`).
   * @param {number} [options.horizontalHalfAngle] Demi-ouverture H de chaque lobe (rad, défaut `35°`).
   * @param {number} [options.verticalHalfAngle] Demi-ouverture V de chaque lobe (rad, défaut `25°`).
   * @param {number} [options.lobeSeparation=Math.PI] Écart angulaire entre les 2 lobes (`π` = 180° dos-à-dos).
   * @param {number} [options.backLobeScale=1.0] Facteur d'échelle du second lobe `(0, 1]`.
   */
  static bidirectional(options = {}) {
    const azimuth = options.azimuth !== undefined ? options.azimuth : 0.0;
    const tilt =
      options.tilt !== undefined ? options.tilt : DEFAULT_ANTENNA_TILT;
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
    const sensor = new DetailedSensor({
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

  /**
   * Crée une antenne Yagi / log-périodique (faisceau directif plus étroit,
   * lobes secondaires multiples et lobe arrière prononcé).
   *
   * @param {object} [options]
   * @param {number} [options.azimuth=0] Azimut principal (rad).
   * @param {number} [options.tilt] Inclinaison (rad, défaut `85°`).
   * @param {number} [options.horizontalHalfAngle] Demi-ouverture H (rad, défaut `22.5°`).
   * @param {number} [options.verticalHalfAngle] Demi-ouverture V (rad, défaut `22.5°`).
   * @param {number} [options.sideLobeCount=2] Nombre de paires de lobes secondaires.
   * @param {number} [options.sideLobeRatio=0.35] Ratio de taille des lobes secondaires.
   * @param {number} [options.frontToBackRatio=0.3] Ratio du lobe arrière.
   */
  static yagi(options = {}) {
    const horizontalHalfAngle =
      options.horizontalHalfAngle !== undefined
        ? options.horizontalHalfAngle
        : DEFAULT_YAGI_HALF_ANGLE;
    const verticalHalfAngle =
      options.verticalHalfAngle !== undefined
        ? options.verticalHalfAngle
        : DEFAULT_YAGI_HALF_ANGLE;
    const sideLobeCount =
      options.sideLobeCount !== undefined ? options.sideLobeCount : 2;
    const sideLobeRatio =
      options.sideLobeRatio !== undefined ? options.sideLobeRatio : 0.35;
    const frontToBackRatio =
      options.frontToBackRatio !== undefined ? options.frontToBackRatio : 0.3;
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

    const sensor = new DetailedSensor({
      ...options,
      modelMatrix: options.modelMatrix || orientationMatrix(azimuth, tilt),
      pattern: createSensorPattern(
        antennaContours(
          horizontalHalfAngle,
          verticalHalfAngle,
          sideLobeCount,
          sideLobeRatio,
          frontToBackRatio,
        ),
      ),
      _type: SENSOR_TYPE.YAGI,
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

  /**
   * Crée une antenne cardioïde / directive très large (> 180° avec encoche
   * arrière, typique FM / DAB+ / TNT côtière ou frontalière) en projection
   * octaédrique 360°.
   *
   * @param {object} [options]
   * @param {number} [options.azimuth=0] Direction du maximum de rayonnement (rad).
   * @param {number} [options.tilt] Inclinaison (rad, défaut `85°`).
   * @param {number} [options.horizontalHalfAngle] Demi-ouverture azimutale dans `(0, π)` (rad, défaut `120°`).
   * @param {number} [options.verticalHalfAngle] Demi-ouverture verticale maximale (rad, défaut `25°`).
   */
  static cardioid(options = {}) {
    const azimuth = options.azimuth !== undefined ? options.azimuth : 0.0;
    const tilt =
      options.tilt !== undefined ? options.tilt : DEFAULT_ANTENNA_TILT;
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
    // Bord inférieur sur le plan horizontal
    contour.push({ clock: -horizontalHalfAngle, elevation: POLAR_ELEVATION });
    contour.push({ clock: horizontalHalfAngle, elevation: POLAR_ELEVATION });
    // Bord supérieur profilé en cosinus relevé vers les bords d'encoche
    for (let i = steps; i >= 0; i--) {
      const frac = (i / steps) * 2.0 - 1.0; // +1 -> -1
      const clk = frac * horizontalHalfAngle;
      const taper = 0.25 + 0.75 * Math.cos(0.5 * Math.PI * frac);
      const elev =
        POLAR_ELEVATION + (verticalHalfAngle - POLAR_ELEVATION) * taper;
      contour.push({ clock: clk, elevation: elev });
    }

    const { zMax: range } = resolveZBounds(options);
    const sensor = new DetailedSensor({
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

  /**
   * Construit un senseur à partir d'un diagramme de rayonnement constructeur
   * mesuré H + V (ex. issu d'un fichier MSI / Planet / NSMA parsé par
   * l'application appelante).
   *
   * Accepte indifféremment les atténuations signées négatives (`-3` dB) ou
   * positives en perte (`+3` dB) : un échantillon appartient au gabarit si
   * `|attenuationDb| <= |cutoffDb|`.
   *
   * @param {object} options
   * @param {Array<{angle: number, attenuationDb: number}>} options.horizontalPattern
   *   Coupe horizontale (angles en radians, `0 dB` = gain maximal).
   * @param {Array<{angle: number, attenuationDb: number}>} options.verticalPattern
   *   Coupe verticale (angles en radians, `0 dB` = gain maximal).
   * @param {number} [options.cutoffDb=-3] Seuil d'atténuation (dB) définissant l'enveloppe.
   * @param {number} [options.azimuth=0] Azimut de référence (rad).
   * @param {number} [options.tilt] Inclinaison de référence (rad, défaut `85°`).
   */
  static fromRadiationPattern(options = {}) {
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
    const tilt =
      options.tilt !== undefined ? options.tilt : DEFAULT_ANTENNA_TILT;
    validateAzimuthTilt(azimuth, tilt);

    // 1. Ouverture verticale issue de verticalPattern
    let vSpanMin = Infinity;
    let vSpanMax = -Infinity;
    for (let i = 0; i < options.verticalPattern.length; i++) {
      const s = options.verticalPattern[i];
      if (
        !s ||
        !Number.isFinite(s.angle) ||
        !Number.isFinite(s.attenuationDb)
      ) {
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

    // 2. Lobes horizontaux contigus dans [0, 2π)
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
      // Trouve un premier indice hors gabarit pour découper proprement les lobes circulaires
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
    const sensor = new DetailedSensor({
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
        (useOctahedral
          ? ATLAS_PROJECTION.OCTAHEDRAL
          : ATLAS_PROJECTION.ANGULAR),
    });
    sensor.azimuth = azimuth;
    sensor.tilt = tilt;
    sensor.cutoffDb = cutoffDb;
    sensor.verticalHalfAngle = verticalHalfAngle;
    sensor.horizontalCoverage = totalAngularCoverage;
    return sensor;
  }
}
