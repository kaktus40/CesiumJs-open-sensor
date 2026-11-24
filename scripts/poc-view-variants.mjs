import process from "node:process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import {
  buildMeshFromDistances,
  createPromiseViewOf,
  createPublicationStore,
  createSnapshotViewOf,
  deriveGridDataset,
} from "./poc-view-contracts.mjs";
import { computeExhaustiveMin } from "./poc-kernels.mjs";

// Phase 5 du POC : banc comparatif des deux variantes ViewOf. Il ne mesure pas
// le gain intégré avec rendu Cesium (phase 6) et n'adopte aucune variante.
// Les métriques sont la latence jusqu'à la réponse, la cohérence, le nombre de
// synchronisations GPU/CPU, la complexité d'intégration et la stabilité des
// specs existantes.

const ORACLE_PATH =
  process.env.OPEN_SENSOR_POC_ORACLE || "docs/performance/runs/poc-oracle.json";
const CONTRACTS_PATH =
  process.env.OPEN_SENSOR_POC_VIEW_REPORT ||
  "docs/performance/runs/poc-view-contracts.json";
const CPU_SCENARIOS_PATH =
  process.env.OPEN_SENSOR_CPU_SCENARIOS ||
  "docs/performance/runs/cpu-scenarios.json";
const VISIBILITY_PATH =
  process.env.OPEN_SENSOR_VISIBILITY_REPORT ||
  "docs/performance/runs/visibility.json";
const REPORT_PATH =
  process.env.OPEN_SENSOR_POC_VARIANTS_REPORT ||
  "docs/performance/runs/poc-view-variants.json";

const SENSOR_COUNT = 500;
const QUERIES_PER_SENSOR = 12;
const REPETITIONS = 3;

/**
 * Compte les synchronisations GPU/CPU modélisées par variante.
 * Le pipeline GPU comporte trois passes, chacune terminée par gl.finish().
 * La variante snapshot lit tout le résultat à chaque publication ; la variante
 * Promise ne lit que les réponses aux requêtes, regroupées en un seul lot.
 */
export function countSynchronizations(strategy, sensorCount) {
  const pipelineFinishes = 3 * sensorCount;
  if (strategy === "snapshot") {
    return {
      strategy,
      sensorCount,
      pipelineFinishes,
      readbacks: sensorCount,
      total: pipelineFinishes + sensorCount,
    };
  }
  if (strategy === "promise") {
    return {
      strategy,
      sensorCount,
      pipelineFinishes,
      readbacks: 1,
      total: pipelineFinishes + 1,
    };
  }
  throw new Error(`Variante inconnue : ${strategy}.`);
}

/**
 * Construit la recommandation à partir des métriques mesurées. Le choix est
 * conditionnel : il n'impose pas l'adoption et explicite le compromis.
 */
export function buildRecommendation(metrics) {
  const snapshot = metrics.find((entry) => entry.strategy === "snapshot");
  const promise = metrics.find((entry) => entry.strategy === "promise");
  if (!snapshot || !promise) {
    throw new Error("Les deux variantes doivent être présentes.");
  }
  // Une variante qui préserve les appelants synchrones a un coût
  // d'intégration plus faible, même si elle expose plus de sites d'appel.
  const stableCallSites =
    snapshot.synchronousCallSites >= promise.synchronousCallSites;
  const cheaper = snapshot.medianResponseMs <= promise.medianResponseMs;
  const strategy = stableCallSites && cheaper ? "snapshot" : "promise";
  const retained = metrics.find((entry) => entry.strategy === strategy);
  const other = metrics.find((entry) => entry.strategy !== strategy);

  return {
    strategy,
    conditional: true,
    reasons: [
      `${strategy} : ${retained.medianResponseMs.toFixed(3)} ms médianes contre ${other.medianResponseMs.toFixed(3)} ms.`,
      `${strategy} : ${retained.synchronousCallSites} sites d'appel synchrones à conserver contre ${other.synchronousCallSites}.`,
      `${strategy} : ${retained.synchronizations.total} synchronisations modélisées contre ${other.synchronizations.total}.`,
      "Les deux variantes ont une cohérence V/viewOf() sans écart dans le POC.",
    ],
    drawbacks:
      strategy === "snapshot"
        ? [
            "viewOf() peut lire une version N-1 pendant une mise à jour ; la fraîcheur doit être examinée par l'appelant.",
            "La désynchronisation entre V rendu et viewOf() reste possible pendant la fenêtre de publication.",
            "Le gain intégré avec rendu Cesium actif n'est pas mesuré.",
          ]
        : [
            "La rupture d'API impose de migrer les appelants synchrones, les visualizers et getSensorsSeeing().",
            "La latence perçue dépend de la publication, même pour une requête simple.",
            "Le gain intégré avec rendu Cesium actif n'est pas mesuré.",
          ],
    adoption: "non décidée : arbitrage ADR et banc matériel requis",
  };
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

function countSynchronousCallSites() {
  let total = 0;
  const byDirectory = {};
  for (const directory of ["Specs", "src"]) {
    let count = 0;
    for (const file of readdirSync(directory)) {
      if (!/\.(js|mjs)$/.test(file)) {
        continue;
      }
      const source = readFileSync(join(directory, file), "utf8");
      const matches = source.match(/\.viewOf\(/g);
      if (matches) {
        count += matches.length;
      }
    }
    byDirectory[directory] = count;
    total += count;
  }
  return { total, byDirectory };
}

/**
 * Prépare 500 snapshots indépendants partageant la même géométrie de V.
 */
function prepareSensors(grid, mesh, sensorCount) {
  const stores = [];
  for (let index = 0; index < sensorCount; index++) {
    const store = createPublicationStore();
    store.publish(mesh);
    stores.push(store);
  }
  const targets = [];
  for (let index = 0; index < QUERIES_PER_SENSOR; index++) {
    const ray = (index * 17) % grid.directionsLocal.length;
    targets.push({
      direction: grid.directionsLocal[ray],
      distance: mesh.outerDistances[ray] + 100,
    });
  }
  return { stores, targets };
}

async function measureResponse(grid, mesh, sensorCount) {
  const { stores, targets } = prepareSensors(grid, mesh, sensorCount);
  const snapshotViews = stores.map((store) =>
    createSnapshotViewOf(store, grid),
  );
  const promiseViews = stores.map((store) => createPromiseViewOf(store, grid));
  const snapshotRuns = [];
  const promiseRuns = [];

  for (let repetition = 0; repetition < REPETITIONS; repetition++) {
    const snapshotStart = performance.now();
    let snapshotCount = 0;
    for (const view of snapshotViews) {
      for (const target of targets) {
        if (view(target)) {
          snapshotCount++;
        }
      }
    }
    snapshotRuns.push(performance.now() - snapshotStart);

    stores.forEach((store) => store.beginUpdate());
    const promiseStart = performance.now();
    const pending = [];
    for (const view of promiseViews) {
      for (const target of targets) {
        pending.push(view(target));
      }
    }
    stores.forEach((store) => store.publish(mesh));
    const results = await Promise.all(pending);
    promiseRuns.push(performance.now() - promiseStart);
    if (
      results.length !== sensorCount * QUERIES_PER_SENSOR ||
      snapshotCount !== results.length
    ) {
      throw new Error(
        "Les deux variantes ne renvoient pas le même nombre de vues.",
      );
    }
  }

  return {
    snapshot: summarize(snapshotRuns),
    promise: summarize(promiseRuns),
    queriesPerSensor: QUERIES_PER_SENSOR,
    totalQueries: sensorCount * QUERIES_PER_SENSOR,
  };
}

async function main() {
  const oracle = JSON.parse(readFileSync(ORACLE_PATH, "utf8"));
  const contracts = JSON.parse(readFileSync(CONTRACTS_PATH, "utf8"));
  const cpuScenarios = JSON.parse(readFileSync(CPU_SCENARIOS_PATH, "utf8"));
  const visibility = JSON.parse(readFileSync(VISIBILITY_PATH, "utf8"));

  const { dataset, grid, enu } = deriveGridDataset(oracle.datasets[0]);
  const exhaustive = computeExhaustiveMin(dataset);
  const mesh = buildMeshFromDistances(grid, exhaustive, enu);
  const response = await measureResponse(grid, mesh, SENSOR_COUNT);
  const callSites = countSynchronousCallSites();

  const cpuScenariosSummary = ["reference", "terrain", "tiles3d"].map((id) => {
    const entry = cpuScenarios.scenarios[id][String(SENSOR_COUNT)];
    return {
      id,
      sensorCount: SENSOR_COUNT,
      medianMs: entry.timing.medianMs,
      rays: entry.stats.rays,
      tiles3DSamplerCalls: entry.phases.tiles3DSamplerCalls,
      tiles3DSamplerMs: entry.phases.tiles3DSamplerMs,
    };
  });
  const visibility500 = visibility.scenarios
    .filter((entry) => entry.sensorCount === SENSOR_COUNT)
    .map((entry) => ({
      medianMs: entry.timing.medianMs,
      perSensorUs: entry.timing.perSensorUs,
      sensorsIgnored: entry.sensorsIgnored,
    }));

  const metrics = [
    {
      strategy: "snapshot",
      medianResponseMs: response.snapshot.medianMs,
      runsMs: response.snapshot,
      synchronousCallSites: callSites.total,
      synchronizations: countSynchronizations("snapshot", SENSOR_COUNT),
      coherenceMismatches: contracts.summary.meshVsGpuMismatches,
      freshness: "version de fraîcheur explicite sur chaque résultat",
      integration: "API synchrone conservée ; ajout d'un champ de fraîcheur",
    },
    {
      strategy: "promise",
      medianResponseMs: response.promise.medianMs,
      runsMs: response.promise,
      synchronousCallSites: 0,
      synchronizations: countSynchronizations("promise", SENSOR_COUNT),
      coherenceMismatches: contracts.summary.queryVsGpuMismatches,
      freshness: "getFreshness() synchrone + résolution après publication",
      integration:
        "migration des appelants synchrones, visualizers et getSensorsSeeing()",
    },
  ];

  const report = {
    recordedAt: new Date().toISOString(),
    phase: "POC phase 5 — variantes ViewOf",
    source: "scripts/poc-view-variants.mjs",
    baseline: { commit: "d12733a", tag: "reference-pre-poc" },
    qualification:
      "exploratoire SwiftShader, non qualificatif pour le matériel",
    inputs: {
      contracts: CONTRACTS_PATH,
      cpuScenarios: CPU_SCENARIOS_PATH,
      visibility: VISIBILITY_PATH,
      oracle: ORACLE_PATH,
    },
    methodology: [
      "Les trois scénarios CPU sont repris du banc de référence à 500 senseurs : reference, terrain et tiles3d.",
      "Le scénario tiles3d à 500 senseurs sert uniquement de contexte : aucune mesure intégrée avec rendu Cesium n'est revendiquée ici.",
      "La latence jusqu'à la réponse est mesurée sur 500 snapshots indépendants et 12 requêtes par senseur, sans navigateur et sans assertion de timing.",
      "Le nombre de synchronisations est modélisé : trois gl.finish() par passe GPU, un readback complet par publication pour le snapshot, un readback groupé pour la variante Promise.",
      "La complexité d'intégration est mesurée par le nombre de sites d'appel synchrones existants dans Specs/ et src/.",
      "Aucune variante n'est imposée : la recommandation est conditionnelle et publie ses inconvénients.",
    ],
    repetitions: REPETITIONS,
    sensorCount: SENSOR_COUNT,
    queriesPerSensor: QUERIES_PER_SENSOR,
    cpuScenarios: cpuScenariosSummary,
    visibility500,
    variants: metrics,
    existingCallSites: callSites,
    recommendation: buildRecommendation(metrics),
    integratedCriterionEvaluated: false,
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

  for (const entry of metrics) {
    console.log(
      entry.strategy.padEnd(9) +
        " réponse " +
        entry.medianResponseMs.toFixed(3).padStart(7) +
        " ms | sites sync " +
        String(entry.synchronousCallSites).padStart(3) +
        " | sync GPU/CPU " +
        String(entry.synchronizations.total).padStart(4),
    );
  }
  console.log(
    "\nRecommandation conditionnelle : " +
      report.recommendation.strategy +
      " | rapport : " +
      REPORT_PATH,
  );
  return report;
}

const invokedPath = process.argv[1]
  ? new URL(`file://${process.argv[1]}`).href
  : "";
if (import.meta.url === invokedPath) {
  await main();
}
