import { readFileSync } from "node:fs";

const paths = process.argv.slice(2);
if (paths.length < 2) {
  console.error(
    "Usage : node scripts/consolidate-benchmark-reports.mjs <rapport1.json> <rapport2.json> [...]",
  );
  process.exit(1);
}

const reports = paths.map(function (path) {
  return JSON.parse(readFileSync(path, "utf8"));
});

function median(values) {
  const sorted = values.slice().sort(function (a, b) {
    return a - b;
  });
  return sorted[Math.floor(sorted.length / 2)];
}

function isAcceptable(report) {
  const renderer = report.environment?.renderer || "";
  const software = /swiftshader|llvmpipe|software/i.test(renderer);
  return report.mode === "gpu" && !software;
}

const scenarios = new Set();
reports.forEach(function (report) {
  Object.keys(report.results || {}).forEach(function (name) {
    scenarios.add(name);
  });
});

const medianByScenario = {};
const worstByScenario = {};
const details = {};
scenarios.forEach(function (name) {
  const samples = reports
    .map(function (report) {
      return report.results?.[name]?.median;
    })
    .filter(function (value) {
      return Number.isFinite(value);
    });
  medianByScenario[name] = samples.length ? median(samples) : null;
  worstByScenario[name] = samples.length ? Math.max(...samples) : null;
  const first = reports[0].results?.[name];
  details[name] = first
    ? {
        count: first.count,
        occluded: first.occluded,
        renderQuality: first.renderQuality,
        degradedCount: first.degradedCount,
      }
    : null;
});

const acceptable = reports.every(isAcceptable);
const output = {
  executions: reports.length,
  environment: reports[0].environment,
  accepted: acceptable,
  details: details,
  medianByScenario: medianByScenario,
  worstByScenario: worstByScenario,
  budgetGpuMs: null,
  comment: acceptable
    ? "Rapports recevables : figer le budget dans l'ADR-0008 et la matrice de compatibilité."
    : "Rapports non recevables : mode gpu et renderer matériel requis pour chaque exécution.",
};

console.log(JSON.stringify(output, null, 2) + "\n");
