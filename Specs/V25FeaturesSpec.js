import { getCesium } from "../src/cesium.js";
import { OccluderRegistry } from "../src/core/OccluderRegistry.js";
import {
  ensureDracoModule,
  registerDracoDecoder,
} from "../src/core/GltfDracoDecoder.js";
import { parseGlbTrianglesAsync } from "../src/core/GltfTriangles.js";
import { parseB3dmTrianglesAsync } from "../src/gpu/Tiles3dParser.js";
import { Tiles3dWorkerPool } from "../src/gpu/Tiles3dWorkerPool.js";
import {
  bakeLocalClipmapFromGlobe,
  computeLocalClipmapRectangle,
} from "../src/gpu/TerrainGpuField.js";
import {
  LOS_MODE,
  LineOfSightAnalysis,
} from "../src/queries/LineOfSightAnalysis.js";
import {
  TrajectoryLosAnalysis,
  sampleTrajectory,
} from "../src/queries/TrajectoryLosAnalysis.js";
import { OpenViewshedNetwork } from "../src/render/OpenViewshedNetwork.js";

function buildDracoGlbFixture() {
  const gltfJson = JSON.stringify({
    asset: { version: "2.0" },
    buffers: [{ byteLength: 4 }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 4 }],
    accessors: [
      {
        componentType: 5126,
        count: 3,
        type: "VEC3",
        min: [0, 0, 0],
        max: [2, 2, 0],
      },
      {
        componentType: 5123,
        count: 3,
        type: "SCALAR",
      },
    ],
    meshes: [
      {
        primitives: [
          {
            attributes: { POSITION: 0 },
            indices: 1,
            extensions: {
              KHR_draco_mesh_compression: {
                bufferView: 0,
                attributes: { POSITION: 0 },
              },
            },
          },
        ],
      },
    ],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
    scene: 0,
  });

  const jsonBytes = new globalThis.TextEncoder().encode(gltfJson);
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4;
  const jsonLen = jsonBytes.length + jsonPad;
  const binLen = 4;
  const totalLen = 12 + 8 + jsonLen + 8 + binLen;
  const buf = new ArrayBuffer(totalLen);
  const dv = new DataView(buf);
  const u8 = new Uint8Array(buf);

  // GLB header
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);
  // JSON chunk
  dv.setUint32(12, jsonLen, true);
  dv.setUint32(16, 0x4e4f534a, true);
  u8.set(jsonBytes, 20);
  for (let i = 0; i < jsonPad; i++) {
    u8[20 + jsonBytes.length + i] = 0x20;
  }
  // BIN chunk
  const binOff = 20 + jsonLen;
  dv.setUint32(binOff, binLen, true);
  dv.setUint32(binOff + 4, 0x004e4942, true);
  u8.set([0x44, 0x52, 0x41, 0x43], binOff + 8);
  return u8;
}

function buildMinimalGlbTriangle() {
  const gltfJson = JSON.stringify({
    asset: { version: "2.0" },
    buffers: [{ byteLength: 44 }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 6 },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: "VEC3",
        min: [0, 0, 0],
        max: [2, 2, 0],
      },
      {
        bufferView: 1,
        componentType: 5123,
        count: 3,
        type: "SCALAR",
      },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
    scene: 0,
  });

  const jsonBytes = new globalThis.TextEncoder().encode(gltfJson);
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4;
  const jsonLen = jsonBytes.length + jsonPad;
  const binLen = 44;
  const totalLen = 12 + 8 + jsonLen + 8 + binLen;
  const buf = new ArrayBuffer(totalLen);
  const dv = new DataView(buf);
  const u8 = new Uint8Array(buf);

  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);
  dv.setUint32(12, jsonLen, true);
  dv.setUint32(16, 0x4e4f534a, true);
  u8.set(jsonBytes, 20);
  for (let i = 0; i < jsonPad; i++) {
    u8[20 + jsonBytes.length + i] = 0x20;
  }

  const binOff = 20 + jsonLen;
  dv.setUint32(binOff, binLen, true);
  dv.setUint32(binOff + 4, 0x004e4942, true);
  const dataOff = binOff + 8;
  const coords = [0, 0, 0, 2, 0, 0, 0, 2, 0];
  for (let i = 0; i < coords.length; i++) {
    dv.setFloat32(dataOff + i * 4, coords[i], true);
  }
  dv.setUint16(dataOff + 36, 0, true);
  dv.setUint16(dataOff + 38, 1, true);
  dv.setUint16(dataOff + 40, 2, true);
  return u8;
}

describe("V2.5 Features (Draco, WorkerPool, Clipmap, GPU-Batch LOS, Silhouette, Trajectory, Network)", () => {
  it("loads draco3d WASM module and decodes KHR_draco_mesh_compression glTF/b3dm via registerDracoDecoder", async () => {
    const dracoMod = await ensureDracoModule();
    expect(Boolean(dracoMod)).toBe(true);

    const dracoGlb = buildDracoGlbFixture();
    registerDracoDecoder(async () => ({
      positions: new Float32Array([0, 0, 0, 4, 0, 0, 0, 4, 0]),
      indices: new Uint32Array([0, 1, 2]),
    }));

    try {
      const parsedGlb = await parseGlbTrianglesAsync(dracoGlb);
      expect(parsedGlb.triangleCount).toBe(1);
      expect(parsedGlb.triangles[3]).toBe(4);

      const parsedTile = await parseB3dmTrianglesAsync(dracoGlb);
      expect(parsedTile.triangleCount).toBe(1);
      expect(parsedTile.triangles[8]).toBe(4);
    } finally {
      registerDracoDecoder(null);
    }
  });

  it("decodes 3D Tile payloads asynchronously with Tiles3dWorkerPool and cleans up", async () => {
    const pool = new Tiles3dWorkerPool({ maxWorkers: 2 });
    const glb = buildMinimalGlbTriangle();
    const res = await pool.decode(glb);
    expect(res.triangleCount).toBe(1);
    const stats = pool.getStats();
    expect(stats.jobsCompleted).toBe(1);
    pool.destroy();
  });

  it("computes and bakes a sensor-centered local Hi-Z terrain clipmap", () => {
    const { Cartesian3 } = getCesium();
    const origin = Cartesian3.fromDegrees(6.865, 45.832, 3200);
    const rect = computeLocalClipmapRectangle(origin, 2500);
    expect(rect.east).toBeGreaterThan(rect.west);
    expect(rect.north).toBeGreaterThan(rect.south);

    const fakeGlobe = {
      getHeight: () => 2150,
    };
    const field = bakeLocalClipmapFromGlobe(fakeGlobe, origin, 2500, {
      width: 16,
      height: 16,
    });
    expect(field.width).toBe(16);
    expect(field.height).toBe(16);
    const sampled = field.sampleHeightUv(0.5, 0.5);
    expect(sampled).toBeCloseTo(2150, 0);
  });

  it("supports buildingHeightM/surfaceHeightM profile and useGpuBatch parity in LineOfSightAnalysis", async () => {
    const { Cartesian3 } = getCesium();
    const origin = new Cartesian3(4510000, 510000, 4490000);
    const blockedTarget = new Cartesian3(4510200, 510000, 4490000);
    const clearTarget = new Cartesian3(4510000, 510200, 4490000);

    const registry = new OccluderRegistry();
    registry.add({
      id: "los-building",
      position: new Cartesian3(4510100, 510000, 4490000),
      box: { dimensions: new Cartesian3(12, 80, 120) },
    });

    const losSeq = new LineOfSightAnalysis({
      origin,
      targets: [blockedTarget, clearTarget],
      registry,
      ellipsoidOcclusion: false,
      mode: LOS_MODE.ANALYTIC,
      includeProfile: true,
      profileSamples: 12,
      useGpuBatch: false,
    });
    const seqOut = await losSeq.analyze();

    const losBatch = new LineOfSightAnalysis({
      origin,
      targets: [blockedTarget, clearTarget],
      registry,
      ellipsoidOcclusion: false,
      mode: LOS_MODE.ANALYTIC,
      includeProfile: true,
      profileSamples: 12,
      useGpuBatch: true,
    });
    const batchOut = await losBatch.analyze();

    expect(batchOut.summary.visible).toBe(seqOut.summary.visible);
    expect(batchOut.summary.occluded).toBe(seqOut.summary.occluded);
    const buildingSample = seqOut.results[0].profile.find(
      (s) => typeof s.buildingHeightM === "number",
    );
    expect(Boolean(buildingSample)).toBe(true);
    expect(typeof buildingSample.surfaceHeightM).toBe("number");

    losSeq.destroy();
    losBatch.destroy();
  });

  it("analyzes continuous trajectories with TrajectoryLosAnalysis and exports CSV & GeoJSON", async () => {
    const { Cartesian3 } = getCesium();
    const origin = new Cartesian3(4510000, 510000, 4490000);
    const waypoints = [
      new Cartesian3(4510050, 510080, 4490000),
      new Cartesian3(4510150, 510080, 4490000),
      new Cartesian3(4510150, 509920, 4490000),
    ];

    const sampled = sampleTrajectory({ waypoints, samples: 10 });
    expect(sampled.length).toBe(10);

    const registry = new OccluderRegistry();
    registry.add({
      id: "traj-wall",
      position: new Cartesian3(4510100, 510000, 4490000),
      box: { dimensions: new Cartesian3(20, 80, 120) },
    });

    const traj = new TrajectoryLosAnalysis({
      origin,
      waypoints,
      samples: 12,
      registry,
      ellipsoidOcclusion: false,
      mode: LOS_MODE.ANALYTIC,
    });
    const out = await traj.analyze();
    expect(out.totalSamples).toBe(12);
    expect(out.coveragePercent).toBeGreaterThan(0);
    expect(out.coveragePercent).toBeLessThan(100);
    expect(out.outageSegments.length).toBeGreaterThan(0);
    expect(traj.exportCsv().includes("index,time,x,y,z,visible")).toBe(true);
    const geo = traj.toGeoJson();
    expect(geo.type).toBe("FeatureCollection");
    expect(geo.features.length).toBe(11);
    traj.destroy();
  });

  it("evaluates multi-sensor redundancy (0 / 1 / >=2) with OpenViewshedNetwork", async () => {
    const { Cartesian3 } = getCesium();
    const posA = Cartesian3.fromDegrees(6.86, 45.83, 1500);
    const posB = Cartesian3.fromDegrees(6.862, 45.83, 1500);

    const network = new OpenViewshedNetwork({
      redundancyTarget: 2,
      ellipsoidOcclusion: false,
    });
    network.addViewshed({
      id: "nodeA",
      origin: posA,
      azimuth: 90,
      elevation: 0,
      fovHorizontal: 120,
      fovVertical: 90,
      maxRange: 1000,
    });
    network.addViewshed({
      id: "nodeB",
      origin: posB,
      azimuth: 270,
      elevation: 0,
      fovHorizontal: 120,
      fovVertical: 90,
      maxRange: 1000,
    });
    expect(network.count).toBe(2);

    const insideBoth = Cartesian3.fromDegrees(6.861, 45.83, 1500);
    const farDead = Cartesian3.fromDegrees(7.2, 45.83, 1500);
    const report = await network.analyzeRedundancy([insideBoth, farDead]);
    expect(report.totalSamples).toBe(2);
    expect(report.redundantSamples).toBe(1);
    expect(report.deadSamples).toBe(1);

    network.setRenderMode("viewshed");
    expect(network.removeViewshed("nodeB")).toBe(true);
    expect(network.count).toBe(1);
    network.destroy();
  });
});
