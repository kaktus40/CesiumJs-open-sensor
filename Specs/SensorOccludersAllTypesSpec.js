import { Cartesian3, ConstantPositionProperty, Event, Matrix4 } from "cesium";

import { DetailedSensor } from "../src/core/DetailedSensor.js";
import { SensorManager } from "../src/core/SensorManager.js";

const HALF_PI = Math.PI / 2.0;

function pointAt(clock, elevation, distance) {
  return new Cartesian3(
    distance * Math.cos(elevation) * Math.cos(clock),
    distance * Math.cos(elevation) * Math.sin(clock),
    distance * Math.sin(elevation),
  );
}

function makeEntity(id, position) {
  return {
    id: id,
    definitionChanged: new Event(),
    position: new ConstantPositionProperty(position),
    computeModelMatrix: () => Matrix4.fromTranslation(position),
    box: { dimensions: new Cartesian3(100.0, 100.0, 100.0) },
  };
}

const cases = [
  {
    name: "conique",
    elevation: HALF_PI - 0.1,
    create: () =>
      DetailedSensor.conic({
        modelMatrix: Matrix4.IDENTITY,
        outerHalfAngle: 0.35,
        zMax: 1000.0,
        lod: 2,
      }),
  },
  {
    name: "rectangulaire",
    elevation: HALF_PI - 0.1,
    create: () =>
      DetailedSensor.rectangular({
        modelMatrix: Matrix4.IDENTITY,
        xHalfAngle: 0.2,
        yHalfAngle: 0.2,
        zMax: 1000.0,
        lod: 2,
      }),
  },
  {
    name: "détaillé",
    elevation: HALF_PI - 0.1,
    create: () =>
      new DetailedSensor({
        conic: { elevationMin: 0.2, elevationMax: HALF_PI - 1e-6 },
        modelMatrix: Matrix4.IDENTITY,
        zMax: 1000.0,
        lod: 2,
      }),
  },
  {
    name: "antenne",
    elevation: HALF_PI - Math.PI / 12.0,
    create: () =>
      DetailedSensor.antenna({
        modelMatrix: Matrix4.IDENTITY,
        horizontalHalfAngle: Math.PI / 3.0,
        verticalHalfAngle: Math.PI / 6.0,
        zMax: 1000.0,
        lod: 2,
      }),
  },
  {
    name: "omni",
    elevation: Math.PI / 12.0,
    create: () =>
      DetailedSensor.omni({
        modelMatrix: Matrix4.IDENTITY,
        zMax: 1000.0,
        lod: 2,
      }),
  },
];

describe("Tous les types de senseurs avec les occulteurs du manager", function () {
  cases.forEach(function (entry) {
    it(`${entry.name} : addOccluder() alimente viewOf()`, function () {
      const clock = 0.2;
      const target = pointAt(clock, entry.elevation, 800.0);
      const wall = makeEntity("wall", pointAt(clock, entry.elevation, 400.0));
      const manager = new SensorManager({ ellipsoid: false });
      const sensor = entry.create();

      manager.addSensor(sensor);
      manager.addOccluder(wall);
      manager.update(1000.0);

      expect(sensor.viewOf(target)).toBeNull();
      const view = sensor.viewOf(target, { includeOccludedVolume: true });
      expect(view).not.toBeNull();
      expect(view.sensor).toBe(sensor);
      expect(view.inVolume).toBe(true);
      expect(view.occluded).toBe(true);
      expect(view.occludedBy.kind).toBe("entity");
      expect(view.occludedBy.id).toBe("wall");
      expect(view.distance).toBeLessThan(400.0);

      manager.removeOccluder(wall);
      const restored = sensor.viewOf(target);
      expect(restored).not.toBeNull();
      expect(restored.occluded).toBe(false);
      manager.destroy();
    });
  });
});
