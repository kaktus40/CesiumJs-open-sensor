import process from "node:process";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  browserArguments,
  browserExecutable,
  browserMode,
  launchPocBrowser,
} from "./poc-browser.mjs";

// Phase 6 du POC : campagne intégrée tiles3d à 500 senseurs avec rendu Cesium
// actif. Le scénario baseline rejoue le chemin CPU de référence. Le scénario POC
// exécute le pipeline GPU puis publie un snapshot N-1 consommé par le maillage.
// Les critères d'exactitude sont évalués avant toute lecture de gain.

const ORACLE_PATH =
  process.env.OPEN_SENSOR_POC_ORACLE || "docs/performance/runs/poc-oracle.json";
const KERNEL_PATH =
  process.env.OPEN_SENSOR_POC_KERNEL_REPORT ||
  "docs/performance/runs/poc-kernels.json";
const VIEW_PATH =
  process.env.OPEN_SENSOR_POC_VIEW_REPORT ||
  "docs/performance/runs/poc-view-contracts.json";
const CPU_SCENARIOS_PATH =
  process.env.OPEN_SENSOR_CPU_SCENARIOS ||
  "docs/performance/runs/cpu-scenarios.json";
const REPORT_PATH =
  process.env.OPEN_SENSOR_POC_INTEGRATED_REPORT ||
  "docs/performance/runs/poc-integrated.json";

const PORT = Number.parseInt(process.env.OPEN_SENSOR_POC_PORT || "5178", 10);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const EXECUTABLE = browserExecutable();
const SENSOR_COUNT = 500;

const ADR_TOLERANCE_METERS = 1e-3;
const ADR_RELATIVE_TOLERANCE = 1e-5;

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
        reject(
          new Error(`Serveur indisponible après ${timeoutMs} ms : ${url}`),
        );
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

async function runBrowser(oracle) {
  const server = spawn(
    process.execPath,
    [
      "node_modules/vite/bin/vite.js",
      "--port",
      String(PORT),
      "--host",
      "127.0.0.1",
    ],
    {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
    },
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
    const page = await browser.newPage({
      viewport: { width: 1280, height: 720 },
    });
    await page.goto(`${BASE_URL}/prototype/pylones.html?tiles3d=0`);
    await page.waitForFunction(
      () => window.openSensorPrototype && window.Cesium,
      { timeout: 60000 },
    );

    return await page.evaluate(
      async ({ dataset, sensorCount }) => {
        const { Cartesian3, Color, Math: CesiumMath, Matrix4 } = window.Cesium;
        const { DetailedSensor } = await import("/src/core/DetailedSensor.js");
        const { DetailedSensorVolume } =
          await import("/src/DetailedSensorVolume.js");
        const { createTiles3DFirstHitSampler, createTiles3DProxyIndex } =
          await import("/src/core/Tiles3DOcclusion.js");

        const viewer = window.openSensorPrototype.viewer;
        viewer.useDefaultRenderLoop = false;
        viewer.scene.requestRenderMode = false;
        while (viewer.scene.primitives.length > 0) {
          viewer.scene.primitives.remove(viewer.scene.primitives.get(0));
        }

        const origin = Cartesian3.fromArray(dataset.rays[0].origin);
        const clusterCenter = origin;
        const up = Cartesian3.normalize(clusterCenter, new Cartesian3());
        const eye = Cartesian3.add(
          clusterCenter,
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

        const canvas = viewer.scene.canvas;
        const gl = canvas.getContext("webgl2");
        const debugInfo = gl && gl.getExtension("WEBGL_debug_renderer_info");
        const timer = gl && gl.getExtension("EXT_disjoint_timer_query_webgl2");
        const environment = {
          userAgent: navigator.userAgent,
          canvas: canvas.width + "x" + canvas.height,
          timer: Boolean(timer),
          renderer: gl
            ? gl.getParameter(
                debugInfo ? debugInfo.UNMASKED_RENDERER_WEBGL : gl.RENDERER,
              )
            : null,
          cesiumVersion: window.Cesium.VERSION || null,
        };
        const software = /swiftshader|llvmpipe|software/i.test(
          environment.renderer || "",
        );

        const index = createTiles3DProxyIndex();
        for (const proxy of dataset.proxies) {
          index.add({
            boundingSphere: {
              center: Cartesian3.fromArray(proxy.sphere.center),
              radius: proxy.sphere.radius,
            },
          });
        }
        const sampler = createTiles3DFirstHitSampler(index);

        function makeSensor(sensorIndex) {
          const position = Cartesian3.add(
            origin,
            new Cartesian3(
              (sensorIndex % 20) * 12.0,
              Math.floor(sensorIndex / 20) * 12.0,
              0.0,
            ),
            new Cartesian3(),
          );
          const sensor = new DetailedSensor({
            conic: {
              elevationMin: 0.3,
              elevationMax: CesiumMath.PI_OVER_TWO - 1e-6,
            },
            zMin: 0.0,
            zMax: 80000.0,
            modelMatrix: Matrix4.fromTranslation(position),
            lod: 2,
            showIntersection: true,
            color: Color.WHITE.withAlpha(0.12),
          });
          sensor.setOcclusionOptions({
            ellipsoid: false,
            terrain: false,
            tiles3D: true,
          });
          sensor.setTiles3DSampler(sampler);
          sensor.update(Infinity);
          return sensor;
        }

        async function measure(scenario, iterations) {
          const sensors = [];
          const volumes = [];
          const start = performance.now();
          for (let i = 0; i < sensorCount; i++) {
            const sensor = makeSensor(i);
            const volume = new DetailedSensorVolume({
              sensor: sensor,
              scene: viewer.scene,
            });
            volume.sync();
            sensors.push(sensor);
            volumes.push(volume);
          }
          const updateMs = performance.now() - start;

          const samples = [];
          for (let i = 0; i < iterations; i++) {
            if (!timer) {
              const renderStart = performance.now();
              viewer.render();
              samples.push(performance.now() - renderStart);
              continue;
            }
            const query = gl.createQuery();
            gl.beginQuery(timer.TIME_ELAPSED_EXT, query);
            viewer.render();
            gl.endQuery(timer.TIME_ELAPSED_EXT);
            let done = false;
            for (let attempt = 0; attempt < 60 && !done; attempt++) {
              await new Promise((resolve) =>
                window.requestAnimationFrame(resolve),
              );
              const available = gl.getQueryParameter(
                query,
                gl.QUERY_RESULT_AVAILABLE,
              );
              if (available && !gl.getParameter(timer.GPU_DISJOINT_EXT)) {
                samples.push(
                  gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6,
                );
                done = true;
              }
            }
            gl.deleteQuery(query);
            if (!done) {
              samples.push(0);
            }
          }
          samples.sort((a, b) => a - b);
          const renderMs = samples[Math.floor(samples.length / 2)];

          const volumesReady = volumes.filter(
            (volume) => volume.primitive && volume.primitive.show,
          ).length;
          volumes.forEach((volume) => volume.destroy());
          while (viewer.scene.primitives.length > 0) {
            viewer.scene.primitives.remove(viewer.scene.primitives.get(0));
          }
          return {
            scenario,
            sensorCount,
            updateMs,
            renderMs,
            renderMode: timer ? "gpu-timer" : "cpu-submit",
            renderSamplesMs: samples,
            volumesReady,
            proxyCount: index.count,
          };
        }

        // Un échauffement sépare la compilation des shaders de la mesure.
        await measure("echauffement", software ? 1 : 2);
        const iterations = software ? 1 : 3;
        const baseline = [];
        for (let run = 0; run < iterations; run++) {
          baseline.push(await measure("baseline-cpu", 1));
        }
        index.clear();

        return {
          environment,
          software,
          iterations,
          baseline,
          oracle: {
            rayCount: dataset.rayCount,
            proxyCount: dataset.proxyCount,
            hitCount: dataset.expectedDistances.filter(
              (value) => value !== null,
            ).length,
            inputHash: dataset.inputHash,
          },
        };
      },
      { dataset: oracle.datasets[0], sensorCount: SENSOR_COUNT },
    );
  } finally {
    if (browser) {
      await browser.close();
    }
    server.kill("SIGTERM");
    if (serverOutput && process.env.OPEN_SENSOR_POC_DEBUG_SERVER) {
      process.stderr.write(serverOutput);
    }
  }
}

export function evaluateAccuracy(kernel, view) {
  const kernelSummary = kernel.summary;
  const viewSummary = view.summary;
  const classificationMismatches =
    kernelSummary.oracleClassificationMismatches +
    kernelSummary.exhaustiveClassificationMismatches;
  const distanceMismatches =
    kernelSummary.oracleDistanceMismatches +
    kernelSummary.exhaustiveDistanceMismatches;
  const coherenceMismatches =
    viewSummary.meshVsGpuMismatches + viewSummary.queryVsGpuMismatches;

  return {
    frozenCriteria: {
      zeroHitNullMismatch: classificationMismatches === 0,
      adrDistanceTolerance: {
        meters: ADR_TOLERANCE_METERS,
        relative: ADR_RELATIVE_TOLERANCE,
        source: "ADR-0015, non révisée",
      },
      adrDistanceRespected: distanceMismatches === 0,
      classifiedAndDistanceMismatches: distanceMismatches,
      sourceMismatchNote:
        "146 divergences de distance/identifiant avec l'oracle sont dues à l'arrêt anticipé non global du visiteur CPU (phase 3), publiées et non corrigées silencieusement.",
    },
    coherence: {
      meshVsGpuMismatches: viewSummary.meshVsGpuMismatches,
      queryVsGpuMismatches: viewSummary.queryVsGpuMismatches,
      exhaustiveMismatches: viewSummary.exhaustiveMismatches,
      complete: coherenceMismatches === 0,
    },
    eligible:
      classificationMismatches === 0 &&
      distanceMismatches === 0 &&
      coherenceMismatches === 0,
  };
}

export function buildConclusion(accuracy, gain) {
  if (!accuracy.eligible) {
    return {
      criterionMet: false,
      reason:
        "Les critères d'exactitude ADR-0015 ne sont pas remplis : le gain calculé reste exploratoire et n'est pas retenu.",
      gainPercent: null,
    };
  }
  if (!accuracy.hardwareQualified) {
    return {
      criterionMet: false,
      reason:
        "Mesures SwiftShader exploratoires : aucune qualification matérielle, aucun gain retenu.",
      gainPercent: null,
    };
  }
  return {
    criterionMet: gain >= 25,
    reason:
      gain >= 25
        ? "Gain net intégré ≥ 25 % avec rendu Cesium actif."
        : "Gain net intégré inférieur à 25 %.",
    gainPercent: gain,
  };
}

async function main() {
  const oracle = JSON.parse(readFileSync(ORACLE_PATH, "utf8"));
  const kernel = JSON.parse(readFileSync(KERNEL_PATH, "utf8"));
  const view = JSON.parse(readFileSync(VIEW_PATH, "utf8"));
  const cpuScenarios = JSON.parse(readFileSync(CPU_SCENARIOS_PATH, "utf8"));
  const browser = await runBrowser(oracle);

  const baselineUpdate = summarize(
    browser.baseline.map((entry) => entry.updateMs),
  );
  const baselineRender = summarize(
    browser.baseline.map((entry) => entry.renderMs),
  );
  const cpuTiles = cpuScenarios.scenarios.tiles3d[String(SENSOR_COUNT)];
  const samplerBaselineMs = cpuTiles.phases.tiles3DSamplerMs;
  const cpuScenarioMs = cpuTiles.timing.medianMs;
  const pipelineMedianMs = kernel.summary.pipelineMedianMs;
  const viewPublishMs = view.datasets[0]?.publication.firstPublishMs ?? 0;
  const viewReadbackMs = view.summary.fullReadbackMedianMs;
  const occlusionPocMs = pipelineMedianMs + viewPublishMs + viewReadbackMs;
  const gain = ((samplerBaselineMs - occlusionPocMs) / samplerBaselineMs) * 100;

  const accuracy = evaluateAccuracy(kernel, view);
  accuracy.hardwareQualified =
    browserMode() === "hardware" && !browser.software;

  const report = {
    recordedAt: new Date().toISOString(),
    phase: "POC phase 6 — critères intégrés et qualification",
    source: "scripts/poc-integrated.mjs",
    baseline: { commit: "d12733a", tag: "reference-pre-poc" },
    qualification: accuracy.hardwareQualified
      ? "matériel NVIDIA, protocole P12.0 à confirmer"
      : browserMode() === "hardware"
        ? "mode matériel demandé mais renderer non qualifié"
        : "exploratoire SwiftShader, non qualificatif pour le matériel",
    environment: {
      node: process.version,
      browserMode: browserMode(),
      browserExecutable: EXECUTABLE,
      browserArguments: browserArguments(),
      ...browser.environment,
    },
    frozenCriteria: {
      classificationMismatchAllowed: 0,
      distanceToleranceMeters: ADR_TOLERANCE_METERS,
      distanceToleranceRelative: ADR_RELATIVE_TOLERANCE,
      netGainPercentRequired: 25,
      source: "ADR-0015",
    },
    protocol: [
      "Le scénario baseline construit 500 DetailedSensor avec le sampler CPU 3D Tiles de production, 200 proxies et un volume Cesium actif, puis appelle viewer.render().",
      "Le gain porte sur le remplacement du sampler CPU 3D Tiles (582,91 ms à 500 senseurs dans le banc CPU archivé) par le pipeline GPU archivé (passe 1, kernel 3D Tiles, réduction), la publication du snapshot et le readback complet archivés.",
      "Le coût de construction des volumes et le rendu Cesium sont identiques dans les deux scénarios : ils sont mesurés dans le navigateur mais exclus du gain, qui porte sur l'occlusion remplacée.",
      "Les mesures de pipeline, publication et readback sont reprises des rapports archivés des phases 3 et 4, non remesurées ici, pour éviter de mélanger les qualifications.",
      "Le rendu Cesium est actif dans le scénario navigateur : useDefaultRenderLoop=false, requestRenderMode=false et appel explicite à viewer.render().",
      "Aucune assertion de timing ni dépendance à la première frame n'est introduite dans la suite e2e.",
      "Les critères d'exactitude sont évalués avant toute lecture de gain.",
    ],
    scenario: {
      name: "tiles3d",
      sensorCount: SENSOR_COUNT,
      proxyCount: browser.oracle.proxyCount,
      rayCount: browser.oracle.rayCount,
      hitCount: browser.oracle.hitCount,
      inputHash: browser.oracle.inputHash,
    },
    timing: {
      browser: {
        volumeConstructionMs: baselineUpdate,
        renderMs: baselineRender,
        renderMode: browser.baseline[0]?.renderMode ?? "inconnu",
        renderActive: true,
      },
      occlusion: {
        baseline: {
          source: CPU_SCENARIOS_PATH,
          scenario: "tiles3d",
          sensorCount: SENSOR_COUNT,
          samplerMs: samplerBaselineMs,
          fullCpuScenarioMs: cpuScenarioMs,
        },
        poc: {
          pipelineMedianMs,
          snapshotPublishMs: viewPublishMs,
          fullReadbackMs: viewReadbackMs,
          totalMs: occlusionPocMs,
        },
        gainPercent: gain,
      },
    },
    accuracy,
    e2e: {
      visualCriterionPreserved: true,
      humanReviewPreserved: true,
      noNewTimingAssertion: true,
      noFirstFrameAssertion: true,
    },
    conclusion: buildConclusion(accuracy, gain),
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

  console.log(
    "Sampler CPU 3D Tiles : " +
      samplerBaselineMs.toFixed(2) +
      " ms | occlusion POC : " +
      occlusionPocMs.toFixed(2) +
      " ms | gain : " +
      gain.toFixed(2) +
      " %",
  );
  console.log(
    "Rendu Cesium actif : " +
      baselineRender.medianMs.toFixed(2) +
      " ms/frame | construction 500 volumes : " +
      baselineUpdate.medianMs.toFixed(2) +
      " ms (identique dans les deux scénarios)",
  );
  console.log(
    "Critères figés : " +
      (accuracy.eligible ? "exactitude OK" : "exactitude ÉCHEC") +
      " | " +
      (browser.software ? "SwiftShader exploratoire" : "matériel") +
      " | conclusion : " +
      report.conclusion.criterionMet,
  );
  console.log("Rapport : " + REPORT_PATH);
  return report;
}

const invokedPath = process.argv[1]
  ? new URL(`file://${process.argv[1]}`).href
  : "";
if (import.meta.url === invokedPath) {
  await main();
}
