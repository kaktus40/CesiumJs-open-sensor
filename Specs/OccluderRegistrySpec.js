import { getCesium } from "../src/cesium.js";
import {
  OCCLUDER_PRIM_TYPE,
  OccluderRegistry,
  isOccluderEntity,
} from "../src/core/OccluderRegistry.js";
import {
  buildMinimalGlb,
  parseGlbTriangles,
} from "../src/core/GltfTriangles.js";

describe("OccluderRegistry", function () {
  it("tracks explicit entities, opt-in collections, provenance, and rejects ID collisions", function () {
    const { Cartesian3, Event } = getCesium();
    const registry = new OccluderRegistry();

    const boxA = {
      id: "wall-1",
      position: new Cartesian3(0, 0, 100),
      box: { dimensions: new Cartesian3(10, 10, 10) },
    };
    const boxDup = {
      id: "wall-1",
      position: new Cartesian3(50, 0, 100),
      box: { dimensions: new Cartesian3(10, 10, 10) },
    };
    const sensorEntity = {
      id: "sensor-1",
      detailedSensor: {},
      box: { dimensions: new Cartesian3(1, 1, 1) },
    };

    expect(isOccluderEntity(boxA)).toBe(true);
    expect(isOccluderEntity(sensorEntity)).toBe(false);

    expect(registry.add(boxA)).toBe(true);
    expect(() => registry.add(boxDup)).toThrow();
    expect(registry.count).toBe(1);

    // Collection contenant boxA + boxB : détacher la collection ne retire pas boxA (explicite)
    const boxB = {
      id: "box-2",
      position: new Cartesian3(20, 0, 100),
      box: { dimensions: new Cartesian3(4, 4, 4) },
    };
    const collection = {
      values: [boxA, boxB, sensorEntity],
      collectionChanged: new Event(),
    };
    expect(registry.addCollection(collection)).toBe(true);
    expect(registry.count).toBe(2);

    expect(registry.removeCollection(collection)).toBe(true);
    expect(registry.has(boxA)).toBe(true);
    expect(registry.has(boxB)).toBe(false);

    registry.destroy();
    expect(registry.isDestroyed()).toBe(true);
  });

  it("extracts all primitive types and upgrades glTF models from fallback OBB to concave triangles", function () {
    const { Cartesian3 } = getCesium();
    const registry = new OccluderRegistry();

    registry.add({
      id: "b1",
      position: new Cartesian3(0, 0, 50),
      box: { dimensions: new Cartesian3(10, 10, 10) },
    });
    registry.add({
      id: "e1",
      position: new Cartesian3(20, 0, 50),
      ellipsoid: { radii: new Cartesian3(5, 5, 5) },
    });
    registry.add({
      id: "c1",
      position: new Cartesian3(40, 0, 50),
      cylinder: { length: 12, topRadius: 3, bottomRadius: 5 },
    });
    registry.add({
      id: "w1",
      wall: {
        positions: [new Cartesian3(-10, 0, 10), new Cartesian3(10, 0, 10)],
      },
    });
    registry.add({
      id: "m1",
      position: new Cartesian3(0, 20, 50),
      model: { uri: "memory://concave.glb", fallbackRadius: 8 },
    });

    // Avant chargement du glTF : le modèle utilise un OBB de repli
    const before = registry.extractPrimitives();
    const obbsBefore = before.filter((p) => p.type === OCCLUDER_PRIM_TYPE.OBB);
    expect(obbsBefore.length).toBe(2); // b1 + m1 fallback

    // Après chargement dans le cache : m1 émet ses triangles réels
    const glb = buildMinimalGlb(
      new Float32Array([0, 0, 0, 4, 0, 0, 0, 4, 0]),
      new Uint16Array([0, 1, 2]),
    );
    registry.gltfCache.set("memory://concave.glb", parseGlbTriangles(glb));

    const after = registry.extractPrimitives();
    const obbsAfter = after.filter((p) => p.type === OCCLUDER_PRIM_TYPE.OBB);
    const trisAfter = after.filter(
      (p) => p.type === OCCLUDER_PRIM_TYPE.TRIANGLE,
    );
    expect(obbsAfter.length).toBe(1); // seul b1
    expect(trisAfter.length).toBe(3); // 2 triangles mur + 1 triangle glTF

    registry.destroy();
  });
});
