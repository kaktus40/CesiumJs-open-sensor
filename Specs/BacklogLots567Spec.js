import {
  ShardedPMTilesSource,
  createTiles3dByteResolver,
  query3dTilesInBounds,
  sampleSensorClipmapGrid,
} from "cesium-pmtiles";
import { getCesium } from "../src/cesium.js";
import { DetailedSensor } from "../src/core/DetailedSensor.js";
import { buildMinimalGlb } from "../src/core/GltfTriangles.js";
import { SensorManager } from "../src/core/SensorManager.js";
import { Tiles3dWorkerPool } from "../src/gpu/Tiles3dWorkerPool.js";
import {
  LOS_MODE,
  LineOfSightAnalysis,
} from "../src/queries/LineOfSightAnalysis.js";

function toArrayBuffer(u8) {
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
}

describe("Backlog Lots 5, 6 & 7 — cesium-pmtiles@0.6.3 Integration (Clipmap, ByteResolver, 360 Off-Frustum)", () => {
  it("Lot 5: attaches sampleSensorClipmapGrid with geoidOffsetMeters to SensorManager", async () => {
    const { Cartesian3, Transforms, HeadingPitchRoll } = getCesium();
    const origin = Cartesian3.fromDegrees(6.02, 45.05, 1010);

    const fakeProvider = {
      maximumLevel: 14,
      tilingScheme: {
        getNumberOfXTilesAtLevel: (l) => 2 << l,
        getNumberOfYTilesAtLevel: (l) => 1 << l,
      },
      async requestTileGeometry(tx, _ty, level) {
        const numX = 2 << level;
        const tileCenterLon = ((tx + 0.5) / numX) * 360 - 180;
        const h = Math.abs(tileCenterLon - 6.04) < 0.015 ? 1000 : 800;
        return {
          buffer: new Float32Array([h, h, h, h]),
          width: 2,
          height: 2,
        };
      },
    };

    const manager = new SensorManager(null, {
      backend: "cpu",
      ellipsoidOcclusion: false,
    });
    const sensor = DetailedSensor.omni({
      id: "lot5-sensor",
      modelMatrix: Transforms.headingPitchRollToFixedFrame(
        origin,
        new HeadingPitchRoll(0, 0, 0),
      ),
      zMax: 10000,
    });
    manager.add(sensor);

    try {
      await manager.attachClipmapFromSampler({
        sampleSensorClipmapGrid,
        provider: fakeProvider,
        originWorld: origin,
        rangeMeters: 4000,
        resolution: 32,
        geoidOffsetMeters: 0,
      });
      expect(manager.terrainField.maxHeight).toBeCloseTo(1000, 1);

      const testTarget = Cartesian3.fromDegrees(6.06, 45.05, 1010);
      await manager.updateDirtyPages({ budget: 1 });
      const v0 = await sensor.viewOf(testTarget);
      expect(v0.occluded).toBe(false);

      // Apply +50 m geoid offset -> ridge becomes 1050 m and occludes the 1010 m path
      await manager.attachClipmapFromSampler({
        sampleSensorClipmapGrid,
        provider: fakeProvider,
        originWorld: origin,
        rangeMeters: 4000,
        resolution: 32,
        geoidOffsetMeters: 50,
      });
      expect(manager.terrainField.maxHeight).toBeCloseTo(1050, 1);
      await manager.updateDirtyPages({ budget: 1 });
      const v50 = await sensor.viewOf(testTarget);
      expect(v50.occluded).toBe(true);
    } finally {
      manager.destroy();
    }
  });

  it("Lot 6 & 7: resolves 3D Tiles via createTiles3dByteResolver & preloads 360 off-frustum tiles via query3dTilesInBounds", async () => {
    const { Cartesian3 } = getCesium();
    const origin = Cartesian3.fromDegrees(6.0, 45.0, 1000);
    // Place an off-frustum wall 100 m due West (behind a North-facing camera)
    const wallCenter = Cartesian3.fromDegrees(5.9987, 45.0, 1000);
    const glb = buildMinimalGlb(
      new Float32Array([
        wallCenter.x,
        wallCenter.y - 50,
        wallCenter.z - 50,
        wallCenter.x,
        wallCenter.y + 50,
        wallCenter.z - 50,
        wallCenter.x,
        wallCenter.y + 50,
        wallCenter.z + 50,
        wallCenter.x,
        wallCenter.y - 50,
        wallCenter.z + 50,
      ]),
      new Uint16Array([0, 1, 2, 0, 2, 3]),
    );
    // Y-up -> Z-up in parseGlbTriangles: build wall in glTF Y-up coordinates around wallCenter
    const glbWorld = buildMinimalGlb(
      new Float32Array([
        wallCenter.x - 50,
        wallCenter.z - 50,
        -(wallCenter.y - 50),
        wallCenter.x + 50,
        wallCenter.z - 50,
        -(wallCenter.y + 50),
        wallCenter.x + 50,
        wallCenter.z + 50,
        -(wallCenter.y + 50),
        wallCenter.x - 50,
        wallCenter.z + 50,
        -(wallCenter.y - 50),
      ]),
      new Uint16Array([0, 1, 2, 0, 2, 3]),
    );
    void glb;

    const tilesetJson = {
      asset: { version: "1.1" },
      geometricError: 100,
      root: {
        boundingVolume: {
          region: [
            (5.98 * Math.PI) / 180,
            (44.98 * Math.PI) / 180,
            (6.02 * Math.PI) / 180,
            (45.02 * Math.PI) / 180,
            0,
            2000,
          ],
        },
        geometricError: 0,
        content: { uri: "0/0/0.glb" },
      },
    };

    const fakeSource = Object.assign(
      Object.create(ShardedPMTilesSource.prototype),
      {
        config: {},
        async init() {},
        async getMetadataResource(path) {
          if (path === "tileset.json") {
            return tilesetJson;
          }
          return null;
        },
        async getTile(z, x, y) {
          if (z === 0 && x === 0 && y === 0) {
            return {
              data: new Uint8Array(toArrayBuffer(glbWorld)),
              isGzipped: false,
            };
          }
          return null;
        },
      },
    );

    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      throw new Error("Unexpected global fetch");
    };

    const pool = new Tiles3dWorkerPool({ enabled: false });
    const manager = new SensorManager(null, {
      backend: "cpu",
      ellipsoidOcclusion: false,
    });

    try {
      // Lot 6: direct createTiles3dByteResolver -> Tiles3dWorkerPool
      const resolver = createTiles3dByteResolver(fakeSource);
      const decoded = await pool.decodeFromUris(
        ["pmtiles://tiles3d/0/0/0.glb"],
        {
          resolveTileBytes: resolver,
        },
      );
      expect(decoded[0].triangleCount).toBe(2);
      expect(fetchCalls).toBe(0);

      // Lot 7: 360 off-frustum preload via query3dTilesInBounds
      const preloaded = await manager.preload3dTilesInBounds({
        source: fakeSource,
        originWorld: origin,
        rangeMeters: 3000,
        query3dTilesInBounds,
        createTiles3dByteResolver,
      });
      expect(preloaded.tileCount).toBe(1);
      expect(preloaded.triangleCount).toBe(2);
      expect(fetchCalls).toBe(0);

      const behindCameraTarget = Cartesian3.fromDegrees(5.996, 45.0, 1000);
      const los = new LineOfSightAnalysis({
        origin,
        targets: [behindCameraTarget],
        manager,
        ellipsoidOcclusion: false,
        mode: LOS_MODE.ANALYTIC,
      });
      const out = await los.analyze();
      expect(out.results[0].visible).toBe(false);
      los.destroy();
    } finally {
      pool.destroy();
      manager.destroy();
      globalThis.fetch = origFetch;
    }
  });
});
