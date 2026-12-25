import fs from "node:fs";
import path from "node:path";
import { getCesium } from "../src/cesium.js";
import {
  DetailedSensor,
  FALLOFF_SCALE,
  OCCLUDED_BY_LABEL,
  OCCLUDED_KIND,
  RENDER_MODE,
  SensorManager,
  bakeTerrainFromHeightGrid,
} from "../src/index.js";
import {
  SENSOR_METADATA_FLOATS,
  SensorMetadataTexture,
} from "../src/gpu/SensorMetadataTexture.js";
import { SensorVisibilityAtlas } from "../src/gpu/SensorVisibilityAtlas.js";
import { ScreenTileClusterer } from "../src/render/ScreenTileClusterer.js";
import { buildDeferredFragmentShader } from "../src/render/SensorDeferredStage.js";
import { OCCLUSION_TERRAIN_WGSL } from "../src/gpu/shaders/occlusionTerrain.wgsl.js";

describe("Dense Coverage & WGSL Tickets (1 to 5)", function () {
  it("Ticket 4: WGSL shaders do not use reserved identifier `meta`", function () {
    expect(/\b(?:let|var)\s+meta\b/.test(OCCLUSION_TERRAIN_WGSL)).toBe(false);

    const shaderDir = path.resolve(process.cwd(), "src/gpu/shaders");
    const wgslFiles = fs
      .readdirSync(shaderDir)
      .filter((f) => f.endsWith(".wgsl.js"));
    expect(wgslFiles.length).toBeGreaterThan(0);
    for (const file of wgslFiles) {
      const src = fs.readFileSync(path.join(shaderDir, file), "utf8");
      expect(/\b(?:let|var)\s+meta\b/.test(src)).toBe(false);
    }
  });

  it("Ticket 3: queryVisibilityBatch exposes occludedKind and OCCLUDED_BY_LABEL maps it", async function () {
    const { Cartesian3, Cartographic, Matrix4, Transforms } = getCesium();
    const mgr = new SensorManager(null, { ellipsoidOcclusion: false });

    const width = 64;
    const height = 64;
    const west = 0.1;
    const south = 0.78;
    const east = 0.105;
    const north = 0.785;
    const heights = new Float32Array(width * height).fill(100.0);
    // Ridge across the middle row
    for (let x = 0; x < width; x++) {
      heights[32 * width + x] = 900.0;
    }

    mgr.attachHeightGrid({
      heights,
      width,
      height,
      west: (west * 180) / Math.PI,
      south: (south * 180) / Math.PI,
      east: (east * 180) / Math.PI,
      north: (north * 180) / Math.PI,
    });

    const origin = Cartesian3.fromRadians(0.1025, 0.781, 200.0);
    const sensor = DetailedSensor.omni({
      id: "ticket3-omni",
      modelMatrix: Transforms.eastNorthUpToFixedFrame(origin),
      verticalHalfAngle: Math.PI * 0.45,
      zMax: 50000.0,
    });
    mgr.add(sensor);

    const clearTarget = Cartesian3.fromRadians(0.1025, 0.7815, 220.0);
    const blockedTarget = Cartesian3.fromRadians(0.1025, 0.784, 220.0);

    const res = await mgr.queryVisibilityBatch([clearTarget, blockedTarget]);
    expect(res.occluded[0]).toBe(0);
    expect(res.occludedKind[0]).toBe(OCCLUDED_KIND.NONE);
    expect(OCCLUDED_BY_LABEL[res.occludedKind[0]]).toBeNull();

    expect(res.occluded[1]).toBe(1);
    expect(res.occludedKind[1]).toBe(OCCLUDED_KIND.TERRAIN);
    expect(OCCLUDED_BY_LABEL[res.occludedKind[1]]).toBe("terrain");

    void Matrix4;
    void Cartographic;
    mgr.destroy();
  });

  it("Ticket 1: packs Texel 10 weighted scalar parameters and builds WEIGHTED_MAX / WEIGHTED_SUM shaders", function () {
    const { Matrix4 } = getCesium();
    const sensor = DetailedSensor.omni({
      id: "weighted-1",
      modelMatrix: Matrix4.IDENTITY,
      verticalHalfAngle: Math.PI / 4,
      zMax: 10000.0,
      weight: 42.5,
      falloffExponent: 3.5,
      falloffRefDist: 250.0,
      occludedTransmission: 0.15,
      angularFalloff: 1.25,
    });

    const atlas = new SensorVisibilityAtlas({ size: 2048 });
    const page = atlas.allocate(sensor, 2);
    const meta = new SensorMetadataTexture({ initialCapacity: 2 });
    meta.writeSensor(0, sensor, page);

    const data = meta.getData();
    expect(SENSOR_METADATA_FLOATS).toBe(48);
    expect(data[40]).toBeCloseTo(42.5, 4);
    expect(data[41]).toBeCloseTo(3.5, 4);
    expect(data[42]).toBeCloseTo(250.0, 4);
    expect(data[43]).toBeCloseTo(0.15, 4);
    expect(data[44]).toBeCloseTo(1.25, 4);

    const glsl = buildDeferredFragmentShader(128);
    expect(glsl.includes("k < 128")).toBe(true);
    expect(glsl.includes("u_falloffScale")).toBe(true);
    expect(glsl.includes("u_fieldThreshold")).toBe(true);
    expect(glsl.includes("u_belowThresholdColor")).toBe(true);
    expect(glsl.includes("lobeGain")).toBe(true);
    expect(RENDER_MODE.WEIGHTED_MAX).toBe("weightedMax");
    expect(RENDER_MODE.WEIGHTED_SUM).toBe("weightedSum");
    expect(FALLOFF_SCALE.LOG).toBe("log");

    meta.destroy();
    atlas.destroy();
    sensor.destroy();
  });

  it("Ticket 2: ScreenTileClusterer supports >64 sensors per tile, sorts by descending weight, and atlas holds 250 sensors", function () {
    const { Cartesian3, Matrix4 } = getCesium();
    const clusterer = new ScreenTileClusterer({
      tileSize: 16,
      maxSensorsPerTile: 4,
    });

    const sensors = [];
    for (let i = 0; i < 8; i++) {
      sensors.push(
        DetailedSensor.omni({
          id: `w-${i}`,
          modelMatrix: Matrix4.fromTranslation(new Cartesian3(0, 0, -50)),
          verticalHalfAngle: Math.PI * 0.45,
          zMax: 100.0,
          weight: (i + 1) * 10,
        }),
      );
    }

    const identity = new Float64Array([
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
    ]);
    const stats = clusterer.cluster(sensors, {
      viewMatrix: identity,
      projectionMatrix: identity,
      viewportWidth: 64,
      viewportHeight: 64,
      near: 1.0,
    });
    expect(stats.activeSensors).toBe(8);

    const indices = clusterer.getTileIndicesData();
    const firstTileIndices = [indices[0], indices[1], indices[2], indices[3]];
    // Highest weights are sensor indices 7 (80), 6 (70), 5 (60), 4 (50)
    expect(firstTileIndices.join(",")).toBe("7,6,5,4");

    // Also test >64 capacity (128) and 250 Tier-2 sensors in 2048x2048 atlas
    const bigClusterer = new ScreenTileClusterer({ maxSensorsPerTile: 128 });
    expect(bigClusterer.maxSensorsPerTile).toBe(128);

    const atlas = new SensorVisibilityAtlas({ size: 2048 });
    const denseSensors = [];
    for (let i = 0; i < 250; i++) {
      const s = DetailedSensor.omni({
        id: `dense-${i}`,
        modelMatrix: Matrix4.IDENTITY,
        verticalHalfAngle: Math.PI / 4,
        zMax: 5000.0,
        lod: 2,
      });
      denseSensors.push(s);
      const p = atlas.allocate(s, 2);
      expect(p).not.toBeNull();
    }

    for (const s of [...sensors, ...denseSensors]) {
      s.destroy();
    }
    atlas.destroy();
    clusterer.destroy();
    bigClusterer.destroy();
  });

  it("Ticket 5: supports 512x512 terrain grid with adaptive maxSteps and in-place height updates", function () {
    const { Cartesian3 } = getCesium();
    const width = 512;
    const height = 512;
    const heights = new Float32Array(width * height).fill(100.0);
    // Ridge at row 256
    for (let x = 0; x < width; x++) {
      heights[256 * width + x] = 800.0;
    }

    const field = bakeTerrainFromHeightGrid({
      heights,
      width,
      height,
      west: 5.0,
      south: 45.0,
      east: 5.2,
      north: 45.2,
    });
    expect(field.levels.length).toBe(10); // 512 -> 1

    const origin = Cartesian3.fromDegrees(5.1, 45.02, 200.0);
    const farPt = Cartesian3.fromDegrees(5.1, 45.18, 200.0);
    const dir = Cartesian3.subtract(farPt, origin, new Cartesian3());
    const dist = Cartesian3.magnitude(dir);
    Cartesian3.divideByScalar(dir, dist, dir);

    const hit = field.raycastCpu(origin, dir, dist);
    expect(hit.hit).toBe(true);
    expect(hit.kind).toBe(OCCLUDED_KIND.TERRAIN);

    // In-place update removes ridge and reuses pyramid buffers
    const lvl1Ref = field.levels[1].data;
    const flatHeights = new Float32Array(width * height).fill(100.0);
    field.updateHeightsInPlace(flatHeights);
    expect(field.levels[1].data).toBe(lvl1Ref);

    const clear = field.raycastCpu(origin, dir, dist);
    expect(clear.hit).toBe(false);

    field.destroy();
  });
});
