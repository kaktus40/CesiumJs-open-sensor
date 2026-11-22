import { Cartesian3, Event, Matrix3, Matrix4 } from "cesium";
import {
  createTiles3DFirstHitSampler,
  createTiles3DOcclusion,
  createTiles3DProxyIndex,
  getTiles3DSphere,
} from "../src/core/Tiles3DOcclusion.js";
import { SensorManager } from "../src/core/SensorManager.js";
import { DetailedSensor } from "../src/core/DetailedSensor.js";

const origin = new Cartesian3(0.0, 0.0, 0.0);

function tile(center, radius, obb) {
  return {
    boundingSphere: { center: center, radius: radius },
    contentBoundingVolume: obb ? { orientedBoundingBox: obb } : undefined,
  };
}

function makeSensor() {
  return new DetailedSensor({
    id: "tiles-sensor",
    conic: { elevationMin: 0.01, elevationMax: 1.5 },
    zMin: 0.0,
    zMax: 1000.0,
    modelMatrix: Matrix4.IDENTITY,
    lod: 2,
  });
}

describe("Tiles3DOcclusion", function () {
  it("extrait la sphère d'une tuile et ignore un rayon non fini", function () {
    const sphere = getTiles3DSphere(
      tile(new Cartesian3(0.0, 0.0, 500.0), 100.0),
    );
    expect(sphere.center.z).toBe(500.0);
    expect(sphere.radius).toBe(100.0);
    expect(getTiles3DSphere({ boundingSphere: { radius: Infinity } })).toBe(
      undefined,
    );
  });

  it("indexe les tuiles chargées et les retire sur demande", function () {
    const index = createTiles3DProxyIndex();
    const loaded = tile(new Cartesian3(0.0, 0.0, 500.0), 100.0);

    expect(index.add(loaded)).toBe(true);
    expect(index.count).toBe(1);
    expect(index.add(loaded)).toBe(false);
    expect(index.remove(loaded)).toBe(true);
    expect(index.count).toBe(0);
    expect(index.remove(loaded)).toBe(false);
  });

  it("bloque au premier proxy et respecte la portée", function () {
    const index = createTiles3DProxyIndex();
    index.add(tile(new Cartesian3(0.0, 0.0, 500.0), 100.0));
    const sampler = createTiles3DFirstHitSampler(index);

    expect(sampler(origin, new Cartesian3(0.0, 0.0, 1.0), 1000.0)).toBeCloseTo(
      400.0,
      3,
    );
    expect(sampler(origin, new Cartesian3(1.0, 0.0, 0.0), 1000.0)).toBeNull();
    expect(sampler(origin, new Cartesian3(0.0, 0.0, 1.0), 300.0)).toBeNull();
    expect(
      sampler(
        new Cartesian3(0.0, 0.0, 500.0),
        new Cartesian3(0.0, 0.0, 1.0),
        1000.0,
      ),
    ).toBeNull();
  });

  it("affine une sphère par l'OBB du contenu quand il est disponible", function () {
    const center = new Cartesian3(0.0, 0.0, 500.0);
    const obb = {
      center: center,
      halfAxes: Matrix3.fromArray([
        10.0, 0.0, 0.0, 0.0, 10.0, 0.0, 0.0, 0.0, 10.0,
      ]),
    };
    const index = createTiles3DProxyIndex();
    index.add(tile(center, 100.0, obb));
    const sampler = createTiles3DFirstHitSampler(index);

    expect(sampler(origin, new Cartesian3(0.0, 0.0, 1.0), 1000.0)).toBeCloseTo(
      490.0,
      3,
    );
    expect(sampler(origin, new Cartesian3(1.0, 0.0, 0.0), 1000.0)).toBeNull();
  });

  it("injecte le sampler 3D Tiles dans un senseur détaillé", function () {
    const occlusion = createTiles3DOcclusion();
    occlusion.index.add(tile(new Cartesian3(100.0, 0.0, 500.0), 100.0));
    const sampler = createTiles3DFirstHitSampler(occlusion.index);
    expect(sampler(origin, new Cartesian3(100.0, 0.0, 500.0), 1000.0)).toBe(
      occlusion.sampler(origin, new Cartesian3(100.0, 0.0, 500.0), 1000.0),
    );

    const sensor = makeSensor();
    sensor.setTiles3DSampler(sampler);
    sensor.setOcclusionOptions({ tiles3D: true });
    const options = { includeOccludedVolume: true };

    const bloque = sensor.viewOf(new Cartesian3(100.0, 0.0, 500.0), options);
    expect(bloque).not.toBeNull();
    expect(bloque.occluded).toBe(true);
    expect(bloque.occludedBy.kind).toBe("tiles3D");

    const degage = sensor.viewOf(new Cartesian3(100.0, 300.0, 500.0), options);
    expect(degage).not.toBeNull();
    expect(degage.occluded).toBe(false);
  });

  it("transmet les proxies au senseur et retire l'occlusion au déchargement", function () {
    const manager = new SensorManager({ tiles3D: true });
    const sensor = makeSensor();
    manager.addSensor(sensor);

    const tileLoad = new Event();
    const tileUnload = new Event();
    manager.attachTileset({ tileLoad: tileLoad, tileUnload: tileUnload });

    const proxy = tile(new Cartesian3(100.0, 0.0, 500.0), 100.0);
    const target = new Cartesian3(100.0, 0.0, 500.0);
    const options = { includeOccludedVolume: true };

    const before = manager.version.tiles3D;
    tileLoad.raiseEvent(proxy);
    expect(manager.version.tiles3D).toBe(before + 1);

    const occluded = sensor.viewOf(target, options);
    expect(occluded.occluded).toBe(true);
    expect(occluded.occludedBy.kind).toBe("tiles3D");

    tileUnload.raiseEvent(proxy);
    expect(sensor.viewOf(target, options).occluded).toBe(false);
    manager.destroy();
  });

  it("synchronise apparitions et disparitions de tuiles sans événement dédié", function () {
    const manager = new SensorManager({ tiles3D: true });
    const sensor = makeSensor();
    manager.addSensor(sensor);

    const proxy = tile(new Cartesian3(100.0, 0.0, 500.0), 100.0);
    const target = new Cartesian3(100.0, 0.0, 500.0);
    const options = { includeOccludedVolume: true };

    expect(manager.tiles3DProxyCount).toBe(0);
    expect(manager.syncTiles3DVisibility(proxy, true)).toBe(true);
    expect(manager.tiles3DProxyCount).toBe(1);
    expect(sensor.viewOf(target, options).occludedBy.kind).toBe("tiles3D");

    // Une tuile déjà visible estSignalée à chaque frame par `tileVisible` :
    // l'index ne change pas, mais la version doit continuer à progresser pour
    // que le maillage V soit recalculé après un changement de scène.
    const version = manager.version.tiles3D;
    expect(manager.syncTiles3DVisibility(proxy, true)).toBe(false);
    expect(manager.tiles3DProxyCount).toBe(1);
    expect(manager.version.tiles3D).toBeGreaterThan(version);

    expect(manager.syncTiles3DVisibility(proxy, false)).toBe(true);
    expect(manager.tiles3DProxyCount).toBe(0);
    expect(sensor.viewOf(target, options).occluded).toBe(false);
    manager.destroy();
  });

  it("respecte le booléen global et garantit l'invalidation par version", function () {
    const manager = new SensorManager();
    const sensor = makeSensor();
    manager.addSensor(sensor);

    const tileLoad = new Event();
    manager.attachTileset({ tileLoad: tileLoad, tileUnload: new Event() });
    const proxy = tile(new Cartesian3(100.0, 0.0, 500.0), 100.0);
    const target = new Cartesian3(100.0, 0.0, 500.0);
    const options = { includeOccludedVolume: true };

    tileLoad.raiseEvent(proxy);
    expect(manager.getTiles3DSampler()).toBe(undefined);
    expect(sensor.viewOf(target, options).occluded).toBe(false);

    expect(manager.setTiles3DOcclusion(true)).toBe(true);
    expect(typeof manager.getTiles3DSampler()).toBe("function");
    expect(sensor.viewOf(target, options).occluded).toBe(true);

    sensor.update(1000.0);
    const version = sensor.version;
    tileLoad.raiseEvent(tile(new Cartesian3(-100.0, 0.0, 500.0), 100.0));
    expect(manager.version.tiles3D).toBeGreaterThan(0);
    expect(sensor.dirty).toBe(true);
    expect(sensor.version).toBeGreaterThan(version);
    manager.destroy();
  });
});
