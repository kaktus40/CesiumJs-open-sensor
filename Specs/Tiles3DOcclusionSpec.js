import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getCesium } from "../src/cesium.js";
import { buildMinimalGlb } from "../src/core/GltfTriangles.js";
import { DetailedSensor } from "../src/core/DetailedSensor.js";
import { OccluderRegistry } from "../src/core/OccluderRegistry.js";
import { SensorManager } from "../src/core/SensorManager.js";
import { OCCLUDED_KIND } from "../src/gpu/AtlasEncoding.js";
import { buildLbvh, raycastLbvhCpu } from "../src/gpu/LbvhBuilder.js";
import {
  Tiles3DOcclusionGpu,
  buildMinimalB3dm,
  extractObbTriangles,
  parseB3dmTriangles,
} from "../src/gpu/Tiles3DOcclusionGpu.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function makeBoxMesh(x0, y0, z0, x1, y1, z1) {
  const verts = [
    [x0, y0, z0],
    [x1, y0, z0],
    [x1, y1, z0],
    [x0, y1, z0],
    [x0, y0, z1],
    [x1, y0, z1],
    [x1, y1, z1],
    [x0, y1, z1],
  ];
  const quads = [
    [4, 5, 6, 7],
    [3, 2, 1, 0],
    [0, 1, 5, 4],
    [2, 3, 7, 6],
    [1, 2, 6, 5],
    [3, 0, 4, 7],
  ];
  const positions = [];
  const indices = [];
  for (let i = 0; i < verts.length; i++) {
    positions.push(...verts[i]);
  }
  for (let q = 0; q < quads.length; q++) {
    const [a, b, c, d] = quads[q];
    indices.push(a, b, c, a, c, d);
  }
  return { positions, indices };
}

function makeCourtyardB3dm() {
  // Cour intérieure en U (en Z-up) :
  // - aile gauche : x in [-30, -10], y in [20, 60], z in [0, 30]
  // - aile droite : x in [ 10,  30], y in [20, 60], z in [0, 30]
  // - fond de cour: x in [-10,  10], y in [50, 60], z in [0, 30]
  // Rue / cour ouverte au centre : x in (-10, 10), y in [20, 50)
  const boxes = [
    makeBoxMesh(-30, 20, 0, -10, 60, 30),
    makeBoxMesh(10, 20, 0, 30, 60, 30),
    makeBoxMesh(-10, 50, 0, 10, 60, 30),
  ];
  const posYUp = [];
  const idx = [];
  let vBase = 0;
  for (const b of boxes) {
    for (let i = 0; i < b.positions.length; i += 3) {
      const x = b.positions[i];
      const y = b.positions[i + 1];
      const z = b.positions[i + 2];
      // Z-up → Y-up glTF : (x, z, -y)
      posYUp.push(x, z, -y);
    }
    for (let i = 0; i < b.indices.length; i++) {
      idx.push(b.indices[i] + vBase);
    }
    vBase += b.positions.length / 3;
  }
  const glb = buildMinimalGlb(new Float32Array(posYUp), new Uint16Array(idx));
  return buildMinimalB3dm(glb, {
    rtcCenter: [100, 200, 0],
    ids: ["COURTYARD_U"],
  });
}

describe("Tiles3DOcclusionGpu (b3dm / glb → LBVH)", () => {
  it("parses the real local fixture terrain/3dtiles/buildings.b3dm with exact tower count and gap", () => {
    const tilesetJson = JSON.parse(
      fs.readFileSync(path.join(ROOT, "terrain/3dtiles/tileset.json"), "utf8"),
    );
    const b3dmBytes = fs.readFileSync(
      path.join(ROOT, "terrain/3dtiles/buildings.b3dm"),
    );

    const parsed = parseB3dmTriangles(b3dmBytes, {
      upAxis: tilesetJson.asset.gltfUpAxis,
      tileTransform: tilesetJson.root.transform,
    });

    assert.equal(parsed.batchLength, 10);
    assert.equal(parsed.triangleCount, 120);
    // Vérifie que les coordonnées ECEF des 10 tours sont proches de root.transform
    const tx = tilesetJson.root.transform[12];
    const ty = tilesetJson.root.transform[13];
    const tz = tilesetJson.root.transform[14];
    const cx = 0.5 * (parsed.minimum[0] + parsed.maximum[0]);
    const cy = 0.5 * (parsed.minimum[1] + parsed.maximum[1]);
    const cz = 0.5 * (parsed.minimum[2] + parsed.maximum[2]);
    const distFromOrigin = Math.hypot(cx - tx, cy - ty, cz - tz);
    assert.ok(
      distFromOrigin > 5000 && distFromOrigin < 9000,
      `Expected towers ~6.2 km from origin, got ${distFromOrigin} m`,
    );
  });

  it("resolves exact courtyard opening vs wing facades on a concave b3dm with RTC_CENTER", () => {
    const b3dm = makeCourtyardB3dm();
    const parsed = parseB3dmTriangles(b3dm, { upAxis: "Y" });
    assert.equal(parsed.triangleCount, 36);
    assert.deepEqual(parsed.rtcCenter, [100, 200, 0]);

    const registry = new OccluderRegistry();
    registry.setExternalTriangles("courtyard", parsed.triangles);
    const origin = { x: 100, y: 200, z: 15 };
    const lbvh = buildLbvh(registry.extractPrimitives(), origin);

    // 1. Rayon dans la rue centrale (x=100, direction +Y) -> atteint le fond de cour à y=250 (d=50 m), PAS la façade avant (d=20 m)
    const centerHit = raycastLbvhCpu(lbvh, origin, { x: 0, y: 1, z: 0 }, 200);
    assert.equal(centerHit.hit, true);
    assert.equal(centerHit.kind, OCCLUDED_KIND.TILES3D);
    assert.ok(
      Math.abs(centerHit.distance - 50.0) < 1e-3,
      `Expected back-courtyard hit at 50 m, got ${centerHit.distance}`,
    );

    // 2. Rayon vers l'aile droite (x=120, y=220) -> touche la façade avant à y=220
    const dx = 20;
    const dy = 20;
    const len = Math.hypot(dx, dy);
    const wingHit = raycastLbvhCpu(
      lbvh,
      origin,
      { x: dx / len, y: dy / len, z: 0 },
      200,
    );
    assert.equal(wingHit.hit, true);
    assert.equal(wingHit.kind, OCCLUDED_KIND.TILES3D);
    assert.ok(
      Math.abs(wingHit.distance - len) < 1e-3,
      `Expected wing hit at ${len} m, got ${wingHit.distance}`,
    );

    // 3. Rayon au-dessus des toits (z=35) -> aucun obstacle
    const overHit = raycastLbvhCpu(
      lbvh,
      { x: 100, y: 200, z: 35 },
      { x: 0, y: 1, z: 0 },
      200,
    );
    assert.equal(overHit.hit, false);
    registry.destroy();
  });

  it("manages attachTileset, ON/OFF toggling, OBB fallback, tileUnload, and clean detach", async () => {
    const Cesium = getCesium();

    const b3dm = makeCourtyardB3dm();
    const registry = new OccluderRegistry();
    const events = [];
    const bridge = new Tiles3DOcclusionGpu({
      registry,
      fetcher: async (url) => {
        if (url === "memory://courtyard.b3dm") {
          return b3dm;
        }
        return { ok: false };
      },
    });
    bridge.invalidated.addEventListener((e) => events.push(e));

    const tileset = {
      show: true,
      asset: { gltfUpAxis: "Y" },
      boundingSphere: { center: { x: 100, y: 240, z: 15 }, radius: 60 },
      tileLoad: new Cesium.Event(),
      tileUnload: new Cesium.Event(),
      tileVisible: new Cesium.Event(),
    };

    const detach = bridge.attachTileset(tileset);

    // Tuile b3dm asynchrone
    const tileMesh = {
      content: { url: "memory://courtyard.b3dm", ready: true },
      computedTransform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      boundingSphere: { center: { x: 100, y: 240, z: 15 }, radius: 50 },
    };
    tileset.tileLoad.raiseEvent(tileMesh);
    await bridge.whenReady(tileset);

    assert.equal(bridge.getStats().tileCount, 1);
    assert.equal(bridge.getStats().triangleCount, 36);
    assert.equal(registry.extractPrimitives().length, 36);

    // Tuile sans URL → repli OBB 12 triangles
    const tileObb = {
      content: {},
      boundingVolume: {
        boundingVolume: {
          center: { x: 0, y: 0, z: 0 },
          halfAxes: [5, 0, 0, 0, 5, 0, 0, 0, 5],
        },
      },
      boundingSphere: { center: { x: 0, y: 0, z: 0 }, radius: 9 },
    };
    tileset.tileLoad.raiseEvent(tileObb);
    assert.equal(bridge.getStats().tileCount, 2);
    assert.equal(bridge.getStats().triangleCount, 48);
    assert.equal(
      extractObbTriangles({ x: 0, y: 0, z: 0 }, [1, 0, 0, 0, 1, 0, 0, 0, 1])
        .length,
      108,
    );

    // Bascule OFF puis ON sans re-fetch
    bridge.setTilesetEnabled(tileset, false);
    assert.equal(registry.extractPrimitives().length, 0);
    assert.equal(bridge.getStats().triangleCount, 0);

    bridge.setTilesetEnabled(tileset, true);
    assert.equal(registry.extractPrimitives().length, 48);
    assert.equal(bridge.getStats().triangleCount, 48);

    // Déchargement d'une tuile
    tileset.tileUnload.raiseEvent(tileObb);
    assert.equal(registry.extractPrimitives().length, 36);

    // Détachement complet
    detach();
    assert.equal(registry.extractPrimitives().length, 0);
    assert.equal(bridge.getStats().tilesetCount, 0);
    assert.ok(events.some((e) => e.reason === "detach"));

    bridge.destroy();
    registry.destroy();
  });

  it("manages multiple 3D Tilesets as unified occluders with id, PrimitiveCollection, show auto-sync, and per-sensor exclusion", async () => {
    const { Event, Matrix4 } = getCesium();
    const manager = new SensorManager(null, {
      ellipsoidOcclusion: false,
      backend: "cpu",
      atlasSize: 256,
    });

    const boxA = makeBoxMesh(40, -10, -10, 60, 10, 10);
    const boxB = makeBoxMesh(-60, -10, -10, -40, 10, 10);
    const b3dmA = buildMinimalB3dm(
      buildMinimalGlb(
        new Float32Array(boxA.positions),
        new Uint16Array(boxA.indices),
      ),
    );
    const b3dmB = buildMinimalB3dm(
      buildMinimalGlb(
        new Float32Array(boxB.positions),
        new Uint16Array(boxB.indices),
      ),
    );

    manager.tiles3d._fetcher = async (url) => ({
      ok: true,
      async arrayBuffer() {
        return url.includes("tilesetA") ? b3dmA : b3dmB;
      },
    });

    const makeMockTileset = (id, url) => ({
      id,
      _url: url,
      show: true,
      root: null,
      tileLoad: new Event(),
      tileUnload: new Event(),
      tileVisible: new Event(),
    });

    const tsA = makeMockTileset("bati", "http://local.test/tilesetA/0.b3dm");
    const tsB = makeMockTileset(
      "ouvrages",
      "http://local.test/tilesetB/0.b3dm",
    );

    // PrimitiveCollection avec suivi automatique des ajouts/retraits
    const primList = [tsA];
    const primitiveCollection = {
      get length() {
        return primList.length;
      },
      get(idx) {
        return primList[idx];
      },
      contains(item) {
        return primList.includes(item);
      },
      primitiveAdded: new Event(),
      primitiveRemoved: new Event(),
    };

    assert.equal(manager.addOccluderCollection(primitiveCollection), true);
    assert.equal(manager.addOccluder(tsB), true);
    assert.equal(manager.addOccluder(tsA), false); // déjà suivi

    tsA.tileLoad.raiseEvent({
      content: { url: "http://local.test/tilesetA/0.b3dm", ready: true },
      computedTransform: Matrix4.IDENTITY,
    });
    tsB.tileLoad.raiseEvent({
      content: { url: "http://local.test/tilesetB/0.b3dm", ready: true },
      computedTransform: Matrix4.IDENTITY,
    });
    await manager.tiles3d.whenReady();

    assert.equal(manager.tiles3d.getStats().tilesetCount, 2);

    const sensorStrict = DetailedSensor.omni({
      maximumRadius: 200,
      modelMatrix: Matrix4.IDENTITY,
    });
    const sensorExcludesBati = DetailedSensor.omni({
      maximumRadius: 200,
      modelMatrix: Matrix4.IDENTITY,
    });
    sensorExcludesBati.excludedEntityIds = ["bati"];

    manager.add(sensorStrict);
    manager.add(sensorExcludesBati);

    const targetBehindA = { x: 100, y: 0, z: 5 };
    const targetBehindB = { x: -100, y: 0, z: 5 };

    // Les deux tilesets occultent sensorStrict ; sensorExcludesBati ignore "bati"
    const res1 = await manager.queryVisibilityBatch([
      targetBehindA,
      targetBehindB,
    ]);
    assert.equal(res1.occluded[0], 1); // sensorStrict vs A
    assert.equal(res1.occluded[1], 1); // sensorStrict vs B
    assert.equal(res1.occluded[2], 0); // sensorExcludesBati vs A (exclu par id)
    assert.equal(res1.occluded[3], 1); // sensorExcludesBati vs B

    // Synchronisation automatique de tileset.show = false sans appel manuel
    tsA.show = false;
    const res2 = await manager.queryVisibilityBatch([
      targetBehindA,
      targetBehindB,
    ]);
    assert.equal(res2.occluded[0], 0); // tsA masqué
    assert.equal(res2.occluded[1], 1); // tsB toujours actif

    tsA.show = true;
    const res3 = await manager.queryVisibilityBatch([targetBehindA]);
    assert.equal(res3.occluded[0], 1);

    // Retrait via removeOccluder et removeOccluderCollection
    assert.equal(manager.removeOccluder(tsB), true);
    assert.equal(manager.tiles3d.getStats().tilesetCount, 1);
    assert.equal(manager.removeOccluderCollection(primitiveCollection), true);
    assert.equal(manager.tiles3d.getStats().tilesetCount, 0);

    manager.destroy();
  });

  it("skips tileObbFallback for 3D Tiles 1.1 subtree JSON and container tiles", async () => {
    const { Event, Matrix4 } = getCesium();
    const registry = new OccluderRegistry();
    const bridge = new Tiles3DOcclusionGpu({ registry, fallbackToObb: true });
    const mockTileset = {
      id: "alps-subtrees",
      show: true,
      tileLoad: new Event(),
      tileUnload: new Event(),
      tileVisible: new Event(),
    };
    bridge.attachTileset(mockTileset);

    // Subtree JSON tile should NOT produce an OBB fallback occluder
    mockTileset.tileLoad.raiseEvent({
      content: { url: "http://local.test/sub/13_8466_6146.json", ready: true },
      boundingVolume: {
        boundingVolume: {
          center: { x: 4489000, y: 474000, z: 4492000 },
          halfAxes: [500, 0, 0, 0, 500, 0, 0, 0, 200],
        },
      },
      computedTransform: Matrix4.IDENTITY,
    });

    // Parent container tile with children and no mesh URL should also be skipped
    mockTileset.tileLoad.raiseEvent({
      children: [{}],
      boundingVolume: {
        boundingVolume: {
          center: { x: 4489000, y: 474000, z: 4492000 },
          halfAxes: [500, 0, 0, 0, 500, 0, 0, 0, 200],
        },
      },
      computedTransform: Matrix4.IDENTITY,
    });

    await bridge.whenReady();
    assert.equal(registry.count, 0);
    bridge.destroy();
    registry.destroy();
  });
});
