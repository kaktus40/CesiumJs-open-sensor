import { getCesium } from "../src/cesium.js";
import { DetailedSensor } from "../src/core/DetailedSensor.js";
import { parseGlbTriangles } from "../src/core/GltfTriangles.js";
import { SensorManager } from "../src/core/SensorManager.js";
import { bakeTerrainFromHeightGrid } from "../src/gpu/TerrainGpuField.js";
import { Tiles3dWorkerPool } from "../src/gpu/Tiles3dWorkerPool.js";

function buildFeatureFilteredGlb({ withPointsAndSplat = false } = {}) {
  // Two triangles: triangle 0 has _FEATURE_ID_0 = 0, triangle 1 has _FEATURE_ID_0 = 1
  const gltf = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: 100 }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 72 }, // 6 * vec3 float32
      { buffer: 0, byteOffset: 72, byteLength: 24 }, // 6 * float32 _FEATURE_ID_0
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 6,
        type: "VEC3",
        min: [0, 0, 0],
        max: [20, 20, 0],
      },
      {
        bufferView: 1,
        componentType: 5126,
        count: 6,
        type: "SCALAR",
      },
    ],
    meshes: [
      {
        primitives: [
          {
            attributes: { POSITION: 0, _FEATURE_ID_0: 1 },
            mode: 4,
          },
          ...(withPointsAndSplat
            ? [
                {
                  attributes: { POSITION: 0 },
                  mode: 0, // POINTS
                },
                {
                  attributes: { POSITION: 0 },
                  mode: 4,
                  extensions: {
                    KHR_gaussian_splatting: {},
                  },
                },
              ]
            : []),
        ],
      },
    ],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
    scene: 0,
  };

  const jsonBytes = new globalThis.TextEncoder().encode(JSON.stringify(gltf));
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4;
  const jsonLen = jsonBytes.length + jsonPad;
  const binLen = 100;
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
  const verts = [0, 0, 0, 5, 0, 0, 0, 5, 0, 10, 0, 0, 20, 0, 0, 10, 20, 0];
  for (let i = 0; i < verts.length; i++) {
    dv.setFloat32(dataOff + i * 4, verts[i], true);
  }
  const fids = [0, 0, 0, 1, 1, 1];
  for (let i = 0; i < fids.length; i++) {
    dv.setFloat32(dataOff + 72 + i * 4, fids[i], true);
  }
  return u8;
}

describe("Backlog v2.6 — attachHeightGrid, resolveTileBytes, Feature Filtering & POINTS/Splat Skip", () => {
  it("attaches a degree-based HeightGrid directly to SensorManager without a globe and occludes viewOf/batch", async () => {
    const { Cartesian3, Transforms, HeadingPitchRoll } = getCesium();
    const width = 16;
    const height = 16;
    const west = 6.0;
    const south = 45.0;
    const east = 6.1;
    const north = 45.1;
    const heights = new Float32Array(width * height).fill(1000);
    // Tall ridge down the center column (lon ~ 6.05)
    for (let y = 0; y < height; y++) {
      heights[y * width + 8] = 2200;
    }

    const fieldDirect = bakeTerrainFromHeightGrid({
      heights,
      width,
      height,
      west,
      south,
      east,
      north,
    });
    expect(fieldDirect.sampledCount).toBe(256);
    fieldDirect.destroy();

    const manager = new SensorManager(null, {
      backend: "cpu",
      ellipsoidOcclusion: false,
    });
    const detach = manager.attachHeightGrid({
      heights,
      width,
      height,
      west,
      south,
      east,
      north,
    });

    const origin = Cartesian3.fromDegrees(6.02, 45.05, 1300);
    const sensor = DetailedSensor.omni({
      id: "hg-sensor",
      modelMatrix: Transforms.headingPitchRollToFixedFrame(
        origin,
        new HeadingPitchRoll(0, 0, 0),
      ),
      zMax: 15000,
    });
    manager.add(sensor);
    await manager.updateDirtyPages({ budget: 1 });

    const behindRidge = Cartesian3.fromDegrees(6.08, 45.05, 1200);
    const inFront = Cartesian3.fromDegrees(6.03, 45.05, 1200);
    const batch = await manager.queryVisibilityBatch([behindRidge, inFront]);
    expect(batch.occluded[0]).toBe(1);
    expect(batch.occluded[1]).toBe(0);

    const vBehind = await sensor.viewOf(behindRidge);
    expect(vBehind.occluded).toBe(true);

    detach();
    manager.destroy();
  });

  it("decodes URIs via Tiles3dWorkerPool.decodeFromUris with resolveTileBytes and zero global fetch", async () => {
    const glb = buildFeatureFilteredGlb();
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      throw new Error("Should not call global fetch");
    };

    const pool = new Tiles3dWorkerPool({ enabled: false });
    try {
      const results = await pool.decodeFromUris(
        ["pmtiles://buildings/0/0/0.glb"],
        {
          resolveTileBytes: async () => glb,
        },
      );
      expect(fetchCalls).toBe(0);
      expect(results.length).toBe(1);
      expect(results[0].triangleCount).toBe(2);
    } finally {
      pool.destroy();
      globalThis.fetch = origFetch;
    }
  });

  it("filters _FEATURE_ID_0 triangles and skips POINTS and KHR_gaussian_splatting primitives", () => {
    const glb = buildFeatureFilteredGlb({ withPointsAndSplat: true });

    const all = parseGlbTriangles(glb);
    expect(all.triangleCount).toBe(2);

    const filtered = parseGlbTriangles(glb, null, {
      excludeFeatureIds: new Set([0]),
    });
    expect(filtered.triangleCount).toBe(1);
  });
});
