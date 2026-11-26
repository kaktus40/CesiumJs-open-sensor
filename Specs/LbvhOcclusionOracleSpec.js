import { getCesium } from "../src/cesium.js";
import { DetailedSensor } from "../src/core/DetailedSensor.js";
import {
  buildMinimalGlb,
  parseGlbTriangles,
} from "../src/core/GltfTriangles.js";
import { OccluderRegistry } from "../src/core/OccluderRegistry.js";
import { OCCLUDED_KIND, decodeAtlasTexel } from "../src/gpu/AtlasEncoding.js";
import { EntityOcclusionRunner } from "../src/gpu/EntityOcclusionRunner.js";
import {
  buildLbvh,
  intersectEllipsoidWgs84Cpu,
  raycastLbvhCpu,
} from "../src/gpu/LbvhBuilder.js";
import { SensorVisibilityAtlas } from "../src/gpu/SensorVisibilityAtlas.js";

function createArchGlbMesh() {
  // Arche centrée en X=0, Y=0, Z=0 :
  // Pilier gauche x ∈ [-6, -2], pilier droit x ∈ [2, 6], linteau z ∈ [4, 8]
  // Ouverture libre au centre : x ∈ (-2, 2), z ∈ (-4, 4)
  const boxes = [
    [-6, -1, -4, -2, 1, 8],
    [2, -1, -4, 6, 1, 8],
    [-6, -1, 4, 6, 1, 8],
  ];
  const positions = [];
  const indices = [];
  for (const [x0, y0, z0, x1, y1, z1] of boxes) {
    const b = positions.length / 3;
    positions.push(
      x0,
      y0,
      z0,
      x1,
      y0,
      z0,
      x1,
      y1,
      z0,
      x0,
      y1,
      z0,
      x0,
      y0,
      z1,
      x1,
      y0,
      z1,
      x1,
      y1,
      z1,
      x0,
      y1,
      z1,
    );
    const t = [
      0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 2, 3, 7, 2, 7, 6, 0,
      4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5,
    ];
    for (let i = 0; i < t.length; i++) indices.push(b + t[i]);
  }
  return parseGlbTriangles(
    buildMinimalGlb(new Float32Array(positions), new Uint16Array(indices)),
  );
}

describe("LBVH Occlusion Oracle (Entités, glTF concave & Ellipsoïde WGS84)", function () {
  it("resolves exact hits on OBB, ellipsoid, cylinder, and skips excluded tags", function () {
    const { Cartesian3 } = getCesium();
    const registry = new OccluderRegistry();

    const box = {
      id: "box-front",
      position: new Cartesian3(0, 0, 50),
      box: { dimensions: new Cartesian3(10, 10, 10) }, // face avant à z = 45
    };
    const ell = {
      id: "ell-right",
      position: new Cartesian3(40, 0, 0),
      ellipsoid: { radii: new Cartesian3(5, 5, 5) }, // surface à x = 35
    };
    const cyl = {
      id: "cyl-left",
      position: new Cartesian3(-40, 0, 0),
      cylinder: { length: 20, topRadius: 4, bottomRadius: 4 }, // surface à x = -36
    };

    registry.add(box);
    registry.add(ell);
    registry.add(cyl);

    const origin = { x: 0, y: 0, z: 0 };
    const lbvh = buildLbvh(registry.extractPrimitives(), origin);
    expect(lbvh.nodeCount).toBeGreaterThan(0);
    expect(lbvh.primitiveCount).toBe(3);

    const hitBox = raycastLbvhCpu(lbvh, origin, { x: 0, y: 0, z: 1 }, 200, {
      ellipsoid: false,
    });
    expect(hitBox.hit).toBe(true);
    expect(hitBox.kind).toBe(OCCLUDED_KIND.ENTITY);
    expect(Math.abs(hitBox.distance - 45.0)).toBeLessThan(1e-3);

    // Exclusion de la boîte : le rayon traverse sans obstacle
    const boxTag = registry.getEntityTag(box);
    const missBox = raycastLbvhCpu(lbvh, origin, { x: 0, y: 0, z: 1 }, 200, {
      ellipsoid: false,
      excludedTags: new Set([boxTag]),
    });
    expect(missBox.hit).toBe(false);

    const hitEll = raycastLbvhCpu(lbvh, origin, { x: 1, y: 0, z: 0 }, 200, {
      ellipsoid: false,
    });
    expect(hitEll.hit).toBe(true);
    expect(Math.abs(hitEll.distance - 35.0)).toBeLessThan(1e-3);

    const hitCyl = raycastLbvhCpu(lbvh, origin, { x: -1, y: 0, z: 0 }, 200, {
      ellipsoid: false,
    });
    expect(hitCyl.hit).toBe(true);
    expect(Math.abs(hitCyl.distance - 36.0)).toBeLessThan(1e-3);

    registry.destroy();
  });

  it("lets rays pass through the opening of a concave glTF arch while blocking on pillars", function () {
    const { Cartesian3 } = getCesium();
    const registry = new OccluderRegistry();
    const archMesh = createArchGlbMesh();

    // Arche placée en y = 50 (épaisseur y ∈ [49, 51])
    registry.add({
      id: "arch",
      position: new Cartesian3(0, 50, 0),
      model: { _trianglesMesh: archMesh },
    });

    const origin = { x: 0, y: 0, z: 0 };
    const lbvh = buildLbvh(registry.extractPrimitives(), origin);

    // Rayon au centre (x=0, z=0) vers +Y : passe par l'ouverture de l'arche !
    const throughOpening = raycastLbvhCpu(
      lbvh,
      origin,
      { x: 0, y: 1, z: 0 },
      200,
      { ellipsoid: false },
    );
    expect(throughOpening.hit).toBe(false);

    // Rayon vers le pilier droit (x=4, y=50, z=0) : bloqué sur la face y=49
    const pLen = Math.hypot(4, 50, 0);
    const hitPillar = raycastLbvhCpu(
      lbvh,
      origin,
      { x: 4 / pLen, y: 50 / pLen, z: 0 },
      200,
      { ellipsoid: false },
    );
    expect(hitPillar.hit).toBe(true);
    const expectedPillarDist = (49 / 50) * pLen;
    expect(Math.abs(hitPillar.distance - expectedPillarDist)).toBeLessThan(
      1e-3,
    );

    registry.destroy();
  });

  it("computes WGS84 ellipsoid occlusion accurately at orbital range (1200 km)", function () {
    // Satellite à 1 200 km au-dessus de l'équateur sur +X, visant -X (centre Terre)
    const origin = { x: 6378137.0 + 1200000.0, y: 0, z: 0 };
    const tHit = intersectEllipsoidWgs84Cpu(
      origin,
      { x: -1, y: 0, z: 0 },
      2000000.0,
    );
    expect(Math.abs(tHit - 1200000.0)).toBeLessThan(1e-3);

    // Visée vers l'espace (+X) : aucun hit
    const tMiss = intersectEllipsoidWgs84Cpu(
      origin,
      { x: 1, y: 0, z: 0 },
      2000000.0,
    );
    expect(tMiss).toBe(Infinity);
  });

  it("runs EntityOcclusionRunner on CPU fallback and populates SensorVisibilityAtlas", async function () {
    const { Cartesian3 } = getCesium();
    const registry = new OccluderRegistry();
    registry.add({
      id: "wall-top",
      position: new Cartesian3(0, 0, 500),
      box: { dimensions: new Cartesian3(1000, 1000, 20) }, // face basse à z=490
    });

    const sensor = DetailedSensor.conic({
      id: "radar-up",
      outerHalfAngle: 0.3,
      zMax: 2000.0,
      lod: 2, // 64×64
    });

    const atlas = new SensorVisibilityAtlas({ size: 512, keepCpuMirror: true });
    const runner = new EntityOcclusionRunner({ atlas });
    runner.setLbvh(buildLbvh(registry.extractPrimitives(), sensor.origin));

    const { backend, page } = await runner.computeSensorPage(sensor, {
      ellipsoid: false,
      forceBackend: "cpu",
    });
    expect(backend).toBe("cpu");
    expect(page.version).toBe(1);

    // Ligne la plus proche de l'axe +Z (élévation max, y = 63) doit frapper à ~490 m
    const offset = (63 * 64 + 32) * 4;
    const dec = decodeAtlasTexel(
      page.cpuMirror[offset],
      page.cpuMirror[offset + 1],
      page.cpuMirror[offset + 2],
      page.cpuMirror[offset + 3],
      sensor.bounds.maxDistance,
    );
    expect(dec.valid).toBe(true);
    expect(dec.inPattern).toBe(true);
    expect(dec.occludedKind).toBe(OCCLUDED_KIND.ENTITY);
    expect(Math.abs(dec.distance - 490.0)).toBeLessThan(1.0);

    runner.destroy();
    atlas.destroy();
    sensor.destroy();
    registry.destroy();
  });
});
