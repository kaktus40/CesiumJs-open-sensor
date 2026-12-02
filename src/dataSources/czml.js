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
  "xHalfAngle",
  "yHalfAngle",
  "horizontalHalfAngle",
  "verticalHalfAngle",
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
