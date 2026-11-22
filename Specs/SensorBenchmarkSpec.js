import {
  Cartesian3,
  ConstantProperty,
  Math as CesiumMath,
  Matrix4,
} from "cesium";
import { DetailedSensor } from "../src/core/DetailedSensor.js";
import { SensorManager } from "../src/core/SensorManager.js";

const COUNT = 500;
const BUDGET_MS = 2.0;
const ELEVATION_MIN = 0.3;
const ELEVATION_MAX = CesiumMath.PI_OVER_TWO - 1e-6;

function makeSensor(index, lod) {
  const origin = new Cartesian3(
    (index % 25) * 1000.0,
    Math.floor(index / 25) * 1000.0,
    0.0,
  );
  return new DetailedSensor({
    conic: { elevationMin: ELEVATION_MIN, elevationMax: ELEVATION_MAX },
    zMin: 0.0,
    zMax: 10000.0,
    modelMatrix: Matrix4.fromTranslation(origin),
    lod: lod,
  });
}

function allComplete(sensors) {
  for (let i = 0; i < sensors.length; i++) {
    if (sensors[i].dirty) {
      return false;
    }
  }
  return true;
}

function makeWall() {
  const position = new Cartesian3(0.0, 0.0, 400.0);
  return {
    id: "wall",
    position: new ConstantProperty(position),
    ellipsoid: { radii: new Cartesian3(100.0, 100.0, 100.0) },
    computeModelMatrix: function () {
      return Matrix4.fromTranslation(position);
    },
  };
}

describe("SensorManager benchmark (P11.10)", function () {
  it("quantifie le coût CPU du cache par LOD", function () {
    const rays = Object.create(null);
    const times = Object.create(null);
    [2, 1, 0].forEach(function (lod) {
      const sensor = makeSensor(0, lod);
      const started = performance.now();
      sensor.update(Infinity);
      times[lod] = performance.now() - started;
      rays[lod] = sensor.stats.rays;
    });

    // Le nombre de faisceaux est déterministe : il fixe le coût asymptotique
    // indépendamment de la vitesse de la machine de test.
    expect(rays[2]).toBe(33 * 9);
    expect(rays[1]).toBe(65 * 17);
    expect(rays[0]).toBe(129 * 33);
    expect(rays[2] < rays[1] && rays[1] < rays[0]).toBe(true);
    console.log(
      "P11.10 coût CPU (ms) — LOD2: " +
        times[2].toFixed(2) +
        ", LOD1: " +
        times[1].toFixed(2) +
        ", LOD0: " +
        times[0].toFixed(2),
    );
  });

  it("étale 500 volumes LOD 2 sur des frames bornées, par priorité BDV", function () {
    const sensors = [];
    for (let i = 0; i < COUNT; i++) {
      sensors.push(makeSensor(i, 2));
    }
    const manager = new SensorManager();
    sensors.forEach(function (sensor) {
      manager.addSensor(sensor);
    });
    manager.setCamera({ positionWC: new Cartesian3(0.0, 0.0, 0.0) });

    const cameraPosition = new Cartesian3(0.0, 0.0, 0.0);
    const published = new Set();
    let lastDistance = -1.0;
    let frames = 0;
    while (frames <= COUNT && !allComplete(sensors)) {
      manager.update(BUDGET_MS);
      // La priorité BDV doit être monotone sur l'ensemble de la publication,
      // indépendamment du nombre de volumes qui tiennent dans une frame.
      const frameDistances = [];
      sensors.forEach(function (sensor) {
        if (sensor.getMeshVersion() >= 0 && !published.has(sensor)) {
          published.add(sensor);
          frameDistances.push(
            Cartesian3.distance(cameraPosition, sensor.origin),
          );
        }
      });
      frameDistances.sort(function (a, b) {
        return a - b;
      });
      frameDistances.forEach(function (distance) {
        expect(distance >= lastDistance - 1e-6).toBe(true);
        lastDistance = distance;
      });
      frames++;
    }

    expect(allComplete(sensors)).toBe(true);
    expect(frames).toBeGreaterThan(1);
    expect(published.size).toBe(COUNT);
    expect(lastDistance >= 0.0).toBe(true);
    console.log(
      "P11.10 — " + COUNT + " senseurs publiés en " + frames + " frames",
    );

    // Aucune recalcul tant que versions et événements sont inchangés.
    const versions = sensors.map(function (sensor) {
      return sensor.getMeshVersion();
    });
    for (let i = 0; i < 5; i++) {
      expect(manager.update(BUDGET_MS)).toBe(0);
    }
    expect(
      sensors.every(function (sensor, index) {
        return sensor.getMeshVersion() === versions[index];
      }),
    ).toBe(true);
    manager.destroy();
  });

  it("fournit les occulteurs déjà enregistrés aux senseurs ajoutés ensuite", function () {
    const early = new SensorManager();
    early.addOccluder(makeWall());
    const lateSensor = makeSensor(0, 2);
    early.addSensor(lateSensor);
    expect(lateSensor._descriptors.length).toBe(1);

    const late = new SensorManager();
    const earlySensor = makeSensor(0, 2);
    late.addSensor(earlySensor);
    expect(earlySensor._descriptors.length).toBe(0);
    late.addOccluder(makeWall());
    expect(earlySensor._descriptors.length).toBe(1);
    early.destroy();
    late.destroy();
  });
});
