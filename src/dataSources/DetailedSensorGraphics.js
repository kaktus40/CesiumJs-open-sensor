/**
 * Description déclarative CesiumJS (`Entity.detailedSensor`) compatible avec
 * les propriétés dynamiques dans le temps (`Cesium.Property`) et le chargeur
 * CZML (`openSensor_sensor` / `openSensor_model`).
 *
 * @module dataSources/DetailedSensorGraphics
 */

import { getCesium } from "../cesium.js";

export const DETAILED_SENSOR_GRAPHICS_PROPERTIES = Object.freeze([
  "id",
  "type",
  "contours",
  "excludedEntityIds",
  "excludedOccluderIds",
  "zMin",
  "zMax",
  "maximumRadius",
  "maxRadius",
  "outerHalfAngle",
  "innerHalfAngle",
  "minimumClockAngle",
  "maximumClockAngle",
  "xHalfAngle",
  "yHalfAngle",
  "samples",
  "horizontalHalfAngle",
  "verticalHalfAngle",
  "innerVerticalHalfAngle",
  "elevationMin",
  "elevationMax",
  "lowerHalfAngle",
  "upperHalfAngle",
  "sideLobeCount",
  "sideLobeRatio",
  "frontToBackRatio",
  "azimuth",
  "tilt",
  "projection",
  "maxHorizontalScan",
  "maxVerticalScanUp",
  "maxVerticalScanDown",
  "beamHorizontalHalfAngle",
  "beamVerticalHalfAngle",
  "beamHalfAngle",
  "sideLobeHalfAngle",
  "lobeSeparation",
  "backLobeScale",
  "horizontalPattern",
  "verticalPattern",
  "cutoffDb",
  "lod",
  "tangencyEpsilon",
  "attenuationRadius",
  "weight",
  "falloffExponent",
  "falloffRefDist",
  "occludedTransmission",
  "angularFalloff",
  "mediaAttenuationPerMeter",
  "userData",
  "userData2",
  "gainLut",
  "show",
  "showVolume",
  "showIntersection",
  "color",
  "intersectionColor",
  "intersectionWidth",
  "managerId",
]);

function createPropertyIfNeeded(value) {
  if (value === undefined || value === null) {
    return value;
  }
  if (typeof value.getValue === "function") {
    return value;
  }
  const { ConstantProperty } = getCesium();
  if (typeof ConstantProperty === "function") {
    return new ConstantProperty(value);
  }
  return value;
}

/**
 * Propriétés graphiques d'un senseur attaché à une `Cesium.Entity`.
 */
export class DetailedSensorGraphics {
  /**
   * @param {object} [options] Valeurs initiales (constantes ou `Cesium.Property`).
   */
  constructor(options) {
    const { Event } = getCesium();
    this._definitionChanged = new Event();
    this._subscriptions = new Map();

    for (let i = 0; i < DETAILED_SENSOR_GRAPHICS_PROPERTIES.length; i++) {
      this[`_${DETAILED_SENSOR_GRAPHICS_PROPERTIES[i]}`] = undefined;
    }

    if (options) {
      this.merge(options);
    }
  }

  /**
   * Événement déclenché à chaque mutation de propriété.
   */
  get definitionChanged() {
    return this._definitionChanged;
  }

  /**
   * Duplique cette instance `DetailedSensorGraphics`.
   *
   * @param {DetailedSensorGraphics} [result]
   * @returns {DetailedSensorGraphics}
   */
  clone(result) {
    const target = result || new DetailedSensorGraphics();
    for (let i = 0; i < DETAILED_SENSOR_GRAPHICS_PROPERTIES.length; i++) {
      const name = DETAILED_SENSOR_GRAPHICS_PROPERTIES[i];
      target[name] = this[name];
    }
    return target;
  }

  /**
   * Fusionne les propriétés non définies depuis `source`.
   *
   * @param {object} source
   */
  merge(source) {
    if (!source) {
      throw new Error("DetailedSensorGraphics.merge requires a source object.");
    }
    for (let i = 0; i < DETAILED_SENSOR_GRAPHICS_PROPERTIES.length; i++) {
      const name = DETAILED_SENSOR_GRAPHICS_PROPERTIES[i];
      if (this[name] === undefined && source[name] !== undefined) {
        this[name] = source[name];
      }
    }
  }
}

for (let i = 0; i < DETAILED_SENSOR_GRAPHICS_PROPERTIES.length; i++) {
  const propName = DETAILED_SENSOR_GRAPHICS_PROPERTIES[i];
  const privateName = `_${propName}`;

  Object.defineProperty(DetailedSensorGraphics.prototype, propName, {
    configurable: true,
    enumerable: true,
    get() {
      return this[privateName];
    },
    set(value) {
      const oldValue = this[privateName];
      const nextValue =
        propName === "contours" ||
        propName === "excludedEntityIds" ||
        propName === "horizontalPattern" ||
        propName === "verticalPattern"
          ? value
          : createPropertyIfNeeded(value);

      if (oldValue === nextValue) {
        return;
      }

      const prevUnsub = this._subscriptions.get(propName);
      if (prevUnsub) {
        prevUnsub();
        this._subscriptions.delete(propName);
      }

      this[privateName] = nextValue;

      if (
        nextValue &&
        nextValue.definitionChanged &&
        typeof nextValue.definitionChanged.addEventListener === "function"
      ) {
        const unsub = nextValue.definitionChanged.addEventListener(() => {
          this._definitionChanged.raiseEvent(
            this,
            propName,
            nextValue,
            nextValue,
          );
        });
        this._subscriptions.set(propName, unsub);
      }

      this._definitionChanged.raiseEvent(this, propName, nextValue, oldValue);
    },
  });
}
