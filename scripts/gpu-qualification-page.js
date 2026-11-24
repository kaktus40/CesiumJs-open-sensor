/**
 * Page navigateur de qualification G3 du backend GPU de `viewOf()`.
 *
 * Elle rejoue exactement les douze scénarios de
 * `scripts/qualify-visibility-query.mjs` et compare trois chemins :
 * le backend GPU, le même chemin forcé en CPU, et l'oracle indépendant.
 * Aucun viewer Cesium n'est nécessaire : le contexte WebGL2 de calcul est
 * créé par `GpuComputeContext` et vérifié par le runner Node.
 */
import * as Cesium from "cesium";

import { configureCesium } from "../src/cesium.js";

configureCesium(Cesium);

const { buildScenarios, compareView } =
  await import("./qualify-visibility-query.mjs");
const { oracleViews } = await import("./visibility-query-oracle.mjs");
const { VIEW_RASTER_SIZE } =
  await import("../src/core/SensorVisibilityQuery.js");

function bySensor(views) {
  const map = new Map();
  for (const view of views) {
    map.set(view.sensor.id, view);
  }
  return map;
}

function compareBackend(gpu, cpu) {
  const issues = [];
  const tolerance = Math.max(1e-3, 1e-5 * cpu.distance);
  if (gpu.occluded !== cpu.occluded) {
    issues.push({
      type: "occluded",
      detail: `${gpu.occluded}/${cpu.occluded}`,
    });
  }
  if ((gpu.hit === null) !== (cpu.hit === null)) {
    issues.push({
      type: "hitNull",
      detail: `${gpu.hit === null ? "null" : "hit"}/${
        cpu.hit === null ? "null" : "hit"
      }`,
    });
  }
  if (Math.abs(gpu.distance - cpu.distance) > tolerance) {
    issues.push({
      type: "distance",
      detail: `${gpu.distance}/${cpu.distance}`,
      tolerance: tolerance,
    });
  }
  if (Math.abs(gpu.azimuth - cpu.azimuth) > 1e-9) {
    issues.push({ type: "azimuth", detail: `${gpu.azimuth}/${cpu.azimuth}` });
  }
  if (Math.abs(gpu.elevation - cpu.elevation) > 1e-9) {
    issues.push({
      type: "elevation",
      detail: `${gpu.elevation}/${cpu.elevation}`,
    });
  }
  if (gpu.hit && cpu.hit) {
    if (gpu.hit.facet !== cpu.hit.facet) {
      issues.push({
        type: "facet",
        detail: `${gpu.hit.facet}/${cpu.hit.facet}`,
      });
    }
    if (gpu.hit.beamDistance !== cpu.hit.beamDistance) {
      issues.push({
        type: "beamDistance",
        detail: `${gpu.hit.beamDistance}/${cpu.hit.beamDistance}`,
      });
    }
  }
  return issues;
}

function countIssues(entries) {
  const counts = {};
  for (const entry of entries) {
    for (const issue of entry.issues) {
      counts[issue.type] = (counts[issue.type] || 0) + 1;
    }
  }
  return counts;
}

async function run() {
  const scenarios = buildScenarios();
  for (const scenario of scenarios) {
    // Activation interne du backend en attente : aucun réglage public.
    scenario.manager._enableQueryRasterGpu = true;
  }
  const results = [];
  for (const scenario of scenarios) {
    const gpuViews = await scenario.manager.viewOf(
      scenario.target,
      scenario.options,
    );
    const gpuTimings = scenario.manager._queryRasterGpuTimings
      ? { ...scenario.manager._queryRasterGpuTimings }
      : null;

    // Le même manager est interrogé une seconde fois avec le backend désactivé
    // : le chemin CPU G3 sert de témoin exempt de contexte WebGL2.
    scenario.manager._enableQueryRasterGpu = false;
    const cpuViews = await scenario.manager.viewOf(
      scenario.target,
      scenario.options,
    );
    const oracle = oracleViews(
      scenario.manager,
      scenario.target,
      scenario.options,
      VIEW_RASTER_SIZE,
    );

    const gpuBySensor = bySensor(gpuViews);
    const cpuBySensor = bySensor(cpuViews);
    const backendComparisons = [];
    for (const [sensorId, cpuView] of cpuBySensor) {
      const gpuView = gpuBySensor.get(sensorId);
      if (!gpuView) {
        backendComparisons.push({
          sensorId: sensorId,
          issues: [{ type: "missingGpu", detail: "vue GPU absente" }],
        });
        continue;
      }
      backendComparisons.push({
        sensorId: sensorId,
        issues: compareBackend(gpuView, cpuView),
      });
      gpuBySensor.delete(sensorId);
    }
    for (const [sensorId] of gpuBySensor) {
      backendComparisons.push({
        sensorId: sensorId,
        issues: [{ type: "extraGpu", detail: "vue GPU sans témoin CPU" }],
      });
    }

    const oracleComparisons = [];
    for (const view of gpuViews) {
      const sensor = view.sensor;
      const expected = oracle.find((entry) => entry.sensor === sensor);
      if (!expected) {
        oracleComparisons.push({
          sensorId: sensor.id,
          issues: [{ type: "missingOracle", detail: "vue oracle absente" }],
        });
        continue;
      }
      oracleComparisons.push(
        compareView(scenario.id, sensor.id, view, expected),
      );
    }
    for (const expected of oracle) {
      if (!gpuViews.some((view) => view.sensor === expected.sensor)) {
        oracleComparisons.push({
          sensorId: expected.sensor.id,
          issues: [{ type: "extraOracle", detail: "vue GPU absente" }],
        });
      }
    }

    const volumetric = gpuTimings !== null;
    results.push({
      id: scenario.id,
      volumetric: volumetric,
      gpuUsed: volumetric && gpuTimings.sensors > 0,
      gpuTimings: gpuTimings,
      gpuViews: gpuViews.length,
      cpuViews: cpuViews.length,
      oracleViews: oracle.length,
      backendIssues: countIssues(backendComparisons),
      oracleIssues: countIssues(oracleComparisons),
      backendComparisons: backendComparisons,
      oracleComparisons: oracleComparisons,
    });
    scenario.manager.destroy();
  }

  function sumIssueCounts(key) {
    const totals = {};
    for (const entry of results) {
      for (const [type, count] of Object.entries(entry[key])) {
        totals[type] = (totals[type] || 0) + count;
      }
    }
    return totals;
  }

  const backendIssues = sumIssueCounts("backendIssues");
  const oracleIssues = sumIssueCounts("oracleIssues");
  const gpuSensors = results.reduce(
    (sum, entry) => sum + (entry.gpuTimings ? entry.gpuTimings.sensors : 0),
    0,
  );
  const contexts = results.filter((entry) => entry.volumetric).length;
  return {
    recordedAt: new Date().toISOString(),
    scenarios: results,
    totals: {
      scenarios: results.length,
      volumetricScenarios: contexts,
      gpuSensors: gpuSensors,
      backendIssues: backendIssues,
      oracleIssues: oracleIssues,
    },
    verdict: {
      backend: Object.keys(backendIssues).length === 0 ? "OK" : "KO",
      oracle: Object.keys(oracleIssues).length === 0 ? "OK" : "KO",
      gpuExercised: contexts > 0 && gpuSensors > 0,
    },
  };
}

window.__gpuQualification = await run();
