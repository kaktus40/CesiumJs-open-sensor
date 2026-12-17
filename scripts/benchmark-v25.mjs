/**
 * Side-by-side comparison benchmark for v2.5 optimizations and features:
 * 1. Global Terrain Hi-Z vs Sensor-Centered Local Hi-Z Clipmap resolution.
 * 2. Sequential LineOfSightAnalysis vs `useGpuBatch: true` on 200 targets.
 * 3. `Tiles3dWorkerPool` async decoding vs synchronous `parseB3dmTriangles`.
 *
 * Usage:
 *   node scripts/benchmark-v25.mjs
 *
 * @module scripts/benchmark-v25
 */

import * as Cesium from "cesium";
import { performance } from "node:perf_hooks";
import { configureCesium } from "../src/cesium.js";
import { OccluderRegistry } from "../src/core/OccluderRegistry.js";
import { buildMinimalGlb } from "../src/core/GltfTriangles.js";
import {
  TerrainGpuField,
  computeLocalClipmapRectangle,
} from "../src/gpu/TerrainGpuField.js";
import { parseB3dmTriangles } from "../src/gpu/Tiles3dParser.js";
import { Tiles3dWorkerPool } from "../src/gpu/Tiles3dWorkerPool.js";
import {
  LOS_MODE,
  LineOfSightAnalysis,
  generateSectorTargets,
} from "../src/queries/LineOfSightAnalysis.js";

configureCesium(Cesium);

function formatMs(ms) {
  return `${ms.toFixed(2)} ms`;
}

async function runClipmapComparison() {
  const origin = Cesium.Cartesian3.fromDegrees(6.865, 45.832, 3200);
  const heights = new Float32Array(256 * 256);
  const globalField = new TerrainGpuField({
    width: 256,
    height: 256,
    rectangle: Cesium.Rectangle.MAX_VALUE,
    heights,
  });
  const localRect = computeLocalClipmapRectangle(origin, 4000);
  const localField = new TerrainGpuField({
    width: 256,
    height: 256,
    rectangle: localRect,
    heights,
  });

  const earthCircumferenceM = 40075017;
  const globalCellM =
    ((globalField.rectangle.east - globalField.rectangle.west) /
      (2 * Math.PI)) *
    earthCircumferenceM *
    (1 / 256);
  const localCellM =
    ((localField.rectangle.east - localField.rectangle.west) / (2 * Math.PI)) *
    earthCircumferenceM *
    Math.cos((45.832 * Math.PI) / 180) *
    (1 / 256);

  console.log(
    "=== 1. Terrain Hi-Z: Global vs Local Sensor Clipmap (256x256) ===",
  );
  console.log(`Global Hi-Z cell size   : ~${globalCellM.toFixed(1)} m/texel`);
  console.log(`Local Clipmap (4 km)    : ~${localCellM.toFixed(2)} m/texel`);
  console.log(
    `Resolution gain         : ${(globalCellM / localCellM).toFixed(0)}x finer`,
  );
}

async function runLosBatchComparison() {
  const origin = Cesium.Cartesian3.fromDegrees(6.865, 45.832, 2200);
  const targets = generateSectorTargets(origin, {
    azimuth: 45,
    fovHorizontal: 120,
    minRange: 200,
    maxRange: 3000,
    azimuthSteps: 20,
    rangeSteps: 10,
  });

  const registry = new OccluderRegistry();
  for (let i = 0; i < 8; i++) {
    registry.add({
      id: `bench-bldg-${i}`,
      position: Cesium.Cartesian3.fromDegrees(
        6.868 + i * 0.002,
        45.835 + i * 0.001,
        2150,
      ),
      box: { dimensions: new Cesium.Cartesian3(45, 45, 160) },
    });
  }

  const seqLos = new LineOfSightAnalysis({
    origin,
    targets,
    registry,
    mode: LOS_MODE.ANALYTIC,
    useGpuBatch: false,
  });
  const t0 = performance.now();
  const seqOut = await seqLos.analyze();
  const seqMs = performance.now() - t0;

  const batchLos = new LineOfSightAnalysis({
    origin,
    targets,
    registry,
    mode: LOS_MODE.ANALYTIC,
    useGpuBatch: true,
  });
  const t1 = performance.now();
  const batchOut = await batchLos.analyze();
  const batchMs = performance.now() - t1;

  console.log(
    "\n=== 2. LineOfSightAnalysis: Sequential vs useGpuBatch (200 targets) ===",
  );
  console.log(
    `Sequential (useGpuBatch=false): ${formatMs(seqMs)} (visible=${seqOut.summary.visible}, occluded=${seqOut.summary.occluded})`,
  );
  console.log(
    `Batch      (useGpuBatch=true) : ${formatMs(batchMs)} (visible=${batchOut.summary.visible}, occluded=${batchOut.summary.occluded})`,
  );

  seqLos.destroy();
  batchLos.destroy();
}

async function runWorkerPoolComparison() {
  const glb = buildMinimalGlb(
    new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0, 10, 10, 5]),
    new Uint16Array([0, 1, 2, 1, 3, 2]),
  );
  const batchCount = 20;

  const t0 = performance.now();
  let syncTris = 0;
  for (let i = 0; i < batchCount; i++) {
    syncTris += parseB3dmTriangles(glb).triangleCount;
  }
  const syncMs = performance.now() - t0;

  const pool = new Tiles3dWorkerPool({ maxWorkers: 2 });
  const t1 = performance.now();
  const decoded = await Promise.all(
    Array.from({ length: batchCount }, () => pool.decode(glb)),
  );
  const poolMs = performance.now() - t1;
  const poolTris = decoded.reduce((acc, d) => acc + d.triangleCount, 0);
  const stats = pool.getStats();
  pool.destroy();

  console.log(
    "\n=== 3. 3D Tiles Decoding: Sync vs Tiles3dWorkerPool (20 tiles) ===",
  );
  console.log(
    `Sync parseB3dmTriangles       : ${formatMs(syncMs)} (tris=${syncTris})`,
  );
  console.log(
    `Tiles3dWorkerPool.decode()    : ${formatMs(poolMs)} (tris=${poolTris}, jobs=${stats.jobsCompleted})`,
  );
}

await runClipmapComparison();
await runLosBatchComparison();
await runWorkerPoolComparison();
