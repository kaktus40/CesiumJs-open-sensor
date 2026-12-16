/**
 * Side-by-side comparison script for `OpenViewshed` (PCF OFF vs PCF ON, and
 * in-place pose update vs geometry rebuild).
 *
 * Usage:
 *   node scripts/compare-viewshed-pcf.mjs
 *
 * @module scripts/compare-viewshed-pcf
 */

import { performance } from "node:perf_hooks";
import { configureCesium, getCesium } from "../src/cesium.js";
import { getCesiumAdapterInfo } from "../src/cesiumAdapter.js";
import { OpenViewshed } from "../src/render/OpenViewshed.js";
import { createTestCesium } from "./cesium-test-double.mjs";

configureCesium(createTestCesium());
const { Cartesian3 } = getCesium();

const origin = new Cartesian3(4510000, 510000, 4490000);

console.log("=== cesiumjs-open-sensor — OpenViewshed & PCF Comparison ===");
console.log("Cesium adapter:", JSON.stringify(getCesiumAdapterInfo()));

for (const pcfEnabled of [false, true]) {
  const t0 = performance.now();
  const vs = new OpenViewshed({
    origin,
    azimuth: 45,
    elevation: -8,
    fovHorizontal: 90,
    fovVertical: 60,
    minRange: 10,
    maxRange: 3000,
    pcfEnabled,
    pcfRadius: 1.25,
    lod: 0,
  });
  const initMs = performance.now() - t0;

  const tPose0 = performance.now();
  for (let i = 0; i < 50; i++) {
    vs.update({ azimuth: 45 + i * 0.5 });
  }
  const poseMs = performance.now() - tPose0;

  const tGeom0 = performance.now();
  vs.update({ fovHorizontal: 105, maxRange: 3500 });
  const geomMs = performance.now() - tGeom0;

  const stats = vs.getManager().getStats();
  console.log(
    `[PCF=${pcfEnabled ? "ON (3x3)" : "OFF (1-tap)"}] init=${initMs.toFixed(2)}ms | 50x poseUpdate=${poseMs.toFixed(2)}ms | geomRebuild=${geomMs.toFixed(2)}ms | sensors=${stats.sensorCount}`,
  );
  vs.destroy();
}
