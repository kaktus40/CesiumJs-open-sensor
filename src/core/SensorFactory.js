import { getCesium } from "../cesium.js";

const Cesium = getCesium();
const {
  defined = Cesium.defined,
  Matrix3 = Cesium.Matrix3,
  Matrix4 = Cesium.Matrix4,
} = Cesium;

import { DetailedSensor } from "./DetailedSensor.js";
import {
  AntennaDetailedSensor,
  ConicDetailedSensor,
  OmniDetailedSensor,
  RectangularDetailedSensor,
} from "./SensorTypes.js";
import { createSensorPattern } from "./SensorPattern.js";

const SENSOR_TYPES = Object.freeze({
  DETAILED: "detailed",
  CONIC: "conic",
  RECTANGULAR: "rectangular",
  ANTENNA: "antenna",
  OMNI: "omni",
});

/**
 * Lit une propriété Cesium à un instant donné. Les valeurs simples sont
 * renvoyées telles quelles.
 * @private
 */
function read(property, time) {
  if (!defined(property)) {
    return undefined;
  }
  if (typeof property.getValue === "function") {
    return property.getValue(time);
  }
  return property;
}

function signatureValue(value) {
  if (defined(value) && typeof value.toCssColorString === "function") {
    return value.toCssColorString();
  }
  return value;
}

/**
 * Déduit le type de senseur des propriétés renseignées quand `type` est absent.
 * @param {object} graphics Graphiques du senseur.
 * @param {JulianDate} time Instant d'évaluation.
 * @returns {string} `"detailed"`, `"conic"`, `"rectangular"`, `"antenna"` ou
 *   `"omni"`.
 */
export function resolveSensorType(graphics, time) {
  const explicit = read(graphics.type, time);
  if (defined(explicit)) {
    const type = String(explicit).toLowerCase();
    if (!Object.values(SENSOR_TYPES).includes(type)) {
      throw new Error(`Unknown sensor type: ${explicit}.`);
    }
    return type;
  }
  if (defined(read(graphics.contours, time))) {
    return SENSOR_TYPES.DETAILED;
  }
  if (
    defined(read(graphics.xHalfAngle, time)) ||
    defined(read(graphics.yHalfAngle, time))
  ) {
    return SENSOR_TYPES.RECTANGULAR;
  }
  if (
    defined(read(graphics.horizontalHalfAngle, time)) ||
    defined(read(graphics.verticalHalfAngle, time))
  ) {
    return SENSOR_TYPES.ANTENNA;
  }
  return SENSOR_TYPES.CONIC;
}

/**
 * Matrice locale → monde d'une entité, derivée de sa position et de son
 * orientation. En l'absence de position, l'identité est utilisée.
 *
 * @param {Entity} entity Entité porteuse du senseur.
 * @param {JulianDate} time Instant d'évaluation.
 * @returns {Matrix4} Matrice locale → monde.
 */
export function sensorModelMatrix(entity, time) {
  if (!entity) {
    return Matrix4.clone(Matrix4.IDENTITY);
  }
  const position = read(entity.position, time);
  if (!position) {
    return Matrix4.clone(Matrix4.IDENTITY);
  }
  const orientation = read(entity.orientation, time);
  if (defined(orientation)) {
    // Le quaternion de l'entité est déjà la rotation locale → monde. Passer
    // par heading/pitch/roll change de convention et décale l'axe du senseur :
    // la primitive historique applique directement ce quaternion, le modèle
    // détaillé doit faire exactement de même.
    const rotation = Matrix3.fromQuaternion(orientation, new Matrix3());
    return Matrix4.fromRotationTranslation(rotation, position, new Matrix4());
  }
  return Matrix4.fromTranslation(position, new Matrix4());
}

/**
 * Crée un senseur du nouveau modèle depuis les graphiques d'une entité.
 *
 * @param {object} graphics {@link DetailedSensorGraphics}.
 * @param {JulianDate} time Instant d'évaluation.
 * @param {object} [options]
 * @param {Entity} [options.entity] Entité porteuse (pour la matrice).
 * @param {Matrix4} [options.modelMatrix] Matrice explicite, prioritaire.
 * @returns {DetailedSensor|ConicDetailedSensor|RectangularDetailedSensor|AntennaDetailedSensor|OmniDetailedSensor|null}
 */
export function createSensorFromGraphics(graphics, time, options = {}) {
  if (!defined(graphics)) {
    return null;
  }
  const show = read(graphics.show, time);
  if (show === false) {
    return null;
  }
  const type = resolveSensorType(graphics, time);
  const modelMatrix = defined(options.modelMatrix)
    ? Matrix4.clone(options.modelMatrix)
    : sensorModelMatrix(options.entity, time);
  const common = {
    id: read(graphics.id, time) || (options.entity && options.entity.id),
    zMin: read(graphics.zMin, time),
    zMax: read(graphics.zMax, time),
    maximumRadius: read(graphics.maximumRadius, time),
    modelMatrix: modelMatrix,
    lod: read(graphics.lod, time),
    showVolume: read(graphics.showVolume, time),
    showIntersection: read(graphics.showIntersection, time),
    intersectionColor: read(graphics.intersectionColor, time),
    intersectionWidth: read(graphics.intersectionWidth, time),
    color: read(graphics.color, time),
  };
  if (type === SENSOR_TYPES.DETAILED) {
    const contours = read(graphics.contours, time);
    if (!Array.isArray(contours) || contours.length === 0) {
      return null;
    }
    return new DetailedSensor(
      Object.assign(common, { pattern: createSensorPattern(contours) }),
    );
  }
  if (type === SENSOR_TYPES.RECTANGULAR) {
    const xHalfAngle = read(graphics.xHalfAngle, time);
    const yHalfAngle = read(graphics.yHalfAngle, time);
    if (!defined(xHalfAngle) || !defined(yHalfAngle)) {
      return null;
    }
    return new RectangularDetailedSensor(
      Object.assign(common, { xHalfAngle: xHalfAngle, yHalfAngle: yHalfAngle }),
    );
  }
  if (type === SENSOR_TYPES.ANTENNA) {
    return new AntennaDetailedSensor(
      Object.assign(common, {
        horizontalHalfAngle: read(graphics.horizontalHalfAngle, time),
        verticalHalfAngle: read(graphics.verticalHalfAngle, time),
        sideLobeCount: read(graphics.sideLobeCount, time),
        sideLobeRatio: read(graphics.sideLobeRatio, time),
        frontToBackRatio: read(graphics.frontToBackRatio, time),
        azimuth: read(graphics.azimuth, time),
        tilt: read(graphics.tilt, time),
      }),
    );
  }
  if (type === SENSOR_TYPES.OMNI) {
    return new OmniDetailedSensor(
      Object.assign(common, {
        verticalHalfAngle: read(graphics.verticalHalfAngle, time),
        azimuth: read(graphics.azimuth, time),
        tilt: read(graphics.tilt, time),
      }),
    );
  }
  const outerHalfAngle = read(graphics.outerHalfAngle, time);
  if (!defined(outerHalfAngle)) {
    return null;
  }
  return new ConicDetailedSensor(
    Object.assign(common, {
      outerHalfAngle: outerHalfAngle,
      innerHalfAngle: read(graphics.innerHalfAngle, time),
    }),
  );
}

/**
 * Signature déterministe d'un senseur à un instant. Le visualizer s'en sert
 * pour ne reconstruire un senseur que quand ses entrées changent réellement.
 *
 * @param {object} graphics Graphiques du senseur.
 * @param {JulianDate} time Instant d'évaluation.
 * @param {Entity} entity Entité porteuse.
 * @returns {string} Signature JSON.
 */
export function sensorSignature(graphics, time, entity) {
  const modelMatrix = sensorModelMatrix(entity, time);
  return JSON.stringify([
    resolveSensorType(graphics, time),
    read(graphics.contours, time),
    read(graphics.zMin, time),
    read(graphics.zMax, time),
    read(graphics.outerHalfAngle, time),
    read(graphics.innerHalfAngle, time),
    read(graphics.xHalfAngle, time),
    read(graphics.yHalfAngle, time),
    read(graphics.horizontalHalfAngle, time),
    read(graphics.verticalHalfAngle, time),
    read(graphics.sideLobeCount, time),
    read(graphics.sideLobeRatio, time),
    read(graphics.frontToBackRatio, time),
    read(graphics.azimuth, time),
    read(graphics.tilt, time),
    read(graphics.maximumRadius, time),
    read(graphics.lod, time),
    read(graphics.showVolume, time),
    read(graphics.showIntersection, time),
    signatureValue(read(graphics.intersectionColor, time)),
    read(graphics.intersectionWidth, time),
    signatureValue(read(graphics.color, time)),
    Array.from(modelMatrix),
  ]);
}

export { SENSOR_TYPES };
