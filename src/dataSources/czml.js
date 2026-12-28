/**
 * Intégration CZML V2 pour `open-sensor` (`openSensor_sensor`,
 * `openSensor_model` et `openSensor_manager`).
 *
 * Prend en charge :
 * - les paquets senseur simples (`object`) et multi-senseurs (`Array<object>`) ;
 * - les propriétés temporelles CZML via `CzmlDataSource.processPacketData` ;
 * - les options globales `openSensor_manager` par `EntityCollection` ;
 * - l'enregistrement idempotent sur `CzmlDataSource.updaters` et
 *   `DataSourceDisplay.defaultVisualizersCallback`.
 *
 * @module dataSources/czml
 */

import { getCesium } from "../cesium.js";
import { DetailedSensorGraphics } from "./DetailedSensorGraphics.js";
import { DetailedSensorVisualizer } from "./DetailedSensorVisualizer.js";

const iso8601Scratch = { iso8601: undefined };

let managerOptionsByCollection = new WeakMap();
let viewerByScene = new WeakMap();
let initialized = false;
let originalDefaultVisualizersCallback = null;

const SENSOR_ARRAY_KEYS = [
  "contours",
  "excludedEntityIds",
  "excludedOccluderIds",
];
const SENSOR_NUMBER_KEYS = new Set([
  "zMin",
  "zMax",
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
  "maximumRadius",
  "maxRadius",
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
  "intersectionWidth",
]);
const SENSOR_BOOLEAN_KEYS = new Set(["show", "showVolume", "showIntersection"]);
const SENSOR_COLOR_KEYS = new Set(["color", "intersectionColor"]);
const SENSOR_STRING_KEYS = new Set(["id", "type", "managerId"]);
const MANAGER_OPTION_KEYS = [
  "ellipsoid",
  "terrain",
  "tiles3D",
  "tilesets",
  "renderMode",
  "heatmapMax",
  "atlasSize",
  "backend",
];

/**
 * Retourne les options `openSensor_manager` mémorisées pour une collection.
 */
export function getManagerOptions(entityCollection) {
  return managerOptionsByCollection.get(entityCollection);
}

/**
 * Supprime la configuration `openSensor_manager` associée à une collection.
 */
export function deleteManagerOptions(entityCollection) {
  managerOptionsByCollection.delete(entityCollection);
}

function applySensorPacketToGraphics(
  graphics,
  data,
  entityCollection,
  sourceUri,
) {
  const { Color, CzmlDataSource, TimeInterval, defined } = getCesium();
  if (!defined(data)) {
    return;
  }

  let interval;
  if (defined(data.interval)) {
    iso8601Scratch.iso8601 = data.interval;
    interval = TimeInterval.fromIso8601(iso8601Scratch);
  }

  for (let i = 0; i < SENSOR_ARRAY_KEYS.length; i++) {
    const key = SENSOR_ARRAY_KEYS[i];
    if (defined(data[key])) {
      graphics[key] = data[key];
    }
  }

  const allKeys = [
    ...SENSOR_STRING_KEYS,
    ...SENSOR_NUMBER_KEYS,
    ...SENSOR_BOOLEAN_KEYS,
    ...SENSOR_COLOR_KEYS,
  ];
  for (let i = 0; i < allKeys.length; i++) {
    const key = allKeys[i];
    if (!defined(data[key])) {
      continue;
    }
    let type = String;
    if (SENSOR_NUMBER_KEYS.has(key)) {
      type = Number;
    } else if (SENSOR_BOOLEAN_KEYS.has(key)) {
      type = Boolean;
    } else if (SENSOR_COLOR_KEYS.has(key)) {
      type = Color;
    }
    CzmlDataSource.processPacketData(
      type,
      graphics,
      key,
      data[key],
      interval,
      sourceUri,
      entityCollection,
    );
  }
}

/**
 * Updater CZML pour `openSensor_sensor` et son alias `openSensor_model`.
 * Accepte un objet unique ou un tableau d'objets senseurs.
 */
export function processDetailedSensor(
  entity,
  packet,
  entityCollection,
  sourceUri,
) {
  const { defined } = getCesium();
  const data = packet.openSensor_sensor ?? packet.openSensor_model;
  if (!defined(data)) {
    return;
  }

  if (!defined(entity.detailedSensor)) {
    if (typeof entity.addProperty === "function") {
      try {
        entity.addProperty("detailedSensor");
      } catch {
        // Propriété déjà déclarée sur cette entité
      }
    }
  }

  if (Array.isArray(data)) {
    const existing = Array.isArray(entity.detailedSensor)
      ? entity.detailedSensor
      : [];
    const list = [];
    for (let i = 0; i < data.length; i++) {
      const graphics =
        existing[i] instanceof DetailedSensorGraphics
          ? existing[i]
          : new DetailedSensorGraphics();
      applySensorPacketToGraphics(
        graphics,
        data[i],
        entityCollection,
        sourceUri,
      );
      list.push(graphics);
    }
    entity.detailedSensor = list;
    return;
  }

  let graphics =
    entity.detailedSensor instanceof DetailedSensorGraphics
      ? entity.detailedSensor
      : new DetailedSensorGraphics();
  entity.detailedSensor = graphics;
  applySensorPacketToGraphics(graphics, data, entityCollection, sourceUri);
}

/**
 * Updater CZML pour le paquet global `openSensor_manager`.
 */
export function processSensorManager(entity, packet, entityCollection) {
  const { defined } = getCesium();
  const data = packet.openSensor_manager;
  if (!defined(data)) {
    return;
  }
  const config = {
    ...(managerOptionsByCollection.get(entityCollection) || {}),
  };
  for (let i = 0; i < MANAGER_OPTION_KEYS.length; i++) {
    const key = MANAGER_OPTION_KEYS[i];
    if (defined(data[key])) {
      config[key] = data[key];
    }
  }
  managerOptionsByCollection.set(entityCollection, config);
}

/**
 * Converts a legacy `agi_customPatternSensor.directions` CZML packet into
 * `[{ clock, elevation }]` contours.
 */
function agiDirectionsToContours(directions) {
  if (!directions) {
    return null;
  }
  const HALF_PI = 0.5 * Math.PI;
  const clampElev = (e) => Math.max(1e-6, Math.min(HALF_PI - 1e-6, e));
  const contour = [];
  if (Array.isArray(directions.unitSpherical)) {
    const arr = directions.unitSpherical;
    for (let i = 0; i + 1 < arr.length; i += 2) {
      contour.push({
        clock: arr[i],
        elevation: clampElev(HALF_PI - arr[i + 1]),
      });
    }
  } else if (Array.isArray(directions.spherical)) {
    const arr = directions.spherical;
    for (let i = 0; i + 2 < arr.length; i += 3) {
      contour.push({
        clock: arr[i],
        elevation: clampElev(HALF_PI - arr[i + 1]),
      });
    }
  } else if (Array.isArray(directions.unitCartesian)) {
    const arr = directions.unitCartesian;
    for (let i = 0; i + 2 < arr.length; i += 3) {
      const x = arr[i];
      const y = arr[i + 1];
      const z = arr[i + 2];
      contour.push({
        clock: Math.atan2(y, x),
        elevation: clampElev(Math.asin(Math.max(-1.0, Math.min(1.0, z)))),
      });
    }
  }
  return contour.length >= 3 ? [contour] : null;
}

function mapAgiPacket(type, raw) {
  const mapped = { type };
  const passthrough = [
    "id",
    "show",
    "showIntersection",
    "intersectionColor",
    "intersectionWidth",
    "outerHalfAngle",
    "innerHalfAngle",
    "minimumClockAngle",
    "maximumClockAngle",
    "xHalfAngle",
    "yHalfAngle",
    "verticalHalfAngle",
    "elevationMin",
    "elevationMax",
    "zMin",
    "zMax",
    "maximumRadius",
    "color",
    "managerId",
  ];
  for (let i = 0; i < passthrough.length; i++) {
    const k = passthrough[i];
    if (raw[k] !== undefined) {
      mapped[k] = raw[k];
    }
  }
  if (raw.radius !== undefined && mapped.zMax === undefined) {
    mapped.zMax = raw.radius;
  }
  if (
    mapped.color === undefined &&
    raw.lateralSurfaceMaterial?.solidColor?.color !== undefined
  ) {
    mapped.color = raw.lateralSurfaceMaterial.solidColor.color;
  }
  if (type === "arbitrary" && raw.directions) {
    const contours = agiDirectionsToContours(raw.directions);
    if (contours) {
      mapped.contours = contours;
    }
  }
  return mapped;
}

/**
 * Legacy CZML compatibility updater for AGI sensor packets
 * (`agi_conicSensor`, `agi_rectangularSensor`, `agi_torusSensor`,
 * `agi_customPatternSensor`).
 */
export function processAgiSensors(entity, packet, entityCollection, sourceUri) {
  const { defined } = getCesium();
  const entries = [
    ["conic", packet.agi_conicSensor],
    ["rectangular", packet.agi_rectangularSensor],
    ["torus", packet.agi_torusSensor],
    ["arbitrary", packet.agi_customPatternSensor],
  ];
  for (let i = 0; i < entries.length; i++) {
    const [type, raw] = entries[i];
    if (!defined(raw)) {
      continue;
    }
    const graphics =
      entity.detailedSensor instanceof DetailedSensorGraphics
        ? entity.detailedSensor
        : new DetailedSensorGraphics();
    entity.detailedSensor = graphics;
    applySensorPacketToGraphics(
      graphics,
      mapAgiPacket(type, raw),
      entityCollection,
      sourceUri,
    );
  }
}

/**
 * Enregistre les updaters CZML et le `DetailedSensorVisualizer` sur CesiumJS.
 * Idempotent : peut être appelé plusieurs fois sans duplication.
 *
 * @param {object} [viewer] Viewer CesiumJS optionnel.
 */
export function initialize(viewer) {
  const { CzmlDataSource, DataSourceDisplay } = getCesium();

  if (viewer && viewer.scene) {
    viewerByScene.set(viewer.scene, viewer);
  }
  if (initialized) {
    return;
  }

  if (
    Array.isArray(CzmlDataSource?.updaters) &&
    !CzmlDataSource.updaters.includes(processDetailedSensor)
  ) {
    CzmlDataSource.updaters.push(processDetailedSensor);
  }
  if (
    Array.isArray(CzmlDataSource?.updaters) &&
    !CzmlDataSource.updaters.includes(processSensorManager)
  ) {
    CzmlDataSource.updaters.push(processSensorManager);
  }
  if (
    Array.isArray(CzmlDataSource?.updaters) &&
    !CzmlDataSource.updaters.includes(processAgiSensors)
  ) {
    CzmlDataSource.updaters.push(processAgiSensors);
  }

  if (DataSourceDisplay && DataSourceDisplay.defaultVisualizersCallback) {
    originalDefaultVisualizersCallback =
      DataSourceDisplay.defaultVisualizersCallback;
    DataSourceDisplay.defaultVisualizersCallback = function (
      scene,
      entityCluster,
      dataSource,
    ) {
      const entities = dataSource.entities;
      const base = originalDefaultVisualizersCallback(
        scene,
        entityCluster,
        dataSource,
      );
      return base.concat([
        new DetailedSensorVisualizer(scene, entities, {
          getManagerOptions: () => getManagerOptions(entities),
          onDestroy: () => deleteManagerOptions(entities),
        }),
      ]);
    };
  }

  initialized = true;
}

/**
 * Réinitialise l'enregistrement CZML (principalement pour l'isolation des tests).
 */
export function reset() {
  const { CzmlDataSource, DataSourceDisplay } = getCesium();
  if (Array.isArray(CzmlDataSource?.updaters)) {
    const idx1 = CzmlDataSource.updaters.indexOf(processDetailedSensor);
    if (idx1 >= 0) {
      CzmlDataSource.updaters.splice(idx1, 1);
    }
    const idx2 = CzmlDataSource.updaters.indexOf(processSensorManager);
    if (idx2 >= 0) {
      CzmlDataSource.updaters.splice(idx2, 1);
    }
    const idx3 = CzmlDataSource.updaters.indexOf(processAgiSensors);
    if (idx3 >= 0) {
      CzmlDataSource.updaters.splice(idx3, 1);
    }
  }
  if (originalDefaultVisualizersCallback && DataSourceDisplay) {
    DataSourceDisplay.defaultVisualizersCallback =
      originalDefaultVisualizersCallback;
    originalDefaultVisualizersCallback = null;
  }
  initialized = false;
  managerOptionsByCollection = new WeakMap();
  viewerByScene = new WeakMap();
}
