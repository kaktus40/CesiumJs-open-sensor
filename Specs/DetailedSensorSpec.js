import { Cartesian3, Matrix4 } from "cesium";
import { DetailedSensor, SENSOR_LOD } from "../src/core/DetailedSensor.js";

function makeSensor(options) {
  return new DetailedSensor(
    Object.assign(
      {
        conic: { elevationMin: 0.2, elevationMax: 1.0 },
        zMin: 0.0,
        zMax: 1000.0,
        modelMatrix: Matrix4.IDENTITY,
        lod: 2,
      },
      options,
    ),
  );
}

describe("DetailedSensor", function () {
  it("derives its origin, axis and BDV from the model matrix", function () {
    const matrix = Matrix4.fromTranslation(new Cartesian3(10, 20, 30));
    const sensor = makeSensor({ modelMatrix: matrix, maxRadius: 2000 });
    expect(sensor.origin.x).toBe(10);
    expect(sensor.origin.y).toBe(20);
    expect(sensor.origin.z).toBe(30);
    expect(sensor.axis.z).toBeCloseTo(1, 6);
    expect(sensor.bounds.radius).toBe(2000);
    expect(sensor.dirty).toBe(true);
  });

  it("expose une visibilité explicite, active par défaut", function () {
    expect(makeSensor().show).toBe(true);
    expect(makeSensor({ show: true }).show).toBe(true);
    expect(makeSensor({ show: false }).show).toBe(false);
  });

  it("rejects unknown LOD levels", function () {
    const sensor = makeSensor();
    expect(function () {
      sensor.lod = 7;
    }).toThrow();
    expect(Object.keys(SENSOR_LOD).length).toBe(3);
  });

  it("computes a non-empty mesh lazily", function () {
    const sensor = makeSensor();
    expect(sensor.getMesh().indices.length).toBe(0);
    expect(sensor.update(1000)).toBe(true);
    const mesh = sensor.getMesh();
    expect(mesh.positions.length > 0).toBe(true);
    expect(mesh.indices.length > 0).toBe(true);
    expect(mesh.vertexCount).toBeGreaterThan(0);
    expect(sensor.dirty).toBe(false);
    expect(sensor.update(1000)).toBe(false);
  });

  it("garde la version si le contenu est identique et la change si la géométrie change", function () {
    const sensor = makeSensor();
    sensor.update(1000);
    const first = sensor.getMeshVersion();

    // Une invalidation sans changement de contenu republie le même maillage :
    // la version, garde de reconstruction du volume, reste stable.
    sensor.setVersions({ entities: 1, terrain: 0 });
    expect(sensor.dirty).toBe(true);
    sensor.update(1000);
    expect(sensor.getMeshVersion()).toBe(first);

    sensor.lod = 0;
    expect(sensor.dirty).toBe(true);
    sensor.update(1000);
    expect(sensor.stats.rays).toBe(129 * 33);
    expect(sensor.getMeshVersion()).not.toBe(first);
  });

  it("stops a beam at the first occluder", function () {
    const sensor = makeSensor();
    const descriptor = {
      id: "occ",
      kind: "ellipsoid",
      inverseMatrix: Matrix4.fromTranslation(new Cartesian3(0, 0, -500)),
      radii: new Cartesian3(100, 100, 100),
      boundingSphere: { center: new Cartesian3(0, 0, 500), radius: 100 },
    };
    sensor.setOccluders([descriptor]);
    sensor._beginScan();
    expect(sensor.stats.candidates).toBe(1);
    const hit = sensor._firstHit(Cartesian3.UNIT_Z, 1000.0);
    expect(hit).not.toBeNull();
    expect(hit).toBeGreaterThan(300);
    expect(hit).toBeLessThan(500);
  });

  it("completes an incremental scan across several frames", function () {
    const sensor = makeSensor({ timeBudgetMs: 0.001 });
    let updates = 0;
    while (sensor.update() === false && updates < 1000) {
      updates++;
    }
    expect(updates).toBeGreaterThan(0);
    expect(sensor.dirty).toBe(false);
    expect(sensor.getMesh().indices.length > 0).toBe(true);
  });
});
