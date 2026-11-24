import { getCesium } from "../cesium.js";

const Cesium = getCesium();
const { Color, defined, TimeInterval, CzmlDataSource, DataSourceDisplay } =
  Cesium;
import { DetailedSensorGraphics } from "./DetailedSensorGraphics.js";
import { DetailedSensorVisualizer } from "./DetailedSensorVisualizer.js";

const iso8601Scratch = {
  iso8601: undefined,
};

// Configuration des managers, globale à une collection. Les paquets sont
// traités avant (ou pendant) la création des visualizers : on conserve donc la
// configuration par collection d'entités pour que le visualizer puisse la
// relire à chaque `update`, sans dépendre de l'ordre de chargement. La table
// est faible : une collection supprimée ne reste pas rétenue indéfiniment.
let managerOptionsByCollection = new WeakMap();

const SENSOR_KEYS = [
  "type",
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
  "lod",
  "showVolume",
  "showIntersection",
  "intersectionColor",
  "intersectionWidth",
  "color",
  "managerId",
  "show",
  "id",
];
const SENSOR_ARRAY_KEYS = ["contours", "excludedEntityIds"];
const SENSOR_NUMBER_KEYS = [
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
  "lod",
  "intersectionWidth",
];
const SENSOR_BOOLEAN_KEYS = ["showVolume", "showIntersection", "show"];
const MANAGER_OPTION_KEYS = ["ellipsoid", "terrain", "tiles3D"];

/**
 * Options des managers déclarées dans le CZML pour une collection.
 *
 * @param {EntityCollection} entityCollection Collection du data source CZML.
 * @returns {object|undefined} Options ou `undefined` si le CZML n'en déclare pas.
 * @private
 */
export function getManagerOptions(entityCollection) {
  return managerOptionsByCollection.get(entityCollection);
}

/**
 * Supprime la configuration d'une collection détruite. La table est faible, mais
 * un nettoyage explicite évite de conserver les options tant que la collection
 * vit encore dans un data source déchargé.
 *
 * @param {EntityCollection} entityCollection Collection du data source CZML.
 * @private
 */
export function deleteManagerOptions(entityCollection) {
  managerOptionsByCollection.delete(entityCollection);
}

/**
 * Traite un paquet `openSensor_sensor` (alias `openSensor_model`) et applique
 * ses propriétés à l'entité sous `entity.detailedSensor`.
 *
 * Les tableaux (`contours`, `excludedEntityIds`) sont affectés directement ;
 * les autres propriétés passent par `processPacketData` pour conserver le
 * support des intervalles et des valeurs time-dynamic.
 *
 * @param {Entity} entity Entité à mettre à jour.
 * @param {object} packet Paquet CZML.
 * @param {EntityCollection} entityCollection Collection du data source.
 * @param {string} sourceUri URI source du CZML.
 * @private
 */
function processDetailedSensor(entity, packet, entityCollection, sourceUri) {
  const data = packet.openSensor_sensor || packet.openSensor_model;
  if (!defined(data)) {
    return;
  }

  let interval;
  if (defined(data.interval)) {
    iso8601Scratch.iso8601 = data.interval;
    interval = TimeInterval.fromIso8601(iso8601Scratch);
  }

  let graphics = entity.detailedSensor;
  if (!defined(graphics)) {
    entity.addProperty("detailedSensor");
    graphics = entity.detailedSensor = new DetailedSensorGraphics();
  }

  for (let i = 0; i < SENSOR_ARRAY_KEYS.length; i++) {
    const key = SENSOR_ARRAY_KEYS[i];
    if (defined(data[key])) {
      graphics[key] = data[key];
    }
  }

  for (let i = 0; i < SENSOR_KEYS.length; i++) {
    const key = SENSOR_KEYS[i];
    if (!defined(data[key])) {
      continue;
    }
    let type = String;
    if (SENSOR_NUMBER_KEYS.indexOf(key) >= 0) {
      type = Number;
    } else if (SENSOR_BOOLEAN_KEYS.indexOf(key) >= 0) {
      type = Boolean;
    } else if (key === "color") {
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
 * Traite le paquet global `openSensor_manager` : les trois booléens sont
 * mémorisés par collection pour être appliqués aux managers du visualizer.
 *
 * @param {Entity} entity Entité courante (non utilisée).
 * @param {object} packet Paquet CZML.
 * @param {EntityCollection} entityCollection Collection du data source.
 * @private
 */
function processSensorManager(entity, packet, entityCollection) {
  const data = packet.openSensor_manager;
  if (!defined(data)) {
    return;
  }
  const config = {};
  for (let i = 0; i < MANAGER_OPTION_KEYS.length; i++) {
    const key = MANAGER_OPTION_KEYS[i];
    if (defined(data[key])) {
      config[key] = data[key];
    }
  }
  managerOptionsByCollection.set(entityCollection, config);
}

let initialized = false;

// Viewer associé à chaque scène via `initialize(viewer)`. Une table faible évite
// de retenir un viewer détruit et permet au callback des visualizers de retrouver
// le viewer correspondant à la scène qu'il reçoit. `registeredViewer` distingue
// une scène inconnue d'un appel `initialize()` sans viewer : les deux cas
// laissent aujourd'hui `viewer` vide, mais seul le premier est anormal.
let viewerByScene = new WeakMap();
let registeredViewer = false;

/**
 * Réinitialise l'état du module pour les tests : `initialize()` pourra
 * enregistrer à nouveau les updaters et le callback de visualizers.
 *
 * @private
 */
export function reset() {
  initialized = false;
  managerOptionsByCollection = new WeakMap();
  viewerByScene = new WeakMap();
  registeredViewer = false;
}

/**
 * Initialise l'intégration CZML des senseurs détaillés. Cette fonction doit
 * être appelée avant le chargement d'un CZML contenant des paquets
 * `openSensor_sensor` ou `openSensor_manager`.
 *
 * Elle enregistre les updaters sur `CzmlDataSource` et ajoute un
 * `DetailedSensorVisualizer` à chaque `DataSourceDisplay`, avec accès aux
 * options de manager déclarées dans le document.
 *
 * @param {Viewer} [viewer] Viewer Cesium. Quand il est fourni, le visualizer
 *   CZML peut piloter `resolutionScale` pour les qualités `PERFORMANCE` et
 *   `PERFORMANCE_MAX`. L'appel sans argument reste valide.
 * @function
 * @returns {void}
 */
function initialize(viewer) {
  if (viewer && viewer.scene && !viewerByScene.has(viewer.scene)) {
    viewerByScene.set(viewer.scene, viewer);
    registeredViewer = true;
  }
  if (initialized) {
    return;
  }

  CzmlDataSource.updaters.push(processDetailedSensor);
  CzmlDataSource.updaters.push(processSensorManager);

  const originalDefaultVisualizersCallback =
    DataSourceDisplay.defaultVisualizersCallback;
  DataSourceDisplay.defaultVisualizersCallback = function (
    scene,
    entityCluster,
    dataSource,
  ) {
    const entities = dataSource.entities;
    const array = originalDefaultVisualizersCallback(
      scene,
      entityCluster,
      dataSource,
    );
    const viewer = viewerByScene.get(scene);
    return array.concat([
      new DetailedSensorVisualizer(scene, entities, {
        viewer: viewer,
        // Diagnostic interne : un viewer a été enregistré mais pas pour cette
        // scène. Le repli reste silencieux et aucune résolution n'est appliquée.
        viewerMissingForScene: registeredViewer && !viewer,
        getManagerOptions: function () {
          return getManagerOptions(entities);
        },
        onDestroy: function () {
          deleteManagerOptions(entities);
        },
      }),
    ]);
  };

  initialized = true;
}

export { initialize, processDetailedSensor, processSensorManager };
