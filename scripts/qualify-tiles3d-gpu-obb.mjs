import process from "node:process";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import * as Cesium from "cesium";
import { configureCesium } from "../src/cesium.js";
import {
  browserArguments,
  browserExecutable,
  browserMode,
  launchPocBrowser,
} from "./poc-browser.mjs";
import { buildRealB3dmDataset } from "./b3dm-real-oracle.mjs";
import { buildExtendedDefinitions } from "./poc-oracle-multiproxy-obb.mjs";
import { computeExhaustiveTrace } from "./poc-oracle.mjs";
import {
  buildDataset,
  buildDatasets,
  ORACLE_TOLERANCE,
} from "./tiles3d-cpu-oracle.mjs";

// Qualification measure-only du noyau GPU 3D Tiles sur les OBB orientés et les
// proxies recouvrants de l'extension d'oracle. Aucun fichier de production ni
// aucun seuil n'est modifié ; le pipeline est exécuté directement, sans
// SensorManager, sans snapshot N-1 et sans rendu Cesium concurrent.

configureCesium(Cesium);

const { Cartesian3, Matrix3 } = Cesium;
const { buildTiles3DGpuPayload } =
  await import("../src/core/Tiles3DGpuOcclusion.js");

const REPORT_PATH =
  process.env.OPEN_SENSOR_TILES3D_OBB_REPORT ||
  "docs/performance/runs/tiles3d-gpu-obb-qualification.json";
const PORT = Number.parseInt(
  process.env.OPEN_SENSOR_TILES3D_OBB_PORT || "5187",
  10,
);
const RUNS = Number.parseInt(
  process.env.OPEN_SENSOR_TILES3D_OBB_RUNS || "1",
  10,
);
if (!Number.isInteger(RUNS) || RUNS < 1) {
  throw new Error("OPEN_SENSOR_TILES3D_OBB_RUNS doit être un entier >= 1.");
}
const DATASETS = process.env.OPEN_SENSOR_TILES3D_OBB_DATASETS || "extended";
if (!["extended", "historical", "all", "b3dm"].includes(DATASETS)) {
  throw new Error(
    "OPEN_SENSOR_TILES3D_OBB_DATASETS doit valoir extended, historical, all ou b3dm.",
  );
}
const BASE_URL = `http://127.0.0.1:${PORT}`;
const VIEWPORT = { width: 1920, height: 1080 };

function vector3(values) {
  return new Cartesian3(values[0], values[1], values[2]);
}

function matrix3FromColumns(columns) {
  return new Matrix3(
    columns[0][0],
    columns[0][1],
    columns[0][2],
    columns[1][0],
    columns[1][1],
    columns[1][2],
    columns[2][0],
    columns[2][1],
    columns[2][2],
  );
}

function payloadForDataset(dataset) {
  const proxies = dataset.proxies.map((proxy) => ({
    id: proxy.id,
    center: vector3(proxy.sphere.center),
    radius: proxy.sphere.radius,
    obb: {
      center: vector3(proxy.obb.center),
      halfAxes: matrix3FromColumns(proxy.obb.columns),
    },
  }));
  const rays = dataset.rays.map((ray) => ({
    origin: vector3(ray.origin),
    direction: vector3(ray.direction),
    maximumRadius: ray.maximumRadius,
  }));
  const payload = buildTiles3DGpuPayload(proxies, rays);
  return {
    proxyCount: payload.proxyCount,
    rayCount: payload.rayCount,
    proxyIds: payload.proxyIds,
    reference: [payload.reference.x, payload.reference.y, payload.reference.z],
    margin: payload.margin,
    boxes: Array.from(payload.boxes),
    rays: Array.from(payload.rays),
    proxies: Array.from(payload.proxies),
  };
}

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

async function executeOnGpu(payloads, runs) {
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
    const page = await browser.newPage({ viewport: VIEWPORT });
    await page.goto(`${BASE_URL}/prototype/pylones.html?tiles3d=0`);
    await page.waitForFunction(
      () => Boolean(window.Cesium && window.openSensorPrototype),
      undefined,
      { timeout: 60000 },
    );
    return await page.evaluate(
      async ({ inputs, runCount }) => {
        const { createGpuComputeContext } =
          await import("/src/core/GpuComputeContext.js");
        const { createTiles3DGpuPipeline, decodeTiles3DGpuResult } =
          await import("/src/core/Tiles3DGpuOcclusion.js");

        const context = createGpuComputeContext();
        if (!context.available || !context.isUsable()) {
          throw new Error(
            `Contexte WebGL2 indisponible : ${context.reason || "raison inconnue"}.`,
          );
        }
        const pipeline = createTiles3DGpuPipeline(context);
        const gl = context.gl;
        const debug = gl.getExtension("WEBGL_debug_renderer_info");
        const renderer = gl.getParameter(
          debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER,
        );
        const environment = {
          renderer,
          webgl2: true,
          timer: Boolean(gl.getExtension("EXT_disjoint_timer_query_webgl2")),
          contextInfo: context.getInfo(),
        };

        const executions = [];
        for (let run = 0; run < runCount; run++) {
          const outputs = [];
          for (const input of inputs) {
            const payload = {
              ...input,
              boxes: new Float32Array(input.boxes),
              rays: new Float32Array(input.rays),
              proxies: new Float32Array(input.proxies),
            };
            const execution = pipeline.execute(payload);
            const results = [];
            for (let ray = 0; ray < payload.rayCount; ray++) {
              const decoded = decodeTiles3DGpuResult(
                execution.reduced,
                execution.broad,
                ray,
                payload.proxyIds,
                payload.proxyCount,
              );
              results.push({
                t: decoded.t,
                id: decoded.id,
                type: decoded.type,
                candidateIds: decoded.candidateIds,
              });
            }
            outputs.push({
              name: input.name,
              results,
              timings: execution.timings,
            });
          }
          executions.push(outputs);
        }

        pipeline.dispose();
        context.dispose();
        return { environment, outputs: executions[0], executions };
      },
      { inputs: payloads, runCount: runs },
    );
  } finally {
    if (browser) {
      await browser.close();
    }
    server.kill("SIGTERM");
  }
}

function compareDataset(name, dataset, output) {
  const exhaustive = computeExhaustiveTrace(dataset);
  const records = dataset.rays.map((ray, rayIndex) => ({
    rayIndex: ray.index,
    cpuDistance: exhaustive[rayIndex].distance,
    cpuId: exhaustive[rayIndex].occluderId,
    gpuDistance: output.results[rayIndex].t,
    gpuId: output.results[rayIndex].id,
    candidateIds: output.results[rayIndex].candidateIds,
  }));
  const summary = {
    rayCount: records.length,
    cpuHits: records.filter((record) => record.cpuDistance !== null).length,
    gpuHits: records.filter((record) => record.gpuDistance !== null).length,
    classificationMismatches: 0,
    distanceMismatches: 0,
    idMismatches: 0,
    broadPhaseFalseNegatives: 0,
    differencesAboveTolerance: 0,
    maxAbsoluteErrorMeters: 0,
    examples: [],
  };
  for (const record of records) {
    const cpuHit = record.cpuDistance !== null;
    const gpuHit = record.gpuDistance !== null;
    if (cpuHit !== gpuHit) {
      summary.classificationMismatches++;
    }
    if (cpuHit && gpuHit) {
      const delta = Math.abs(record.gpuDistance - record.cpuDistance);
      summary.maxAbsoluteErrorMeters = Math.max(
        summary.maxAbsoluteErrorMeters,
        delta,
      );
      const allowed = Math.max(
        ORACLE_TOLERANCE.absoluteMeters,
        ORACLE_TOLERANCE.relative * Math.abs(record.cpuDistance),
      );
      if (delta > allowed) {
        summary.distanceMismatches++;
        summary.differencesAboveTolerance++;
      }
      if (record.cpuId !== record.gpuId) {
        summary.idMismatches++;
      }
      if (
        record.cpuId !== null &&
        !record.candidateIds.includes(record.cpuId)
      ) {
        summary.broadPhaseFalseNegatives++;
      }
    }
    if (
      (cpuHit !== gpuHit ||
        (cpuHit &&
          Math.abs(record.gpuDistance - record.cpuDistance) >
            Math.max(
              ORACLE_TOLERANCE.absoluteMeters,
              ORACLE_TOLERANCE.relative * Math.abs(record.cpuDistance),
            ))) &&
      summary.examples.length < 12
    ) {
      summary.examples.push({
        rayIndex: record.rayIndex,
        cpuDistance: record.cpuDistance,
        gpuDistance: record.gpuDistance,
        cpuId: record.cpuId,
        gpuId: record.gpuId,
      });
    }
  }
  return {
    name,
    proxyCount: dataset.proxyCount,
    rayCount: dataset.rayCount,
    summary,
    timings: output.timings,
  };
}

function aggregateSummary(datasets, renderer) {
  const total = (key) =>
    datasets.reduce((sum, entry) => sum + entry.summary[key], 0);
  return {
    datasetCount: datasets.length,
    rayCount: total("rayCount"),
    cpuHits: total("cpuHits"),
    gpuHits: total("gpuHits"),
    classificationMismatches: total("classificationMismatches"),
    distanceMismatches: total("distanceMismatches"),
    idMismatches: total("idMismatches"),
    broadPhaseFalseNegatives: total("broadPhaseFalseNegatives"),
    maxAbsoluteErrorMeters: datasets.reduce(
      (maximum, entry) =>
        Math.max(maximum, entry.summary.maxAbsoluteErrorMeters),
      0,
    ),
    renderer,
    pass:
      total("classificationMismatches") === 0 &&
      total("distanceMismatches") === 0 &&
      total("idMismatches") === 0 &&
      total("broadPhaseFalseNegatives") === 0,
  };
}

function resultsDigest(outputs) {
  const canonical = outputs.map((output) => ({
    name: output.name,
    results: output.results.map((result) => ({
      t: result.t,
      id: result.id,
      type: result.type,
      candidateIds: result.candidateIds,
    })),
  }));
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

async function main() {
  if (browserMode() !== "hardware") {
    throw new Error("La qualification GPU exige OPEN_SENSOR_POC_GPU=hardware.");
  }
  const extendedInputs = buildExtendedDefinitions().map((definition) => {
    const dataset = buildDataset({
      name: definition.name,
      description: definition.description,
      origin: definition.source.origin,
      tiles: definition.source.tiles,
      seed: definition.seed,
    });
    return {
      name: definition.name,
      dataset,
      payload: payloadForDataset(dataset),
    };
  });
  const historicalInputs = ["extended", "b3dm"].includes(DATASETS)
    ? []
    : buildDatasets().map((dataset) => ({
        name: dataset.name,
        dataset,
        payload: payloadForDataset(dataset),
      }));
  const b3dmDataset = DATASETS === "b3dm" ? buildRealB3dmDataset() : null;
  const b3dmInputs = b3dmDataset
    ? [
        {
          name: b3dmDataset.name,
          dataset: b3dmDataset,
          payload: payloadForDataset(b3dmDataset),
        },
      ]
    : [];
  const inputs =
    DATASETS === "b3dm"
      ? b3dmInputs
      : DATASETS === "extended"
        ? extendedInputs
        : DATASETS === "historical"
          ? historicalInputs
          : [...extendedInputs, ...historicalInputs];

  const execution = await executeOnGpu(
    inputs.map((entry) => ({ name: entry.name, ...entry.payload })),
    RUNS,
  );
  const renderer = execution.environment.renderer || "";
  if (/swiftshader|llvmpipe|software/i.test(renderer)) {
    throw new Error(
      `Renderer logiciel détecté, qualification rejetée : ${renderer}`,
    );
  }
  if (!execution.environment.timer) {
    throw new Error(
      "Le timer EXT_disjoint_timer_query_webgl2 est exigé pour la qualification.",
    );
  }

  const executions = RUNS > 1 ? execution.executions : [execution.outputs];
  const runReports = executions.map((outputs, runIndex) => {
    const datasets = inputs.map((entry, index) =>
      compareDataset(entry.name, entry.dataset, outputs[index]),
    );
    return {
      index: runIndex + 1,
      datasets,
      summary: aggregateSummary(datasets, renderer),
      digest: resultsDigest(outputs),
    };
  });
  const reference = runReports[0];
  const repeatPass = runReports.every(
    (entry) => entry.summary.pass && entry.digest === reference.digest,
  );
  const datasets = reference.datasets;
  const methodology =
    "Le noyau 3D Tiles est exécuté directement avec les payloads des jeux d'oracle, sans SensorManager, sans snapshot N-1 et sans rendu Cesium. La référence est le minimum exhaustif ADR-0015 révision 1." +
    (RUNS > 1
      ? ` Le même pipeline est rejoué ${RUNS} fois dans le même contexte ; les critères sont figés avant lecture et les sorties doivent être bit-identiques entre exécutions.`
      : "") +
    (DATASETS === "b3dm"
      ? " Périmètre b3dm : les dix OBB sont extraits des accesseurs POSITION et _BATCHID de terrain/3dtiles/buildings.b3dm et vérifiés contre manifest.json. La référence reste le minimum exhaustif ADR-0015 révision 1, avec les mêmes critères figés avant lecture."
      : DATASETS === "historical"
        ? " Périmètre historical : les trois jeux archivés ADR-0015 (OBB axis-alignés), sans modification des jeux ni des seuils."
        : DATASETS === "all"
          ? " Périmètre all : jeux étendus OBB orientés et jeux historiques axis-alignés, sans modification des jeux ni des seuils."
          : "");
  const report = {
    recordedAt: new Date().toISOString(),
    phase:
      DATASETS === "b3dm"
        ? "G4 — qualification GPU 3D Tiles sur OBB extraits d'un b3dm réel"
        : "G4 — qualification GPU 3D Tiles sur OBB orientés et multi-proxies",
    source: "scripts/qualify-tiles3d-gpu-obb.mjs",
    status: "measure-only, non décisionnel pour G4 et G5",
    ...(DATASETS === "extended" ? {} : { datasetSource: DATASETS }),
    ...(b3dmDataset
      ? {
          b3dmExtraction: {
            source: b3dmDataset.source,
            batchCount: b3dmDataset.batchCount,
            extractedObbCount: b3dmDataset.extractedObbCount,
            geometryCheck: b3dmDataset.geometryCheck,
            consistency: b3dmDataset.consistency,
            dimensions: b3dmDataset.dimensions,
          },
        }
      : {}),
    methodology,
    tolerance: ORACLE_TOLERANCE,
    environment: {
      node: process.version,
      browserExecutable: browserExecutable(),
      browserArguments: browserArguments(),
      browserMode: "hardware",
      ...execution.environment,
    },
    datasets,
    summary: reference.summary,
    ...(RUNS > 1
      ? {
          repeatability: {
            runCount: RUNS,
            pass: repeatPass,
            digests: runReports.map((entry) => ({
              run: entry.index,
              digest: entry.digest,
            })),
            maxAbsoluteErrorMeters: Math.max(
              ...runReports.map(
                (entry) => entry.summary.maxAbsoluteErrorMeters,
              ),
            ),
            mismatches: runReports.reduce(
              (sum, entry) =>
                sum +
                entry.summary.classificationMismatches +
                entry.summary.distanceMismatches +
                entry.summary.idMismatches +
                entry.summary.broadPhaseFalseNegatives,
              0,
            ),
          },
        }
      : {}),
    scope: {
      productionFilesModified: 0,
      thresholdsModified: false,
      campaignLaunched: false,
      backendAdopted: false,
    },
  };

  let output = JSON.stringify(report, null, 2) + "\n";
  try {
    const { format } = await import("prettier");
    output = await format(output, { parser: "json" });
  } catch {
    // Le JSON reste lisible sans Prettier.
  }
  mkdirSync(dirname(REPORT_PATH), { recursive: true });
  writeFileSync(REPORT_PATH, output);

  const { summary } = report;
  console.log(
    `Qualification GPU/OBB (${DATASETS}) : ${summary.rayCount} rayons, ` +
      `${summary.classificationMismatches} désaccords hit/null, ` +
      `${summary.distanceMismatches} écarts de distance, ` +
      `${summary.idMismatches} identifiants divergents, ` +
      `${summary.broadPhaseFalseNegatives} faux négatifs, ` +
      `max ${summary.maxAbsoluteErrorMeters} m, pass ${summary.pass}`,
  );
  if (RUNS > 1) {
    console.log(
      `Répétabilité : ${RUNS} exécutions, ` +
        `${report.repeatability.mismatches} divergences cumulées, ` +
        `${report.repeatability.digests.length} empreintes, ` +
        `pass ${repeatPass}`,
    );
  }
  console.log(`Renderer : ${renderer}`);
  console.log(`Rapport : ${REPORT_PATH}`);
}

await main();
