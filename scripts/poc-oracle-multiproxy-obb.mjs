import process from "node:process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import * as Cesium from "cesium";
import { configureCesium } from "../src/cesium.js";
import {
  computeExhaustiveTrace,
  createInstrumentedTiles3DSampler,
  evaluateRevisedOracle,
} from "./poc-oracle.mjs";
import { buildDataset, ORACLE_TOLERANCE } from "./tiles3d-cpu-oracle.mjs";

// Extension measure-only de l'oracle ADR-0015 révision 1 : le jeu historique ne
// contient que des OBB axis-alignés (Matrix3.fromScale). Ce script ajoute des
// OBB réellement orientés et des proxies recouvrants, sans GPU, sans toucher à
// src/ et sans modifier les jeux ni les seuils archivés.

configureCesium(Cesium);

const { Cartesian3, Matrix3, Matrix4, Transforms } = Cesium;
// Injection explicite avant l'évaluation des modules : getCesium() capture la
// référence au chargement, un import statique figerait un objet vide.
const { buildTiles3DGpuPayload } =
  await import("../src/core/Tiles3DGpuOcclusion.js");
const { createTiles3DProxyIndex } =
  await import("../src/core/Tiles3DOcclusion.js");

const REPORT_PATH =
  process.env.OPEN_SENSOR_POC_ORACLE_OBB_REPORT ||
  "docs/performance/runs/poc-oracle-multiproxy-obb.json";
const GOLDEN_ANGLE = Math.PI * (3.0 - Math.sqrt(5.0));

function mulberry32(seed) {
  let state = seed >>> 0;
  return function () {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function vec3(value) {
  return [value.x, value.y, value.z];
}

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

function rotatedHalfAxes(half, azimuth, tilt) {
  const scale = Matrix3.fromScale(half, new Matrix3());
  const yaw = Matrix3.fromRotationZ(azimuth, new Matrix3());
  const pitch = Matrix3.fromRotationX(tilt, new Matrix3());
  const roll = Matrix3.fromRotationY(azimuth * 0.37, new Matrix3());
  return Matrix3.multiply(
    Matrix3.multiply(yaw, pitch, new Matrix3()),
    Matrix3.multiply(roll, scale, new Matrix3()),
    new Matrix3(),
  );
}

function sensorOrigin() {
  return Cartesian3.fromDegrees(-75.0, 40.0, 12000.0);
}

function makeRotatedTiles(count, seed, options) {
  const random = mulberry32(seed);
  const origin = sensorOrigin();
  const enu = Transforms.eastNorthUpToFixedFrame(origin);
  const tiles = [];
  for (let i = 0; i < count; i++) {
    const angle = i * GOLDEN_ANGLE + 0.13 * seed;
    const distance =
      options.startRadius + options.radiusStep * Math.sqrt((i + 0.5) / count);
    const local = new Cartesian3(
      distance * Math.cos(angle),
      distance * Math.sin(angle),
      options.height - (i % 5) * options.heightStep,
    );
    const center = Matrix4.multiplyByPoint(enu, local, new Cartesian3());
    const half = new Cartesian3(
      options.half.x * (0.8 + 0.4 * random()),
      options.half.y * (0.8 + 0.4 * random()),
      options.half.z * (0.8 + 0.4 * random()),
    );
    const halfAxes = rotatedHalfAxes(half, angle, (random() - 0.5) * 0.9);
    const radius = Math.hypot(half.x, half.y, half.z);
    tiles.push({
      id: `${options.prefix}-${i}`,
      boundingSphere: { center, radius },
      orientedBoundingBox: { center, halfAxes },
    });
  }
  return { origin, tiles };
}

// Quatre groupes de quatre tuiles : les sphères se recouvrent le long d'une
// même direction, mais les OBB orientés ne coïncident pas. Le visiteur CPU à
// arrêt anticipé et le minimum exhaustif peuvent donc désigner des occulteurs
// différents sur un même rayon.
function makeOverlappingTiles(seed) {
  const random = mulberry32(seed);
  const origin = sensorOrigin();
  const enu = Transforms.eastNorthUpToFixedFrame(origin);
  const tiles = [];
  for (let group = 0; group < 4; group++) {
    for (let layer = 0; layer < 4; layer++) {
      const local = new Cartesian3(
        600.0 + group * 1200.0,
        (group - 1.5) * 500.0,
        -2500.0 - layer * 260.0,
      );
      const center = Matrix4.multiplyByPoint(enu, local, new Cartesian3());
      const half = new Cartesian3(
        600.0 + 120.0 * random(),
        380.0 + 90.0 * random(),
        240.0 + 60.0 * random(),
      );
      const halfAxes = rotatedHalfAxes(
        half,
        group * 0.42 + layer * 0.17,
        (random() - 0.5) * 1.1,
      );
      tiles.push({
        id: `recouvrant-${group}-${layer}`,
        boundingSphere: {
          center,
          radius: Math.hypot(half.x, half.y, half.z),
        },
        orientedBoundingBox: { center, halfAxes },
      });
    }
  }
  return { origin, tiles };
}

function isAxisAligned(columns) {
  for (let column = 0; column < 3; column++) {
    for (let row = 0; row < 3; row++) {
      if (column !== row && Math.abs(columns[column][row]) > 1e-6) {
        return false;
      }
    }
  }
  return true;
}

function buildOrderedIndex(tiles) {
  const index = createTiles3DProxyIndex();
  for (const tile of tiles) {
    index.add(tile);
  }
  const idByProxy = new Map();
  index.proxies.forEach((proxy, tile) => idByProxy.set(proxy, tile.id));
  return { index, idByProxy };
}

function traceIndex(index, idByProxy, rays) {
  const sampler = createInstrumentedTiles3DSampler(index, idByProxy);
  const traces = rays.map((ray) =>
    sampler(vector3(ray.origin), vector3(ray.direction), ray.maximumRadius),
  );
  index.clear();
  return traces;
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

// Vérifie que la matrice inverse d'un OBB orienté est bien transmise au futur
// noyau GPU, en précision Float32, sans exécuter le pipeline.
function verifyPayload(dataset) {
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
  const examples = [];
  let mismatches = 0;

  proxies.forEach((proxy, proxyIndex) => {
    const inverse = Matrix3.inverse(proxy.obb.halfAxes, new Matrix3());
    const flag = payload.proxies[proxyIndex * 40 + 7];
    if (flag !== 1.0) {
      mismatches++;
      if (examples.length < 8) {
        examples.push({
          proxyId: proxy.id,
          reason: "drapeau OBB absent du payload",
          expected: 1.0,
          actual: flag,
        });
      }
    }
    for (let column = 0; column < 3; column++) {
      for (let row = 0; row < 3; row++) {
        const expected = inverse[column * 3 + row];
        const actual = payload.proxies[proxyIndex * 40 + 8 + column * 4 + row];
        const allowed = 1e-5 * Math.max(1.0, Math.abs(expected));
        if (!Number.isFinite(actual) || Math.abs(actual - expected) > allowed) {
          mismatches++;
          if (examples.length < 8) {
            examples.push({
              proxyId: proxy.id,
              reason: "colonne inverse",
              column,
              row,
              expected,
              actual,
            });
          }
        }
      }
    }
  });

  return {
    proxyCount: proxies.length,
    inverseCellsChecked: proxies.length * 9,
    flagCellsChecked: proxies.length,
    mismatches,
    examples,
    proxyIdsMatch:
      payload.proxyIds.join("|") === proxies.map((proxy) => proxy.id).join("|"),
    rayCount: payload.rayCount,
  };
}

function buildEntry(name, description, source, seed) {
  const base = buildDataset({
    name,
    description,
    origin: source.origin,
    tiles: source.tiles,
    seed,
  });
  const exhaustive = computeExhaustiveTrace(base);

  // Le visiteur CPU dépend de l'ordre d'insertion des proxies dans le BVH.
  // L'instrumentation est d'abord vérifiée dans l'ordre d'origine, puis
  // rejouée dans l'ordre sérialisé (trié par identifiant) pour mesurer
  // explicitement cette sensibilité au lieu de la masquer.
  const original = buildOrderedIndex(source.tiles);
  const legacyTraces = traceIndex(
    original.index,
    original.idByProxy,
    base.rays,
  );
  const sorted = buildOrderedIndex(tilesFromSerializedProxies(base.proxies));
  const reorderedTraces = traceIndex(sorted.index, sorted.idByProxy, base.rays);

  let legacyMatches = 0;
  let orderSensitive = 0;
  const orderExamples = [];
  base.rays.forEach((ray, rayIndex) => {
    if (
      Object.is(
        legacyTraces[rayIndex].distance,
        base.expectedDistances[rayIndex],
      )
    ) {
      legacyMatches++;
    }
    if (
      !Object.is(
        legacyTraces[rayIndex].distance,
        reorderedTraces[rayIndex].distance,
      )
    ) {
      orderSensitive++;
      if (orderExamples.length < 8) {
        orderExamples.push({
          rayIndex,
          originalDistance: legacyTraces[rayIndex].distance,
          reorderedDistance: reorderedTraces[rayIndex].distance,
        });
      }
    }
  });

  const records = base.rays.map((ray, rayIndex) => {
    const legacy = legacyTraces[rayIndex];
    const reference = exhaustive[rayIndex];
    const classification = reference.distance === null ? "null" : "hit";
    const legacyClassification = legacy.distance === null ? "null" : "hit";
    return {
      rayIndex: ray.index,
      classification,
      distance: reference.distance,
      occluderId: reference.occluderId,
      legacyDistance: legacy.distance,
      legacyOccluderId: legacy.occluderId,
      classificationChanged: classification !== legacyClassification,
      distanceChanged: !Object.is(legacy.distance, reference.distance),
      occluderIdChanged: legacy.occluderId !== reference.occluderId,
      candidateCount: null,
      candidateIds: [],
      fallbackReason: null,
      fallbackUsed: false,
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
  const dataset = {
    ...base,
    records,
    summary,
    revision: "ADR-0015 révision 1",
  };
  const exhaustiveMatches = records.filter((record, rayIndex) =>
    Object.is(record.distance, exhaustive[rayIndex].distance),
  ).length;
  const occluderIdMatches = records.filter(
    (record, rayIndex) => record.occluderId === exhaustive[rayIndex].occluderId,
  ).length;
  const divergences = [];

  records.forEach((record, rayIndex) => {
    if (record.distanceChanged && divergences.length < 12) {
      divergences.push({
        rayIndex,
        legacyDistance: record.legacyDistance,
        legacyOccluderId: record.legacyOccluderId,
        exhaustiveDistance: record.distance,
        exhaustiveOccluderId: record.occluderId,
        deltaMeters:
          record.legacyDistance === null || record.distance === null
            ? null
            : Math.abs(record.distance - record.legacyDistance),
      });
    }
  });

  const revisedSeries = records.map((record) => record.distance);
  const revisedIds = exhaustive.map((trace) => trace.occluderId);
  const evaluation = evaluateRevisedOracle(
    [dataset],
    [revisedSeries],
    [revisedIds],
  );

  return {
    name,
    description,
    seed,
    proxyCount: dataset.proxyCount,
    rotatedObbCount: dataset.proxies.filter(
      (proxy) => !isAxisAligned(proxy.obb.columns),
    ).length,
    rayCount: dataset.rayCount,
    summary,
    legacyMatches,
    orderSensitive,
    orderExamples,
    exhaustiveMatches,
    occluderIdMatches,
    revisedEvaluation: evaluation,
    divergenceExamples: divergences,
    payload: verifyPayload(dataset),
  };
}

export function buildExtendedDefinitions() {
  return [
    {
      name: "obb-rotatifs-48",
      description:
        "48 OBB non axis-alignés, matrices de rotation combinées Y/X/Z et sphères englobantes conservées.",
      source: makeRotatedTiles(48, 71, {
        prefix: "obb-rot",
        startRadius: 1200.0,
        radiusStep: 5200.0,
        height: -2200.0,
        heightStep: 320.0,
        half: { x: 380.0, y: 620.0, z: 260.0 },
      }),
      seed: 71,
    },
    {
      name: "obb-rotatifs-recouvrants-16",
      description:
        "16 proxies en quatre groupes recouvrants avec OBB orientés distincts, pour départager arrêt anticipé CPU et minimum exhaustif.",
      source: makeOverlappingTiles(97),
      seed: 97,
    },
  ];
}

function buildReport() {
  const definitions = buildExtendedDefinitions();
  const datasets = definitions.map((definition) =>
    buildEntry(
      definition.name,
      definition.description,
      definition.source,
      definition.seed,
    ),
  );
  const total = (key) =>
    datasets.reduce((sum, entry) => sum + entry.summary[key], 0);
  const rayCount = datasets.reduce((sum, entry) => sum + entry.rayCount, 0);
  const exhaustiveMatches = datasets.reduce(
    (sum, entry) => sum + entry.exhaustiveMatches,
    0,
  );
  const occluderIdMatches = datasets.reduce(
    (sum, entry) => sum + entry.occluderIdMatches,
    0,
  );
  const payloadMismatches = datasets.reduce(
    (sum, entry) => sum + entry.payload.mismatches,
    0,
  );
  const legacyMatches = datasets.reduce(
    (sum, entry) => sum + entry.legacyMatches,
    0,
  );
  const orderSensitive = datasets.reduce(
    (sum, entry) => sum + entry.orderSensitive,
    0,
  );
  const evaluationPass = datasets.every(
    (entry) => entry.revisedEvaluation.pass,
  );

  return {
    recordedAt: new Date().toISOString(),
    phase: "Oracle multi-proxies et OBB orientés — extension measure-only",
    source: "scripts/poc-oracle-multiproxy-obb.mjs",
    revision: "ADR-0015 révision 1",
    tolerance: ORACLE_TOLERANCE,
    methodology:
      "Les OBB sont construits avec des matrices non diagonales. La référence reste le minimum exhaustif computeExhaustiveTrace. L'instrumentation CPU est d'abord vérifiée dans l'ordre d'insertion d'origine, puis rejouée dans l'ordre sérialisé pour mesurer la sensibilité du visiteur à l'ordre du BVH. Les identifiants d'occulteur et l'encodage Float32 du payload GPU sont vérifiés sans exécuter le pipeline. Aucun seuil, aucune résolution, aucune API publique et aucun fichier de production ne sont modifiés.",
    datasets,
    summary: {
      datasetCount: datasets.length,
      rayCount,
      hitCount: total("hitCount"),
      distanceChanges: total("distanceChanges"),
      classificationChanges: total("classificationChanges"),
      occluderIdChanges: total("occluderIdChanges"),
      maxDivergenceMeters: datasets.reduce(
        (maximum, entry) =>
          Math.max(maximum, entry.summary.maxDivergenceMeters),
        0,
      ),
      legacyMatches,
      orderSensitive,
      exhaustiveMatches,
      occluderIdMatches,
      payloadMismatches,
      pass:
        legacyMatches === rayCount &&
        exhaustiveMatches === rayCount &&
        occluderIdMatches === rayCount &&
        payloadMismatches === 0 &&
        evaluationPass,
    },
    scope: {
      gpu: false,
      productionFilesModified: 0,
      thresholdsModified: false,
      campaignLaunched: false,
    },
  };
}

export async function writeExtendedOracleReport() {
  const report = buildReport();
  let output = JSON.stringify(report, null, 2) + "\n";
  try {
    const { format } = await import("prettier");
    output = await format(output, { parser: "json" });
  } catch {
    // Prettier est une dépendance de développement : le JSON reste lisible tel quel.
  }

  mkdirSync(dirname(REPORT_PATH), { recursive: true });
  writeFileSync(REPORT_PATH, output);

  const { summary } = report;
  console.log(
    `Oracle multi-proxies/OBB : ${summary.datasetCount} jeux, ${summary.rayCount} rayons, ` +
      `OBB orientés ${report.datasets.reduce((sum, entry) => sum + entry.rotatedObbCount, 0)}, ` +
      `divergences CPU historiques ${summary.distanceChanges}, ` +
      `identifiants divergents ${summary.occluderIdChanges}, ` +
      `sensibles à l'ordre ${summary.orderSensitive}, ` +
      `écart max ${summary.maxDivergenceMeters} m, ` +
      `pass ${summary.pass}`,
  );
  console.log(`Rapport : ${REPORT_PATH}`);
  return report;
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  await writeExtendedOracleReport();
}
