import process from "node:process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import * as Cesium from "cesium";
import { configureCesium } from "../src/cesium.js";
import { buildDatasets, ORACLE_TOLERANCE } from "./tiles3d-cpu-oracle.mjs";

// Oracle du POC GPU d'occlusion (phase 1). Il réjoue les jeux de l'ADR-0015,
// conserve les distances de production comme référence, et ajoute par rayon
// l'identifiant de l'occulteur ainsi que les emplacements réservés aux
// métriques de passe 1. Aucun GPU n'est utilisé à ce stade.

configureCesium(Cesium);

const { Cartesian3, Matrix3, defined } = Cesium;
const { createTiles3DProxyIndex } =
  await import("../src/core/Tiles3DOcclusion.js");

const scratchDelta = new Cartesian3();
const scratchLocalOrigin = new Cartesian3();
const scratchLocalDirection = new Cartesian3();
const scratchDirection = new Cartesian3();

const REFERENCE_COMMIT = "d12733a";
const REFERENCE_TAG = "reference-pre-poc";

function vector3(values) {
  return new Cartesian3(values[0], values[1], values[2]);
}

function hashJson(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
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

function tilesFromSerializedProxies(proxies) {
  return proxies.map((proxy) => ({
    id: proxy.id,
    boundingSphere: {
      center: vector3(proxy.sphere.center),
      radius: proxy.sphere.radius,
    },
    orientedBoundingBox: {
      center: vector3(proxy.obb.center),
      halfAxes: matrix3FromColumns(proxy.obb.columns),
    },
  }));
}

// Ces deux fonctions reproduisent volontairement le calcul de production de
// Tiles3DOcclusion.js. Le POC ne modifie pas encore src/ : l'instrumentation
// doit d'abord prouver qu'elle retrouve exactement la distance de référence.
function raySphereDistance(origin, direction, proxy, maximumRadius) {
  const ox = origin.x - proxy.center.x;
  const oy = origin.y - proxy.center.y;
  const oz = origin.z - proxy.center.z;
  const c = ox * ox + oy * oy + oz * oz - proxy.radius * proxy.radius;
  const b = ox * direction.x + oy * direction.y + oz * direction.z;
  const discriminant = b * b - c;
  if (discriminant < 0.0) {
    return null;
  }
  const root = Math.sqrt(discriminant);
  let distance = -b - root;
  if (distance <= 0.0) {
    if (c <= 0.0) {
      return null;
    }
    distance = -b + root;
  }
  if (!(distance > 0.0 && distance <= maximumRadius)) {
    return null;
  }
  return distance;
}

function refineWithObb(origin, direction, proxy, maximumRadius) {
  const obb = proxy.obb;
  if (!defined(obb) || !defined(Matrix3)) {
    return maximumRadius;
  }
  const inverse = Matrix3.inverse(obb.halfAxes, new Matrix3());
  if (!inverse) {
    return null;
  }
  Cartesian3.subtract(origin, obb.center, scratchDelta);
  Matrix3.multiplyByVector(inverse, scratchDelta, scratchLocalOrigin);
  Matrix3.multiplyByVector(inverse, direction, scratchLocalDirection);

  let near = -Infinity;
  let far = Infinity;
  const axes = [
    [scratchLocalOrigin.x, scratchLocalDirection.x],
    [scratchLocalOrigin.y, scratchLocalDirection.y],
    [scratchLocalOrigin.z, scratchLocalDirection.z],
  ];
  for (let i = 0; i < axes.length; i++) {
    const originAxis = axes[i][0];
    const directionAxis = axes[i][1];
    if (Math.abs(directionAxis) < 1e-12) {
      if (Math.abs(originAxis) > 1.0) {
        return null;
      }
      continue;
    }
    const first = (-1.0 - originAxis) / directionAxis;
    const second = (1.0 - originAxis) / directionAxis;
    near = Math.max(near, Math.min(first, second));
    far = Math.min(far, Math.max(first, second));
  }
  if (far < Math.max(near, 0.0)) {
    return null;
  }
  const distance = near >= 0.0 ? near : far;
  return distance > 0.0 && distance <= maximumRadius ? distance : null;
}

/**
 * Sampler identique à celui de production, mais qui conserve l'identifiant du
 * proxy ayant fourni le dernier hit retenu. Le départage reste strictement
 * `< closest` pour ne pas modifier la référence.
 *
 * @param {object} index Index de proxies.
 * @param {Map<object, string>} idByProxy Correspondance proxy → identifiant.
 * @returns {Function} `(origine, direction, portée) => {distance, occluderId}`.
 */
export function createInstrumentedTiles3DSampler(index, idByProxy) {
  return function instrumentedTiles3DSampler(apex, direction, maximumRadius) {
    if (
      !defined(apex) ||
      !defined(direction) ||
      !Number.isFinite(maximumRadius) ||
      !(maximumRadius > 0.0)
    ) {
      return { distance: null, occluderId: null };
    }
    const magnitude = Cartesian3.magnitude(direction);
    if (!(magnitude > 0.0)) {
      return { distance: null, occluderId: null };
    }
    Cartesian3.divideByScalar(direction, magnitude, scratchDirection);

    let closest = null;
    let occluderId = null;
    index.raycast(
      apex,
      scratchDirection,
      maximumRadius,
      function (proxy, near) {
        if (closest !== null && near >= closest) {
          return false;
        }
        let distance = raySphereDistance(
          apex,
          scratchDirection,
          proxy,
          maximumRadius,
        );
        if (distance !== null && proxy.obb) {
          const refined = refineWithObb(
            apex,
            scratchDirection,
            proxy,
            maximumRadius,
          );
          if (refined === null) {
            return true;
          }
          distance = refined;
        }
        if (distance !== null && (closest === null || distance < closest)) {
          closest = distance;
          occluderId = idByProxy.get(proxy) ?? null;
        }
        return closest === null || near < closest;
      },
    );
    return { distance: closest, occluderId };
  };
}

function traceDataset(dataset) {
  const tiles = tilesFromSerializedProxies(dataset.proxies);
  const index = createTiles3DProxyIndex();
  for (const tile of tiles) {
    index.add(tile);
  }
  const idByProxy = new Map();
  index.proxies.forEach((proxy, tile) => idByProxy.set(proxy, tile.id));
  const sampler = createInstrumentedTiles3DSampler(index, idByProxy);

  const records = dataset.rays.map((ray, indexInDataset) => {
    const traced = sampler(
      vector3(ray.origin),
      vector3(ray.direction),
      ray.maximumRadius,
    );
    const referenceDistance = dataset.expectedDistances[indexInDataset];
    if (!Object.is(referenceDistance, traced.distance)) {
      throw new Error(
        `${dataset.name} / rayon ${ray.index} : l'instrumentation donne ` +
          `${traced.distance} au lieu de ${referenceDistance}.`,
      );
    }
    return {
      rayIndex: ray.index,
      classification: referenceDistance === null ? "null" : "hit",
      distance: referenceDistance,
      occluderId: traced.occluderId,
      candidateCount: null,
      candidateIds: [],
      fallbackReason: null,
      fallbackUsed: false,
    };
  });

  index.clear();
  return {
    ...dataset,
    records,
    expectedHash: hashJson(records),
    broadPhaseHash: null,
  };
}

/**
 * Calcule le minimum exhaustif par rayon avec l'identifiant de l'occulteur.
 * Aucun arrêt anticipé : contrairement au visiteur de production, tous les
 * proxies candidats sont examinés. C'est la référence de l'ADR-0015 révision 1.
 *
 * @param {object} dataset Jeu POC.
 * @returns {Array<object>} `{distance, occluderId}` par rayon, dans l'ordre.
 */
export function computeExhaustiveTrace(dataset) {
  const tiles = tilesFromSerializedProxies(dataset.proxies);
  const index = createTiles3DProxyIndex();
  for (const tile of tiles) {
    index.add(tile);
  }
  const traces = dataset.rays.map((ray) => {
    const origin = vector3(ray.origin);
    const direction = vector3(ray.direction);
    Cartesian3.normalize(direction, direction);
    let best = null;
    let occluderId = null;
    for (const [tile, proxy] of index.proxies) {
      const sphereT = raySphereDistance(
        origin,
        direction,
        proxy,
        ray.maximumRadius,
      );
      if (sphereT === null) {
        continue;
      }
      const distance = refineWithObb(
        origin,
        direction,
        proxy,
        ray.maximumRadius,
      );
      if (distance !== null && (best === null || distance < best)) {
        best = distance;
        occluderId = tile.id ?? null;
      }
    }
    return { distance: best, occluderId };
  });

  index.clear();
  return traces;
}

/**
 * Dérive un jeu POC dont la distance de référence est le minimum exhaustif.
 * L'ancienne distance du visiteur est conservée comme diagnostic, jamais comme
 * référence de comparaison.
 *
 * @param {object} dataset Jeu POC initial.
 * @returns {object} Jeu révisé, sans mutation de l'entrée.
 */
export function traceRevisedDataset(dataset) {
  const legacy = traceDataset(dataset);
  const exhaustive = computeExhaustiveTrace(dataset);
  if (exhaustive.length !== legacy.records.length) {
    throw new Error(
      `${dataset.name} : le trace exhaustif ne couvre pas tous les rayons.`,
    );
  }

  const records = legacy.records.map((record, position) => {
    const reference = exhaustive[position];
    const classification = reference.distance === null ? "null" : "hit";
    const distanceChanged = !Object.is(record.distance, reference.distance);
    const occluderIdChanged = record.occluderId !== reference.occluderId;
    return {
      ...record,
      legacyDistance: record.distance,
      legacyOccluderId: record.occluderId,
      distance: reference.distance,
      classification,
      occluderId: reference.occluderId,
      classificationChanged: classification !== record.classification,
      distanceChanged,
      occluderIdChanged,
    };
  });

  const summary = {
    rayCount: records.length,
    hitCount: records.filter((record) => record.classification === "hit")
      .length,
    classificationChanges: records.filter(
      (record) => record.classificationChanged,
    ).length,
    distanceChanges: records.filter((record) => record.distanceChanged).length,
    occluderIdChanges: records.filter((record) => record.occluderIdChanged)
      .length,
    maxDivergenceMeters: records.reduce((maximum, record) => {
      if (record.legacyDistance === null || record.distance === null) {
        return maximum;
      }
      return Math.max(
        maximum,
        Math.abs(record.distance - record.legacyDistance),
      );
    }, 0),
  };

  return {
    ...legacy,
    records,
    expectedHash: hashJson(records),
    legacyHash: legacy.expectedHash,
    revision: "ADR-0015 révision 1",
    summary,
  };
}

/**
 * Construit les trois jeux POC avec la référence révisée.
 *
 * @returns {Array<object>} Jeux révisés.
 */
export function buildRevisedPocDatasets() {
  return buildDatasets().map(traceRevisedDataset);
}

/**
 * Compare un résultat au sens de l'ADR-0015 révision 1. La référence fournie
 * doit être un enregistrement révisé, dont `distance` est le minimum exhaustif.
 *
 * @param {object} reference Enregistrement révisé.
 * @param {object} actual Résultat `{classification, distance}`.
 * @param {object} [tolerance] Tolérance ADR-0015.
 * @returns {object} Détail de comparaison.
 */
export function compareToRevisedOracle(
  reference,
  actual,
  tolerance = ORACLE_TOLERANCE,
) {
  return compareToReference(reference, actual, tolerance);
}

/**
 * Évalue une série de distances candidates contre les jeux révisés.
 *
 * @param {Array<object>} datasets Jeux révisés.
 * @param {Array<Array<number|null>>} series Série par jeu, dans l'ordre des
 *   rayons.
 * @param {Array<Array<string|null>>|null} [ids] Identifiants candidats par jeu.
 * @returns {object} Métriques d'exactitude, sans timing.
 */
export function evaluateRevisedOracle(datasets, series, ids = null) {
  if (!Array.isArray(series) || series.length !== datasets.length) {
    throw new Error(
      `L'évaluation révisée attend ${datasets.length} séries de distances.`,
    );
  }

  let rayCount = 0;
  let classificationMismatches = 0;
  let distanceMismatches = 0;
  let idMismatches = 0;
  let maxAbsoluteErrorMeters = 0;
  const examples = [];

  datasets.forEach((dataset, datasetIndex) => {
    const distances = series[datasetIndex];
    if (!Array.isArray(distances) || distances.length !== dataset.rayCount) {
      throw new Error(
        `${dataset.name} : la série doit contenir ${dataset.rayCount} distances.`,
      );
    }
    const candidateIds = ids ? ids[datasetIndex] : null;
    dataset.records.forEach((record, rayIndex) => {
      rayCount++;
      const distance = distances[rayIndex];
      const comparison = compareToRevisedOracle(record, {
        classification: distance === null ? "null" : "hit",
        distance,
      });
      if (!comparison.classificationMatches) {
        classificationMismatches++;
      }
      if (!comparison.distanceMatches) {
        distanceMismatches++;
      }
      if (comparison.distanceDelta !== null) {
        maxAbsoluteErrorMeters = Math.max(
          maxAbsoluteErrorMeters,
          comparison.distanceDelta,
        );
      }
      if (
        candidateIds &&
        record.classification === "hit" &&
        distance !== null &&
        record.occluderId !== null &&
        candidateIds[rayIndex] !== record.occluderId
      ) {
        idMismatches++;
      }
      if (!comparison.pass && examples.length < 12) {
        examples.push({
          dataset: dataset.name,
          rayIndex,
          referenceDistance: record.distance,
          actualDistance: distance,
          legacyDistance: record.legacyDistance,
          delta: comparison.distanceDelta,
          tolerance: comparison.allowedDistance,
        });
      }
    });
  });

  return {
    rayCount,
    classificationMismatches,
    distanceMismatches,
    idMismatches,
    maxAbsoluteErrorMeters,
    examples,
    pass:
      classificationMismatches === 0 &&
      distanceMismatches === 0 &&
      idMismatches === 0,
  };
}

/**
 * Rapport complet de l'oracle révisé, sans passe 1 ni GPU.
 *
 * @returns {object} Rapport sérialisable.
 */
export function buildRevisedPocReport() {
  const datasets = buildRevisedPocDatasets();
  const total = (key) =>
    datasets.reduce((sum, dataset) => sum + dataset.summary[key], 0);
  const legacySeries = datasets.map((dataset) =>
    dataset.records.map((record) => record.legacyDistance),
  );
  const exhaustiveSeries = datasets.map((dataset) =>
    dataset.records.map((record) => record.distance),
  );

  return {
    recordedAt: new Date().toISOString(),
    phase: "Implémentation lot 1 — oracle révisé",
    source: "scripts/poc-oracle-revised.mjs",
    baseline: { commit: REFERENCE_COMMIT, tag: REFERENCE_TAG },
    revision: {
      adr: "ADR-0015 révision 1",
      decision: "ADR-0016 option A",
      dCpu: "minimum exhaustif sur tous les occulteurs candidats",
      tolerance: ORACLE_TOLERANCE,
    },
    methodology:
      "Les distances du visiteur CPU à arrêt anticipé restent archivées sous legacyDistance. La référence distance est le minimum exhaustif calculé sans arrêt anticipé. L'écart en ULP reste diagnostique. Aucun GPU n'est utilisé.",
    evaluation: {
      legacyReference: evaluateRevisedOracle(datasets, legacySeries),
      revisedReference: evaluateRevisedOracle(datasets, exhaustiveSeries),
    },
    datasets,
    summary: {
      datasetCount: datasets.length,
      rayCount: total("rayCount"),
      hitCount: total("hitCount"),
      nullCount: total("rayCount") - total("hitCount"),
      classificationChanges: total("classificationChanges"),
      distanceChanges: total("distanceChanges"),
      occluderIdChanges: total("occluderIdChanges"),
      maxDivergenceMeters: datasets.reduce(
        (maximum, dataset) =>
          Math.max(maximum, dataset.summary.maxDivergenceMeters),
        0,
      ),
      expectedHash: hashJson(
        datasets.map((dataset) => ({
          name: dataset.name,
          inputHash: dataset.inputHash,
          expectedHash: dataset.expectedHash,
        })),
      ),
      legacyHash: hashJson(
        datasets.map((dataset) => ({
          name: dataset.name,
          inputHash: dataset.inputHash,
          expectedHash: dataset.legacyHash,
        })),
      ),
    },
  };
}

/**
 * Construit les trois jeux POC initiaux, avec la référence historique du
 * visiteur CPU à arrêt anticipé.
 *
 * @returns {Array<object>} Jeux instrumentés.
 */
export function buildPocDatasets() {
  return buildDatasets().map(traceDataset);
}

/**
 * Applique le résultat d'une passe 1 à un jeu. Les annotations sont indexées
 * par `rayIndex` et suivent le contrat `{candidateIds, fallbackReason?}`.
 *
 * @param {object} dataset Jeu POC.
 * @param {Array<object>} annotations Résultats de broad phase par rayon.
 * @returns {object} Nouveau jeu annoté, sans mutation de l'entrée.
 */
export function applyBroadPhase(dataset, annotations) {
  if (!Array.isArray(annotations) || annotations.length !== dataset.rayCount) {
    throw new Error(
      `${dataset.name} : la passe 1 doit fournir ${dataset.rayCount} annotations.`,
    );
  }
  const records = dataset.records.map((record) => {
    const annotation = annotations[record.rayIndex];
    if (!annotation || !Array.isArray(annotation.candidateIds)) {
      throw new Error(
        `${dataset.name} / rayon ${record.rayIndex} : annotation de passe 1 invalide.`,
      );
    }
    const candidateIds = [...annotation.candidateIds].sort();
    const fallbackReason = annotation.fallbackReason ?? null;
    return {
      ...record,
      candidateCount: candidateIds.length,
      candidateIds,
      fallbackReason,
      fallbackUsed: fallbackReason !== null,
    };
  });
  return {
    ...dataset,
    records,
    broadPhaseHash: hashJson(
      records.map((record) => ({
        rayIndex: record.rayIndex,
        candidateIds: record.candidateIds,
        fallbackReason: record.fallbackReason,
      })),
    ),
  };
}

/**
 * Vérifie la propriété fondamentale de la passe 1 : aucun faux négatif, sauf
 * repli CPU explicite sur le rayon concerné.
 *
 * @param {object} dataset Jeu POC annoté.
 * @returns {object} Métriques de broad phase.
 */
export function evaluateBroadPhase(dataset) {
  let falseNegatives = 0;
  let fallbackCount = 0;
  let candidateTotal = 0;
  let maxCandidates = 0;

  for (const record of dataset.records) {
    if (record.candidateCount === null) {
      throw new Error(`${dataset.name} : passe 1 non annotée.`);
    }
    candidateTotal += record.candidateCount;
    maxCandidates = Math.max(maxCandidates, record.candidateCount);
    if (record.fallbackUsed) {
      fallbackCount++;
      continue;
    }
    if (
      record.classification === "hit" &&
      !record.candidateIds.includes(record.occluderId)
    ) {
      falseNegatives++;
    }
  }

  return {
    rayCount: dataset.rayCount,
    falseNegatives,
    fallbackCount,
    candidateTotal,
    maxCandidates,
    meanCandidates:
      dataset.rayCount > 0 ? candidateTotal / dataset.rayCount : 0,
  };
}

const ulpBuffer = new ArrayBuffer(8);
const ulpView = new DataView(ulpBuffer);

function orderedDouble(value) {
  ulpView.setFloat64(0, value, true);
  const bits = ulpView.getBigUint64(0, true);
  return (bits & (1n << 63n)) !== 0n ? ~bits : bits | (1n << 63n);
}

/**
 * Nombre d'ULP séparant deux doubles finis. Outil de diagnostic, pas critère
 * d'admission : le critère ADR-0015 reste exprimé en mètres.
 *
 * @param {number} a Première distance.
 * @param {number} b Seconde distance.
 * @returns {number|null} Écart en ULP, ou null si une valeur est non finie.
 */
export function countUlps(a, b) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) {
    return null;
  }
  const first = orderedDouble(a);
  const second = orderedDouble(b);
  return Number(first > second ? first - second : second - first);
}

/**
 * Compare un résultat candidat à l'enregistrement de référence.
 *
 * @param {object} reference Enregistrement de référence.
 * @param {object} actual Résultat `{classification, distance}` à qualifier.
 * @param {object} [tolerance] Tolérance ADR-0015.
 * @returns {object} Détail de comparaison.
 */
export function compareToReference(
  reference,
  actual,
  tolerance = ORACLE_TOLERANCE,
) {
  const classificationMatches =
    reference.classification === actual.classification;
  let distanceMatches = classificationMatches;
  let distanceDelta = null;
  let allowedDistance = null;
  let distanceUlps = null;

  if (reference.classification === "hit" && actual.classification === "hit") {
    distanceDelta = Math.abs(actual.distance - reference.distance);
    allowedDistance = Math.max(
      tolerance.absoluteMeters,
      tolerance.relative * Math.abs(reference.distance),
    );
    distanceMatches = distanceDelta <= allowedDistance;
    distanceUlps = countUlps(reference.distance, actual.distance);
  } else if (classificationMatches) {
    distanceMatches = true;
  }

  return {
    classificationMatches,
    distanceMatches,
    pass: classificationMatches && distanceMatches,
    distanceDelta,
    allowedDistance,
    distanceUlps,
  };
}

/**
 * Rapport complet de l'oracle POC, sans passe 1 ni GPU.
 *
 * @returns {object} Rapport sérialisable.
 */
export function buildPocReport() {
  const datasets = buildPocDatasets();
  const totalRays = datasets.reduce((sum, entry) => sum + entry.rayCount, 0);
  const totalHits = datasets.reduce(
    (sum, entry) =>
      sum +
      entry.records.filter((record) => record.classification === "hit").length,
    0,
  );
  return {
    recordedAt: new Date().toISOString(),
    phase: "POC phase 1 — contrat d'oracle",
    source: "scripts/poc-oracle.mjs",
    baseline: { commit: REFERENCE_COMMIT, tag: REFERENCE_TAG },
    tolerance: ORACLE_TOLERANCE,
    methodology:
      "Rejeu des jeux ADR-0015 avec le sampler CPU de production. Un sampler instrumenté reproduit le même calcul et ajoute l'identifiant de l'occulteur. Les champs de passe 1 sont réservés, non mesurés. Aucune quantification de distance n'est appliquée ; l'écart en ULP est uniquement diagnostique.",
    datasets,
    summary: {
      datasetCount: datasets.length,
      rayCount: totalRays,
      hitCount: totalHits,
      nullCount: totalRays - totalHits,
      hitRate: totalRays > 0 ? totalHits / totalRays : 0,
      expectedHash: hashJson(
        datasets.map((dataset) => ({
          name: dataset.name,
          inputHash: dataset.inputHash,
          expectedHash: dataset.expectedHash,
        })),
      ),
    },
  };
}

const invokedPath = process.argv[1]
  ? new URL(`file://${process.argv[1]}`).href
  : "";
if (import.meta.url === invokedPath) {
  const reportPath =
    process.env.OPEN_SENSOR_POC_ORACLE_REPORT ||
    "docs/performance/runs/poc-oracle.json";
  const report = buildPocReport();
  let output = JSON.stringify(report, null, 2) + "\n";
  try {
    const { format } = await import("prettier");
    output = await format(output, { parser: "json" });
  } catch {
    // Prettier est une dépendance de développement : le rapport reste lisible
    // en JSON brut si l'outil de formatage n'est pas disponible.
  }
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, output);

  for (const dataset of report.datasets) {
    const hits = dataset.records.filter(
      (record) => record.classification === "hit",
    ).length;
    console.log(
      dataset.name.padEnd(22) +
        " rayons " +
        String(dataset.rayCount).padStart(4) +
        " | hits " +
        String(hits).padStart(4) +
        " | réf. " +
        dataset.inputHash.slice(0, 12) +
        " | oracle " +
        dataset.expectedHash.slice(0, 12),
    );
  }
  console.log(
    "\nTotal : " +
      report.summary.hitCount +
      " hits / " +
      report.summary.rayCount +
      " rayons. Rapport : " +
      reportPath,
  );
}
