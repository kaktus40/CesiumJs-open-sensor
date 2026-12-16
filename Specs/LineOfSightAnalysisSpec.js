import { getCesium } from "../src/cesium.js";
import { pickSceneRay } from "../src/cesiumAdapter.js";
import { OccluderRegistry } from "../src/core/OccluderRegistry.js";
import { TerrainGpuField } from "../src/gpu/TerrainGpuField.js";
import {
  LOS_MODE,
  LineOfSightAnalysis,
  generateSectorTargets,
} from "../src/queries/LineOfSightAnalysis.js";

describe("LineOfSightAnalysis (1->N, Sector Grid, Profile & Export)", () => {
  it("resolves clear vs LBVH-occluded targets, exportJson, toGeoJson, and destroy", async () => {
    const { Cartesian3 } = getCesium();
    const origin = new Cartesian3(4510000, 510000, 4490000);
    // Target 1: +200 m along X (blocked by wall at +100 m)
    const blockedTarget = new Cartesian3(4510200, 510000, 4490000);
    // Target 2: +200 m along Y (clear)
    const clearTarget = new Cartesian3(4510000, 510200, 4490000);

    const registry = new OccluderRegistry();
    registry.add({
      id: "los-wall",
      position: new Cartesian3(4510100, 510000, 4490000),
      box: {
        dimensions: new Cartesian3(10, 100, 100),
      },
    });

    const los = new LineOfSightAnalysis({
      origin,
      targets: [blockedTarget, clearTarget],
      registry,
      ellipsoidOcclusion: false,
      mode: LOS_MODE.ANALYTIC,
    });

    const out = await los.analyze();
    expect(out.summary.total).toBe(2);
    expect(out.summary.visible).toBe(1);
    expect(out.summary.occluded).toBe(1);

    const rBlocked = out.results[0];
    expect(rBlocked.visible).toBe(false);
    expect(rBlocked.occludedBy).toBe("entity");
    expect(rBlocked.distanceM).toBeGreaterThan(10);
    expect(rBlocked.distanceM).toBeLessThan(190);
    expect(rBlocked.clearanceM).toBeLessThan(0);
    expect(rBlocked.obstructionPoint).not.toBeNull();

    const rClear = out.results[1];
    expect(rClear.visible).toBe(true);
    expect(rClear.occludedBy).toBe("none");
    expect(rClear.distanceM).toBeCloseTo(200, 1);
    expect(rClear.obstructionPoint).toBeNull();

    const json = los.exportJson();
    expect(json.results.length).toBe(2);

    const geo = los.toGeoJson();
    expect(geo.type).toBe("FeatureCollection");
    // 2 LineStrings + 1 obstruction Point
    expect(geo.features.length).toBe(3);

    los.setEnabled(false);
    expect(los.isEnabled()).toBe(false);
    los.destroy();
    expect(los.isDestroyed()).toBe(true);
    registry.destroy();
  });

  it("detects terrain ridge occlusion and samples elevation profile", async () => {
    const { Cartesian3 } = getCesium();
    const west = 0.1;
    const east = 0.12;
    const south = 0.7;
    const north = 0.72;
    const w = 16;
    const h = 16;
    const heights = new Float32Array(w * h);
    for (let row = 0; row < h; row++) {
      for (let col = 0; col < w; col++) {
        // High ridge across the middle longitude
        heights[row * w + col] = col >= 6 && col <= 9 ? 1500 : 100;
      }
    }
    const terrainField = new TerrainGpuField({
      rectangle: { west, south, east, north },
      width: w,
      height: h,
      heights,
    });

    const origin = Cartesian3.fromRadians(0.102, 0.71, 300);
    const target = Cartesian3.fromRadians(0.118, 0.71, 300);

    const los = new LineOfSightAnalysis({
      origin,
      targets: [target],
      terrainField,
      ellipsoidOcclusion: false,
      mode: LOS_MODE.ANALYTIC,
      includeProfile: true,
      profileSamples: 16,
    });

    const res = await los.analyze();
    expect(res.summary.occluded).toBe(1);
    expect(res.results[0].occludedBy).toBe("terrain");
    expect(res.results[0].profile.length).toBe(16);
    expect(res.results[0].profile[0].distanceM).toBe(0);
    expect(res.results[0].profile[15].distanceM).toBeGreaterThan(100);
    los.destroy();
  });

  it("generates sector probe targets and supports pickSceneRay adapter fallbacks", async () => {
    const { Cartesian3 } = getCesium();
    const origin = new Cartesian3(4510000, 510000, 4490000);
    const probes = generateSectorTargets(origin, {
      azimuth: 90,
      elevation: 0,
      fovHorizontal: 60,
      minRange: 100,
      maxRange: 500,
      azimuthSteps: 4,
      rangeSteps: 2,
    });
    expect(probes.length).toBe(8);

    const fakeHit = { position: new Cartesian3(4510050, 510000, 4490000) };
    const detailedScene = {
      pickFromRayMostDetailed: async () => fakeHit,
    };
    const syncScene = {
      pickFromRay: () => fakeHit,
    };
    expect(
      await pickSceneRay(detailedScene, {
        origin,
        direction: { x: 1, y: 0, z: 0 },
      }),
    ).toBe(fakeHit);
    expect(
      await pickSceneRay(syncScene, {
        origin,
        direction: { x: 1, y: 0, z: 0 },
      }),
    ).toBe(fakeHit);
    expect(await pickSceneRay(null, null)).toBeNull();
  });

  it("hides and excludes prior LOS primitives across consecutive analyze() calls", async () => {
    const cesium = getCesium();
    const { Cartesian3 } = cesium;
    const origPoly = cesium.PolylineCollection;
    const origPts = cesium.PointPrimitiveCollection;
    class MockCollection {
      constructor() {
        this.show = true;
        this.items = [];
      }
      add(item) {
        this.items.push(item);
        return item;
      }
      removeAll() {
        this.items = [];
      }
    }
    cesium.PolylineCollection = MockCollection;
    cesium.PointPrimitiveCollection = MockCollection;

    try {
      const origin = new Cartesian3(4510000, 510000, 4490000);
      const target = new Cartesian3(4510300, 510000, 4490000);
      const hitPoint = new Cartesian3(4510150, 510000, 4490000);

      const mockPrimitives = {
        items: [],
        add(p) {
          this.items.push(p);
          return p;
        },
        remove(p) {
          this.items = this.items.filter((x) => x !== p);
        },
      };
      const showStatesDuringPick = [];
      const mockScene = {
        primitives: mockPrimitives,
        requestRender() {},
        async pickFromRayMostDetailed(_ray, objectsToExclude) {
          for (const p of mockPrimitives.items) {
            showStatesDuringPick.push(p.show);
            expect(objectsToExclude).toContain(p);
          }
          return { position: hitPoint };
        },
      };

      const los = new LineOfSightAnalysis({
        scene: mockScene,
        origin,
        targets: [target],
        ellipsoidOcclusion: false,
        mode: LOS_MODE.HYBRID,
      });

      const first = await los.analyze();
      const second = await los.analyze();

      expect(showStatesDuringPick.length).toBeGreaterThan(0);
      expect(showStatesDuringPick.every((s) => s === false)).toBe(true);
      expect(second.results[0].distanceM).toBeCloseTo(
        first.results[0].distanceM,
        6,
      );
      expect(second.results[0].occludedBy).toBe(first.results[0].occludedBy);
      los.destroy();
    } finally {
      cesium.PolylineCollection = origPoly;
      cesium.PointPrimitiveCollection = origPts;
    }
  });
});
