import process from "node:process";
import * as Cesium from "cesium";
import { configureCesium } from "../src/cesium.js";

// Qualification Node de la divergence CPU/GPU du sampler d'horizon.
// Aucun GPU, aucun Playwright, aucune modification de production : l'oracle
// reproduit la lecture NEAREST du shader et confronte ses décisions à celles du
// sampler CPU réel, direction par direction.

configureCesium(Cesium);

const reportPath =
  process.env.OPEN_SENSOR_HORIZON_DIVERGENCE_REPORT ||
  "docs/performance/runs/horizon-cpu-gpu-divergence.json";
const { compareHorizonSamplers, realisticMaps, syntheticScenarios } =
  await import("./horizon-cpu-gpu-oracle.mjs");

const synthetic = syntheticScenarios().map((map) =>
  compareHorizonSamplers(map, { name: map.name }),
);
const { maps } = realisticMaps(24);
const realistic = maps.map((map, index) =>
  compareHorizonSamplers(map, { name: "champ-" + index }),
);
const scenarios = [...synthetic, ...realistic];

function total(key) {
  return scenarios.reduce((sum, entry) => sum + entry[key], 0);
}

const compared = total("comparedDirections");
const disagreements = total("disagreements");
const report = {
  recordedAt: new Date().toISOString(),
  source: "scripts/qualify-horizon-divergence.mjs",
  criterion:
    "Comparaison direction par direction entre createTerrainFirstHitSampler (CPU) et un oracle JS du prélèvement NEAREST du fragment shader, sur des cartes synthétiques ciblées et un champ 96x96 avec 24 origines.",
  environment: {
    node: process.version,
    renderer: "Node.js sans WebGL",
    browser: "aucun (oracle JavaScript)",
    resolution: "non applicable",
    emulatedGpuPrecision:
      "double JavaScript : l'arrondi highp float du driver et les dérivées de isOnBoundary() ne sont pas émulés",
  },
  mechanisms: [
    "interpolation CPU entre centres de secteurs contre prélèvement NEAREST au bord du secteur",
    "repli CPU sur un voisin valide contre rejet GPU des secteurs à alpha nul",
    "couture 0 / 2π : index modulo côté CPU, CLAMP_TO_EDGE et NEAREST côté GPU",
    "seuil algébriquement équivalent mais arrondi différemment : e + epsilon < horizon (CPU) contre e - horizon >= -epsilon (shader)",
    "quantification 1..255 des élévations et distances côté GPU",
  ],
  scenarios,
  summary: {
    comparedDirections: compared,
    disagreements,
    disagreementRate: compared > 0 ? disagreements / compared : 0,
    disagreementsInInvalidSectors: total("disagreementsInInvalidSectors"),
    disagreementsAtSeam: total("disagreementsAtSeam"),
    worstHorizonErrorDeg: Math.max(
      ...scenarios.map((entry) => entry.horizonErrorDeg.max),
    ),
    worstDistanceErrorMeters: Math.max(
      ...scenarios.map((entry) => entry.distanceErrorMeters.max),
    ),
  },
};

const { mkdirSync, writeFileSync } = await import("node:fs");
const { dirname } = await import("node:path");
mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");

for (const entry of scenarios) {
  console.log(
    entry.scenario.padEnd(24) +
      " " +
      String(entry.disagreements).padStart(6) +
      "/" +
      String(entry.comparedDirections).padEnd(7) +
      " (" +
      (entry.disagreementRate * 100).toFixed(2) +
      " %) — horizon p95 " +
      entry.horizonErrorDeg.p95.toFixed(3) +
      "°, distance max " +
      entry.distanceErrorMeters.max.toFixed(1) +
      " m",
  );
}
console.log(
  "\nTotal : " +
    disagreements +
    " désaccords sur " +
    compared +
    " directions (" +
    (report.summary.disagreementRate * 100).toFixed(2) +
    " %). Rapport : " +
    reportPath,
);
