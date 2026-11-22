/**
 * Banc déterministe pour l'ADR-0009 : deux sources CZML indépendantes, un mur
 * dans `viewer.entities`, et un accès explicite aux visualizers installés par
 * `initialize()`. Aucune mesure ne dépend d'une frame ou d'un délai : les tests
 * appellent `update()` puis lisent les versions et les requêtes `viewOf()`.
 */
import { initialize } from "../../../src/index.js";
import { DetailedSensorVisualizer } from "../../../src/dataSources/DetailedSensorVisualizer.js";

const Cesium = window.Cesium;
window.CESIUM_BASE_URL = "/node_modules/cesium/Build/Cesium/";

window.__collectionsState = { ready: false, error: null };

async function main() {
  const {
    Cartesian3,
    Color,
    CzmlDataSource,
    Ellipsoid,
    EllipsoidTerrainProvider,
    Event,
    HeadingPitchRoll,
    Transforms,
    Viewer,
  } = Cesium;

  initialize();
  const captured = [];
  const originalCallback = Cesium.DataSourceDisplay.defaultVisualizersCallback;
  Cesium.DataSourceDisplay.defaultVisualizersCallback = function (
    scene,
    entityCluster,
    dataSource,
  ) {
    const visualizers = originalCallback(scene, entityCluster, dataSource);
    if (dataSource instanceof CzmlDataSource) {
      visualizers.forEach(function (visualizer) {
        if (visualizer instanceof DetailedSensorVisualizer) {
          captured.push(visualizer);
        }
      });
    }
    return visualizers;
  };

  const viewer = new Viewer("cesiumContainer", {
    animation: false,
    baseLayerPicker: false,
    geocoder: false,
    homeButton: false,
    navigationHelpButton: false,
    sceneModePicker: false,
    timeline: false,
    baseLayer: false,
    terrainProvider: new EllipsoidTerrainProvider(),
  });

  const longitude = 2.35;
  const latitude = 48.85;
  const sensorPosition = Cartesian3.fromDegrees(longitude, latitude, 100.0);
  const targetPosition = Cartesian3.fromDegrees(longitude, latitude, 100000.0);
  const orientation = Transforms.headingPitchRollQuaternion(
    sensorPosition,
    new HeadingPitchRoll(0.0, 0.0, 0.0),
  );

  function czmlFor(name) {
    return [
      {
        id: "document",
        version: "1.0",
        name: "source-" + name,
      },
      {
        id: "platform-" + name,
        position: {
          cartesian: [sensorPosition.x, sensorPosition.y, sensorPosition.z],
        },
        orientation: {
          unitQuaternion: [
            orientation.x,
            orientation.y,
            orientation.z,
            orientation.w,
          ],
        },
        openSensor_sensor: {
          id: "sensor-" + name,
          type: "conic",
          outerHalfAngle: 0.35,
          zMax: 200000.0,
          lod: 2,
          managerId: "principal",
          showVolume: true,
        },
      },
    ];
  }

  const firstSource = await CzmlDataSource.load(czmlFor("a"));
  const secondSource = await CzmlDataSource.load(czmlFor("b"));
  await viewer.dataSources.add(firstSource);
  await viewer.dataSources.add(secondSource);

  const wall = viewer.entities.add({
    id: "wall",
    position: Cartesian3.fromDegrees(longitude, latitude, 50000.0),
    box: {
      dimensions: new Cartesian3(20000.0, 20000.0, 20000.0),
      material: Color.RED,
    },
  });

  // Le manager est créé paresseusement au premier `update()`.
  captured.forEach(function (visualizer) {
    visualizer.update(viewer.clock.currentTime);
  });
  const managers = captured.map(function (visualizer) {
    return visualizer.getManager("principal");
  });
  if (managers.some((manager) => !manager)) {
    throw new Error("Chaque source CZML doit créer son manager « principal ».");
  }
  managers.forEach(function (manager) {
    manager.setEllipsoidOcclusion(false);
  });

  function synchronize() {
    const time = viewer.clock.currentTime;
    captured.forEach(function (visualizer) {
      visualizer.update(time);
    });
    managers.forEach(function (manager) {
      manager.setEllipsoidOcclusion(false);
    });
    return time;
  }

  const sensors = captured.map(function (visualizer) {
    return visualizer.getSensors()[0];
  });
  if (captured.length !== 2 || sensors.some((sensor) => !sensor)) {
    throw new Error("Les deux visualizers CZML doivent créer un senseur.");
  }

  window.__collections = {
    viewer: viewer,
    wall: wall,
    get managers() {
      return managers;
    },
    snapshot: function () {
      const time = synchronize();
      return {
        visualizers: captured.length,
        managersDistinct: managers[0] !== managers[1],
        versions: managers.map(function (manager) {
          return manager.version.entities;
        }),
        views: sensors.map(function (sensor) {
          const view = sensor.viewOf(targetPosition, {
            time: time,
            inverseRadii: Ellipsoid.WGS84.oneOverRadii,
            targetId: "target",
            includeOccludedVolume: true,
          });
          if (!view) {
            return null;
          }
          return {
            occluded: view.occluded,
            kind: view.occludedBy ? view.occludedBy.kind : null,
            id: view.occludedBy ? view.occludedBy.id : null,
          };
        }),
      };
    },
    attach: function (index) {
      return managers[index].attachEntityCollection(viewer.entities);
    },
    detach: function (index) {
      return managers[index].detachEntityCollection(viewer.entities);
    },
    collision: function () {
      const duplicate = {
        id: "wall",
        definitionChanged: new Event(),
        position: wall.position,
        box: wall.box,
      };
      const collection = {
        values: [duplicate],
        collectionChanged: new Event(),
      };
      const before = managers[0]._registry.getCount();
      let message = null;
      try {
        managers[0].attachEntityCollection(collection);
      } catch (error) {
        message = error.message;
      }
      return {
        message: message,
        countBefore: before,
        countAfter: managers[0]._registry.getCount(),
      };
    },
  };
  window.__collectionsState.ready = true;
}

main().catch(function (error) {
  window.__collectionsState.error = String(
    error && error.message ? error.message : error,
  );
});
