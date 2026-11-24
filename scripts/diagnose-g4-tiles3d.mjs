import process from "node:process";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  browserArguments,
  browserExecutable,
  browserMode,
  launchPocBrowser,
} from "./poc-browser.mjs";

// Diagnostic en lecture seule de la divergence du snapshot 3D Tiles.
//
// Une seule page, en mode matériel, avec le backend GPU actif. Pour chaque
// senseur et chaque cellule de la grille V figée, on compare :
//   - la distanceCPU du sampler public (visiteur BVH à arrêt anticipé) ;
//   - la distance locale lue dans le snapshot N-1 publié par le backend GPU.
// Aucun fichier de production n'est modifié, aucun seuil n'est réévalué.

const REPORT_PATH =
  process.env.OPEN_SENSOR_DIAG_REPORT ||
  "docs/performance/runs/g4-tiles3d-distance-diagnosis.json";
const PHASE =
  process.env.OPEN_SENSOR_DIAG_PHASE ||
  "G4 — diagnostic lecture seule du snapshot 3D Tiles";
const PORT = Number.parseInt(process.env.OPEN_SENSOR_DIAG_PORT || "5185", 10);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const VIEWPORT = { width: 1920, height: 1080 };

function waitForServer(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = async () => {
      try {
        const response = await fetch(url);
        if (response.ok) {
          resolve();
          return;
        }
      } catch {
        // Le serveur n'est pas encore prêt.
      }
      if (Date.now() >= deadline) {
        reject(new Error(`Serveur indisponible : ${url}`));
        return;
      }
      setTimeout(attempt, 150);
    };
    attempt();
  });
}

async function collect(browser) {
  const page = await browser.newPage({
    viewport: VIEWPORT,
    deviceScaleFactor: 1,
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.goto(`${BASE_URL}/prototype/pylones.html`, { waitUntil: "load" });
  await page.waitForFunction(
    () => Boolean(window.openSensorPrototype?.detailedManager),
    undefined,
    { timeout: 90000 },
  );
  await page.waitForFunction(
    async () => {
      const api = window.openSensorPrototype;
      if (!api || !api.tiles3dReady) {
        return false;
      }
      await api.tiles3dReady;
      return true;
    },
    undefined,
    { timeout: 180000 },
  );
  await page.waitForFunction(
    () => {
      const api = window.openSensorPrototype;
      return (
        api.viewer.scene.globe.tilesLoaded === true && api.tiles3DProxyCount > 0
      );
    },
    undefined,
    { timeout: 180000 },
  );
  await page.waitForFunction(
    () => {
      const api = window.openSensorPrototype;
      const key = api.detailedVisualizer
        .getSensors()
        .map((sensor) => sensor.getMeshVersion())
        .join(",");
      if (window.__g4DiagMeshKey === key) {
        return true;
      }
      window.__g4DiagMeshKey = key;
      return false;
    },
    undefined,
    { timeout: 180000 },
  );

  const result = await page.evaluate(() => {
    const api = window.openSensorPrototype;
    const { Cesium } = api;
    const manager = api.detailedManager;
    const sampler = manager.getTiles3DSampler();
    const store = manager._tiles3DSnapshots;
    const sensors = api.detailedSensors;
    const proxies = [];
    manager._tiles3D.proxies.forEach((proxy) => proxies.push(proxy));
    const canvas = api.viewer.scene.canvas;
    const gl = canvas.getContext("webgl2");
    const debug = gl && gl.getExtension("WEBGL_debug_renderer_info");

    // Même algèbre que le kernel sphère du pipeline GPU, côté CPU, pour
    // distinguer un hit de sphère d'un hit raffiné par OBB.
    function sphereDistance(origin, direction, center, radius, maximumRadius) {
      const offsetX = origin.x - center.x;
      const offsetY = origin.y - center.y;
      const offsetZ = origin.z - center.z;
      const c =
        offsetX * offsetX +
        offsetY * offsetY +
        offsetZ * offsetZ -
        radius * radius;
      const b =
        offsetX * direction.x + offsetY * direction.y + offsetZ * direction.z;
      const discriminant = b * b - c;
      if (discriminant < 0.0) {
        return null;
      }
      const root = Math.sqrt(discriminant);
      let distance = -b - root;
      if (distance <= 0.0) {
        if (c <= 0.0) {
          return null;
        }
        distance = -b + root;
      }
      return distance > 0.0 && distance <= maximumRadius ? distance : null;
    }

    const summary = {
      renderer: gl
        ? gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER)
        : null,
      gpuStatus: manager._getGpuStatus(),
      tiles3DProxyCount: api.tiles3DProxyCount,
      sensorCount: sensors.length,
      samplerPresent: typeof sampler === "function",
      proxyCount: proxies.length,
      proxiesWithObb: proxies.filter((proxy) => Boolean(proxy.obb)).length,
      sensorsWithGrid: 0,
      sensorsWithValidSnapshot: 0,
      cellsCompared: 0,
      cpuHits: 0,
      gpuHits: 0,
      hitNullDisagreements: 0,
      cpuOnlyHits: 0,
      gpuOnlyHits: 0,
      distanceComparisons: 0,
      distanceDisagreementsOver1mm: 0,
      distanceDisagreementsOver10cm: 0,
      distanceDisagreementsOver1m: 0,
      differencesAboveAdr0015Tolerance: 0,
      gpuEqualsTMax: 0,
      cpuEqualsSphere: 0,
      cpuEqualsTMax: 0,
      maximumAbsoluteDistanceDifferenceM: 0,
      sumAbsoluteDistanceDifferenceM: 0,
      perSensor: [],
      examples: [],
    };

    sensors.forEach((sensor, sensorIndex) => {
      const grid =
        typeof sensor._getTiles3DGpuGrid === "function"
          ? sensor._getTiles3DGpuGrid()
          : undefined;
      if (!grid) {
        return;
      }
      summary.sensorsWithGrid += 1;
      const entry = store.getPublished(sensor);
      const valid =
        Boolean(entry) &&
        store.isValid(sensor, manager._versions, sensor._version, grid);
      if (!valid || !entry) {
        return;
      }
      summary.sensorsWithValidSnapshot += 1;

      const clockCount = grid.clockCount;
      const elevationCount = grid.elevationCount;
      const cellCount = clockCount * elevationCount;
      const directions = grid.directionsLocal;
      let sensorCells = 0;
      let sensorHitNull = 0;
      let sensorMaxDifference = 0;
      let sensorGpuEqualsTMax = 0;
      let sensorCpuEqualsSphere = 0;
      let sensorCpuEqualsTMax = 0;

      for (let cell = 0; cell < cellCount; cell++) {
        const row = Math.floor(cell / clockCount);
        const sinElevation = Math.sin(grid.elevations[row]);
        if (!(sinElevation > 0.0)) {
          continue;
        }
        const tMax = grid.zMax / sinElevation;
        if (!(tMax > 0.0)) {
          continue;
        }
        const offset = cell * 3;
        const localDirection = new Cesium.Cartesian3(
          directions[offset],
          directions[offset + 1],
          directions[offset + 2],
        );
        const worldDirection = Cesium.Matrix4.multiplyByPointAsVector(
          sensor.modelMatrix,
          localDirection,
          new Cesium.Cartesian3(),
        );
        if (Cesium.Cartesian3.magnitudeSquared(worldDirection) <= 1e-18) {
          continue;
        }
        Cesium.Cartesian3.normalize(worldDirection, worldDirection);
        const localTarget = Cesium.Cartesian3.multiplyByScalar(
          localDirection,
          tMax,
          new Cesium.Cartesian3(),
        );
        const worldTarget = Cesium.Matrix4.multiplyByPoint(
          sensor.modelMatrix,
          localTarget,
          new Cesium.Cartesian3(),
        );
        const worldRadius = Cesium.Cartesian3.distance(
          sensor.origin,
          worldTarget,
        );
        if (!(worldRadius > 0.0)) {
          continue;
        }

        const cpuHit = sampler
          ? sampler(sensor.origin, worldDirection, worldRadius)
          : null;
        const cpuLocal =
          cpuHit === null || !Number.isFinite(cpuHit)
            ? NaN
            : Math.min(tMax, cpuHit * (tMax / worldRadius));
        const gpuLocal = entry.distancesLocal[cell];
        const cpuHasHit = Number.isFinite(cpuLocal);
        const gpuHasHit = Number.isFinite(gpuLocal);

        // Distance d'entrée de sphère la plus proche, dans le même repère que
        // le kernel GPU. Elle permet de reconnaître un hit CPU de sphère et un
        // hit GPU ramené à la portée maximale de la cellule.
        let nearestSphereLocal = NaN;
        let nearestSphereHasObb = null;
        if (cpuHasHit || gpuHasHit) {
          for (const proxy of proxies) {
            const sphereWorld = sphereDistance(
              sensor.origin,
              worldDirection,
              proxy.center,
              proxy.radius,
              worldRadius,
            );
            if (sphereWorld === null) {
              continue;
            }
            const sphereLocal = Math.min(
              tMax,
              sphereWorld * (tMax / worldRadius),
            );
            if (
              !Number.isFinite(nearestSphereLocal) ||
              sphereLocal < nearestSphereLocal
            ) {
              nearestSphereLocal = sphereLocal;
              nearestSphereHasObb = Boolean(proxy.obb);
            }
          }
        }
        const tolerance = (value) => 1e-6 * Math.max(1.0, Math.abs(value));
        const gpuAtTMax =
          gpuHasHit && Math.abs(gpuLocal - tMax) <= tolerance(tMax);
        const cpuAtSphere =
          cpuHasHit &&
          Number.isFinite(nearestSphereLocal) &&
          Math.abs(cpuLocal - nearestSphereLocal) <=
            tolerance(nearestSphereLocal);
        const cpuAtTMax =
          cpuHasHit && Math.abs(cpuLocal - tMax) <= tolerance(tMax);
        if (gpuAtTMax) {
          summary.gpuEqualsTMax += 1;
          sensorGpuEqualsTMax += 1;
        }
        if (cpuAtSphere) {
          summary.cpuEqualsSphere += 1;
          sensorCpuEqualsSphere += 1;
        }
        if (cpuAtTMax) {
          summary.cpuEqualsTMax += 1;
          sensorCpuEqualsTMax += 1;
        }

        summary.cellsCompared += 1;
        sensorCells += 1;
        if (cpuHasHit) {
          summary.cpuHits += 1;
        }
        if (gpuHasHit) {
          summary.gpuHits += 1;
        }
        if (cpuHasHit !== gpuHasHit) {
          summary.hitNullDisagreements += 1;
          sensorHitNull += 1;
          if (cpuHasHit) {
            summary.cpuOnlyHits += 1;
          } else {
            summary.gpuOnlyHits += 1;
          }
          if (summary.examples.length < 24) {
            summary.examples.push({
              sensorIndex,
              cell,
              row,
              kind: cpuHasHit ? "cpu only" : "gpu only",
              cpuDistanceM: cpuHasHit ? cpuLocal : null,
              gpuDistanceM: gpuHasHit ? gpuLocal : null,
              tMaxLocalM: tMax,
              nearestSphereLocalM: Number.isFinite(nearestSphereLocal)
                ? nearestSphereLocal
                : null,
              nearestSphereHasObb,
              gpuEqualsTMax: gpuAtTMax,
              cpuEqualsSphere: cpuAtSphere,
            });
          }
          continue;
        }
        if (!cpuHasHit) {
          continue;
        }
        const difference = Math.abs(cpuLocal - gpuLocal);
        summary.distanceComparisons += 1;
        summary.sumAbsoluteDistanceDifferenceM += difference;
        if (difference > 1e-3) {
          summary.distanceDisagreementsOver1mm += 1;
        }
        if (difference > 0.1) {
          summary.distanceDisagreementsOver10cm += 1;
        }
        if (difference > 1.0) {
          summary.distanceDisagreementsOver1m += 1;
        }
        // Borne ADR-0015 révision 1, sans la modifier : max(1 mm, 1e-5 × d_cpu).
        const adr0015Tolerance = Math.max(1e-3, 1e-5 * Math.abs(cpuLocal));
        if (difference > adr0015Tolerance) {
          summary.differencesAboveAdr0015Tolerance += 1;
        }
        if (difference > sensorMaxDifference) {
          sensorMaxDifference = difference;
        }
        if (difference > summary.maximumAbsoluteDistanceDifferenceM) {
          summary.maximumAbsoluteDistanceDifferenceM = difference;
        }
        if (difference > 1e-3 && summary.examples.length < 24) {
          summary.examples.push({
            sensorIndex,
            cell,
            row,
            kind: "distance",
            cpuDistanceM: cpuLocal,
            gpuDistanceM: gpuLocal,
            differenceM: difference,
            tMaxLocalM: tMax,
            nearestSphereLocalM: Number.isFinite(nearestSphereLocal)
              ? nearestSphereLocal
              : null,
            nearestSphereHasObb,
            gpuEqualsTMax: gpuAtTMax,
            cpuEqualsSphere: cpuAtSphere,
          });
        }
      }

      summary.perSensor.push({
        sensorIndex,
        lod: grid.source?.lod ?? null,
        clockCount,
        elevationCount,
        cells: sensorCells,
        hitNullDisagreements: sensorHitNull,
        gpuEqualsTMax: sensorGpuEqualsTMax,
        cpuEqualsSphere: sensorCpuEqualsSphere,
        cpuEqualsTMax: sensorCpuEqualsTMax,
        maximumAbsoluteDistanceDifferenceM: sensorMaxDifference,
      });
    });

    summary.meanAbsoluteDistanceDifferenceM =
      summary.distanceComparisons > 0
        ? summary.sumAbsoluteDistanceDifferenceM / summary.distanceComparisons
        : null;
    return summary;
  });

  result.errors = errors;
  await page.close();
  return result;
}

async function run() {
  if (browserMode() !== "hardware") {
    throw new Error(
      "Le diagnostic G4 requiert OPEN_SENSOR_POC_GPU=hardware : aucun rendu logiciel.",
    );
  }
  const server = spawn(
    process.execPath,
    [
      "node_modules/vite/bin/vite.js",
      "--port",
      String(PORT),
      "--host",
      "127.0.0.1",
    ],
    { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
  );
  let browser;
  try {
    await waitForServer(BASE_URL, 30000);
    browser = await launchPocBrowser();
    const measurement = await collect(browser);
    const report = {
      recordedAt: new Date().toISOString(),
      phase: PHASE,
      source: "scripts/diagnose-g4-tiles3d.mjs",
      scope: "diagnostic non décisionnel — aucun verdict G4 réévalué",
      environment: {
        browserExecutable: browserExecutable(),
        browserArguments: browserArguments(),
        renderer: measurement.renderer,
        gpuStatus: measurement.gpuStatus,
        tiles3DProxyCount: measurement.tiles3DProxyCount,
        sensorCount: measurement.sensorCount,
      },
      method:
        "Comparaison cellule par cellule, sur la grille V figée de la scène G4, entre la distance du sampler CPU public (visiteur BVH à arrêt anticipé) et la distance locale du snapshot N-1 publié par le backend GPU.",
      measurement,
    };
    mkdirSync(dirname(REPORT_PATH), { recursive: true });
    writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`Rapport : ${REPORT_PATH}`);
    console.log(
      `Cellules : ${measurement.cellsCompared} |hit/null ${measurement.hitNullDisagreements} (CPU seul ${measurement.cpuOnlyHits}, GPU seul ${measurement.gpuOnlyHits})`,
    );
    console.log(
      `Distances comparées : ${measurement.distanceComparisons} |>1 mm ${measurement.distanceDisagreementsOver1mm} |>10 cm ${measurement.distanceDisagreementsOver10cm} |>1 m ${measurement.distanceDisagreementsOver1m} |hors tolérance ADR-0015 ${measurement.differencesAboveAdr0015Tolerance} |max ${measurement.maximumAbsoluteDistanceDifferenceM} m`,
    );
    if (measurement.errors.length > 0) {
      throw new Error(`Erreurs de page : ${measurement.errors.join(" | ")}`);
    }
    return report;
  } finally {
    if (browser) {
      await browser.close();
    }
    server.kill("SIGTERM");
  }
}

await run();
