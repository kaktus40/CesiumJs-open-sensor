import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import process from "node:process";
import * as Cesium from "cesium";
import { configureCesium } from "../src/cesium.js";

// Injection explicite avant l’import dynamique des modules de la bibliothèque.
configureCesium(Cesium);

const { DetailedSensor } = await import("../src/core/DetailedSensor.js");
const { Cartesian3, Ellipsoid, Matrix3, Matrix4, Transforms } = Cesium;

// Banc de coût des requêtes viewOf() (docs/performance/queries.md). Aucun code
// de production n'est modifié : les phases sont obtenues par des wrappers
// locaux sur `pattern.contains` et `_firstHitInfo`, et le coût du test
// ellipsoïde par différence entre une passe avec et sans `inverseRadii`.
const reportPath =
  process.env.OPEN_SENSOR_VISIBILITY_REPORT ||
  "docs/performance/runs/visibility.json";
const repetitions = 3;
const iterationsPerRun = 10;
const sensorCounts = [1, 100, 400, 500];
const occluderCounts = [10, 100, 1000];
const occluderSensorCount = 100;

const inverseRadii = Ellipsoid.WGS84.oneOverRadii;
const target = Cartesian3.fromDegrees(-75.0, 40.0, 1200000.0 + 100000.0);

function makeSensor(id, maximumRadius, outerHalfAngle) {
  const origin = Cartesian3.fromDegrees(-75.0, 40.0, 1200000.0);
  const axis = Cartesian3.normalize(
    Cartesian3.subtract(target, origin, new Cartesian3()),
    new Cartesian3(),
  );
  const upRef =
    Math.abs(Cartesian3.dot(axis, Cartesian3.UNIT_Z)) > 0.9
      ? Cartesian3.UNIT_X
      : Cartesian3.UNIT_Z;
  const right = Cartesian3.normalize(
    Cartesian3.cross(upRef, axis, new Cartesian3()),
    new Cartesian3(),
  );
  const trueUp = Cartesian3.cross(axis, right, new Cartesian3());
  const rot = Matrix4.fromRotationTranslation(
    new Matrix3(
      right.x,
      trueUp.x,
      axis.x,
      right.y,
      trueUp.y,
      axis.y,
      right.z,
      trueUp.z,
      axis.z,
    ),
    origin,
    new Matrix4(),
  );
  return DetailedSensor.conic({
    id: id,
    outerHalfAngle: outerHalfAngle,
    zMin: 0.0,
    zMax: maximumRadius,
    maximumRadius: maximumRadius,
    modelMatrix: rot,
  });
}

function makeMockOccluder(id, position, halfSize) {
  const matrix = Transforms.eastNorthUpToFixedFrame(position);
  return {
    id,
    kind: "box",
    inverseMatrix: Matrix4.inverse(matrix, new Matrix4()),
    minimum: new Cartesian3(-halfSize, -halfSize, -halfSize),
    maximum: new Cartesian3(halfSize, halfSize, halfSize),
    boundingSphere: {
      center: position,
      radius: halfSize * Math.sqrt(3),
    },
  };
}

function makeOccluders(count) {
  const occluders = [];
  for (let i = 0; i < count; i += 1) {
    const altitude = 1201000.0 + (i * 98000.0) / Math.max(1, count);
    occluders.push(
      makeMockOccluder(
        `occluder-${i}`,
        Cartesian3.fromDegrees(-75.0, 40.0, altitude),
        20.0,
      ),
    );
  }
  return occluders;
}

function runViews(sensors, options) {
  let visible = 0;
  for (let i = 0; i < sensors.length; i += 1) {
    if (sensors[i].viewOf(target, options) !== null) {
      visible++;
    }
  }
  return visible;
}

function now() {
  return process.hrtime.bigint();
}

function elapsedMs(start) {
  return Number(now() - start) / 1_000_000;
}

function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[
    Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))
  ];
}

function summarize(times) {
  return {
    runsMs: times.map((value) => Number(value.toFixed(3))),
    medianMs: Number(percentile(times, 0.5).toFixed(3)),
    worstMs: Number(Math.max(...times).toFixed(3)),
  };
}

function cleanTimes(sensors, withEllipsoid, withoutEllipsoid) {
  runViews(sensors, withEllipsoid);
  const times = [];
  for (let i = 0; i < iterationsPerRun; i += 1) {
    const start = now();
    runViews(sensors, withoutEllipsoid);
    times.push(elapsedMs(start));
  }
  return times;
}

/**
 * Mesure les phases du protocole sans instrumenter la bibliothèque. Les
 * wrappers locaux sont retirés dans un `finally`, y compris en cas d'erreur.
 */
function instrumentedPhases(sensors, withEllipsoid, withoutEllipsoid) {
  const accum = {
    patternMs: 0,
    firstHitMs: 0,
    withEllipsoidMs: 0,
    withoutEllipsoidMs: 0,
  };
  const restore = [];

  for (const sensor of sensors) {
    const pattern = sensor.pattern;
    const originalContains = pattern.contains;
    const originalFirstHit = sensor._firstHitInfo;
    pattern.contains = function (clock, elevation) {
      const start = now();
      const result = originalContains.call(this, clock, elevation);
      accum.patternMs += elapsedMs(start);
      return result;
    };
    sensor._firstHitInfo = function (direction, maxT, skipId) {
      const start = now();
      const result = originalFirstHit.call(this, direction, maxT, skipId);
      accum.firstHitMs += elapsedMs(start);
      return result;
    };
    restore.push(function () {
      pattern.contains = originalContains;
      sensor._firstHitInfo = originalFirstHit;
    });
  }

  try {
    for (let i = 0; i < iterationsPerRun; i += 1) {
      let start = now();
      runViews(sensors, withEllipsoid);
      accum.withEllipsoidMs += elapsedMs(start);
      start = now();
      runViews(sensors, withoutEllipsoid);
      accum.withoutEllipsoidMs += elapsedMs(start);
    }
  } finally {
    for (const undo of restore) {
      undo();
    }
  }

  // `pattern.contains` et `_firstHitInfo` sont appelés dans les deux passes
  // (avec et sans ellipsoïde) : leur cumul porte donc sur 2 × iterationsRun.
  const passes = 2 * iterationsPerRun;
  const without = accum.withoutEllipsoidMs / iterationsPerRun;
  return {
    patternMs: accum.patternMs / passes,
    firstHitMs: accum.firstHitMs / passes,
    ellipsoidMs: Math.max(
      0,
      (accum.withEllipsoidMs - accum.withoutEllipsoidMs) / iterationsPerRun,
    ),
    instrumentedTotalMs: without,
  };
}

function bench(sensorCount, occluderCount) {
  const sensors = [];
  for (let i = 0; i < sensorCount; i += 1) {
    sensors.push(makeSensor(`sensor-${i}`, 900000.0, 0.32 + (i % 10) * 0.01));
  }

  const occluders = makeOccluders(occluderCount);
  for (const sensor of sensors) {
    sensor.setOccluders(occluders);
  }

  const withEllipsoid = {
    includeOccludedVolume: false,
    inverseRadii: inverseRadii,
  };
  const withoutEllipsoid = { includeOccludedVolume: false };

  const versions = sensors.map((sensor) => sensor.getMeshVersion());
  runViews(sensors, withEllipsoid);
  const candidates = sensors.reduce(
    (sum, sensor) => sum + (sensor._scan ? sensor._scan.candidates.length : 0),
    0,
  );
  const visible = runViews(sensors, withEllipsoid);
  const ignored = sensors.filter(
    (sensor) =>
      sensor.show === false ||
      !sensor.origin ||
      !Number.isFinite(sensor.origin.x),
  ).length;

  const times = [];
  let phases;
  for (let repetition = 0; repetition < repetitions; repetition += 1) {
    times.push(cleanTimes(sensors, withEllipsoid, withoutEllipsoid));
    if (repetition === 0) {
      phases = instrumentedPhases(sensors, withEllipsoid, withoutEllipsoid);
    }
  }

  const timing = summarize(times.map((run) => percentile(run, 0.5)));
  const worst = Math.max(...times.flat());
  const versionDelta = Math.max(
    0,
    ...sensors.map(
      (sensor, index) => sensor.getMeshVersion() - versions[index],
    ),
  );

  for (const sensor of sensors) {
    sensor.destroy();
  }

  // Les wrappers locaux déoptimisent les appels et ne mesurent donc pas le
  // même total que la passe propre. Les phases sont rapportées à leur propre
  // passe instrumentée : seules les comparaisons relatives entre phases sont
  // significatives. Le test ellipsoïde est un surcoût optionnel, mesuré par
  // différence et extérieur au total sans ellipsoïde.
  const targetAndTransformMs = Math.max(
    0,
    phases.instrumentedTotalMs - phases.patternMs - phases.firstHitMs,
  );
  const wrapperOverhead =
    timing.medianMs > 0 ? phases.instrumentedTotalMs / timing.medianMs : 1;

  return {
    sensorCount,
    occluderCount,
    sensorsQueried: sensorCount,
    sensorsIgnored: ignored,
    visible,
    candidates: {
      total: candidates,
      perSensor: candidates / sensorCount,
    },
    meshVersionDelta: versionDelta,
    timing: {
      ...timing,
      worstMs: Number(worst.toFixed(3)),
      perSensorUs: Number(((timing.medianMs * 1000) / sensorCount).toFixed(2)),
    },
    phases: {
      targetResolutionAndTransformMs: Number(targetAndTransformMs.toFixed(3)),
      patternMembershipMs: Number(phases.patternMs.toFixed(3)),
      firstHitMs: Number(phases.firstHitMs.toFixed(3)),
      ellipsoidMs: Number(phases.ellipsoidMs.toFixed(3)),
      instrumentedTotalMs: Number(phases.instrumentedTotalMs.toFixed(3)),
      wrapperOverhead: Number(wrapperOverhead.toFixed(3)),
    },
  };
}

const scenarios = [];
for (const sensorCount of sensorCounts) {
  scenarios.push(bench(sensorCount, 0));
}
for (const occluderCount of occluderCounts) {
  scenarios.push(bench(occluderSensorCount, occluderCount));
}

const report = {
  recordedAt: new Date().toISOString(),
  source: "scripts/benchmark-visibility.mjs",
  criterion:
    "Coût CPU d'un appel viewOf() sur une cible ponctuelle, 3 exécutions de " +
    iterationsPerRun +
    " itérations chacune, après stabilisation de la passe 1. Médiane et pire " +
    "consignés ; les phases sont mesurées par wrappers locaux, sans hook de production.",
  environment: {
    node: process.version,
    renderer: "Node.js sans WebGL",
    browser: "aucun (banc Node)",
    resolution: "non applicable",
  },
  methodology: {
    repetitions,
    iterationsPerRun,
    sensorCounts,
    occluderCounts,
    occluderSensorCount,
    phases: [
      "résolution cible et transformation locale (résidu du total sans ellipsoïde)",
      "appartenance à V (wrapper local sur pattern.contains)",
      "recherche du premier hit (wrapper local sur _firstHitInfo)",
      "test ellipsoïde (surcoût optionnel mesuré par différence avec / sans inverseRadii, extérieur au total)",
    ],
    phaseInterpretation:
      "Les phases sont mesurées dans une passe instrumentée distincte. Les wrappers locaux introduisent un surcoût et une déoptimisation variables (consignés dans wrapperOverhead) : leurs valeurs absolues ne doivent pas être additionnées au total propre ; seules les comparaisons relatives entre phases et entre scénarios sont significatives. Une décomposition absolue fiable nécessiterait des hooks de production ou un profileur CPU, exclus de ce banc.",
  },
  scenarios,
  summary: {
    slowestMedianMs: Math.max(
      ...scenarios.map((entry) => entry.timing.medianMs),
    ),
    slowestWorstMs: Math.max(...scenarios.map((entry) => entry.timing.worstMs)),
  },
};

mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");

console.log("Benchmark viewOf (DetailedSensor)\n");
console.log(
  "Sensors | Occluders | Iterations | Median (ms) | Worst (ms) | Candidats",
);
console.log(
  "--------|-----------|------------|-------------|------------|---------",
);
for (const entry of scenarios) {
  console.log(
    `${String(entry.sensorCount).padStart(7)} | ${String(
      entry.occluderCount,
    ).padStart(9)} | ${String(repetitions * iterationsPerRun).padStart(
      10,
    )} | ${String(entry.timing.medianMs).padStart(11)} | ${String(
      entry.timing.worstMs,
    ).padStart(10)} | ${String(entry.candidates.total).padStart(9)}`,
  );
}
console.log("\nRapport : " + reportPath);
