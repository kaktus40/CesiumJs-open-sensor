import { CzmlDataSource, DataSourceDisplay, Event, TimeInterval } from "cesium";
import {
  processDetailedSensor,
  processSensorManager,
  getManagerOptions,
  initialize,
  reset,
} from "../src/dataSources/czml.js";
import { DetailedSensorGraphics } from "../src/dataSources/DetailedSensorGraphics.js";
import { DetailedSensorVisualizer } from "../src/dataSources/DetailedSensorVisualizer.js";

function makeEntity(id) {
  return {
    id: id,
    addProperty: function (name) {
      this[name] = undefined;
    },
  };
}

describe("czml processDetailedSensor", function () {
  const originalProcessPacketData = CzmlDataSource.processPacketData;

  function capture() {
    const calls = [];
    CzmlDataSource.processPacketData = function (
      type,
      target,
      propertyName,
      value,
      interval,
      sourceUri,
      entityCollection,
    ) {
      calls.push({
        type,
        target,
        propertyName,
        value,
        interval,
        sourceUri,
        entityCollection,
      });
    };
    return calls;
  }

  afterEach(function () {
    CzmlDataSource.processPacketData = originalProcessPacketData;
  });

  it("does nothing without openSensor_sensor", function () {
    const calls = capture();
    processDetailedSensor(makeEntity("e"), { id: "e" }, [], "test.czml");
    expect(calls.length).toBe(0);
  });

  it("creates DetailedSensorGraphics and processes declared keys", function () {
    const calls = capture();
    const entity = makeEntity("e");
    processDetailedSensor(
      entity,
      {
        openSensor_sensor: {
          type: "conic",
          outerHalfAngle: 0.3,
          zMax: 500.0,
          showVolume: true,
          lod: 1,
          unknown: 7,
        },
      },
      [],
      "test.czml",
    );
    expect(entity.detailedSensor instanceof DetailedSensorGraphics).toBe(true);
    const names = calls.map(function (call) {
      return call.propertyName;
    });
    expect(names.indexOf("outerHalfAngle") >= 0).toBe(true);
    expect(names.indexOf("zMax") >= 0).toBe(true);
    expect(names.indexOf("unknown")).toBe(-1);
    const angle = calls.find(function (call) {
      return call.propertyName === "outerHalfAngle";
    });
    expect(angle.type).toBe(Number);
    const visible = calls.find(function (call) {
      return call.propertyName === "showVolume";
    });
    expect(visible.type).toBe(Boolean);
  });

  it("traite les champs antenna et omni sous la même clé CZML", function () {
    const calls = capture();
    const entity = makeEntity("e");
    processDetailedSensor(
      entity,
      {
        openSensor_sensor: {
          type: "antenna",
          horizontalHalfAngle: 0.8,
          verticalHalfAngle: 0.4,
          sideLobeCount: 2,
          sideLobeRatio: 0.35,
          frontToBackRatio: 0.25,
          azimuth: 0.1,
          tilt: 1.2,
          unknown: 7,
        },
      },
      [],
      "test.czml",
    );
    const names = calls.map(function (call) {
      return call.propertyName;
    });
    [
      "type",
      "horizontalHalfAngle",
      "verticalHalfAngle",
      "sideLobeCount",
      "sideLobeRatio",
      "frontToBackRatio",
      "azimuth",
      "tilt",
    ].forEach(function (key) {
      expect(names.indexOf(key) >= 0).toBe(true);
    });
    expect(names.indexOf("unknown")).toBe(-1);
    const count = calls.find(function (call) {
      return call.propertyName === "sideLobeCount";
    });
    expect(count.type).toBe(Number);
    expect(count.value).toBe(2);

    calls.length = 0;
    processDetailedSensor(
      makeEntity("o"),
      { openSensor_model: { type: "omni", verticalHalfAngle: 0.3 } },
      [],
      "test.czml",
    );
    const omniNames = calls.map(function (call) {
      return call.propertyName;
    });
    expect(omniNames.indexOf("type") >= 0).toBe(true);
    expect(omniNames.indexOf("verticalHalfAngle") >= 0).toBe(true);
    expect(
      calls.find(function (call) {
        return call.propertyName === "verticalHalfAngle";
      }).type,
    ).toBe(Number);
  });

  it("assigns contour and exclusion arrays directly", function () {
    const calls = capture();
    const contours = [
      [
        { clock: 0.0, elevation: 0.4 },
        { clock: 1.0, elevation: 0.4 },
        { clock: 1.0, elevation: 0.8 },
      ],
    ];
    const entity = makeEntity("e");
    processDetailedSensor(
      entity,
      {
        openSensor_model: {
          contours: contours,
          excludedEntityIds: ["wall"],
        },
      },
      [],
      "test.czml",
    );
    expect(entity.detailedSensor.contours.getValue()).toBe(contours);
    expect(entity.detailedSensor.excludedEntityIds.getValue()[0]).toBe("wall");
    expect(calls.length).toBe(0);
  });

  it("carries the interval to scalar properties", function () {
    const calls = capture();
    processDetailedSensor(
      makeEntity("e"),
      {
        openSensor_sensor: {
          outerHalfAngle: 0.3,
          interval: "2020-01-01/2020-01-02",
        },
      },
      [],
      "test.czml",
    );
    expect(calls[0].interval instanceof TimeInterval).toBe(true);
    expect(calls[0].sourceUri).toBe("test.czml");
  });
});

describe("czml manager schema", function () {
  beforeEach(function () {
    reset();
  });

  afterEach(function () {
    reset();
  });

  it("ignores packets without openSensor_manager", function () {
    const collection = { values: [] };
    processSensorManager({}, { id: "m" }, collection);
    expect(getManagerOptions(collection)).toBe(undefined);
  });

  it("keeps only the three global booleans, per collection", function () {
    const first = { values: [] };
    const second = { values: [] };
    processSensorManager(
      {},
      {
        openSensor_manager: {
          ellipsoid: false,
          terrain: true,
          tiles3D: true,
          unrelated: 1,
        },
      },
      first,
    );
    const options = getManagerOptions(first);
    expect(options.ellipsoid).toBe(false);
    expect(options.terrain).toBe(true);
    expect(options.tiles3D).toBe(true);
    expect(options.unrelated).toBe(undefined);
    expect(getManagerOptions(second)).toBe(undefined);
  });

  it("registers both new updaters", function () {
    reset();
    initialize();
    expect(CzmlDataSource.updaters.indexOf(processDetailedSensor) >= 0).toBe(
      true,
    );
    expect(CzmlDataSource.updaters.indexOf(processSensorManager) >= 0).toBe(
      true,
    );
    reset();
  });

  it("adds a DetailedSensorVisualizer to the display", function () {
    reset();
    const original = DataSourceDisplay.defaultVisualizersCallback;
    DataSourceDisplay.defaultVisualizersCallback = function () {
      return [];
    };
    initialize();
    const scene = { primitives: [] };
    const visualizers = DataSourceDisplay.defaultVisualizersCallback(
      scene,
      undefined,
      {
        entities: { values: [], collectionChanged: new Event() },
      },
    );
    const found = visualizers.some(function (visualizer) {
      return visualizer instanceof DetailedSensorVisualizer;
    });
    DataSourceDisplay.defaultVisualizersCallback = original;
    reset();
    expect(found).toBe(true);
  });

  it("libère les options de manager à la destruction du visualizer", function () {
    reset();
    const original = DataSourceDisplay.defaultVisualizersCallback;
    DataSourceDisplay.defaultVisualizersCallback = function () {
      return [];
    };
    initialize();
    const scene = { primitives: [] };
    const entities = { values: [], collectionChanged: new Event() };
    processSensorManager(
      {},
      { openSensor_manager: { terrain: true } },
      entities,
    );
    expect(getManagerOptions(entities).terrain).toBe(true);
    const visualizers = DataSourceDisplay.defaultVisualizersCallback(
      scene,
      undefined,
      { entities: entities },
    );
    const found = visualizers.find(function (visualizer) {
      return visualizer instanceof DetailedSensorVisualizer;
    });
    found.destroy();
    expect(getManagerOptions(entities)).toBe(undefined);
    DataSourceDisplay.defaultVisualizersCallback = original;
    reset();
  });

  it("signale une scène sans viewer sans appliquer de résolution", function () {
    reset();
    const original = DataSourceDisplay.defaultVisualizersCallback;
    DataSourceDisplay.defaultVisualizersCallback = function () {
      return [];
    };
    const registeredScene = { primitives: [] };
    const viewer = { scene: registeredScene, resolutionScale: 1.0 };
    initialize(viewer);
    const otherScene = { primitives: [] };
    const visualizers = DataSourceDisplay.defaultVisualizersCallback(
      otherScene,
      undefined,
      {
        entities: { values: [], collectionChanged: new Event() },
      },
    );
    const found = visualizers.find(function (visualizer) {
      return visualizer instanceof DetailedSensorVisualizer;
    });
    expect(found.viewerMissingForScene).toBe(true);
    found.renderQuality = "PERFORMANCE";
    expect(viewer.resolutionScale).toBe(1.0);
    DataSourceDisplay.defaultVisualizersCallback = original;
    reset();
  });

  it("transmet le viewer au visualizer CZML quand initialize le reçoit", function () {
    reset();
    const original = DataSourceDisplay.defaultVisualizersCallback;
    let registered;
    DataSourceDisplay.defaultVisualizersCallback = function () {
      return [];
    };
    const scene = { primitives: [] };
    const viewer = { scene: scene, resolutionScale: 1.0 };
    initialize(viewer);
    const visualizers = DataSourceDisplay.defaultVisualizersCallback(
      scene,
      undefined,
      {
        entities: { values: [], collectionChanged: new Event() },
      },
    );
    registered = visualizers.find(function (visualizer) {
      return visualizer instanceof DetailedSensorVisualizer;
    });
    registered.renderQuality = "PERFORMANCE";
    DataSourceDisplay.defaultVisualizersCallback = original;
    const scale = viewer.resolutionScale;
    reset();
    expect(scale).toBe(0.5);
  });
});
