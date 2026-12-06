import assert from "node:assert/strict";
import { getCesium } from "../src/cesium.js";
import { DetailedSensor } from "../src/core/DetailedSensor.js";
import { buildMinimalGlb } from "../src/core/GltfTriangles.js";
import { SensorManager } from "../src/core/SensorManager.js";
import { OCCLUDED_KIND } from "../src/gpu/AtlasEncoding.js";
import { TerrainGpuField } from "../src/gpu/TerrainGpuField.js";
import { buildMinimalB3dm } from "../src/gpu/Tiles3DOcclusionGpu.js";

function makeBoxB3dm(x0, y0, z0, x1, y1, z1) {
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
  const posYUp = [];
  const idx = [];
  for (const [x, y, z] of verts) {
    posYUp.push(x, z, -y);
  }
  for (const [a, b, c, d] of quads) {
    idx.push(a, b, c, a, c, d);
  }
  return buildMinimalB3dm(
    buildMinimalGlb(new Float32Array(posYUp), new Uint16Array(idx)),
    { ids: ["TILE_BOX"] },
  );
}

describe("Lot L6 — GpuVisibilityQuery, viewOf() & SensorManager", () => {
  it("supports standalone async DetailedSensor.viewOf() without a manager", async () => {
    const { Cartesian3, Matrix4 } = getCesium();
    const sensor = DetailedSensor.conic({
      id: "standalone-cone",
      modelMatrix: Matrix4.IDENTITY,
      outerHalfAngle: 0.5,
      zMin: 10.0,
      zMax: 100.0,
    });

    const hitIn = await sensor.viewOf(new Cartesian3(0, 0, 50));
    assert.ok(hitIn !== null);
    assert.equal(hitIn.inVolume, true);
    assert.equal(hitIn.occluded, false);
    assert.equal(hitIn.occludedBy, null);
    assert.ok(Math.abs(hitIn.distance - 50) < 1e-6);

    // Trop proche (< zMin), trop loin (> zMax), hors angle
    assert.equal(await sensor.viewOf(new Cartesian3(0, 0, 5)), null);
    assert.equal(await sensor.viewOf(new Cartesian3(0, 0, 120)), null);
    assert.equal(await sensor.viewOf(new Cartesian3(80, 0, 20)), null);

    // Senseur masqué
    sensor.show = false;
    assert.equal(await sensor.viewOf(new Cartesian3(0, 0, 50)), null);
    assert.ok(
      (await sensor.viewOf(new Cartesian3(0, 0, 50), {
        includeHidden: true,
      })) !== null,
    );

    sensor.destroy();
  });

  it("achieves strict parity between queryVisibilityBatch() and viewOf() across all 4 occlusion sources and targetId self-exclusion", async () => {
    const {
      Cartesian3,
      Event,
      Math: CesiumMath,
      Matrix4,
      Transforms,
    } = getCesium();

    const origin = Cartesian3.fromDegrees(6.35, 44.95, 2000.0);
    const enu = Transforms.eastNorthUpToFixedFrame(origin);
    const vEast = Matrix4.getColumn(enu, 0, new Cartesian3());
    const vNorth = Matrix4.getColumn(enu, 1, new Cartesian3());
    const vUp = Matrix4.getColumn(enu, 2, new Cartesian3());

    const atEnu = (e, n, u) =>
      new Cartesian3(
        origin.x + e * vEast.x + n * vNorth.x + u * vUp.x,
        origin.y + e * vEast.y + n * vNorth.y + u * vUp.y,
        origin.z + e * vEast.z + n * vNorth.z + u * vUp.z,
      );

    // Senseur 1 : cône regardant plein Est (+Z = East, +X = North, +Y = Up)
    const eastMat = new Matrix4(
      vNorth.x,
      vUp.x,
      vEast.x,
      origin.x,
      vNorth.y,
      vUp.y,
      vEast.y,
      origin.y,
      vNorth.z,
      vUp.z,
      vEast.z,
      origin.z,
      0,
      0,
      0,
      1,
    );
    const sEast = DetailedSensor.conic({
      id: "east-radar",
      modelMatrix: eastMat,
      outerHalfAngle: 0.45,
      zMax: 8000.0,
      lod: 2,
    });

    // Senseur 2 : cône masqué (show: false)
    const sHidden = DetailedSensor.conic({
      id: "hidden-radar",
      modelMatrix: eastMat,
      outerHalfAngle: 0.45,
      zMax: 8000.0,
      show: false,
      lod: 2,
    });

    const manager = new SensorManager(null, {
      atlasSize: 512,
      ellipsoidOcclusion: true,
    });
    manager.add(sEast);
    manager.add(sHidden);

    // 1. Entité occultante à (e=800, n=-150, u=0) — servira aussi à tester auto-exclusion targetId
    manager.addOccluder({
      id: "target-vehicle",
      position: atEnu(800, -150, 0),
      box: { dimensions: new Cartesian3(120, 120, 120) },
    });

    // 2. Bâtiment 3D Tiles b3dm à (e=1200, n=+220, u=0)
    const b3dm = makeBoxB3dm(1150, 160, -100, 1250, 280, 100);
    const fakeTileset = {
      show: true,
      asset: { gltfUpAxis: "Y" },
      tileLoad: new Event(),
      tileUnload: new Event(),
      tileVisible: new Event(),
    };
    manager.attachTileset(fakeTileset);
    fakeTileset.tileLoad.raiseEvent({
      content: { _b3dmBuffer: b3dm, ready: true },
      computedTransform: enu,
    });

    // 3. Crête terrain Hi-Z à l'Est (x=44 → ~3070 m Est, hauteur 2700 m)
    const w = 64;
    const h = 64;
    const heights = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const dx = Math.abs(x - 44);
        heights[y * w + x] = dx <= 2 ? 2700.0 - dx * 250.0 : 1200.0;
      }
    }
    const field = new TerrainGpuField({
      rectangle: {
        west: CesiumMath.toRadians(6.25),
        east: CesiumMath.toRadians(6.45),
        south: CesiumMath.toRadians(44.88),
        north: CesiumMath.toRadians(45.02),
      },
      width: w,
      height: h,
      heights,
    });
    manager.setTerrainField(field);

    const targets = [
      { id: "clear-sky", position: atEnu(5000, 0, 1800) }, // au-dessus de la crête
      { id: "behind-entity", position: atEnu(1500, -280, 0) }, // derrière target-vehicle
      { id: "target-vehicle", position: atEnu(820, -150, 0) }, // DANS la boîte avec auto-exclusion !
      { id: "behind-tiles3d", position: atEnu(2000, 360, 0) }, // derrière b3dm
      { id: "behind-ridge", position: atEnu(5500, 0, 0) }, // derrière crête terrain
      { id: "outside-cone", position: atEnu(-500, 0, 0) }, // hors cône
    ];

    const batch = await manager.queryVisibilityBatch(targets, {
      forceBackend: "cpu",
    });

    assert.equal(batch.sensorCount, 2);
    assert.equal(batch.targetCount, targets.length);
    assert.equal(batch.backend, "cpu");

    // Parité stricte batch vs viewOf() pour tous les couples
    const sensors = [sEast, sHidden];
    for (let s = 0; s < sensors.length; s++) {
      for (let t = 0; t < targets.length; t++) {
        const idx = s * targets.length + t;
        const single = await sensors[s].viewOf(targets[t].position, {
          targetId: targets[t].id,
          forceBackend: "cpu",
          flushDirty: false,
        });
        assert.equal(
          batch.inVolume[idx] === 1,
          Boolean(single && single.inVolume),
          `inVolume mismatch at sensor=${s} target=${targets[t].id}`,
        );
        assert.equal(
          batch.occluded[idx] === 1,
          Boolean(single && single.occluded),
          `occluded mismatch at sensor=${s} target=${targets[t].id}`,
        );
        assert.equal(
          batch.occludedKind[idx],
          single ? single.occludedKind : OCCLUDED_KIND.NONE,
          `occludedKind mismatch at sensor=${s} target=${targets[t].id}`,
        );
      }
    }

    // Vérification des classifications attendues pour sEast (s = 0)
    assert.equal(batch.inVolume[0], 1); // clear-sky
    assert.equal(batch.occluded[0], 0);

    assert.equal(batch.inVolume[1], 0); // behind-entity
    assert.equal(batch.occluded[1], 1);
    assert.equal(batch.occludedKind[1], OCCLUDED_KIND.ENTITY);

    assert.equal(batch.inVolume[2], 1); // target-vehicle auto-exclu → VISIBLE !
    assert.equal(batch.occluded[2], 0);

    assert.equal(batch.inVolume[3], 0); // behind-tiles3d
    assert.equal(batch.occluded[3], 1);
    assert.equal(batch.occludedKind[3], OCCLUDED_KIND.TILES3D);

    assert.equal(batch.inVolume[4], 0); // behind-ridge
    assert.equal(batch.occluded[4], 1);
    assert.equal(batch.occludedKind[4], OCCLUDED_KIND.TERRAIN);

    assert.equal(batch.inVolume[5], 0); // outside-cone
    assert.equal(batch.occluded[5], 0);

    // Senseur masqué (s = 1) : rien de visible
    for (let t = 0; t < targets.length; t++) {
      assert.equal(batch.inVolume[targets.length + t], 0);
    }

    // includeOccludedVolume: true marque les cibles occultées dans inVolume
    const batchInc = await manager.queryVisibilityBatch(targets, {
      includeOccludedVolume: true,
      forceBackend: "cpu",
    });
    assert.equal(batchInc.inVolume[1], 1);
    assert.equal(batchInc.occluded[1], 1);

    manager.destroy();
    sEast.destroy();
    sHidden.destroy();
    assert.equal(manager.isDestroyed(), true);
  });

  it("handles 50 sensors × 200 targets (10 000 pairs) cleanly with spatial region invalidation", async () => {
    const { Cartesian3, Matrix4 } = getCesium();
    const manager = new SensorManager(null, {
      atlasSize: 1024,
      ellipsoidOcclusion: false,
    });
    const sensors = [];
    for (let i = 0; i < 50; i++) {
      const s = DetailedSensor.conic({
        id: `batch-s-${i}`,
        modelMatrix: Matrix4.fromTranslation(
          new Cartesian3(i * 100, 0, 0),
          new Matrix4(),
        ),
        outerHalfAngle: 0.6,
        zMax: 500.0,
        lod: 2,
      });
      sensors.push(s);
      manager.add(s);
    }
    const targets = [];
    for (let t = 0; t < 200; t++) {
      targets.push(new Cartesian3((t % 50) * 100, 0, 100 + (t % 4) * 80));
    }

    const res = await manager.queryVisibilityBatch(targets, {
      forceBackend: "cpu",
    });
    assert.equal(res.sensorCount, 50);
    assert.equal(res.targetCount, 200);
    assert.equal(res.inVolume.length, 10000);

    let visibleCount = 0;
    for (let i = 0; i < res.inVolume.length; i++) {
      visibleCount += res.inVolume[i];
    }
    assert.ok(visibleCount >= 200);

    // Invalidation spatiale ciblée : ne salit que les senseurs proches de x = 0
    assert.equal(manager.atlas.dirtyCount, 0);
    manager.invalidateRegion({
      center: { x: 0, y: 0, z: 200 },
      radius: 50,
    });
    const dirtyAfter = manager.atlas.dirtyCount;
    assert.ok(dirtyAfter >= 1 && dirtyAfter < 10);

    manager.destroy();
    sensors.forEach((s) => s.destroy());
  });

  it("computes theoretical, visible, and occluded volume accurately from the Mega-Atlas", async function () {
    const { Cartesian3, Matrix4 } = getCesium();
    const sensor = DetailedSensor.conic({
      id: "vol-conic",
      outerHalfAngle: Math.PI / 6,
      zMax: 100.0,
      modelMatrix: Matrix4.IDENTITY,
    });

    const standalone = await sensor.computeVolume({ resolution: 64 });
    assert.ok(standalone);
    assert.equal(standalone.occludedVolume, 0);
    assert.ok(standalone.theoreticalVolume > 0);
    // Volume exact d'un cône de hauteur H=100 et demi-angle 30° : (π/3) * H^3 * tan²(30°) ≈ 34906.6 m³
    const exactConeVol =
      (Math.PI / 3) * Math.pow(100, 3) * Math.pow(Math.tan(Math.PI / 6), 2);
    assert.ok(
      Math.abs(standalone.theoreticalVolume - exactConeVol) / exactConeVol <
        0.05,
    );

    const manager = new SensorManager(null, {
      backend: "cpu",
      ellipsoid: false,
    });
    const wall = {
      id: "wall-box",
      box: { dimensions: new Cartesian3(200, 200, 10) },
      position: new Cartesian3(0, 0, 50),
    };
    manager.addOccluder(wall);
    manager.add(sensor);

    const occluded = await manager.computeSensorVolume(sensor, {
      forceBackend: "cpu",
    });
    assert.ok(occluded);
    assert.ok(occluded.occludedVolume > 0);
    assert.ok(occluded.visibleVolume < occluded.theoreticalVolume);
    assert.ok(occluded.occludedRatio > 0.5 && occluded.occludedRatio <= 1.0);

    // Dynamic LOD resizing based on camera distance
    manager._scene = {
      camera: { positionWC: new Cartesian3(0, 0, 100) },
      requestRender() {},
    };
    const resized = manager.updateDynamicLod({
      highResDistance: 500,
      midResDistance: 2000,
    });
    assert.equal(resized, 1);
    assert.equal(sensor.lod, 0);

    manager.destroy();
    sensor.destroy();
  });
});
