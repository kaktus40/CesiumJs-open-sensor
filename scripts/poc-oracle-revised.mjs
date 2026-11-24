import process from "node:process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { buildRevisedPocReport } from "./poc-oracle.mjs";

// Lot 1 du dossier d'implémentation : publie l'oracle révisé de l'ADR-0015.
// Aucun GPU n'est utilisé. L'ancien oracle reste consultable dans ses champs
// `legacyDistance` et `legacyOccluderId`.

const REPORT_PATH =
  process.env.OPEN_SENSOR_POC_ORACLE_REVISED_REPORT ||
  "docs/performance/runs/poc-oracle-revised.json";

const report = buildRevisedPocReport();
let output = JSON.stringify(report, null, 2) + "\n";
try {
  const { format } = await import("prettier");
  output = await format(output, { parser: "json" });
} catch {
  // Prettier est une dépendance de développement : le JSON reste lisible tel quel.
}

mkdirSync(dirname(REPORT_PATH), { recursive: true });
writeFileSync(REPORT_PATH, output);

const { summary, evaluation } = report;
console.log(
  `Oracle révisé : ${summary.rayCount} rayons, ${summary.hitCount} hits, ` +
    `${summary.classificationChanges} changement de classification, ` +
    `${summary.distanceChanges} changements de distance.`,
);
console.log(
  `Ancienne référence : ${evaluation.legacyReference.distanceMismatches} écarts ; ` +
    `référence révisée : ${evaluation.revisedReference.distanceMismatches} écart(s).`,
);
console.log(`Rapport : ${REPORT_PATH}`);
