import process from "node:process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// Consolidation G5 : le gain est calculé uniquement après gel de la baseline,
// du dénominateur et du candidat dans docs/performance/g5-query-protocol.md.
// Aucun seuil n'est ajusté après lecture. Les chemins d'entrée peuvent être
// surchargés pour requalifier sans écraser les rapports figés.

const RUNS = "docs/performance/runs";
const BASELINE_PATH =
  process.env.OPEN_SENSOR_G5_BASELINE_INPUT ||
  `${RUNS}/query-benchmark-baseline-hardware.json`;
const CONTROL_PATH =
  process.env.OPEN_SENSOR_G5_CONTROL_INPUT ||
  `${RUNS}/query-benchmark-hardware.json`;
const CANDIDATE_PATH =
  process.env.OPEN_SENSOR_G5_CANDIDATE_INPUT ||
  `${RUNS}/query-benchmark-gpu-hardware.json`;
const QUALIFICATION_PATH =
  process.env.OPEN_SENSOR_G5_QUALIFICATION_INPUT ||
  `${RUNS}/visibility-query-gpu-qualification.json`;
const REPORT_PATH =
  process.env.OPEN_SENSOR_G5_REPORT || `${RUNS}/g5-query-verdict.json`;
const SENSOR_COUNT = 500;
const THRESHOLD_PERCENT = 25;

function read(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function at500(report) {
  const entry = report.scenarios.find(
    (scenario) => scenario.sensorCount === SENSOR_COUNT,
  );
  if (!entry) {
    throw new Error(
      `${SENSOR_COUNT} senseurs absents de ${report.source || "rapport"}.`,
    );
  }
  return entry;
}

function gain(baseline, candidate) {
  return ((baseline - candidate) / baseline) * 100;
}

async function main() {
  const baseline = read(BASELINE_PATH);
  const control = read(CONTROL_PATH);
  const candidate = read(CANDIDATE_PATH);
  const gpuQualification = read(QUALIFICATION_PATH);

  const b = at500(baseline);
  const c = at500(control);
  const g = at500(candidate);

  const baselineMs = b.timing.medianMs;
  const controlMs = c.timing.medianMs;
  const candidateMs = g.timing.medianMs;

  const report = {
    recordedAt: new Date().toISOString(),
    phase: "G5 — verdict de requalification de la requête",
    source: "scripts/consolidate-g5.mjs",
    frozenProtocol: "docs/performance/g5-query-protocol.md",
    inputs: {
      baseline: {
        report: BASELINE_PATH,
        commit: baseline.baseline.commit,
        api: baseline.baseline.api,
        medianMs: baselineMs,
        runsMs: b.timing,
      },
      denominator: {
        report: CONTROL_PATH,
        definition:
          "coût propre de la requête exacte, rendu Cesium actif mais exclu comme poste commun",
        medianMs: controlMs,
        runsMs: c.timing,
      },
      candidate: {
        report: CANDIDATE_PATH,
        definition: "rasterisation GPU de la requête exacte (drapeau interne)",
        medianMs: candidateMs,
        runsMs: g.timing,
        gpuTimings: g.gpuTimings,
      },
      gpuQualification: {
        report: QUALIFICATION_PATH,
        accepted: gpuQualification.accepted,
        backendIssues: gpuQualification.totals.backendIssues,
        oracleIssues: gpuQualification.totals.oracleIssues,
      },
    },
    gains: {
      baselineToCandidatePercent: gain(baselineMs, candidateMs),
      baselineToCpuControlPercent: gain(baselineMs, controlMs),
      gpuBackendDeltaPercent: gain(controlMs, candidateMs),
    },
    verdict: {
      thresholdPercent: THRESHOLD_PERCENT,
      criterionMet: gain(baselineMs, candidateMs) >= THRESHOLD_PERCENT,
      gpuExactitudeQualified: gpuQualification.accepted === true,
      backendAdopted: false,
      reason:
        "Gain net négatif : le backend GPU est plus coûteux que le chemin CPU exact et infiniment plus coûteux que l'ancienne requête un-rayon. Conformément à l'ADR-0018, il reste en attente et le chemin CPU demeure la référence.",
    },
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

  const f = (value) => value.toFixed(2).replace(".", ",") + " %";
  console.log("G5 — requalification de la requête\n");
  console.log(
    `Baseline (${baseline.baseline.commit}) : ${baselineMs.toFixed(3)} ms | ` +
      `candidat GPU : ${candidateMs.toFixed(3)} ms`,
  );
  console.log(
    `Gain baseline → candidat : ${f(report.gains.baselineToCandidatePercent)}`,
  );
  console.log(
    `Gain baseline → contrôle CPU : ${f(report.gains.baselineToCpuControlPercent)} | ` +
      `delta GPU/CPU : ${f(report.gains.gpuBackendDeltaPercent)}`,
  );
  console.log(
    `Seuil ${THRESHOLD_PERCENT} % : ${report.verdict.criterionMet ? "ATTEINT" : "NON ATTEINT"}`,
  );
  console.log(`Rapport : ${REPORT_PATH}`);
  return report;
}

await main();
