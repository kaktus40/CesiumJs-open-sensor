import { getCesium } from "../src/cesium.js";
import { OccluderRegistry } from "../src/core/OccluderRegistry.js";
import {
  LOS_MODE,
  LineOfSightAnalysis,
} from "../src/queries/LineOfSightAnalysis.js";

describe("v2.6 Lot 3 — Extruded Concave & Holed Polygon Occlusion (Ear-Clipping)", () => {
  it("blocks rays on U-shaped extruded polygon wings while letting rays pass through its concave courtyard", async () => {
    const { Cartesian3 } = getCesium();
    const registry = new OccluderRegistry();

    // U-shaped footprint opening toward the South:
    // West wing: lon [6.000, 6.002], North bridge: lat [45.002, 45.004], East wing: lon [6.004, 6.006]
    // Courtyard opening: lon [6.002, 6.004], lat [45.000, 45.002]
    const uCoords = [
      [6.0, 45.0],
      [6.002, 45.0],
      [6.002, 45.002],
      [6.004, 45.002],
      [6.004, 45.0],
      [6.006, 45.0],
      [6.006, 45.004],
      [6.0, 45.004],
    ];
    registry.add({
      id: "u-building",
      polygon: {
        hierarchy: uCoords.map(([lon, lat]) =>
          Cartesian3.fromDegrees(lon, lat, 100),
        ),
        height: 100,
        extrudedHeight: 200,
      },
    });

    const origin = Cartesian3.fromDegrees(6.003, 44.998, 150);
    // Ray 1: straight North into the open concave courtyard (should clear up to 45.0015)
    const courtyardTarget = Cartesian3.fromDegrees(6.003, 45.0015, 150);
    // Ray 2: straight through the West wing (should be blocked by extruded wall)
    const wingTarget = Cartesian3.fromDegrees(6.001, 45.005, 150);

    const los = new LineOfSightAnalysis({
      origin,
      targets: [courtyardTarget, wingTarget],
      registry,
      ellipsoidOcclusion: false,
      mode: LOS_MODE.ANALYTIC,
    });
    const out = await los.analyze();
    expect(out.results[0].visible).toBe(true);
    expect(out.results[1].visible).toBe(false);
    expect(out.results[1].occludedBy).toBe("entity");

    los.destroy();
    registry.destroy();
  });

  it("triangulates PolygonHierarchy with interior holes and emits inner hole walls", async () => {
    const { Cartesian3 } = getCesium();
    const registry = new OccluderRegistry();

    const outer = [
      [6.0, 45.0],
      [6.01, 45.0],
      [6.01, 45.01],
      [6.0, 45.01],
    ].map(([lon, lat]) => Cartesian3.fromDegrees(lon, lat, 100));

    const hole = [
      [6.003, 45.003],
      [6.007, 45.003],
      [6.007, 45.007],
      [6.003, 45.007],
    ].map(([lon, lat]) => Cartesian3.fromDegrees(lon, lat, 100));

    registry.add({
      id: "courtyard-donut",
      polygon: {
        hierarchy: { positions: outer, holes: [{ positions: hole }] },
        height: 100,
        extrudedHeight: 200,
      },
    });

    // Vertical ray descending straight through the interior courtyard hole: must be visible!
    const aboveHole = Cartesian3.fromDegrees(6.005, 45.005, 250);
    const belowHole = Cartesian3.fromDegrees(6.005, 45.005, 120);
    // Vertical ray descending onto the solid ring roof: must be occluded at height 200!
    const aboveRing = Cartesian3.fromDegrees(6.0015, 45.005, 250);
    const belowRing = Cartesian3.fromDegrees(6.0015, 45.005, 120);

    const losHole = new LineOfSightAnalysis({
      origin: aboveHole,
      targets: [belowHole],
      registry,
      ellipsoidOcclusion: false,
      mode: LOS_MODE.ANALYTIC,
    });
    const outHole = await losHole.analyze();
    expect(outHole.results[0].visible).toBe(true);

    const losRing = new LineOfSightAnalysis({
      origin: aboveRing,
      targets: [belowRing],
      registry,
      ellipsoidOcclusion: false,
      mode: LOS_MODE.ANALYTIC,
    });
    const outRing = await losRing.analyze();
    expect(outRing.results[0].visible).toBe(false);

    losHole.destroy();
    losRing.destroy();
    registry.destroy();
  });
});
