/**
 * Side-by-side comparison script for `LineOfSightAnalysis`:
 * - 1 -> N explicit targets vs angular sector probe grid
 * - Elevation profile OFF vs ON
 *
 * Usage:
 *   node scripts/compare-los.mjs
 *
 * @module scripts/compare-los
 */

import { configureCesium, getCesium } from "../src/cesium.js";
import { OccluderRegistry } from "../src/core/OccluderRegistry.js";
import {
  LOS_MODE,
  LineOfSightAnalysis,
} from "../src/queries/LineOfSightAnalysis.js";
import { createTestCesium } from "./cesium-test-double.mjs";

configureCesium(createTestCesium());
const { Cartesian3 } = getCesium();

const origin = new Cartesian3(4510000, 510000, 4490000);
const registry = new OccluderRegistry();
registry.add({
  id: "compare-wall",
  position: new Cartesian3(4510250, 510000, 4490000),
  box: { dimensions: new Cartesian3(20, 400, 200) },
});

const explicitTargets = [
  new Cartesian3(4510500, 510000, 4490000),
  new Cartesian3(4510000, 510500, 4490000),
  new Cartesian3(4510500, 510500, 4490000),
  new Cartesian3(4509500, 510000, 4490000),
];

console.log("=== cesiumjs-open-sensor — LineOfSightAnalysis Comparison ===");

for (const cfg of [
  {
    label: "1->4 Targets (profile OFF)",
    targets: explicitTargets,
    includeProfile: false,
  },
  {
    label: "1->4 Targets (profile ON)",
    targets: explicitTargets,
    includeProfile: true,
  },
  {
    label: "Sector Grid 5x3 (profile OFF)",
    sector: {
      azimuth: 90,
      fovHorizontal: 120,
      minRange: 100,
      maxRange: 800,
      azimuthSteps: 5,
      rangeSteps: 3,
    },
    includeProfile: false,
  },
]) {
  const los = new LineOfSightAnalysis({
    origin,
    targets: cfg.targets,
    sector: cfg.sector || null,
    registry,
    ellipsoidOcclusion: false,
    mode: LOS_MODE.ANALYTIC,
    includeProfile: cfg.includeProfile,
    profileSamples: 24,
  });
  const res = await los.analyze();
  console.log(
    `[${cfg.label}] total=${res.summary.total} visible=${res.summary.visible} occluded=${res.summary.occluded} elapsed=${res.elapsedMs.toFixed(2)}ms`,
  );
  los.destroy();
}

registry.destroy();
