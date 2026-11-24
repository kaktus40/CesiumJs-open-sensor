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

// Banc matériel du coût CPU de `SensorManager.viewOf()` avec rendu Cesium
// actif. Le mode matériel est imposé : SwiftShader ne qualifie pas G5. Les
// trois exécutions sont enregistrées avant toute lecture du gain.

const REPORT_PATH =
  process.env.OPEN_SENSOR_QUERY_BENCHMARK_REPORT ||
  "docs/performance/runs/query-benchmark-hardware.json";
const PORT = Number.parseInt(process.env.OPEN_SENSOR_QUERY_PORT || "5181", 10);
const BACKEND = process.env.OPEN_SENSOR_QUERY_BACKEND === "cpu" ? "cpu" : "gpu";
const BASE_URL = `http://127.0.0.1:${PORT}`;
const SENSOR_COUNTS = [1, 100, 400, 500];
const ITERATIONS = 3;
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

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    runs: sorted.length,
    minMs: sorted[0],
    medianMs: sorted[Math.floor(sorted.length / 2)],
    maxMs: sorted[sorted.length - 1],
  };
}

async function runBrowser() {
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
  let serverOutput = "";
  server.stdout.on("data", (chunk) => {
    serverOutput += String(chunk);
  });
  server.stderr.on("data", (chunk) => {
    serverOutput += String(chunk);
  });

  let browser;
  try {
    await waitForServer(BASE_URL, 30000);
    browser = await launchPocBrowser();
    const page = await browser.newPage({ viewport: VIEWPORT });
    await page.goto(`${BASE_URL}/prototype/pylones.html?tiles3d=0`);
    await page.waitForFunction(
      () => window.openSensorPrototype && window.Cesium,
      { timeout: 60000 },
    );
    return await page.evaluate(
      async ({ sensorCounts, iterations, backend }) => {
        const {
          Cartesian3,
          Color,
          Ellipsoid,
          Math: CesiumMath,
          Matrix4,
        } = window.Cesium;
        const { DetailedSensor } = await import("/src/core/DetailedSensor.js");
        const { SensorManager } = await import("/src/core/SensorManager.js");

        const viewer = window.openSensorPrototype.viewer;
        viewer.useDefaultRenderLoop = false;
        viewer.scene.requestRenderMode = false;
        while (viewer.scene.primitives.length > 0) {
          viewer.scene.primitives.remove(viewer.scene.primitives.get(0));
        }
        const canvas = viewer.scene.canvas;
        const gl = canvas.getContext("webgl2");
        const debug = gl && gl.getExtension("WEBGL_debug_renderer_info");
        const timer = gl && gl.getExtension("EXT_disjoint_timer_query_webgl2");
        const environment = {
          userAgent: navigator.userAgent,
          canvas: canvas.width + "x" + canvas.height,
          webgl2: Boolean(gl),
          timer: Boolean(timer),
          renderer: gl
            ? gl.getParameter(
                debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER,
              )
            : null,
          cesiumVersion: window.Cesium.VERSION || null,
          browserMode: "hardware",
        };
        const software = /swiftshader|llvmpipe|software/i.test(
          environment.renderer || "",
        );

        // Le rendu est actif mais piloté explicitement : la boucle par défaut
        // est arrêtée et `viewer.render()` est appelé avant chaque mesure. Les
        // cessions requestAnimationFrame de `viewOf()` restent donc seules
        // responsables de la latence mesurée, sans rendu concurrent parasite.
        const renderLoop = "explicit-viewer-render";

        function summarizeSamples(values) {
          const sorted = [...values].sort((a, b) => a - b);
          return {
            runs: sorted.length,
            minMs: sorted[0],
            medianMs: sorted[Math.floor(sorted.length / 2)],
            maxMs: sorted[sorted.length - 1],
          };
        }

        const origin = Cartesian3.fromDegrees(-75.0, 40.0, 1200000.0);
        const target = Cartesian3.fromDegrees(-75.0, 40.0, 1300000.0);
        const targetRadius = 25000.0;
        const up = Cartesian3.normalize(origin, new Cartesian3());
        const eye = Cartesian3.add(
          origin,
          Cartesian3.multiplyByScalar(up, 300000.0, new Cartesian3()),
          new Cartesian3(),
        );
        viewer.camera.setView({
          destination: eye,
          orientation: {
            heading: 0.0,
            pitch: -CesiumMath.PI_OVER_TWO,
            roll: 0.0,
          },
        });

        const ellipsoid = {
          id: "query-target-ellipsoid",
          position: target,
          dimensions: new Cartesian3(
            targetRadius * 2,
            targetRadius * 2,
            targetRadius * 2,
          ),
        };
        const targetEntity = viewer.entities.add({
          id: ellipsoid.id,
          position: ellipsoid.position,
          ellipsoid: {
            radii: ellipsoid.dimensions,
            material: Color.WHITE.withAlpha(0.5),
          },
        });

        const occluder = viewer.entities.add({
          id: "query-occluder",
          position: Cartesian3.fromDegrees(-75.0, 40.0, 1250000.0),
          ellipsoid: {
            // Matériau opaque : `isOccluderEntity` écarte les volumes
            // translucides du registre du manager.
            radii: new Cartesian3(4000.0, 4000.0, 4000.0),
            material: Color.RED,
          },
        });

        function makeSensor(index) {
          const position = Cartesian3.add(
            origin,
            new Cartesian3(
              (index % 20) * 12.0,
              Math.floor(index / 20) * 12.0,
              0.0,
            ),
            new Cartesian3(),
          );
          const toTarget = Cartesian3.normalize(
            Cartesian3.subtract(target, position, new Cartesian3()),
            new Cartesian3(),
          );
          // Inclinaison identique dans les deux bancs : viser exactement la
          // cible placerait l'élévation à π/2, juste hors du motif conique,
          // et l'ancienne requête rejetterait la cible avant tout raycast.
          const upRef =
            Math.abs(Cartesian3.dot(toTarget, Cartesian3.UNIT_Z)) > 0.9
              ? Cartesian3.UNIT_X
              : Cartesian3.UNIT_Z;
          const lateral = Cartesian3.normalize(
            Cartesian3.cross(upRef, toTarget, new Cartesian3()),
            new Cartesian3(),
          );
          const axis = Cartesian3.normalize(
            Cartesian3.add(
              toTarget,
              Cartesian3.multiplyByScalar(
                lateral,
                Math.tan(0.08),
                new Cartesian3(),
              ),
              new Cartesian3(),
            ),
            new Cartesian3(),
          );
          const right = Cartesian3.normalize(
            Cartesian3.cross(upRef, axis, new Cartesian3()),
            new Cartesian3(),
          );
          const trueUp = Cartesian3.cross(axis, right, new Cartesian3());
          const rotation = new Cesium.Matrix3(
            right.x,
            trueUp.x,
            axis.x,
            right.y,
            trueUp.y,
            axis.y,
            right.z,
            trueUp.z,
            axis.z,
          );
          const modelMatrix = Matrix4.fromRotationTranslation(
            rotation,
            position,
            new Matrix4(),
          );
          return DetailedSensor.conic({
            id: `query-sensor-${index}`,
            outerHalfAngle: 0.32,
            zMin: 0.0,
            zMax: 200000.0,
            maximumRadius: 200000.0,
            modelMatrix,
          });
        }

        const scenarios = [];
        for (const sensorCount of sensorCounts) {
          // Les flags du manager écrasent les options posées directement sur
          // les senseurs : ils sont donc fixés ici, une seule fois.
          const manager = new SensorManager({
            ellipsoid: false,
            terrain: false,
            tiles3D: false,
          });
          const sensors = [];
          for (let index = 0; index < sensorCount; index += 1) {
            const sensor = makeSensor(index);
            manager.addSensor(sensor);
            sensors.push(sensor);
          }
          // `setOccluders()` attend un descripteur, pas une Entity : le
          // registre du manager effectue la conversion et rafraîchit les
          // senseurs déjà ajoutés.
          manager.addOccluder(occluder);
          // Backend GPU en attente (ADR-0018) : activation interne uniquement
          // pour le banc candidat, jamais par une option publique.
          manager._enableQueryRasterGpu = backend === "gpu";

          const options = {
            ellipsoid: Ellipsoid.WGS84,
            targetId: ellipsoid.id,
            includeOccludedVolume: true,
          };
          const viewsBeforeWarmup = await manager.viewOf(targetEntity, options);
          const samples = [];
          let views = viewsBeforeWarmup;
          let gpuTimings = null;
          for (let run = 0; run < iterations; run += 1) {
            viewer.render();
            const start = performance.now();
            views = await manager.viewOf(targetEntity, options);
            samples.push(performance.now() - start);
            gpuTimings = manager._queryRasterGpuTimings
              ? { ...manager._queryRasterGpuTimings }
              : null;
          }
          const timing = summarizeSamples(samples);
          scenarios.push({
            sensorCount,
            sensorsEvaluated: sensors.length,
            views: views.length,
            hitViews: views.filter((view) => view.hit !== null).length,
            occludedViews: views.filter((view) => view.occluded).length,
            gpuTimings: gpuTimings,
            timing,
          });
          manager.destroy();
        }

        viewer.entities.remove(targetEntity);
        viewer.entities.remove(occluder);
        while (viewer.scene.primitives.length > 0) {
          viewer.scene.primitives.remove(viewer.scene.primitives.get(0));
        }

        return { environment, software, renderLoop, backend, scenarios };
      },
      { sensorCounts: SENSOR_COUNTS, iterations: ITERATIONS, backend: BACKEND },
    );
  } finally {
    if (browser) {
      await browser.close();
    }
    server.kill("SIGTERM");
    if (serverOutput && process.env.OPEN_SENSOR_QUERY_DEBUG_SERVER) {
      process.stderr.write(serverOutput);
    }
  }
}

async function main() {
  if (browserMode() !== "hardware") {
    throw new Error(
      "G5 requiert le matériel : définir OPEN_SENSOR_POC_GPU=hardware.",
    );
  }
  const browser = await runBrowser();
  if (browser.software) {
    throw new Error(
      `Renderer logiciel détecté, mesure rejetée : ${browser.environment.renderer}`,
    );
  }

  const report = {
    recordedAt: new Date().toISOString(),
    phase: "G5 — coût de la requête exacte avec rendu Cesium actif",
    source: "scripts/benchmark-visibility-query-hardware.mjs",
    criterion:
      "Temps CPU mural de `manager.viewOf()` sur cible volumique, avec occulteur, rendu Cesium actif et matériel NVIDIA. Trois exécutions par scénario ; aucune assertion e2e de timing.",
    environment: {
      node: process.version,
      browserExecutable: browserExecutable(),
      browserArguments: browserArguments(),
      ...browser.environment,
    },
    frozenProtocol: {
      target: "entité ellipsoïde de rayon 25 km",
      occluder: "entité ellipsoïde de rayon 4 km interposée",
      raster: "256 × 256, interne et figée",
      backend: BACKEND,
      sensorCounts: SENSOR_COUNTS,
      iterations: ITERATIONS,
      renderActive: true,
      renderLoop: browser.renderLoop,
      resolution: "1920x1080",
      baseline: "à geler avant lecture du gain",
      denominator: "à geler avant lecture du gain",
    },
    scenarios: browser.scenarios,
    e2e: {
      visualCriterionPreserved: true,
      humanReviewPreserved: true,
      noNewTimingAssertion: true,
      noFirstFrameAssertion: true,
    },
  };

  let output = JSON.stringify(report, null, 2) + "\n";
  try {
    const { format } = await import("prettier");
    output = await format(output, { parser: "json" });
  } catch {
    // Rapport lisible même sans Prettier.
  }
  mkdirSync(dirname(REPORT_PATH), { recursive: true });
  writeFileSync(REPORT_PATH, output);
  for (const entry of report.scenarios) {
    const gpu =
      entry.gpuTimings && entry.gpuTimings.sensors > 0
        ? `, ${entry.gpuTimings.candidates} candidats GPU`
        : "";
    console.log(
      `${String(entry.sensorCount).padStart(3)} senseurs : ` +
        `${entry.timing.medianMs.toFixed(3)} ms médians, ` +
        `${entry.views} vues, ${entry.hitViews} hits${gpu}`,
    );
  }
  console.log(`Rapport : ${REPORT_PATH}`);
  return report;
}

await main();
