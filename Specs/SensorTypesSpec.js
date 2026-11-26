import { getCesium } from "../src/cesium.js";
import {
  ATLAS_PROJECTION,
  DetailedSensor,
  SENSOR_TYPE,
} from "../src/core/DetailedSensor.js";
import { cylinderIntersectsSphere } from "../src/core/SensorBounds.js";
import { createSensorPattern } from "../src/core/SensorPattern.js";

describe("DetailedSensor (5 formes) & SensorBounds", function () {
  it("constructs all 5 sensor families with proper bounds and projection", function () {
    const conic = DetailedSensor.conic({
      id: "c1",
      outerHalfAngle: 0.35,
      innerHalfAngle: 0.05,
      zMax: 10000.0,
    });
    expect(conic.type).toBe(SENSOR_TYPE.CONIC);
    expect(conic.projection).toBe(ATLAS_PROJECTION.ANGULAR);
    expect(conic.bounds.radius).toBeGreaterThan(3000.0);

    const rect = DetailedSensor.rectangular({
      id: "r1",
      xHalfAngle: 0.3,
      yHalfAngle: 0.2,
      zMax: 12000.0,
    });
    expect(rect.type).toBe(SENSOR_TYPE.RECTANGULAR);
    expect(rect.bounds.radius).toBeGreaterThan(3500.0);

    const antenna = DetailedSensor.antenna({
      id: "a1",
      horizontalHalfAngle: Math.PI / 4,
      verticalHalfAngle: 0.4,
      sideLobeCount: 1,
      sideLobeRatio: 0.35,
      frontToBackRatio: 0.25,
      zMax: 25000.0,
      attenuationRadius: 12000.0,
    });
    expect(antenna.type).toBe(SENSOR_TYPE.ANTENNA);
    expect(antenna.attenuationRadius).toBe(12000.0);
    // Lobe principal (clock=0) et lobe arrière (clock=π) dans le motif
    expect(antenna.pattern.contains(0.0, Math.PI / 2 - 0.1)).toBe(true);
    expect(antenna.pattern.contains(Math.PI, Math.PI / 2 - 0.05)).toBe(true);

    const omni = DetailedSensor.omni({
      id: "o1",
      verticalHalfAngle: Math.PI / 6,
      zMax: 20000.0,
    });
    expect(omni.type).toBe(SENSOR_TYPE.OMNI);
    expect(omni.projection).toBe(ATLAS_PROJECTION.OCTAHEDRAL);
    expect(omni.bounds.radius).toBe(20000.0);
    expect(omni.bounds.maxDistance).toBeLessThan(30000.0);
    expect(omni.pattern.contains(1.23, 0.2)).toBe(true);
    expect(omni.pattern.contains(1.23, 1.0)).toBe(false);

    const arbitrary = new DetailedSensor({
      id: "p1",
      pattern: createSensorPattern([
        [
          { clock: 0.0, elevation: 0.3 },
          { clock: 1.5, elevation: 0.3 },
          { clock: 1.5, elevation: 1.2 },
          { clock: 0.0, elevation: 1.2 },
        ],
      ]),
      zMax: 5000.0,
    });
    expect(arbitrary.type).toBe(SENSOR_TYPE.ARBITRARY);
    expect(arbitrary.pattern.contains(0.75, 0.75)).toBe(true);
    expect(arbitrary.pattern.contains(2.5, 0.75)).toBe(false);

    for (const s of [conic, rect, antenna, omni, arbitrary]) {
      s.destroy();
      expect(s.isDestroyed()).toBe(true);
    }
  });

  it("rejects invalid angles, bounds, and LOD tiers", function () {
    expect(() =>
      DetailedSensor.conic({ outerHalfAngle: Math.PI / 2, zMax: 1000 }),
    ).toThrow();
    expect(() =>
      DetailedSensor.conic({
        outerHalfAngle: 0.3,
        innerHalfAngle: 0.3,
        zMax: 1000,
      }),
    ).toThrow();
    expect(() =>
      DetailedSensor.rectangular({ xHalfAngle: 0.2, yHalfAngle: 0.2 }),
    ).toThrow();
    expect(() =>
      DetailedSensor.omni({ verticalHalfAngle: 0.0, zMax: 1000 }),
    ).toThrow();
    expect(() =>
      DetailedSensor.conic({ outerHalfAngle: 0.3, zMax: 1000, lod: 5 }),
    ).toThrow();
  });

  it("updates modelMatrix in place and tracks version/dirty without recreation", function () {
    const { Cartesian3, Matrix4 } = getCesium();
    const sensor = DetailedSensor.conic({ outerHalfAngle: 0.3, zMax: 5000 });
    sensor.clearDirty();
    const v0 = sensor.version;
    expect(sensor.dirty).toBe(false);

    const nextMatrix = Matrix4.fromTranslation(
      new Cartesian3(1000.0, 2000.0, 3000.0),
    );
    sensor.setModelMatrix(nextMatrix);
    expect(sensor.dirty).toBe(true);
    expect(sensor.version).toBe(v0 + 1);
    expect(sensor.origin.x).toBe(1000.0);
    expect(sensor.origin.y).toBe(2000.0);
    expect(sensor.origin.z).toBe(3000.0);

    // Même matrice : pas d'invalidation inutile
    sensor.clearDirty();
    sensor.setModelMatrix(nextMatrix);
    expect(sensor.dirty).toBe(false);
    sensor.destroy();
  });

  it("rasterizes pattern masks for both angular and octahedral projections and tests BDV", function () {
    const omni = DetailedSensor.omni({
      verticalHalfAngle: Math.PI / 4,
      zMax: 1000.0,
    });
    const octMask = omni.pattern.rasterizeMask(32, 32, "octahedral");
    let insideCount = 0;
    for (let i = 0; i < octMask.length; i++) {
      insideCount += octMask[i];
    }
    expect(insideCount).toBeGreaterThan(50);
    expect(insideCount).toBeLessThan(octMask.length);

    const conic = DetailedSensor.conic({ outerHalfAngle: 0.4, zMax: 1000.0 });
    expect(
      cylinderIntersectsSphere(conic.bounds, { x: 0, y: 0, z: 500 }, 10),
    ).toBe(true);
    expect(
      cylinderIntersectsSphere(conic.bounds, { x: 0, y: 0, z: 1500 }, 10),
    ).toBe(false);
    expect(
      cylinderIntersectsSphere(
        conic.bounds,
        { x: conic.bounds.radius + 100, y: 0, z: 500 },
        10,
      ),
    ).toBe(false);

    omni.destroy();
    conic.destroy();
  });
});
