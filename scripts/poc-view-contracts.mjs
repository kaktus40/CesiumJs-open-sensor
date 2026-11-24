import process from "node:process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import {
  browserArguments,
  browserExecutable,
  browserMode,
  launchPocBrowser,
} from "./poc-browser.mjs";
import * as Cesium from "cesium";
import { configureCesium } from "../src/cesium.js";
import {
  REDUCED_FLOATS,
  buildKernelDatasetPayload,
  computeExhaustiveMin,
  runKernelBrowser,
} from "./poc-kernels.mjs";

// Phase 4 du POC : publication de V et épreuve des deux contrats ViewOf.
// Stratégie A : readback complet, construction CPU de V, snapshot versionné.
// Stratégie B : données maintenues côté GPU, readback limité aux requêtes
// viewOf(), promesse explicite fournie par la bibliothèque.
// Aucun résultat partiel n'est jamais publié : une mise à jour reste invisible
// jusqu'à son snapshot complet.

configureCesium(Cesium);
const { Cartesian3, Matrix4, Transforms } = Cesium;

const ORACLE_PATH =
  process.env.OPEN_SENSOR_POC_ORACLE || "docs/performance/runs/poc-oracle.json";
const REPORT_PATH =
  process.env.OPEN_SENSOR_POC_VIEW_REPORT ||
  "docs/performance/runs/poc-view-contracts.json";
const EXECUTABLE = browserExecutable();
const RUNS = Math.max(
  1,
  Number.parseInt(process.env.OPEN_SENSOR_POC_VIEW_RUNS || "2", 10),
);
const WARMUP = Math.max(
  1,
  Number.parseInt(process.env.OPEN_SENSOR_POC_VIEW_WARMUP || "1", 10),
);

const CLOCK_COUNT = 24;
const ELEVATION_COUNT = 8;
const Z_MIN = 500.0;
const QUERY_STRIDE = 16;

const QUERY_VERTEX_SHADER = `#version 300 es
precision highp float;
precision highp int;

uniform sampler2D uReduced;
uniform sampler2D uQueries;

out float v_t;
out float v_type;
out float v_id;

void main() {
  int query = gl_VertexID;
  int ray = int(texelFetch(uQueries, ivec2(0, query), 0).x + 0.5);
  vec4 value = texelFetch(uReduced, ivec2(0, ray), 0);
  v_t = value.x;
  v_type = value.y;
  v_id = value.z;
}
`;

const QUERY_FRAGMENT_SHADER = `#version 300 es
precision highp float;
out vec4 fragColor;
void main() {
  fragColor = vec4(0.0);
}
`;

function vec3(cartesian) {
  return [cartesian.x, cartesian.y, cartesian.z];
}

/**
 * Dérive un jeu de rayons sur une grille hémisphérique locale à partir d'un jeu
 * de l'oracle. Les proxies et les boîtes restent inchangés : seule la direction
 * des rayons est remplacée par la grille de V.
 *
 * @param {object} dataset Jeu POC.
 * @returns {{dataset: object, grid: object, enu: object, inverseEnu: object}}
 *   Jeu dérivé et repère local.
 */
export function deriveGridDataset(dataset) {
  const origin = Cartesian3.fromArray(dataset.rays[0].origin);
  const upward = Transforms.eastNorthUpToFixedFrame(origin);
  // Les proxies de l'oracle sont sous l'origine. Le repère local de V utilise
  // donc une colonne Z descendante : les élévations positives de la grille
  // pointent vers les tuiles, comme dans le cas nadiral de production.
  const enu = Matrix4.clone(upward, new Matrix4());
  enu[8] = -enu[8];
  enu[9] = -enu[9];
  enu[10] = -enu[10];
  const inverseEnu = Matrix4.inverseTransformation(enu, new Matrix4());
  const clocks = [];
  const elevations = [];
  const directionsLocal = [];
  const rays = [];

  for (let row = 0; row < ELEVATION_COUNT; row++) {
    const elevation =
      (8 + (74 * row) / (ELEVATION_COUNT - 1)) * (Math.PI / 180);
    elevations.push(elevation);
    const horizontal = Math.cos(elevation);
    for (let column = 0; column < CLOCK_COUNT; column++) {
      const clock = (2 * Math.PI * column) / CLOCK_COUNT;
      if (row === 0) {
        clocks.push(clock);
      }
      const direction = new Cartesian3(
        horizontal * Math.cos(clock),
        horizontal * Math.sin(clock),
        Math.sin(elevation),
      );
      directionsLocal.push(vec3(direction));
      const world = Matrix4.multiplyByPointAsVector(
        enu,
        direction,
        new Cartesian3(),
      );
      Cartesian3.normalize(world, world);
      rays.push({
        index: rays.length,
        origin: [...dataset.rays[0].origin],
        direction: vec3(world),
        maximumRadius: dataset.maximumRadius,
      });
    }
  }

  const mask = new Uint8Array((ELEVATION_COUNT - 1) * (CLOCK_COUNT - 1));
  mask.fill(1);
  return {
    dataset: {
      name: dataset.name,
      proxyCount: dataset.proxyCount,
      rayCount: rays.length,
      maximumRadius: dataset.maximumRadius,
      inputHash: dataset.inputHash,
      proxies: dataset.proxies,
      rays,
      expectedDistances: rays.map(() => null),
    },
    grid: {
      clockCount: CLOCK_COUNT,
      elevationCount: ELEVATION_COUNT,
      clocks,
      elevations,
      directionsLocal,
      mask,
      zMin: Z_MIN,
      zMax: dataset.maximumRadius,
    },
    enu,
    inverseEnu,
  };
}

/**
 * Construit V à partir des distances GPU, en reproduisant la topologie de
 * DetailedSensor._finalizeMesh. Chaque direction de la grille fournit un sommet
 * externe et un sommet interne.
 */
export function buildMeshFromDistances(grid, distances, enu) {
  const positions = [];
  const indices = [];
  const outerIndex = new Int32Array(grid.clockCount * grid.elevationCount);
  const innerIndex = new Int32Array(grid.clockCount * grid.elevationCount);
  const outerDistances = new Float64Array(distances.length);

  function pushPosition(direction, distance) {
    const local = Cartesian3.multiplyByScalar(
      new Cartesian3(direction[0], direction[1], direction[2]),
      distance,
      new Cartesian3(),
    );
    const world = Matrix4.multiplyByPoint(enu, local, new Cartesian3());
    positions.push(world.x, world.y, world.z);
    return positions.length / 3 - 1;
  }

  for (let row = 0; row < grid.elevationCount; row++) {
    const sinElevation = Math.sin(grid.elevations[row]);
    const tMin = grid.zMin / sinElevation;
    for (let column = 0; column < grid.clockCount; column++) {
      const index = row * grid.clockCount + column;
      const tMax = grid.zMax / sinElevation;
      const gpu = distances[index];
      const tOuter = Math.min(tMax, gpu === null ? tMax : gpu);
      outerDistances[index] = tOuter;
      const direction = grid.directionsLocal[index];
      outerIndex[index] = pushPosition(direction, tOuter);
      innerIndex[index] = pushPosition(direction, tMin);
    }
  }

  function quad(a, b, c, d) {
    indices.push(a, b, c, a, c, d);
  }

  for (let row = 0; row + 1 < grid.elevationCount; row++) {
    for (let column = 0; column + 1 < grid.clockCount; column++) {
      const cell = row * (grid.clockCount - 1) + column;
      if (grid.mask[cell] !== 1) {
        continue;
      }
      const a = row * grid.clockCount + column;
      const b = a + 1;
      const c = (row + 1) * grid.clockCount + column + 1;
      const d = (row + 1) * grid.clockCount + column;
      quad(outerIndex[a], outerIndex[b], outerIndex[c], outerIndex[d]);
      quad(innerIndex[d], innerIndex[c], innerIndex[b], innerIndex[a]);

      function inside(r, col) {
        if (
          r < 0 ||
          r >= grid.elevationCount - 1 ||
          col < 0 ||
          col >= grid.clockCount - 1
        ) {
          return false;
        }
        return grid.mask[r * (grid.clockCount - 1) + col] === 1;
      }
      if (!inside(row, column - 1)) {
        quad(outerIndex[a], innerIndex[a], innerIndex[d], outerIndex[d]);
      }
      if (!inside(row, column + 1)) {
        quad(outerIndex[b], outerIndex[c], innerIndex[c], innerIndex[b]);
      }
      if (!inside(row - 1, column)) {
        quad(outerIndex[d], innerIndex[d], innerIndex[c], outerIndex[c]);
      }
      if (!inside(row + 1, column)) {
        quad(outerIndex[a], outerIndex[b], innerIndex[b], innerIndex[a]);
      }
    }
  }

  return {
    positions: new Float32Array(positions),
    indices: new Uint32Array(indices),
    outerDistances,
    vertexCount: positions.length / 3,
    triangleCount: indices.length / 3,
  };
}

/**
 * Relit les distances externes depuis le maillage publié, sans utiliser le
 * tableau source : c'est cette valeur qui doit rester cohérente avec le GPU.
 */
export function decodeMeshDistances(mesh, grid, inverseEnu) {
  const distances = new Float64Array(grid.clockCount * grid.elevationCount);
  for (let index = 0; index < distances.length; index++) {
    const offset = index * 2 * 3;
    const world = new Cartesian3(
      mesh.positions[offset],
      mesh.positions[offset + 1],
      mesh.positions[offset + 2],
    );
    const local = Matrix4.multiplyByPoint(inverseEnu, world, new Cartesian3());
    const direction = grid.directionsLocal[index];
    distances[index] =
      local.x * direction[0] + local.y * direction[1] + local.z * direction[2];
  }
  return distances;
}

/**
 * Magasin de publication : une mise à jour en cours reste invisible tant que
 * son snapshot complet n'a pas été publié.
 */
export function createPublicationStore() {
  let publishedVersion = 0;
  let currentVersion = 0;
  let inFlight = false;
  let snapshot = null;
  let resolvers = [];

  return {
    beginUpdate() {
      currentVersion = publishedVersion + 1;
      inFlight = true;
      return currentVersion;
    },
    isInFlight() {
      return inFlight;
    },
    get currentVersion() {
      return currentVersion;
    },
    publish(mesh) {
      publishedVersion++;
      currentVersion = publishedVersion;
      snapshot = Object.freeze({
        version: publishedVersion,
        mesh: Object.freeze({
          positions: mesh.positions.slice(),
          indices: mesh.indices.slice(),
          outerDistances: mesh.outerDistances.slice(),
          vertexCount: mesh.vertexCount,
          triangleCount: mesh.triangleCount,
        }),
      });
      inFlight = false;
      const pending = resolvers;
      resolvers = [];
      pending.forEach((resolve) => resolve(snapshot));
      return snapshot;
    },
    getSnapshot() {
      return {
        snapshot,
        freshness: {
          currentVersion,
          snapshotVersion: snapshot ? snapshot.version : null,
          stale:
            inFlight || snapshot === null || snapshot.version < currentVersion,
          inFlight,
        },
      };
    },
    whenReady() {
      if (!inFlight) {
        return Promise.resolve(snapshot);
      }
      return new Promise((resolve) => {
        resolvers.push(resolve);
      });
    },
  };
}

function cellForDirection(grid, direction) {
  let best = -Infinity;
  let bestIndex = 0;
  for (let index = 0; index < grid.directionsLocal.length; index++) {
    const candidate = grid.directionsLocal[index];
    const dot =
      direction[0] * candidate[0] +
      direction[1] * candidate[1] +
      direction[2] * candidate[2];
    if (dot > best) {
      best = dot;
      bestIndex = index;
    }
  }
  return bestIndex;
}

function resultFromSnapshot(store, grid, target) {
  const state = store.getSnapshot();
  if (!state.snapshot) {
    return null;
  }
  const cell = cellForDirection(grid, target.direction);
  const surfaceDistance = state.snapshot.mesh.outerDistances[cell];
  const targetDistance = target.distance ?? surfaceDistance;
  return {
    distance: surfaceDistance,
    inVolume: true,
    occluded: targetDistance > surfaceDistance,
    occludedBy: targetDistance > surfaceDistance ? "volume" : null,
    cell,
    freshness: state.freshness,
  };
}

/**
 * Contrat A : viewOf() synchrone sur le dernier snapshot complet. Pendant une
 * mise à jour, il renvoie la version N-1 avec un indicateur de fraîcheur.
 */
export function createSnapshotViewOf(store, grid) {
  return function snapshotViewOf(target) {
    return resultFromSnapshot(store, grid, target);
  };
}

/**
 * Contrat B : viewOf() renvoie une Promise fournie par la bibliothèque. Elle
 * n'est résolue que lorsque toutes les mises à jour en cours sont publiées.
 */
export function createPromiseViewOf(store, grid) {
  async function promiseViewOf(target) {
    while (store.isInFlight()) {
      await store.whenReady();
    }
    return resultFromSnapshot(store, grid, target);
  }
  promiseViewOf.getFreshness = () => store.getSnapshot().freshness;
  return promiseViewOf;
}

/**
 * Compare deux séries de distances avec la tolérance ADR-0015.
 */
export function countDistanceMismatches(reference, actual, toleranceMeters) {
  let mismatches = 0;
  let maxError = 0;
  for (let index = 0; index < reference.length; index++) {
    if (reference[index] === null || actual[index] === null) {
      if (reference[index] !== actual[index]) {
        mismatches++;
      }
      continue;
    }
    const error = Math.abs(reference[index] - actual[index]);
    maxError = Math.max(maxError, error);
    const tolerance = Math.max(
      toleranceMeters,
      1e-5 * Math.max(reference[index], actual[index]),
    );
    if (error > tolerance) {
      mismatches++;
    }
  }
  return { mismatches, maxError };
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

/**
 * Banc WebGL2 du readback complet et de la stratégie B : les données réduites
 * sont maintenues en texture et seules les réponses aux requêtes viewOf() sont
 * lues. Le maillage CPU est uploadé séparément pour mesurer son coût.
 */
async function runPublicationBrowser(entries, runs) {
  const browser = await launchPocBrowser();
  try {
    const page = await browser.newPage();
    await page.setContent("<canvas id='gpu' width='8' height='8'></canvas>");
    return await page.evaluate(
      async ({ vertexSource, fragmentSource, datasets, runCount, warmup }) => {
        const canvas = document.getElementById("gpu");
        const gl = canvas.getContext("webgl2", {
          antialias: false,
          depth: false,
          stencil: false,
          preserveDrawingBuffer: false,
        });
        if (!gl) {
          throw new Error("WebGL2 indisponible dans le banc de publication.");
        }

        function compile(type, source) {
          const shader = gl.createShader(type);
          gl.shaderSource(shader, source);
          gl.compileShader(shader);
          if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
            throw new Error(
              gl.getShaderInfoLog(shader) || "Compilation échouée",
            );
          }
          return shader;
        }

        const vertexShader = compile(gl.VERTEX_SHADER, vertexSource);
        const fragmentShader = compile(gl.FRAGMENT_SHADER, fragmentSource);
        const program = gl.createProgram();
        gl.attachShader(program, vertexShader);
        gl.attachShader(program, fragmentShader);
        gl.transformFeedbackVaryings(
          program,
          ["v_t", "v_type", "v_id"],
          gl.INTERLEAVED_ATTRIBS,
        );
        gl.linkProgram(program);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
          throw new Error(gl.getProgramInfoLog(program) || "Liaison échouée");
        }
        gl.useProgram(program);
        gl.uniform1i(gl.getUniformLocation(program, "uReduced"), 0);
        gl.uniform1i(gl.getUniformLocation(program, "uQueries"), 1);
        gl.enable(gl.RASTERIZER_DISCARD);

        function checkError(label) {
          const error = gl.getError();
          if (error !== gl.NO_ERROR) {
            throw new Error(`${label} : erreur WebGL ${error}.`);
          }
        }

        function createTexture(unit, width, height, values) {
          const texture = gl.createTexture();
          gl.activeTexture(gl.TEXTURE0 + unit);
          gl.bindTexture(gl.TEXTURE_2D, texture);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
          gl.texImage2D(
            gl.TEXTURE_2D,
            0,
            gl.RGBA32F,
            width,
            height,
            0,
            gl.RGBA,
            gl.FLOAT,
            new Float32Array(values),
          );
          return texture;
        }

        const feedback = gl.createTransformFeedback();
        const outputBuffer = gl.createBuffer();
        gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, feedback);

        const results = [];
        for (const dataset of datasets) {
          const reducedTexture = createTexture(
            0,
            1,
            dataset.rayCount,
            dataset.reduced,
          );
          const queryTexture = createTexture(
            1,
            1,
            dataset.queryCount,
            dataset.queries,
          );
          checkError("upload des textures de publication");

          const positionBuffer = gl.createBuffer();
          const indexBuffer = gl.createBuffer();
          const uploadStart = performance.now();
          gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
          gl.bufferData(
            gl.ARRAY_BUFFER,
            new Float32Array(dataset.positions),
            gl.STATIC_DRAW,
          );
          gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
          gl.bufferData(
            gl.ELEMENT_ARRAY_BUFFER,
            new Uint32Array(dataset.indices),
            gl.STATIC_DRAW,
          );
          const meshUploadMs = performance.now() - uploadStart;
          checkError("upload du maillage V");

          const fullBuffer = gl.createBuffer();
          gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, fullBuffer);
          gl.bufferData(
            gl.TRANSFORM_FEEDBACK_BUFFER,
            new Float32Array(dataset.reduced),
            gl.STATIC_DRAW,
          );
          const fullReadbackStart = performance.now();
          const fullValues = new Float32Array(dataset.rayCount * 4);
          gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, fullValues);
          const fullReadbackMs = performance.now() - fullReadbackStart;
          checkError("readback complet");

          function execute() {
            gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, outputBuffer);
            gl.bufferData(
              gl.TRANSFORM_FEEDBACK_BUFFER,
              dataset.queryCount * 3 * 4,
              gl.DYNAMIC_COPY,
            );
            gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, outputBuffer);
            const start = performance.now();
            gl.beginTransformFeedback(gl.POINTS);
            gl.drawArrays(gl.POINTS, 0, dataset.queryCount);
            gl.endTransformFeedback();
            gl.finish();
            const readbackStart = performance.now();
            const values = new Float32Array(dataset.queryCount * 3);
            gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, values);
            const elapsed = performance.now() - start;
            const readbackMs = performance.now() - readbackStart;
            checkError("readback limité à viewOf()");
            return { elapsed, readbackMs, values: Array.from(values) };
          }

          for (let i = 0; i < warmup; i++) {
            execute();
          }
          const timings = [];
          let lastValues = null;
          for (let i = 0; i < runCount; i++) {
            const executed = execute();
            timings.push(executed);
            lastValues = executed.values;
          }

          gl.deleteBuffer(fullBuffer);
          gl.deleteBuffer(positionBuffer);
          gl.deleteBuffer(indexBuffer);
          gl.deleteTexture(reducedTexture);
          gl.deleteTexture(queryTexture);
          results.push({
            name: dataset.name,
            meshUploadMs,
            meshUploadBytes:
              dataset.positions.length * 4 + dataset.indices.length * 4,
            fullReadbackMs,
            fullReadbackBytes: dataset.reduced.length * 4,
            timings,
            values: lastValues,
          });
        }

        gl.disable(gl.RASTERIZER_DISCARD);
        gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
        gl.deleteTransformFeedback(feedback);
        gl.deleteBuffer(outputBuffer);
        gl.deleteProgram(program);
        gl.deleteShader(vertexShader);
        gl.deleteShader(fragmentShader);
        return { datasets: results };
      },
      {
        vertexSource: QUERY_VERTEX_SHADER,
        fragmentSource: QUERY_FRAGMENT_SHADER,
        datasets: entries,
        runCount: runs,
        warmup: WARMUP,
      },
    );
  } finally {
    await browser.close();
  }
}

async function main() {
  const oracle = JSON.parse(readFileSync(ORACLE_PATH, "utf8"));
  const derived = oracle.datasets.map(deriveGridDataset);
  const payloads = derived.map((entry) =>
    buildKernelDatasetPayload(entry.dataset),
  );
  const pipeline = await runKernelBrowser(payloads, RUNS);

  const prepared = derived.map((entry, index) => {
    const result = pipeline.datasets[index];
    const distances = [];
    const reduced = [];
    for (let ray = 0; ray < entry.dataset.rayCount; ray++) {
      const offset = ray * REDUCED_FLOATS;
      const distance = result.values[offset] > 0 ? result.values[offset] : null;
      distances.push(distance);
      reduced.push(
        distance === null ? 0 : result.values[offset],
        result.values[offset + 1],
        result.values[offset + 2],
        0,
      );
    }
    const mesh = buildMeshFromDistances(entry.grid, distances, entry.enu);
    const queries = [];
    for (let ray = 0; ray < entry.dataset.rayCount; ray += QUERY_STRIDE) {
      queries.push(ray, 0, 0, 0);
    }
    return {
      ...entry,
      distances,
      reduced: new Float32Array(reduced),
      mesh,
      queries,
      pipelineResult: result,
    };
  });

  const browserPublication = await runPublicationBrowser(
    prepared.map((entry) => ({
      name: entry.dataset.name,
      rayCount: entry.dataset.rayCount,
      queryCount: entry.queries.length / 4,
      reduced: Array.from(entry.reduced),
      queries: entry.queries,
      positions: Array.from(entry.mesh.positions),
      indices: Array.from(entry.mesh.indices),
    })),
    RUNS,
  );

  const entries = prepared.map((entry, index) => {
    const publication = browserPublication.datasets[index];
    const decoded = decodeMeshDistances(
      entry.mesh,
      entry.grid,
      entry.inverseEnu,
    );
    // Un rayon sans hit produit tMax dans V : c'est la surface attendue, pas
    // une valeur nulle. La tolérance couvre le ULP float32 à 900 km.
    const expectedSurface = entry.distances.map((distance, index) => {
      const row = Math.floor(index / entry.grid.clockCount);
      const tMax = entry.grid.zMax / Math.sin(entry.grid.elevations[row]);
      return distance === null ? tMax : Math.min(tMax, distance);
    });
    const meshCoherence = countDistanceMismatches(
      expectedSurface,
      decoded,
      1.0,
    );
    const queryValues = [];
    for (let query = 0; query < publication.values.length / 3; query++) {
      const offset = query * 3;
      queryValues.push(
        publication.values[offset] > 0 ? publication.values[offset] : null,
      );
    }
    const queryRays = [];
    for (let query = 0; query < queryValues.length; query++) {
      queryRays.push(query * QUERY_STRIDE);
    }
    const queryCoherence = countDistanceMismatches(
      queryRays.map((ray) => entry.distances[ray]),
      queryValues,
      1e-2,
    );
    const exhaustive = computeExhaustiveMin(entry.dataset);
    const gpuCoherence = countDistanceMismatches(
      exhaustive,
      entry.distances,
      1e-2,
    );

    // Contrat A : la vue pendant une mise à jour doit rester sur la version
    // précédente, avec un indicateur de fraîcheur explicite.
    const storeA = createPublicationStore();
    const publishStartA = performance.now();
    storeA.publish(entry.mesh);
    const firstPublishMs = performance.now() - publishStartA;
    storeA.beginUpdate();
    const target = {
      direction: entry.grid.directionsLocal[0],
      distance: entry.mesh.outerDistances[0] + 100,
    };
    const viewA = createSnapshotViewOf(storeA, entry.grid);
    const staleView = viewA(target);
    const staleSnapshot = storeA.getSnapshot();
    const secondPublishStartA = performance.now();
    const publishedA = storeA.publish(entry.mesh);
    const secondPublishMs = performance.now() - secondPublishStartA;
    const freshView = viewA(target);

    // Contrat B : la promesse ne se résout qu'après publication complète.
    const storeB = createPublicationStore();
    storeB.publish(entry.mesh);
    storeB.beginUpdate();
    const viewB = createPromiseViewOf(storeB, entry.grid);
    const freshnessBefore = viewB.getFreshness();
    const promiseB = viewB(target);
    const publishedB = storeB.publish(entry.mesh);
    return promiseB.then((asyncView) => ({
      name: entry.dataset.name,
      rayCount: entry.dataset.rayCount,
      proxyCount: entry.dataset.proxyCount,
      grid: {
        clockCount: entry.grid.clockCount,
        elevationCount: entry.grid.elevationCount,
        rayCount: entry.dataset.rayCount,
      },
      gpu: {
        hits: entry.distances.filter((value) => value !== null).length,
        exhaustiveMismatches: gpuCoherence.mismatches,
        exhaustiveMaxError: gpuCoherence.maxError,
      },
      publication: {
        meshVertexCount: entry.mesh.vertexCount,
        meshTriangleCount: entry.mesh.triangleCount,
        firstPublishMs,
        snapshotPublishMs: secondPublishMs,
        meshUploadMs: publication.meshUploadMs,
        meshUploadBytes: publication.meshUploadBytes,
        fullReadbackMs: publication.fullReadbackMs,
        fullReadbackBytes: publication.fullReadbackBytes,
        limitedReadbackMs: summarize(
          publication.timings.map((timing) => timing.readbackMs),
        ).medianMs,
        limitedQueryMs: summarize(
          publication.timings.map((timing) => timing.elapsed),
        ).medianMs,
        limitedReadbackBytes: publication.values.length * 4,
        queryCount: queryValues.length,
      },
      coherence: {
        meshVsGpuMismatches: meshCoherence.mismatches,
        meshVsGpuMaxError: meshCoherence.maxError,
        queryVsGpuMismatches: queryCoherence.mismatches,
        queryVsGpuMaxError: queryCoherence.maxError,
      },
      contracts: {
        snapshot: {
          versionDuringUpdate: staleView.freshness.snapshotVersion,
          currentVersionDuringUpdate: staleView.freshness.currentVersion,
          staleDuringUpdate: staleView.freshness.stale,
          inFlightDuringUpdate: staleView.freshness.inFlight,
          partialRead: !staleView.freshness.stale,
          versionAfterPublish: freshView.freshness.snapshotVersion,
          publishedVersion: publishedA.version,
          distanceStable: staleView.distance === freshView.distance,
        },
        promise: {
          freshnessBefore: {
            stale: freshnessBefore.stale,
            inFlight: freshnessBefore.inFlight,
          },
          publishedVersion: publishedB.version,
          resolvedVersion: asyncView.freshness.snapshotVersion,
          resolvedStale: asyncView.freshness.stale,
          getFreshnessAfter: viewB.getFreshness().snapshotVersion,
        },
      },
    }));
  });

  const datasets = await Promise.all(entries);
  const report = {
    recordedAt: new Date().toISOString(),
    phase: "POC phase 4 — publication de V et contrats ViewOf",
    source: "scripts/poc-view-contracts.mjs",
    baseline: { commit: "d12733a", tag: "reference-pre-poc" },
    qualification:
      browserMode() === "hardware"
        ? "matériel NVIDIA, à enregistrer selon le protocole P12.0"
        : "exploratoire SwiftShader, non qualificatif pour le matériel",
    environment: {
      node: process.version,
      browserMode: browserMode(),
      browserExecutable: EXECUTABLE,
      browserArguments: browserArguments(),
    },
    contract: {
      strategyA:
        "readback complet, construction CPU de V, snapshot versionné N-1",
      strategyB:
        "données maintenues côté GPU, readback limité aux requêtes viewOf(), Promise explicite",
      noPartialPublication:
        "une mise à jour reste invisible jusqu'à la publication de son snapshot complet",
      freshness:
        "chaque résultat porte currentVersion, snapshotVersion, stale et inFlight",
      contractsTested: ["snapshot synchrone N-1", "Promise explicite"],
      integratedCriterionEvaluated: false,
    },
    methodology: [
      "Les directions de rayons sont remplacées par une grille locale de 24 azimuts × 8 élévations ; les proxies et les shaders restent ceux de la phase 3.",
      "V est construit en reproduisant la topologie de DetailedSensor._finalizeMesh, puis ses distances externes sont relues depuis les positions publiées ; un rayon sans hit attend tMax et la tolérance de 1 m couvre le ULP float32 à 900 km.",
      "La cohérence est mesurée contre le résultat GPU, le minimum exhaustif CPU et les réponses du readback limité.",
      "Le coût de publication, d'upload du maillage, de readback complet et de readback limité est mesuré séparément ; la construction de V est chronométrée à chaque publication.",
      "Les contrats sont éprouvés avec des mises à jour contrôlées, sans assertion de timing ni dépendance à la première frame.",
    ],
    runsPerDataset: RUNS,
    warmupRuns: WARMUP,
    datasets,
    summary: {
      datasetCount: datasets.length,
      rayCount: datasets.reduce((sum, entry) => sum + entry.rayCount, 0),
      meshVsGpuMismatches: datasets.reduce(
        (sum, entry) => sum + entry.coherence.meshVsGpuMismatches,
        0,
      ),
      queryVsGpuMismatches: datasets.reduce(
        (sum, entry) => sum + entry.coherence.queryVsGpuMismatches,
        0,
      ),
      exhaustiveMismatches: datasets.reduce(
        (sum, entry) => sum + entry.gpu.exhaustiveMismatches,
        0,
      ),
      fullReadbackMedianMs: summarize(
        datasets.map((entry) => entry.publication.fullReadbackMs),
      ).medianMs,
      limitedReadbackMedianMs: summarize(
        datasets.map((entry) => entry.publication.limitedReadbackMs),
      ).medianMs,
      meshUploadMedianMs: summarize(
        datasets.map((entry) => entry.publication.meshUploadMs),
      ).medianMs,
      criterionMet: datasets.every(
        (entry) =>
          entry.coherence.meshVsGpuMismatches === 0 &&
          entry.coherence.queryVsGpuMismatches === 0 &&
          entry.contracts.snapshot.distanceStable &&
          !entry.contracts.snapshot.partialRead &&
          entry.contracts.promise.freshnessBefore.inFlight &&
          entry.contracts.promise.resolvedStale === false &&
          entry.contracts.promise.resolvedVersion ===
            entry.contracts.promise.publishedVersion,
      ),
      integratedCriterionEvaluated: false,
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

  for (const entry of datasets) {
    console.log(
      entry.name.padEnd(22) +
        " V/GPU " +
        entry.coherence.meshVsGpuMismatches +
        " | requêtes/GPU " +
        entry.coherence.queryVsGpuMismatches +
        " | readback plein " +
        entry.publication.fullReadbackMs.toFixed(2).padStart(7) +
        " ms | limité " +
        entry.publication.limitedReadbackMs.toFixed(2).padStart(7) +
        " ms",
    );
  }
  console.log(
    "\nCritère phase 4 : " +
      (report.summary.criterionMet ? "OK" : "ÉCHEC") +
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
