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
  BROAD_PHASE_FRAGMENT_SHADER,
  BROAD_PHASE_VERTEX_SHADER,
  buildBroadPhasePayload,
} from "./poc-broadphase.mjs";
import { compareToReference } from "./poc-oracle.mjs";

// Phase 3 du POC : passe 2 par type de géométrie puis synthèse min(t).
// Le noyau 3D Tiles est le premier implémenté. Les autres familles devront
// fournir la même sortie (t, type, id) et alimenter la même réduction.
// L'oracle ADR-0015 conserve l'arrêt anticipé du visiteur CPU : une divergence
// de distance avec le min(t) global est attendue et doit être publiée, pas
// corrigée silencieusement.

configureCesium(Cesium);
const { Cartesian3, Matrix3 } = Cesium;

const ORACLE_PATH =
  process.env.OPEN_SENSOR_POC_ORACLE || "docs/performance/runs/poc-oracle.json";
const REPORT_PATH =
  process.env.OPEN_SENSOR_POC_KERNEL_REPORT ||
  "docs/performance/runs/poc-kernels.json";
const EXECUTABLE = browserExecutable();
const RUNS = Math.max(
  1,
  Number.parseInt(process.env.OPEN_SENSOR_POC_KERNEL_RUNS || "3", 10),
);
const WARMUP = Math.max(
  1,
  Number.parseInt(process.env.OPEN_SENSOR_POC_KERNEL_WARMUP || "1", 10),
);

export const TILES3D_TYPE = 2;
export const KERNEL_COUNT = 1;
export const KERNEL_FLOATS = 4;
export const REDUCED_FLOATS = 3;

const KERNEL_VERTEX_SHADER = `#version 300 es
precision highp float;
precision highp int;

uniform sampler2D uRays;
uniform sampler2D uMasks;
uniform sampler2D uProxies;
uniform int uProxyCount;

out float v_t;
out float v_type;
out float v_id;
out float v_candidates;

const int MAX_PROXIES = 512;
const int TILES3D_TYPE = ${TILES3D_TYPE};

float maskWord(int ray, int word) {
  int storage = word + 1;
  return texelFetch(uMasks, ivec2(storage / 4, ray), 0)[storage % 4];
}

bool hasCandidate(int ray, int proxy) {
  uint bits = floatBitsToUint(maskWord(ray, proxy / 32));
  return (bits & (1u << uint(proxy % 32))) != 0u;
}

vec4 proxyRow(int proxy, int row) {
  return texelFetch(uProxies, ivec2(row, proxy), 0);
}

float sphereDistance(vec3 origin, vec3 direction, int proxy, float maximumRadius) {
  vec4 sphere = proxyRow(proxy, 0);
  vec3 offset = origin - sphere.xyz;
  float radius = sphere.w;
  float c = dot(offset, offset) - radius * radius;
  float b = dot(offset, direction);
  float discriminant = b * b - c;
  if (discriminant < 0.0) {
    return -1.0;
  }
  float root = sqrt(discriminant);
  float distance = -b - root;
  if (distance <= 0.0) {
    if (c <= 0.0) {
      return -1.0;
    }
    distance = -b + root;
  }
  return distance > 0.0 && distance <= maximumRadius ? distance : -1.0;
}

float obbDistance(vec3 origin, vec3 direction, int proxy, float maximumRadius) {
  vec3 center = proxyRow(proxy, 1).xyz;
  vec3 delta = origin - center;
  vec3 inverse0 = proxyRow(proxy, 2).xyz;
  vec3 inverse1 = proxyRow(proxy, 3).xyz;
  vec3 inverse2 = proxyRow(proxy, 4).xyz;
  vec3 local = inverse0 * delta.x + inverse1 * delta.y + inverse2 * delta.z;
  vec3 localDirection =
    inverse0 * direction.x + inverse1 * direction.y + inverse2 * direction.z;

  float nearDistance = -1e30;
  float farDistance = 1e30;
  for (int axis = 0; axis < 3; axis++) {
    float component = localDirection[axis];
    if (abs(component) < 1.0e-12) {
      if (abs(local[axis]) > 1.0) {
        return -1.0;
      }
      continue;
    }
    float first = (-1.0 - local[axis]) / component;
    float second = (1.0 - local[axis]) / component;
    nearDistance = max(nearDistance, min(first, second));
    farDistance = min(farDistance, max(first, second));
    if (farDistance < max(nearDistance, 0.0)) {
      return -1.0;
    }
  }
  float distance = nearDistance >= 0.0 ? nearDistance : farDistance;
  return distance > 0.0 && distance <= maximumRadius ? distance : -1.0;
}

void main() {
  int ray = gl_VertexID;
  vec4 rayOrigin = texelFetch(uRays, ivec2(0, ray), 0);
  vec3 origin = rayOrigin.xyz;
  vec3 direction = normalize(texelFetch(uRays, ivec2(1, ray), 0).xyz);
  float maximumRadius = rayOrigin.w;

  float best = -1.0;
  float bestId = -1.0;
  float candidates = 0.0;
  for (int proxy = 0; proxy < MAX_PROXIES; proxy++) {
    if (proxy >= uProxyCount) {
      break;
    }
    if (!hasCandidate(ray, proxy)) {
      continue;
    }
    candidates += 1.0;
    float sphereT = sphereDistance(origin, direction, proxy, maximumRadius);
    if (sphereT < 0.0) {
      continue;
    }
    float distance = obbDistance(origin, direction, proxy, maximumRadius);
    if (distance < 0.0) {
      continue;
    }
    if (best < 0.0 || distance < best) {
      best = distance;
      bestId = float(proxy) + 1.0;
    }
  }

  v_t = best;
  v_type = best >= 0.0 ? float(TILES3D_TYPE) : 0.0;
  v_id = bestId;
  v_candidates = candidates;
}
`;

const REDUCTION_VERTEX_SHADER = `#version 300 es
precision highp float;
precision highp int;

uniform sampler2D uKernel0;
uniform sampler2D uKernel1;
uniform sampler2D uKernel2;
uniform sampler2D uKernel3;
uniform int uKernelCount;

out float v_t;
out float v_type;
out float v_id;

void main() {
  int ray = gl_VertexID;
  float best = -1.0;
  float bestType = 0.0;
  float bestId = -1.0;

  for (int kernel = 0; kernel < 4; kernel++) {
    if (kernel >= uKernelCount) {
      break;
    }
    vec4 value;
    if (kernel == 0) {
      value = texelFetch(uKernel0, ivec2(0, ray), 0);
    } else if (kernel == 1) {
      value = texelFetch(uKernel1, ivec2(0, ray), 0);
    } else if (kernel == 2) {
      value = texelFetch(uKernel2, ivec2(0, ray), 0);
    } else {
      value = texelFetch(uKernel3, ivec2(0, ray), 0);
    }
    if (value.x > 0.0 && (best < 0.0 || value.x < best)) {
      best = value.x;
      bestType = value.y;
      bestId = value.z;
    }
  }

  v_t = best;
  v_type = bestType;
  v_id = bestId;
}
`;

const PASS_FRAGMENT_SHADER = `#version 300 es
precision highp float;
out vec4 fragColor;
void main() {
  fragColor = vec4(0.0);
}
`;

function inverseColumns(datasetProxy) {
  const flat = datasetProxy.obb.columns.flat();
  const inverse = Matrix3.inverse(Matrix3.fromArray(flat), new Matrix3());
  if (!inverse) {
    throw new Error(`OBB non inversible pour ${datasetProxy.id}.`);
  }
  return [
    [inverse[0], inverse[1], inverse[2]],
    [inverse[3], inverse[4], inverse[5]],
    [inverse[6], inverse[7], inverse[8]],
  ];
}

/**
 * Construit la texture des paramètres du kernel 3D Tiles.
 * L'inverse de l'OBB est calculé côté CPU et stocké en float32.
 */
export function buildKernelPayload(dataset, reference) {
  const values = new Float32Array(dataset.proxyCount * 10 * 4);
  dataset.proxies.forEach((proxy, index) => {
    const offset = index * 40;
    const center = [
      proxy.sphere.center[0] - reference[0],
      proxy.sphere.center[1] - reference[1],
      proxy.sphere.center[2] - reference[2],
    ];
    const obbCenter = [
      proxy.obb.center[0] - reference[0],
      proxy.obb.center[1] - reference[1],
      proxy.obb.center[2] - reference[2],
    ];
    const columns = inverseColumns(proxy);
    values.set([center[0], center[1], center[2], proxy.sphere.radius], offset);
    values.set([obbCenter[0], obbCenter[1], obbCenter[2], 0], offset + 4);
    for (let column = 0; column < 3; column++) {
      values.set(columns[column], offset + 8 + column * 4);
    }
  });
  return Array.from(values);
}

function raySphereDistance(origin, direction, proxy, maximumRadius) {
  const ox = origin.x - proxy.sphere.center[0];
  const oy = origin.y - proxy.sphere.center[1];
  const oz = origin.z - proxy.sphere.center[2];
  const radius = proxy.sphere.radius;
  const c = ox * ox + oy * oy + oz * oz - radius * radius;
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
  return distance > 0.0 && distance <= maximumRadius ? distance : null;
}

function rayObbDistance(origin, direction, proxy, maximumRadius) {
  const inverse = Matrix3.inverse(
    Matrix3.fromArray(proxy.obb.columns.flat()),
    new Matrix3(),
  );
  if (!inverse) {
    return null;
  }
  const delta = new Cartesian3(
    origin.x - proxy.obb.center[0],
    origin.y - proxy.obb.center[1],
    origin.z - proxy.obb.center[2],
  );
  const local = Matrix3.multiplyByVector(inverse, delta, new Cartesian3());
  const localDirection = Matrix3.multiplyByVector(
    inverse,
    direction,
    new Cartesian3(),
  );
  let nearDistance = -Infinity;
  let farDistance = Infinity;
  const components = [
    [local.x, localDirection.x],
    [local.y, localDirection.y],
    [local.z, localDirection.z],
  ];
  for (const [originAxis, directionAxis] of components) {
    if (Math.abs(directionAxis) < 1e-12) {
      if (Math.abs(originAxis) > 1.0) {
        return null;
      }
      continue;
    }
    const first = (-1.0 - originAxis) / directionAxis;
    const second = (1.0 - originAxis) / directionAxis;
    nearDistance = Math.max(nearDistance, Math.min(first, second));
    farDistance = Math.min(farDistance, Math.max(first, second));
    if (farDistance < Math.max(nearDistance, 0.0)) {
      return null;
    }
  }
  const distance = nearDistance >= 0.0 ? nearDistance : farDistance;
  return distance > 0.0 && distance <= maximumRadius ? distance : null;
}

/**
 * Minimum exhaustif CPU, sans arrêt anticipé. Sert de référence géométrique
 * indépendante de l'oracle ADR-0015.
 *
 * @param {object} dataset Jeu POC.
 * @returns {Array<number|null>} Distance minimale par rayon.
 */
export function computeExhaustiveMin(dataset) {
  return dataset.rays.map((ray) => {
    const origin = Cartesian3.fromArray(ray.origin);
    const direction = Cartesian3.fromArray(ray.direction);
    Cartesian3.normalize(direction, direction);
    let best = null;
    for (const proxy of dataset.proxies) {
      const sphereT = raySphereDistance(
        origin,
        direction,
        proxy,
        ray.maximumRadius,
      );
      if (sphereT === null) {
        continue;
      }
      const distance = rayObbDistance(
        origin,
        direction,
        proxy,
        ray.maximumRadius,
      );
      if (distance !== null && (best === null || distance < best)) {
        best = distance;
      }
    }
    return best;
  });
}

function resultRecord(distance, id = null) {
  return {
    classification: distance === null ? "null" : "hit",
    distance,
    id,
  };
}

/**
 * Compare les distances GPU à une référence et archive des exemples.
 */
export function compareSeries(
  referenceDistances,
  actualDistances,
  referenceIds = null,
  actualIds = null,
) {
  let classificationMismatches = 0;
  let distanceMismatches = 0;
  let idMismatches = 0;
  let maxAbsoluteError = 0;
  const examples = [];

  for (let index = 0; index < referenceDistances.length; index++) {
    const reference = referenceDistances[index];
    const actual = actualDistances[index];
    const comparison = compareToReference(
      resultRecord(reference),
      resultRecord(actual),
    );
    if (!comparison.classificationMatches) {
      classificationMismatches++;
    }
    if (!comparison.distanceMatches) {
      distanceMismatches++;
    }
    if (comparison.distanceDelta !== null) {
      maxAbsoluteError = Math.max(maxAbsoluteError, comparison.distanceDelta);
    }
    if (
      referenceIds &&
      actualIds &&
      reference !== null &&
      actual !== null &&
      referenceIds[index] !== null &&
      actualIds[index] !== null &&
      referenceIds[index] !== actualIds[index]
    ) {
      idMismatches++;
    }
    if (!comparison.pass && examples.length < 12) {
      examples.push({
        ray: index,
        referenceDistance: reference,
        actualDistance: actual,
        delta: comparison.distanceDelta,
        tolerance: comparison.allowedDistance,
      });
    }
  }

  return {
    raysCompared: referenceDistances.length,
    classificationMismatches,
    distanceMismatches,
    idMismatches,
    maxAbsoluteErrorMeters: maxAbsoluteError,
    examples,
    pass: classificationMismatches === 0 && distanceMismatches === 0,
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

/**
 * Construit le payload complet consommé par le banc WebGL2 : passe 1 puis
 * paramètres du kernel 3D Tiles.
 *
 * @param {object} dataset Jeu POC, éventuellement dérivé pour la phase 4.
 * @returns {object} Payload sérialisable.
 */
export function buildKernelDatasetPayload(dataset) {
  const broad = buildBroadPhasePayload(dataset);
  return {
    name: dataset.name,
    proxyCount: dataset.proxyCount,
    rayCount: dataset.rayCount,
    margin: broad.margin,
    boxes: broad.boxes,
    rays: broad.rays,
    proxies: buildKernelPayload(dataset, broad.reference),
  };
}

/**
 * Exécute le pipeline WebGL2 complet dans Chromium et publie les valeurs
 * réduites `(t, type, id)` ainsi que les temps par passe.
 *
 * @param {Array<object>} payloads Payloads construits par
 *   {@link buildKernelDatasetPayload}.
 * @param {number} runs Nombre de runs chronométrés par jeu.
 * @returns {Promise<object>} Résultats navigateur.
 */
export async function runKernelBrowser(payloads, runs) {
  const browser = await launchPocBrowser();
  try {
    const page = await browser.newPage();
    await page.setContent("<canvas id='gpu' width='8' height='8'></canvas>");
    return await page.evaluate(
      async ({
        broadVertex,
        broadFragment,
        kernelVertex,
        kernelFragment,
        reductionVertex,
        reductionFragment,
        datasets,
        runCount,
        warmup,
        kernelCount,
      }) => {
        const canvas = document.getElementById("gpu");
        const gl = canvas.getContext("webgl2", {
          antialias: false,
          depth: false,
          stencil: false,
          preserveDrawingBuffer: false,
        });
        if (!gl) {
          throw new Error("WebGL2 indisponible dans le banc de passe 2.");
        }
        const debugInfo = gl.getExtension("WEBGL_debug_renderer_info");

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

        function createProgram(vertexSource, fragmentSource, varyings) {
          const vertexShader = compile(gl.VERTEX_SHADER, vertexSource);
          const fragmentShader = compile(gl.FRAGMENT_SHADER, fragmentSource);
          const program = gl.createProgram();
          gl.attachShader(program, vertexShader);
          gl.attachShader(program, fragmentShader);
          gl.transformFeedbackVaryings(
            program,
            varyings,
            gl.INTERLEAVED_ATTRIBS,
          );
          gl.linkProgram(program);
          if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
            throw new Error(gl.getProgramInfoLog(program) || "Liaison échouée");
          }
          gl.deleteShader(vertexShader);
          gl.deleteShader(fragmentShader);
          return program;
        }

        const broadProgram = createProgram(broadVertex, broadFragment, [
          "v_count",
          "v_mask0",
          "v_mask1",
          "v_mask2",
          "v_mask3",
        ]);
        const kernelProgram = createProgram(kernelVertex, kernelFragment, [
          "v_t",
          "v_type",
          "v_id",
          "v_candidates",
        ]);
        const reductionProgram = createProgram(
          reductionVertex,
          reductionFragment,
          ["v_t", "v_type", "v_id"],
        );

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

        function bindTexture(unit, texture) {
          gl.activeTexture(gl.TEXTURE0 + unit);
          gl.bindTexture(gl.TEXTURE_2D, texture);
        }

        function checkError(label) {
          const error = gl.getError();
          if (error !== gl.NO_ERROR) {
            throw new Error(`${label} : erreur WebGL ${error}.`);
          }
        }

        const feedback = gl.createTransformFeedback();
        const outputBuffer = gl.createBuffer();
        gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, feedback);
        gl.enable(gl.RASTERIZER_DISCARD);

        function runProgram(
          program,
          programName,
          rayCount,
          floatsPerRay,
          floatsPerVertex,
        ) {
          gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, outputBuffer);
          gl.bufferData(
            gl.TRANSFORM_FEEDBACK_BUFFER,
            rayCount * floatsPerRay * 4,
            gl.DYNAMIC_COPY,
          );
          gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, outputBuffer);
          checkError(`${programName} : bindBufferBase`);
          const start = performance.now();
          gl.beginTransformFeedback(gl.POINTS);
          checkError(`${programName} : beginTransformFeedback`);
          gl.drawArrays(gl.POINTS, 0, rayCount);
          checkError(`${programName} : drawArrays`);
          gl.endTransformFeedback();
          checkError(`${programName} : endTransformFeedback`);
          gl.finish();
          const elapsed = performance.now() - start;
          const values = new Float32Array(rayCount * floatsPerVertex);
          gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, values);
          checkError(`${programName} : getBufferSubData`);
          return { elapsed, values: Array.from(values) };
        }

        const results = [];
        for (const dataset of datasets) {
          const uploadStart = performance.now();
          const boxTexture = createTexture(
            0,
            2,
            dataset.proxyCount,
            dataset.boxes,
          );
          const rayTexture = createTexture(
            1,
            2,
            dataset.rayCount,
            dataset.rays,
          );
          const proxyTexture = createTexture(
            3,
            10,
            dataset.proxyCount,
            dataset.proxies,
          );
          const uploadMs = performance.now() - uploadStart;

          function execute() {
            // Chaque passe ré(tab)lit ses unités : la texture de réduction ne
            // doit jamais écraser les entrées de la passe 1 entre deux runs.
            bindTexture(0, boxTexture);
            bindTexture(1, rayTexture);
            bindTexture(3, proxyTexture);

            gl.useProgram(broadProgram);
            gl.uniform1i(gl.getUniformLocation(broadProgram, "uBoxes"), 0);
            gl.uniform1i(gl.getUniformLocation(broadProgram, "uRays"), 1);
            gl.uniform1i(
              gl.getUniformLocation(broadProgram, "uProxyCount"),
              dataset.proxyCount,
            );
            gl.uniform1f(
              gl.getUniformLocation(broadProgram, "uMargin"),
              dataset.margin,
            );
            const broad = runProgram(
              broadProgram,
              "passe 1",
              dataset.rayCount,
              17,
              17,
            );
            checkError("passe 1");

            const maskValues = new Float32Array(dataset.rayCount * 20);
            for (let ray = 0; ray < dataset.rayCount; ray++) {
              maskValues.set(
                broad.values.slice(ray * 17, ray * 17 + 17),
                ray * 20,
              );
            }
            const maskTexture = createTexture(
              2,
              5,
              dataset.rayCount,
              maskValues,
            );

            gl.useProgram(kernelProgram);
            gl.uniform1i(gl.getUniformLocation(kernelProgram, "uRays"), 1);
            gl.uniform1i(gl.getUniformLocation(kernelProgram, "uMasks"), 2);
            gl.uniform1i(gl.getUniformLocation(kernelProgram, "uProxies"), 3);
            gl.uniform1i(
              gl.getUniformLocation(kernelProgram, "uProxyCount"),
              dataset.proxyCount,
            );
            const kernel = runProgram(
              kernelProgram,
              "kernel 3D Tiles",
              dataset.rayCount,
              4,
              4,
            );
            checkError("kernel 3D Tiles");

            const kernelTexture = createTexture(
              5,
              1,
              dataset.rayCount,
              kernel.values,
            );
            gl.useProgram(reductionProgram);
            for (let unit = 0; unit < 4; unit++) {
              const reductionUnit = 5 + unit;
              gl.uniform1i(
                gl.getUniformLocation(reductionProgram, `uKernel${unit}`),
                reductionUnit,
              );
              bindTexture(reductionUnit, kernelTexture);
            }
            gl.uniform1i(
              gl.getUniformLocation(reductionProgram, "uKernelCount"),
              kernelCount,
            );
            const reduction = runProgram(
              reductionProgram,
              "réduction min(t)",
              dataset.rayCount,
              3,
              3,
            );
            checkError("réduction min(t)");

            gl.deleteTexture(maskTexture);
            gl.deleteTexture(kernelTexture);
            return {
              broadMs: broad.elapsed,
              kernelMs: kernel.elapsed,
              reductionMs: reduction.elapsed,
              values: reduction.values,
            };
          }

          for (let i = 0; i < warmup; i++) {
            execute();
          }
          const timings = [];
          let lastValues = null;
          for (let i = 0; i < runCount; i++) {
            const executed = execute();
            timings.push({
              broadMs: executed.broadMs,
              kernelMs: executed.kernelMs,
              reductionMs: executed.reductionMs,
            });
            lastValues = executed.values;
          }

          for (const texture of [boxTexture, rayTexture, proxyTexture]) {
            gl.deleteTexture(texture);
          }
          results.push({
            name: dataset.name,
            uploadMs,
            uploadedBytes:
              dataset.proxyCount * 2 * 4 * 4 +
              dataset.rayCount * 2 * 4 * 4 +
              dataset.proxyCount * 10 * 4 * 4,
            timings,
            values: lastValues,
          });
        }

        gl.disable(gl.RASTERIZER_DISCARD);
        gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
        gl.deleteTransformFeedback(feedback);
        gl.deleteBuffer(outputBuffer);
        gl.deleteProgram(broadProgram);
        gl.deleteProgram(kernelProgram);
        gl.deleteProgram(reductionProgram);

        return {
          environment: {
            webgl2: true,
            version: gl.getParameter(gl.VERSION),
            renderer: gl.getParameter(gl.RENDERER),
            unmaskedRenderer: debugInfo
              ? gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL)
              : null,
          },
          datasets: results,
        };
      },
      {
        broadVertex: BROAD_PHASE_VERTEX_SHADER,
        broadFragment: BROAD_PHASE_FRAGMENT_SHADER,
        kernelVertex: KERNEL_VERTEX_SHADER,
        kernelFragment: PASS_FRAGMENT_SHADER,
        reductionVertex: REDUCTION_VERTEX_SHADER,
        reductionFragment: PASS_FRAGMENT_SHADER,
        datasets: payloads,
        runCount: runs,
        warmup: WARMUP,
        kernelCount: KERNEL_COUNT,
      },
    );
  } finally {
    await browser.close();
  }
}

async function main() {
  const oracle = JSON.parse(readFileSync(ORACLE_PATH, "utf8"));
  const datasets = oracle.datasets;
  const payloads = datasets.map(buildKernelDatasetPayload);
  const browserResult = await runKernelBrowser(payloads, RUNS);

  const entries = datasets.map((dataset, index) => {
    const result = browserResult.datasets[index];
    const actual = [];
    const ids = [];
    for (let ray = 0; ray < dataset.rayCount; ray++) {
      const offset = ray * REDUCED_FLOATS;
      const t = result.values[offset];
      actual.push(t > 0.0 ? t : null);
      const rawId = result.values[offset + 2];
      ids.push(rawId > 0.0 ? Math.round(rawId) - 1 : null);
    }
    const exhaustive = computeExhaustiveMin(dataset);
    const oracleIds = dataset.records.map((record) => record.occluderId);
    const minIds = ids.map((id) =>
      id !== null && id >= 0 && id < dataset.proxies.length
        ? dataset.proxies[id].id
        : null,
    );
    return {
      name: dataset.name,
      inputHash: dataset.inputHash,
      rayCount: dataset.rayCount,
      proxyCount: dataset.proxyCount,
      gpuType: TILES3D_TYPE,
      kernelCount: KERNEL_COUNT,
      uploadMs: result.uploadMs,
      uploadedBytes: result.uploadedBytes,
      timings: {
        broadPhase: summarize(result.timings.map((entry) => entry.broadMs)),
        kernel: summarize(result.timings.map((entry) => entry.kernelMs)),
        reduction: summarize(result.timings.map((entry) => entry.reductionMs)),
        total: summarize(
          result.timings.map(
            (entry) => entry.broadMs + entry.kernelMs + entry.reductionMs,
          ),
        ),
      },
      oracleComparison: compareSeries(
        dataset.expectedDistances,
        actual,
        oracleIds,
        minIds,
      ),
      exhaustiveComparison: compareSeries(exhaustive, actual),
    };
  });

  const report = {
    recordedAt: new Date().toISOString(),
    phase: "POC phase 3 — kernels par type et synthèse min(t)",
    source: "scripts/poc-kernels.mjs",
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
      ...browserResult.environment,
    },
    contract: {
      kernelOutput: "(t, type, id) avec t > 0 pour un hit",
      synthesis: "min(t) global, sans arrêt anticipé",
      implementedKernels: ["3D Tiles : sphère puis OBB"],
      pendingKernels: [
        "ellipsoïde",
        "OBB générique",
        "cylindre",
        "plan",
        "triangles de mur",
        "terrain / horizon",
      ],
      precision: "float32 pour les paramètres de kernel",
    },
    methodology: [
      "Chaînage réel : la passe 1 WebGL2 produit les masques, le kernel 3D Tiles les consomme, puis la réduction calcule min(t).",
      "La synthèse ne s'arrête jamais sur le premier hit : elle explore tous les candidats proposés par la passe 1.",
      "Deux comparaisons sont publiées : contre l'oracle ADR-0015 qui conserve l'arrêt anticipé, et contre un minimum exhaustif CPU sans arrêt.",
      "Une divergence de distance avec l'oracle est attendue lorsque l'arrêt anticipé n'était pas globalement ordonné ; elle est documentée, pas corrigée.",
      "Les temps ne couvrent pas la construction de V, le readback vers l'API publique ni le rendu Cesium.",
    ],
    runsPerDataset: RUNS,
    warmupRuns: WARMUP,
    datasets: entries,
    summary: {
      datasetCount: entries.length,
      rayCount: entries.reduce((sum, entry) => sum + entry.rayCount, 0),
      oracleClassificationMismatches: entries.reduce(
        (sum, entry) => sum + entry.oracleComparison.classificationMismatches,
        0,
      ),
      oracleDistanceMismatches: entries.reduce(
        (sum, entry) => sum + entry.oracleComparison.distanceMismatches,
        0,
      ),
      oracleIdMismatches: entries.reduce(
        (sum, entry) => sum + entry.oracleComparison.idMismatches,
        0,
      ),
      exhaustiveClassificationMismatches: entries.reduce(
        (sum, entry) =>
          sum + entry.exhaustiveComparison.classificationMismatches,
        0,
      ),
      exhaustiveDistanceMismatches: entries.reduce(
        (sum, entry) => sum + entry.exhaustiveComparison.distanceMismatches,
        0,
      ),
      pipelineMedianMs: summarize(
        entries.map((entry) => entry.timings.total.medianMs),
      ).medianMs,
      criterionMet:
        entries.every(
          (entry) => entry.exhaustiveComparison.classificationMismatches === 0,
        ) &&
        entries.every(
          (entry) => entry.oracleComparison.classificationMismatches === 0,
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

  for (const entry of entries) {
    console.log(
      entry.name.padEnd(22) +
        " oracle " +
        entry.oracleComparison.classificationMismatches +
        "/" +
        entry.oracleComparison.distanceMismatches +
        " | exhaustif " +
        entry.exhaustiveComparison.classificationMismatches +
        "/" +
        entry.exhaustiveComparison.distanceMismatches +
        " | pipeline " +
        entry.timings.total.medianMs.toFixed(2).padStart(7) +
        " ms",
    );
  }
  console.log(
    "\nCritère phase 3 : " +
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
