import { Cartesian3, Matrix4 } from "cesium";
import { DetailedSensor } from "../src/core/DetailedSensor.js";
import {
  createComputeSnapshotCache,
  snapshotCacheKey,
} from "../src/core/SensorComputeCache.js";
import { buildComputeSnapshot } from "../src/core/SensorComputeSnapshot.js";

function senseur(id, lod) {
  const sensor = new DetailedSensor({
    id: id,
    conic: { elevationMin: 0.2, elevationMax: 1.0 },
    zMin: 0.0,
    zMax: 1000.0,
    modelMatrix: Matrix4.fromTranslation(Cartesian3.ZERO),
    lod: lod,
  });
  sensor._beginScan();
  return sensor;
}

function instantané(sensor) {
  return buildComputeSnapshot(sensor, sensor._scan, sensor._scan.grid);
}

describe("SensorComputeCache", function () {
  it("conserve un snapshot complet par senseur et par LOD", function () {
    const cache = createComputeSnapshotCache();
    const a0 = senseur("a", 0);
    const a1 = senseur("a", 1);
    const b0 = senseur("b", 0);
    const versions = { entities: 1, terrain: 0, tiles3D: 0, ellipsoid: 0 };

    const attente0 = cache.begin(a0, 0, instantané(a0), "webgpu", versions);
    const attente1 = cache.begin(a1, 1, instantané(a1), "webgpu", versions);
    const attenteB = cache.begin(b0, 0, instantané(b0), "webgpu", versions);
    expect(cache.get(a0, 0).stale).toBe(true);
    expect(cache.get(a0, 0).inFlight).toBe(true);

    const distances0 = new Float64Array(a0._scan.grid.clocks.length * 4).fill(
      5,
    );
    const distances1 = new Float64Array(a1._scan.grid.clocks.length * 16).fill(
      6,
    );
    const distancesB = new Float64Array(b0._scan.grid.clocks.length * 4).fill(
      7,
    );
    cache.publish(a0, 0, attente0, distances0, "empreinte-a0");
    cache.publish(a1, 1, attente1, distances1, "empreinte-a1");
    cache.publish(b0, 0, attenteB, distancesB, "empreinte-b0");

    const lu0 = cache.get(a0, 0);
    const lu1 = cache.get(a1, 1);
    expect(lu0.stale).toBe(false);
    expect(lu0.inFlight).toBe(false);
    expect(lu0.niveau).toBe("webgpu");
    expect(lu0.distances[0]).toBe(5);
    expect(lu1.distances[0]).toBe(6);
    expect(cache.size()).toBe(3);
    expect(cache.get(senseur("c", 0), 0)).toBe(undefined);
    a0.destroy();
    a1.destroy();
    b0.destroy();
  });

  it("clé inclut identifiant, LOD, versions, empreinte, version et niveau", function () {
    const cache = createComputeSnapshotCache();
    const s0 = senseur("s", 0);
    const s1 = senseur("s", 1);
    const snapshot = instantané(s0);
    const versions = { entities: 2, terrain: 0, tiles3D: 0, ellipsoid: 0 };
    const autres = { entities: 3, terrain: 0, tiles3D: 0, ellipsoid: 0 };
    const cle = snapshotCacheKey(s0, snapshot, "webgpu", versions);
    expect(snapshotCacheKey(s0, snapshot, "webgpu", versions)).toBe(cle);
    expect(snapshotCacheKey(s1, snapshot, "webgpu", versions)).not.toBe(cle);
    expect(snapshotCacheKey(s0, snapshot, "webgl2", versions)).not.toBe(cle);
    expect(snapshotCacheKey(s0, snapshot, "webgpu", autres)).not.toBe(cle);
    const modifie = { ...snapshot, fingerprint: "ffffffff" };
    expect(snapshotCacheKey(s0, modifie, "webgpu", versions)).not.toBe(cle);
    const version = { ...snapshot, version: snapshot.version + 1 };
    expect(snapshotCacheKey(s0, version, "webgpu", versions)).not.toBe(cle);
    const secrete = senseur("autre", 0);
    expect(snapshotCacheKey(secrete, snapshot, "webgpu", versions)).not.toBe(
      cle,
    );
    s0.destroy();
    s1.destroy();
    secrete.destroy();
    expect(cache.size()).toBe(0);
  });

  it("garde l'ancien snapshot lisible pendant une mise à jour", function () {
    const cache = createComputeSnapshotCache();
    const sensor = senseur("s", 0);
    const versions = { entities: 1, terrain: 0, tiles3D: 0, ellipsoid: 0 };
    const premier = cache.begin(
      sensor,
      0,
      instantané(sensor),
      "webgpu",
      versions,
    );
    const np = sensor._scan.grid.clocks.length * 8;
    cache.publish(
      sensor,
      0,
      premier,
      new Float64Array(np).fill(3),
      "empreinte-3",
    );
    const avant = cache.get(sensor, 0);
    expect(avant.distances[0]).toBe(3);

    const second = cache.begin(
      sensor,
      0,
      instantané(sensor),
      "webgpu",
      versions,
    );
    const pendant = cache.get(sensor, 0);
    expect(pendant.distances[0]).toBe(3);
    expect(pendant.stale).toBe(true);
    expect(pendant.inFlight).toBe(true);

    cache.publish(
      sensor,
      0,
      second,
      new Float64Array(np).fill(4),
      "empreinte-4",
    );
    const apres = cache.get(sensor, 0);
    expect(apres.distances[0]).toBe(4);
    expect(apres.stale).toBe(false);
    expect(apres.empreinteResultat).toBe("empreinte-4");
    sensor.destroy();
  });

  it("invalide sur changement de niveau, retrait et destruction", function () {
    const cache = createComputeSnapshotCache();
    const sensor = senseur("s", 0);
    const versions = { entities: 1, terrain: 0, tiles3D: 0, ellipsoid: 0 };
    const attente = cache.begin(
      sensor,
      0,
      instantané(sensor),
      "webgpu",
      versions,
    );
    cache.publish(
      sensor,
      0,
      attente,
      new Float64Array(sensor._scan.grid.clocks.length * 8).fill(2),
      "empreinte-webgpu",
    );
    cache.clear(undefined, undefined);
    expect(cache.size()).toBe(0);
    expect(cache.get(sensor, 0)).toBe(undefined);

    const repli = cache.begin(
      sensor,
      0,
      instantané(sensor),
      "webgl2",
      versions,
    );
    cache.publish(
      sensor,
      0,
      repli,
      new Float64Array(sensor._scan.grid.clocks.length * 8).fill(9),
      "empreinte-webgl2",
    );
    expect(cache.get(sensor, 0).niveau).toBe("webgl2");
    expect(cache.clear(sensor, 0)).toBe(1);
    expect(cache.size()).toBe(0);
    sensor.destroy();
  });

  it("n'expose aucune croissance au-delà des senseurs et LOD présents", function () {
    const cache = createComputeSnapshotCache();
    const sensor = senseur("s", 0);
    const versions = { entities: 1, terrain: 0, tiles3D: 0, ellipsoid: 0 };
    for (let frame = 0; frame < 20; frame++) {
      const snapshot = instantané(sensor);
      const attente = cache.begin(sensor, 0, snapshot, "webgpu", versions);
      cache.publish(
        sensor,
        0,
        attente,
        new Float64Array(sensor._scan.grid.clocks.length * 8).fill(frame),
        `empreinte-${frame}`,
      );
    }
    expect(cache.size()).toBe(1);
    sensor.destroy();
  });
});
