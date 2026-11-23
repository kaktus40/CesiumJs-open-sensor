import process from "node:process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as Cesium from "cesium";
import { configureCesium } from "../src/cesium.js";

// Oracle CPU measure-only du sampler 3D Tiles (ADR-0015). Aucun GPU, aucun
// prototype dans src/ : le script fige des jeux de rayons déterministes et
// archive les distances calculées par la production. Le futur chemin GPU
// consommera ces mêmes jeux pour comparer classification et distance.

configureCesium(Cesium);

const { Cartesian3, Matrix3, Matrix4, Transforms } = Cesium;
const { createTiles3DFirstHitSampler, createTiles3DProxyIndex } =
  await import("../src/core/Tiles3DOcclusion.js");

const TWO_PI = 2.0 * Math.PI;
const GOLDEN_ANGLE = Math.PI * (3.0 - Math.sqrt(5.0));
const MAXIMUM_RADIUS = 900000.0;
const RAY_COUNT = 2048;
const FIXTURE_PATH = new URL(
  "../terrain/3dtiles/tileset.json",
  import.meta.url,
);

export const ORACLE_TOLERANCE = Object.freeze({
  classification: "aucun désaccord hit / pas de hit toléré",
  absoluteMeters: 1e-3,
  relative: 1e-5,
  formula: "max(1e-3 m, 1e-5 x distance CPU)",
});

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

function matrixColumns(matrix) {
  const columns = [];
  for (let i = 0; i < 3; i++) {
    columns.push(vec3(Matrix3.getColumn(matrix, i, new Cartesian3())));
  }
  return columns;
}

function serializeTile(tile) {
  const sphere = tile.boundingSphere;
  const obb = tile.orientedBoundingBox;
  return {
    id: tile.id,
    sphere: {
      center: vec3(sphere.center),
      radius: sphere.radius,
    },
    obb: {
      center: vec3(obb.center),
      columns: matrixColumns(obb.halfAxes),
    },
  };
}

function serializeIndex(index) {
  return Array.from(index.proxies.keys())
    .map((tile) => serializeTile(tile))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function makeSyntheticTiles(count, startRadius, radiusStep) {
  const origin = Cartesian3.fromDegrees(-75.0, 40.0, 12000.0);
  const enu = Transforms.eastNorthUpToFixedFrame(origin);
  const tiles = [];
  for (let i = 0; i < count; i++) {
    const angle = i * GOLDEN_ANGLE;
    const horizontal = startRadius + radiusStep * Math.sqrt((i + 0.5) / count);
    const local = new Cartesian3(
      horizontal * Math.cos(angle),
      horizontal * Math.sin(angle),
      -2500.0 - (i % 6) * 1000.0,
    );
    const center = Matrix4.multiplyByPoint(enu, local, new Cartesian3());
    const radius = 500.0 + (i % 4) * 150.0;
    tiles.push({
      id: `synthetique-${i}`,
      boundingSphere: { center, radius },
      orientedBoundingBox: {
        center,
        halfAxes: Matrix3.fromScale(
          new Cartesian3(radius, radius, radius),
          new Matrix3(),
        ),
      },
    });
  }
  return { origin, tiles };
}

// Proxies dérivés de la boîte racine de la fixture 3D Tiles fictive. Le b3dm
// n'est pas chargé : la subdivision donne un jeu reproductible de tuiles
// proxies pour l'oracle, sans dépendre d'un viewer Cesium.
function makeFixtureDerivedTiles() {
  const tileset = JSON.parse(readFileSync(FIXTURE_PATH, "utf8"));
  const transform = tileset.root.transform;
  const box = tileset.root.boundingVolume.box;
  const translation = new Cartesian3(
    transform[12],
    transform[13],
    transform[14],
  );
  const center = new Cartesian3(box[0], box[1], box[2]);
  const halfAxes = [
    new Cartesian3(box[3], box[4], box[5]),
    new Cartesian3(box[6], box[7], box[8]),
    new Cartesian3(box[9], box[10], box[11]),
  ];
  const divisions = [6, 3, 4];
  const tiles = [];

  for (let i = 0; i < divisions[0]; i++) {
    for (let j = 0; j < divisions[1]; j++) {
      for (let k = 0; k < divisions[2]; k++) {
        const offsets = [
          ((i + 0.5) / divisions[0]) * 2.0 - 1.0,
          ((j + 0.5) / divisions[1]) * 2.0 - 1.0,
          ((k + 0.5) / divisions[2]) * 2.0 - 1.0,
        ];
        const localCenter = new Cartesian3(center.x, center.y, center.z);
        const half = new Cartesian3();
        for (let axis = 0; axis < 3; axis++) {
          const column = halfAxes[axis];
          const scale = offsets[axis];
          localCenter.x += column.x * scale;
          localCenter.y += column.y * scale;
          localCenter.z += column.z * scale;
          const component = axis === 0 ? "x" : axis === 1 ? "y" : "z";
          const magnitude = Math.abs(column[component]) / divisions[axis];
          half[component] = magnitude > 0.0 ? magnitude : 1.0;
        }
        const worldCenter = Cartesian3.add(
          translation,
          localCenter,
          new Cartesian3(),
        );
        const radius = Math.hypot(half.x, half.y, half.z);
        tiles.push({
          id: `fixture-${i}-${j}-${k}`,
          boundingSphere: { center: worldCenter, radius },
          orientedBoundingBox: {
            center: worldCenter,
            halfAxes: Matrix3.fromScale(half, new Matrix3()),
          },
        });
      }
    }
  }

  const apex = new Cartesian3(
    translation.x + box[0],
    translation.y + box[1],
    translation.z + box[2] + 12000.0,
  );
  return { origin: apex, tiles };
}

function makeRays(origin, seed) {
  const random = mulberry32(seed);
  const enu = Transforms.eastNorthUpToFixedFrame(origin);
  const rays = [];
  for (let i = 0; i < RAY_COUNT; i++) {
    const azimuth = (i * GOLDEN_ANGLE + 0.07 * seed) % TWO_PI;
    const elevation = -0.05 - 0.75 * random();
    const horizontal = Math.cos(elevation);
    const local = new Cartesian3(
      horizontal * Math.cos(azimuth),
      horizontal * Math.sin(azimuth),
      Math.sin(elevation),
    );
    const jitter = new Cartesian3(
      (random() - 0.5) * 40.0,
      (random() - 0.5) * 40.0,
      0.0,
    );
    const rayOrigin = Matrix4.multiplyByPoint(enu, jitter, new Cartesian3());
    const direction = Matrix4.multiplyByPointAsVector(
      enu,
      local,
      new Cartesian3(),
    );
    Cartesian3.normalize(direction, direction);
    rays.push({
      index: i,
      origin: vec3(rayOrigin),
      direction: vec3(direction),
      maximumRadius: MAXIMUM_RADIUS,
    });
  }
  return rays;
}

function summarizeDistances(distances) {
  const valid = distances.filter((value) => Number.isFinite(value));
  if (valid.length === 0) {
    return { hits: 0, nulls: distances.length, min: 0, max: 0, mean: 0 };
  }
  const sorted = [...valid].sort((a, b) => a - b);
  return {
    hits: valid.length,
    nulls: distances.length - valid.length,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    mean: valid.reduce((sum, value) => sum + value, 0) / valid.length,
  };
}

/**
 * Construit un jeu d'oracle : proxies sérialisés, rayons déterministes et
 * distances calculées par le sampler CPU de production.
 */
export function buildDataset(definition) {
  const index = createTiles3DProxyIndex();
  for (const tile of definition.tiles) {
    index.add(tile);
  }
  const sampler = createTiles3DFirstHitSampler(index);
  const proxies = serializeIndex(index);
  const rays = makeRays(definition.origin, definition.seed);
  const expected = rays.map((ray) => {
    const distance = sampler(
      new Cartesian3(ray.origin[0], ray.origin[1], ray.origin[2]),
      new Cartesian3(ray.direction[0], ray.direction[1], ray.direction[2]),
      ray.maximumRadius,
    );
    return distance === null ? null : distance;
  });
  const inputHash = createHash("sha256")
    .update(
      JSON.stringify({
        name: definition.name,
        proxies,
        rays,
      }),
    )
    .digest("hex");

  index.clear();
  return {
    name: definition.name,
    description: definition.description,
    seed: definition.seed,
    insertionOrder: definition.tiles.map((tile) => tile.id),
    rayCount: rays.length,
    proxyCount: proxies.length,
    maximumRadius: MAXIMUM_RADIUS,
    inputHash,
    proxies,
    rays,
    expectedDistances: expected,
    summary: summarizeDistances(expected),
  };
}

export function buildDatasets() {
  const standard = makeSyntheticTiles(200, 1500.0, 8000.0);
  const dense = makeSyntheticTiles(400, 1200.0, 5200.0);
  const fixture = makeFixtureDerivedTiles();
  return [
    buildDataset({
      name: "synthetique-200",
      description: "200 proxies en disque aureum, origine nadirale à 12 km.",
      origin: standard.origin,
      tiles: standard.tiles,
      seed: 11,
    }),
    buildDataset({
      name: "synthetique-400-dense",
      description: "400 proxies plus denses, même origine nadirale.",
      origin: dense.origin,
      tiles: dense.tiles,
      seed: 29,
    }),
    buildDataset({
      name: "fixture-derivee-72",
      description:
        "72 proxies issus de la subdivision de la boîte racine de terrain/3dtiles/tileset.json.",
      origin: fixture.origin,
      tiles: fixture.tiles,
      seed: 47,
    }),
  ];
}

export function buildReport() {
  const datasets = buildDatasets();
  const totalRays = datasets.reduce((sum, entry) => sum + entry.rayCount, 0);
  const totalHits = datasets.reduce(
    (sum, entry) => sum + entry.summary.hits,
    0,
  );
  return {
    recordedAt: new Date().toISOString(),
    source: "scripts/tiles3d-cpu-oracle.mjs",
    invariant: "ADR-0015 : le CPU reste la référence fonctionnelle unique.",
    environment: {
      node: process.version,
      renderer: "Node.js sans WebGL",
      browser: "aucun (oracle CPU measure-only)",
      resolution: "non applicable",
    },
    tolerance: ORACLE_TOLERANCE,
    methodology:
      "Jeux déterministes (mulberry32), mêmes rayons pour CPU et futur GPU, distances produites par createTiles3DFirstHitSampler(). Le hash SHA256 couvre proxies et rayons, pas les résultats.",
    datasets,
    summary: {
      datasetCount: datasets.length,
      rayCount: totalRays,
      hitCount: totalHits,
      nullCount: totalRays - totalHits,
      hitRate: totalRays > 0 ? totalHits / totalRays : 0,
    },
  };
}

const invokedPath = process.argv[1]
  ? new URL(`file://${process.argv[1]}`).href
  : "";
if (import.meta.url === invokedPath) {
  const reportPath =
    process.env.OPEN_SENSOR_TILES3D_ORACLE_REPORT ||
    "docs/performance/runs/tiles3d-cpu-oracle.json";
  const report = buildReport();
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { dirname } = await import("node:path");
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");

  for (const dataset of report.datasets) {
    console.log(
      dataset.name.padEnd(22) +
        " proxies " +
        String(dataset.proxyCount).padStart(3) +
        " | rayons " +
        String(dataset.rayCount).padStart(4) +
        " | hits " +
        String(dataset.summary.hits).padStart(4) +
        " | hash " +
        dataset.inputHash.slice(0, 12),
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
