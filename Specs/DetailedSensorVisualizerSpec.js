import { Cartesian3, ConstantProperty, Event, JulianDate } from "cesium";
import { DetailedSensorVisualizer } from "../src/dataSources/DetailedSensorVisualizer.js";
import { DetailedSensorGraphics } from "../src/dataSources/DetailedSensorGraphics.js";
import { DetailedSensor } from "../src/core/DetailedSensor.js";
import { AntennaDetailedSensor } from "../src/core/SensorTypes.js";
import { SensorManager } from "../src/core/SensorManager.js";

const time = JulianDate.now();

function makeCollection() {
  const collection = {
    values: [],
    collectionChanged: new Event(),
    getById: function (id) {
      return collection.values.find(function (entity) {
        return entity.id === id;
      });
    },
  };
  return collection;
}

function makeEntity(id, options) {
  const entity = {
    id: id,
    show: true,
    position: new ConstantProperty(Cartesian3.ZERO),
    detailedSensor: new DetailedSensorGraphics(
      Object.assign({ zMin: 0.0, zMax: 1000.0 }, options),
    ),
  };
  return entity;
}

function makeVisualizer(collection, options) {
  return new DetailedSensorVisualizer(undefined, collection, options);
}

describe("DetailedSensorVisualizer", function () {
  it("pilote resolutionScale selon la qualité quand un viewer est fourni", function () {
    const collection = makeCollection();
    const viewer = {
      resolutionScale: 1.0,
      resizeCalls: 0,
      resize: function () {
        this.resizeCalls++;
      },
    };
    const visualizer = makeVisualizer(collection, {
      viewer: viewer,
      renderQuality: "PERFORMANCE",
    });
    expect(viewer.resolutionScale).toBe(0.5);
    expect(viewer.resizeCalls).toBe(1);

    visualizer.renderQuality = "PERFORMANCE_MAX";
    expect(viewer.resolutionScale).toBe(0.25);
    expect(viewer.resizeCalls).toBe(2);

    visualizer.renderQuality = "HIGH";
    expect(viewer.resolutionScale).toBe(1.0);
    expect(viewer.resizeCalls).toBe(3);

    visualizer.renderQuality = "AUTO";
    expect(viewer.resolutionScale).toBe(1.0);
    expect(viewer.resizeCalls).toBe(3);
    visualizer.destroy();
  });

  it("laisse resolutionScale intact sans viewer ou qualité explicite", function () {
    const collection = makeCollection();
    const viewer = {
      resolutionScale: 0.75,
      resizeCalls: 0,
      resize: function () {
        this.resizeCalls++;
      },
    };
    const visualizer = makeVisualizer(collection, { viewer: viewer });
    expect(viewer.resolutionScale).toBe(0.75);
    expect(viewer.resizeCalls).toBe(0);
    visualizer.renderQuality = "PERFORMANCE";
    expect(viewer.resolutionScale).toBe(0.5);
    expect(viewer.resizeCalls).toBe(1);
    visualizer.destroy();
  });

  it("restaure resolutionScale à la destruction sans écraser un réglage externe", function () {
    const collection = makeCollection();
    const viewer = {
      resolutionScale: 0.75,
      resizeCalls: 0,
      resize: function () {
        this.resizeCalls++;
      },
    };
    const visualizer = makeVisualizer(collection, {
      viewer: viewer,
      renderQuality: "PERFORMANCE",
    });
    expect(viewer.resolutionScale).toBe(0.5);
    visualizer.destroy();
    expect(viewer.resolutionScale).toBe(0.75);
    expect(viewer.resizeCalls).toBe(2);

    const otherViewer = {
      resolutionScale: 1.0,
      resizeCalls: 0,
      resize: function () {
        this.resizeCalls++;
      },
    };
    const other = makeVisualizer(makeCollection(), {
      viewer: otherViewer,
      renderQuality: "PERFORMANCE",
    });
    otherViewer.resolutionScale = 0.8;
    other.destroy();
    expect(otherViewer.resolutionScale).toBe(0.8);
    expect(otherViewer.resizeCalls).toBe(1);
  });

  it("ne restaure resolutionScale qu'au dernier visualizer propriétaire", function () {
    const viewer = {
      resolutionScale: 1.0,
      resizeCalls: 0,
      resize: function () {
        this.resizeCalls++;
      },
    };
    const first = makeVisualizer(makeCollection(), {
      viewer: viewer,
      renderQuality: "PERFORMANCE",
    });
    const second = makeVisualizer(makeCollection(), {
      viewer: viewer,
      renderQuality: "PERFORMANCE_MAX",
    });
    expect(viewer.resolutionScale).toBe(0.25);

    first.destroy();
    expect(viewer.resolutionScale).toBe(0.25);
    second.destroy();
    expect(viewer.resolutionScale).toBe(1.0);

    const viewerSame = {
      resolutionScale: 1.0,
      resizeCalls: 0,
      resize: function () {
        this.resizeCalls++;
      },
    };
    const third = makeVisualizer(makeCollection(), {
      viewer: viewerSame,
      renderQuality: "PERFORMANCE",
    });
    const fourth = makeVisualizer(makeCollection(), {
      viewer: viewerSame,
      renderQuality: "PERFORMANCE",
    });
    third.destroy();
    expect(viewerSame.resolutionScale).toBe(0.5);
    fourth.destroy();
    expect(viewerSame.resolutionScale).toBe(1.0);
  });

  it("expose le diagnostic de scène sans viewer sans modifier la résolution", function () {
    const viewer = { resolutionScale: 0.75, resize: function () {} };
    const visualizer = makeVisualizer(makeCollection(), {
      viewer: viewer,
      viewerMissingForScene: true,
    });
    expect(visualizer.viewerMissingForScene).toBe(true);
    expect(viewer.resolutionScale).toBe(0.75);
    expect(makeVisualizer(makeCollection()).viewerMissingForScene).toBe(false);
    visualizer.destroy();
    expect(viewer.resolutionScale).toBe(0.75);
  });

  it("registers entities as sensors in their manager", function () {
    const collection = makeCollection();
    const visualizer = makeVisualizer(collection, {
      getManagerOptions: function () {
        return { terrain: true };
      },
    });
    const entity = makeEntity("s1", { outerHalfAngle: 0.3 });
    collection.values.push(entity);
    visualizer.update(time);

    const sensors = visualizer.getSensors();
    expect(sensors.length).toBe(1);
    expect(visualizer.getVolumes().length).toBe(1);
    expect(sensors[0] instanceof DetailedSensor).toBe(true);
    const manager = visualizer.getManager();
    expect(manager instanceof SensorManager).toBe(true);
    expect(manager.getOcclusionOptions().terrain).toBe(true);
    expect(manager.getOcclusionOptions().ellipsoid).toBe(true);
    expect(sensors[0].getMesh().indices.length > 0).toBe(true);
    visualizer.destroy();
  });

  it("keeps a sensor while its signature is unchanged", function () {
    const collection = makeCollection();
    const visualizer = makeVisualizer(collection);
    const entity = makeEntity("s1", { outerHalfAngle: 0.3 });
    collection.values.push(entity);
    visualizer.update(time);
    const sensor = visualizer.getSensors()[0];
    const version = sensor.getMeshVersion();
    visualizer.update(time);
    expect(visualizer.getSensors()[0]).toBe(sensor);
    expect(visualizer.getSensors()[0].getMeshVersion()).toBe(version);
    visualizer.destroy();
  });

  it("replaces a sensor when its graphics change", function () {
    const collection = makeCollection();
    const visualizer = makeVisualizer(collection);
    const entity = makeEntity("s1", { outerHalfAngle: 0.3 });
    collection.values.push(entity);
    visualizer.update(time);
    const sensor = visualizer.getSensors()[0];
    entity.detailedSensor.zMax = 2000.0;
    visualizer.update(time);
    expect(visualizer.getSensors()[0]).not.toBe(sensor);
    expect(visualizer.getSensors()[0].zMax).toBe(2000.0);
    visualizer.destroy();
  });

  it("reconstruit un senseur d'antenne quand ses lobes changent", function () {
    const collection = makeCollection();
    const visualizer = makeVisualizer(collection);
    const entity = makeEntity("s1", {
      type: "antenna",
      horizontalHalfAngle: 0.8,
      verticalHalfAngle: 0.4,
      sideLobeCount: 1,
    });
    collection.values.push(entity);
    visualizer.update(time);
    const sensor = visualizer.getSensors()[0];
    expect(sensor instanceof AntennaDetailedSensor).toBe(true);
    expect(sensor.sideLobeCount).toBe(1);

    visualizer.update(time);
    expect(visualizer.getSensors()[0]).toBe(sensor);

    entity.detailedSensor.sideLobeCount = 2;
    visualizer.update(time);
    expect(visualizer.getSensors()[0]).not.toBe(sensor);
    expect(visualizer.getSensors()[0].sideLobeCount).toBe(2);
    visualizer.destroy();
  });

  it("uses managerId and excludedEntityIds by reference", function () {
    const collection = makeCollection();
    const visualizer = makeVisualizer(collection);
    const excluded = makeEntity("wall", { outerHalfAngle: 0.2 });
    const entity = makeEntity("s1", {
      outerHalfAngle: 0.3,
      managerId: "alpha",
      excludedEntityIds: ["wall"],
    });
    collection.values.push(excluded, entity);
    visualizer.update(time);
    const manager = visualizer.getManager("alpha");
    expect(manager instanceof SensorManager).toBe(true);
    expect(manager.getSensors().length).toBe(1);
    visualizer.destroy();
  });

  it("ignores hidden or graphics-less entities", function () {
    const collection = makeCollection();
    const visualizer = makeVisualizer(collection);
    const hidden = makeEntity("hidden", { outerHalfAngle: 0.3 });
    hidden.show = false;
    const plain = { id: "plain", show: true, position: hidden.position };
    collection.values.push(hidden, plain);
    visualizer.update(time);
    expect(visualizer.getSensors().length).toBe(0);
    visualizer.destroy();
  });

  it("removes sensors for entities removed from the collection", function () {
    const collection = makeCollection();
    const visualizer = makeVisualizer(collection);
    const entity = makeEntity("s1", { outerHalfAngle: 0.3 });
    collection.values.push(entity);
    visualizer.update(time);
    expect(visualizer.getSensors().length).toBe(1);
    collection.values.length = 0;
    collection.collectionChanged.raiseEvent(collection, [], [entity], []);
    expect(visualizer.getSensors().length).toBe(0);
    visualizer.destroy();
  });

  it("ignores updates after destroy", function () {
    const collection = makeCollection();
    const visualizer = makeVisualizer(collection);
    const entity = makeEntity("s1", { outerHalfAngle: 0.3 });
    collection.values.push(entity);
    visualizer.update(time);
    visualizer.destroy();
    expect(visualizer.isDestroyed()).toBe(true);
    visualizer.update(time);
    expect(visualizer.getSensors().length).toBe(0);
  });
});
