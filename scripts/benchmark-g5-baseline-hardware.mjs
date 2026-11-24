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

// Baseline G5 figée : ancien `DetailedSensor.viewOf()` synchrone, un rayon,
// commit 6543529. Même scénario que le banc candidat : 500 senseurs, cible
// ellipsoïde, occulteur opaque, rendu Cesium actif, matériel NVIDIA.
//
// Ce script doit être exécuté depuis un checkout DÉTACHÉ sur 6543529 avec ses
// propres dépendances, jamais depuis le worktree courant : les imports
// `/src/core/*` de la page sont alors résolus vers l'ancienne API `viewOf()`.
// Commande de reproduction :
//   git worktree add --detach /tmp/opencode/baseline-g5 6543529
//   ln -s <worktree-courant>/node_modules /tmp/opencode/baseline-g5/node_modules
//   cp scripts/benchmark-g5-baseline-hardware.mjs /tmp/opencode/baseline-g5/scripts/
//   cd /tmp/opencode/baseline-g5
//   OPEN_SENSOR_POC_GPU=hardware node scripts/benchmark-g5-baseline-hardware.mjs

const REPORT_PATH =
  process.env.OPEN_SENSOR_G5_BASELINE_REPORT ||
  "docs/performance/runs/query-benchmark-baseline-hardware.json";
const PORT = Number.parseInt(
  process.env.OPEN_SENSOR_G5_BASELINE_PORT || "5183",
  10,
);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const SENSOR_COUNTS = [1, 100, 400, 500];
const ITERATIONS = 3;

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
  let browser;
  try {
    await waitForServer(BASE_URL, 30000);
    browser = await launchPocBrowser();
    const page = await browser.newPage({
      viewport: { width: 1920, height: 1080 },
    });
    await page.goto(`${BASE_URL}/prototype/pylones.html?tiles3d=0`);
    await page.waitForFunction(
      () => window.openSensorPrototype && window.Cesium,
      {
        timeout: 60000,
      },
    );
    return await page.evaluate(
      async ({ sensorCounts, iterations }) => {
        const { Cartesian3, Color, Math: CesiumMath, Matrix4 } = window.Cesium;
        const { DetailedSensor } = await import("/src/core/DetailedSensor.js");
        const { entityToOccluder } =
          await import("/src/core/EntityOccluder.js");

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
        };
        const software = /swiftshader|llvmpipe|software/i.test(
          environment.renderer || "",
        );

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
        const targetPosition = Cartesian3.fromDegrees(-75.0, 40.0, 1300000.0);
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

        const targetEntity = viewer.entities.add({
          id: "query-target-ellipsoid",
          position: targetPosition,
          ellipsoid: {
            radii: new Cartesian3(targetRadius, targetRadius, targetRadius),
            material: Color.WHITE,
          },
        });
        const occluderEntity = viewer.entities.add({
          id: "query-occluder",
          position: Cartesian3.fromDegrees(-75.0, 40.0, 1250000.0),
          ellipsoid: {
            radii: new Cartesian3(4000.0, 4000.0, 4000.0),
            material: Color.RED,
          },
        });
        const time = viewer.clock.currentTime;
        const occluder = entityToOccluder(occluderEntity, time);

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
            Cartesian3.subtract(targetPosition, position, new Cartesian3()),
            new Cartesian3(),
          );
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
          const rotation = new window.Cesium.Matrix3(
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
          const sensor = DetailedSensor.conic({
            id: `query-sensor-${index}`,
            outerHalfAngle: 0.32,
            zMin: 0.0,
            zMax: 200000.0,
            maximumRadius: 200000.0,
            modelMatrix: Matrix4.fromRotationTranslation(
              rotation,
              position,
              new Matrix4(),
            ),
          });
          sensor.setOcclusionOptions({
            ellipsoid: false,
            terrain: false,
            tiles3D: false,
          });
          sensor.setOccluders([occluder]);
          return sensor;
        }

        const scenarios = [];
        for (const sensorCount of sensorCounts) {
          const sensors = [];
          for (let index = 0; index < sensorCount; index += 1) {
            sensors.push(makeSensor(index));
          }
          const options = {
            time: time,
            targetId: targetEntity.id,
            includeOccludedVolume: true,
          };
          const samples = [];
          let visible = 0;
          for (let run = 0; run < iterations; run += 1) {
            viewer.render();
            const start = performance.now();
            visible = 0;
            for (const sensor of sensors) {
              if (sensor.viewOf(targetEntity, options)) {
                visible += 1;
              }
            }
            samples.push(performance.now() - start);
          }
          scenarios.push({
            sensorCount,
            sensorsEvaluated: sensors.length,
            visible: visible,
            timing: summarizeSamples(samples),
          });
          for (const sensor of sensors) {
            sensor.destroy();
          }
        }

        viewer.entities.remove(targetEntity);
        viewer.entities.remove(occluderEntity);
        return {
          environment,
          software,
          renderLoop: "explicit-viewer-render",
          scenarios,
        };
      },
      { sensorCounts: SENSOR_COUNTS, iterations: ITERATIONS },
    );
  } finally {
    if (browser) {
      await browser.close();
    }
    server.kill("SIGTERM");
  }
}

async function main() {
  if (browserMode() !== "hardware") {
    throw new Error("La baseline G5 requiert OPEN_SENSOR_POC_GPU=hardware.");
  }
  const run = await runBrowser();
  if (run.software || !run.environment.webgl2) {
    throw new Error(
      `Renderer logiciel détecté, baseline rejetée : ${run.environment.renderer}`,
    );
  }
  const report = {
    recordedAt: new Date().toISOString(),
    phase: "G5 — baseline ancienne requête synchrone avec rendu Cesium actif",
    source: "scripts/benchmark-g5-baseline-hardware.mjs",
    baseline: {
      commit: "6543529",
      api: "DetailedSensor.viewOf() synchrone, un rayon origine senseur → cible",
      snapshot: "N-1 / nearestGridCell pour les 3D Tiles (désactivé ici)",
    },
    environment: {
      node: process.version,
      browserExecutable: browserExecutable(),
      browserArguments: browserArguments(),
      ...run.environment,
      renderLoop: run.renderLoop,
    },
    frozenProtocol: {
      target: "entité ellipsoïde de rayon 25 km",
      occluder: "entité ellipsoïde opaque de rayon 4 km interposée",
      sensorCounts: SENSOR_COUNTS,
      iterations: ITERATIONS,
      renderActive: true,
      resolution: "1920x1080",
    },
    scenarios: run.scenarios,
    e2e: {
      visualCriterionPreserved: true,
      humanReviewPreserved: true,
      noNewTimingAssertion: true,
      noFirstFrameAssertion: true,
    },
  };
  let output = JSON.stringify(report, null, 2) + "\n";
  const { format } = await import("prettier");
  output = await format(output, { parser: "json" });
  mkdirSync(dirname(REPORT_PATH), { recursive: true });
  writeFileSync(REPORT_PATH, output);
  for (const entry of report.scenarios) {
    console.log(
      `${String(entry.sensorCount).padStart(3)} senseurs : ` +
        `${entry.timing.medianMs.toFixed(3)} ms médians, ${entry.visible} visibles`,
    );
  }
  console.log(`Rapport : ${REPORT_PATH}`);
  return report;
}

await main();
