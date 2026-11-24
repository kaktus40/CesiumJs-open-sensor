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
import { applyBroadPhase, evaluateBroadPhase } from "./poc-oracle.mjs";

// Passe 1 conservative du POC GPU d'occlusion. Elle ne décide jamais d'un hit :
// elle ne propose que des candidats. Aucun arrêt anticipé, aucune classification.
// Le noyau WebGL2 lit une texture de boîtes englobantes et écrit, par rayon, un
// compteur et un masque de bits. Ce banc est exploratoire sous SwiftShader.

const ORACLE_PATH =
  process.env.OPEN_SENSOR_POC_ORACLE || "docs/performance/runs/poc-oracle.json";
const REPORT_PATH =
  process.env.OPEN_SENSOR_POC_BROADPHASE_REPORT ||
  "docs/performance/runs/poc-broadphase.json";
const EXECUTABLE = browserExecutable();
const RUNS = Math.max(
  1,
  Number.parseInt(process.env.OPEN_SENSOR_POC_BROADPHASE_RUNS || "3", 10),
);
const WARMUP = Math.max(
  1,
  Number.parseInt(process.env.OPEN_SENSOR_POC_BROADPHASE_WARMUP || "1", 10),
);

// 2 m : plus de 30 ULP float32 à 1 000 km. La marge est volontairement large :
// un faux positif est filtré par la passe 2, un faux négatif est une erreur.
export const CONSERVATIVE_MARGIN_METERS = 2.0;
export const MAX_PROXIES = 512;
export const FLOATS_PER_RESULT = 1 + 16;

export const BROAD_PHASE_VERTEX_SHADER = `#version 300 es
precision highp float;
precision highp int;

uniform sampler2D uBoxes;
uniform sampler2D uRays;
uniform int uProxyCount;
uniform float uMargin;

out float v_count;
out vec4 v_mask0;
out vec4 v_mask1;
out vec4 v_mask2;
out vec4 v_mask3;

const int MAX_PROXIES = ${MAX_PROXIES};

void setBit(int proxy) {
  int word = proxy / 32;
  uint bit = 1u << uint(proxy - word * 32);
  if (word < 4) {
    v_mask0[word] = uintBitsToFloat(floatBitsToUint(v_mask0[word]) | bit);
  } else if (word < 8) {
    v_mask1[word - 4] = uintBitsToFloat(floatBitsToUint(v_mask1[word - 4]) | bit);
  } else if (word < 12) {
    v_mask2[word - 8] = uintBitsToFloat(floatBitsToUint(v_mask2[word - 8]) | bit);
  } else if (word < 16) {
    v_mask3[word - 12] = uintBitsToFloat(floatBitsToUint(v_mask3[word - 12]) | bit);
  }
}

void main() {
  v_count = 0.0;
  v_mask0 = vec4(0.0);
  v_mask1 = vec4(0.0);
  v_mask2 = vec4(0.0);
  v_mask3 = vec4(0.0);

  int ray = gl_VertexID;
  vec4 rayOrigin = texelFetch(uRays, ivec2(0, ray), 0);
  vec3 origin = rayOrigin.xyz;
  vec3 direction = normalize(texelFetch(uRays, ivec2(1, ray), 0).xyz);
  float maximumRadius = rayOrigin.w;

  for (int proxy = 0; proxy < MAX_PROXIES; proxy++) {
    if (proxy >= uProxyCount) {
      break;
    }
    vec3 minimum = texelFetch(uBoxes, ivec2(0, proxy), 0).xyz - vec3(uMargin);
    vec3 maximum = texelFetch(uBoxes, ivec2(1, proxy), 0).xyz + vec3(uMargin);

    float nearDistance = 0.0;
    float farDistance = maximumRadius;
    bool intersects = true;
    for (int axis = 0; axis < 3; axis++) {
      float component = direction[axis];
      if (abs(component) < 1.0e-9) {
        if (origin[axis] < minimum[axis] || origin[axis] > maximum[axis]) {
          intersects = false;
          break;
        }
        continue;
      }
      float inverse = 1.0 / component;
      float first = (minimum[axis] - origin[axis]) * inverse;
      float second = (maximum[axis] - origin[axis]) * inverse;
      if (first > second) {
        float swap = first;
        first = second;
        second = swap;
      }
      nearDistance = max(nearDistance, first);
      farDistance = min(farDistance, second);
      if (nearDistance > farDistance) {
        intersects = false;
        break;
      }
    }

    if (intersects && nearDistance <= maximumRadius && farDistance >= 0.0) {
      setBit(proxy);
      v_count += 1.0;
    }
  }
}
`;

export const BROAD_PHASE_FRAGMENT_SHADER = `#version 300 es
precision highp float;
out vec4 fragColor;
void main() {
  fragColor = vec4(0.0);
}
`;

function local(value, reference) {
  return value - reference;
}

/**
 * Construit la texture de boîtes et la texture de rayons d'un jeu POC.
 * Les boîtes sont celles des sphères englobantes, élargies de la marge
 * conservative. Elles sont exprimées dans le repère local du premier rayon.
 *
 * @param {object} dataset Jeu issu de l'oracle POC.
 * @returns {object} Payload sérialisable pour WebGL2.
 */
export function buildBroadPhasePayload(dataset) {
  if (dataset.proxyCount > MAX_PROXIES) {
    throw new Error(
      `${dataset.name} : ${dataset.proxyCount} proxies > capacité ${MAX_PROXIES}.`,
    );
  }
  const reference = dataset.rays[0].origin;
  const boxes = new Float32Array(dataset.proxyCount * 2 * 4);
  const rays = new Float32Array(dataset.rayCount * 2 * 4);

  dataset.proxies.forEach((proxy, index) => {
    const center = [
      local(proxy.sphere.center[0], reference[0]),
      local(proxy.sphere.center[1], reference[1]),
      local(proxy.sphere.center[2], reference[2]),
    ];
    const radius = proxy.sphere.radius;
    const offset = index * 8;
    for (let axis = 0; axis < 3; axis++) {
      boxes[offset + axis] = center[axis] - radius;
      boxes[offset + 4 + axis] = center[axis] + radius;
    }
  });

  dataset.rays.forEach((ray, index) => {
    const offset = index * 8;
    rays[offset] = local(ray.origin[0], reference[0]);
    rays[offset + 1] = local(ray.origin[1], reference[1]);
    rays[offset + 2] = local(ray.origin[2], reference[2]);
    rays[offset + 3] = ray.maximumRadius;
    rays[offset + 4] = ray.direction[0];
    rays[offset + 5] = ray.direction[1];
    rays[offset + 6] = ray.direction[2];
  });

  return {
    name: dataset.name,
    proxyCount: dataset.proxyCount,
    rayCount: dataset.rayCount,
    reference,
    margin: CONSERVATIVE_MARGIN_METERS,
    boxes: Array.from(boxes),
    rays: Array.from(rays),
  };
}

function floatAsUint32(value) {
  const buffer = new ArrayBuffer(4);
  const view = new DataView(buffer);
  view.setFloat32(0, value, true);
  return view.getUint32(0, true);
}

/**
 * Décode le masque de bits renvoyé par le shader pour un rayon.
 *
 * @param {Float32Array} values Résultats transform feedback.
 * @param {number} rayIndex Index du rayon.
 * @param {Array<object>} proxies Proxies du jeu, dans l'ordre de la texture.
 * @returns {{count: number, candidateIds: string[]}} Candidats proposés.
 */
export function decodeCandidateMask(values, rayIndex, proxies) {
  const offset = rayIndex * FLOATS_PER_RESULT;
  const count = Math.round(values[offset]);
  const candidateIds = [];
  for (let proxy = 0; proxy < proxies.length; proxy++) {
    const word = proxy >> 5;
    const bit = 1 << (proxy & 31);
    const mask = floatAsUint32(values[offset + 1 + word]);
    if ((mask & bit) !== 0) {
      candidateIds.push(proxies[proxy].id);
    }
  }
  if (count !== candidateIds.length) {
    throw new Error(
      `Rayon ${rayIndex} : compteur ${count} != masque ${candidateIds.length}.`,
    );
  }
  return { count, candidateIds };
}

/**
 * Miroir CPU du test de boîte conservatif. Sert de contrôle de non-régression
 * de la logique du shader, sans dépendre d'un navigateur.
 *
 * @param {object} payload Payload construit par {@link buildBroadPhasePayload}.
 * @param {number} rayIndex Index du rayon.
 * @param {Array<object>} proxies Proxies du jeu.
 * @returns {{candidateIds: string[]}} Candidats proposés.
 */
export function cpuBroadPhaseCandidates(payload, rayIndex, proxies) {
  const rayOffset = rayIndex * 8;
  const origin = [
    payload.rays[rayOffset],
    payload.rays[rayOffset + 1],
    payload.rays[rayOffset + 2],
  ];
  const direction = [
    payload.rays[rayOffset + 4],
    payload.rays[rayOffset + 5],
    payload.rays[rayOffset + 6],
  ];
  const maximumRadius = payload.rays[rayOffset + 3];
  const magnitude = Math.hypot(...direction);
  for (let axis = 0; axis < 3; axis++) {
    direction[axis] /= magnitude;
  }
  const margin = payload.margin;
  const candidateIds = [];

  for (let proxy = 0; proxy < payload.proxyCount; proxy++) {
    const offset = proxy * 8;
    let nearDistance = 0.0;
    let farDistance = maximumRadius;
    let intersects = true;
    for (let axis = 0; axis < 3; axis++) {
      const component = direction[axis];
      const minimum = payload.boxes[offset + axis] - margin;
      const maximum = payload.boxes[offset + 4 + axis] + margin;
      if (Math.abs(component) < 1e-9) {
        if (origin[axis] < minimum || origin[axis] > maximum) {
          intersects = false;
          break;
        }
        continue;
      }
      const inverse = 1.0 / component;
      let first = (minimum - origin[axis]) * inverse;
      let second = (maximum - origin[axis]) * inverse;
      if (first > second) {
        const swap = first;
        first = second;
        second = swap;
      }
      nearDistance = Math.max(nearDistance, first);
      farDistance = Math.min(farDistance, second);
      if (nearDistance > farDistance) {
        intersects = false;
        break;
      }
    }
    if (intersects && nearDistance <= maximumRadius && farDistance >= 0.0) {
      candidateIds.push(proxies[proxy].id);
    }
  }
  return { candidateIds };
}

/**
 * @param {object} dataset Jeu annoté.
 * @returns {number} Nombre de candidats qui ne sont pas le hit de référence.
 */
export function countFalsePositives(dataset) {
  let total = 0;
  for (const record of dataset.records) {
    for (const id of record.candidateIds) {
      if (record.classification === "hit" && id === record.occluderId) {
        continue;
      }
      total++;
    }
  }
  return total;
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

async function runBrowser(payloads, runs) {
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
          throw new Error("WebGL2 indisponible dans le banc de passe 1.");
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

        const vertexShader = compile(gl.VERTEX_SHADER, vertexSource);
        const fragmentShader = compile(gl.FRAGMENT_SHADER, fragmentSource);
        const program = gl.createProgram();
        gl.attachShader(program, vertexShader);
        gl.attachShader(program, fragmentShader);
        gl.transformFeedbackVaryings(
          program,
          ["v_count", "v_mask0", "v_mask1", "v_mask2", "v_mask3"],
          gl.INTERLEAVED_ATTRIBS,
        );
        gl.linkProgram(program);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
          throw new Error(gl.getProgramInfoLog(program) || "Liaison échouée");
        }
        gl.useProgram(program);

        const boxLocation = gl.getUniformLocation(program, "uBoxes");
        const rayLocation = gl.getUniformLocation(program, "uRays");
        const countLocation = gl.getUniformLocation(program, "uProxyCount");
        const marginLocation = gl.getUniformLocation(program, "uMargin");
        gl.uniform1i(boxLocation, 0);
        gl.uniform1i(rayLocation, 1);

        const feedback = gl.createTransformFeedback();
        const outputBuffer = gl.createBuffer();
        gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, feedback);
        gl.enable(gl.RASTERIZER_DISCARD);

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
          const uploadMs = performance.now() - uploadStart;
          gl.uniform1i(countLocation, dataset.proxyCount);
          gl.uniform1f(marginLocation, dataset.margin);

          gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, outputBuffer);
          gl.bufferData(
            gl.TRANSFORM_FEEDBACK_BUFFER,
            dataset.rayCount * 17 * 4,
            gl.DYNAMIC_COPY,
          );
          gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, outputBuffer);

          function execute() {
            const dispatchStart = performance.now();
            gl.beginTransformFeedback(gl.POINTS);
            gl.drawArrays(gl.POINTS, 0, dataset.rayCount);
            gl.endTransformFeedback();
            const dispatchMs = performance.now() - dispatchStart;
            const finishStart = performance.now();
            gl.finish();
            const finishMs = performance.now() - finishStart;
            const readbackStart = performance.now();
            const values = new Float32Array(dataset.rayCount * 17);
            gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, values);
            const readbackMs = performance.now() - readbackStart;
            return { dispatchMs, finishMs, readbackMs, values };
          }

          for (let i = 0; i < warmup; i++) {
            execute();
          }
          const timings = [];
          let lastValues = null;
          for (let i = 0; i < runCount; i++) {
            const executed = execute();
            timings.push({
              dispatchMs: executed.dispatchMs,
              finishMs: executed.finishMs,
              readbackMs: executed.readbackMs,
            });
            lastValues = executed.values;
          }

          gl.deleteTexture(boxTexture);
          gl.deleteTexture(rayTexture);
          results.push({
            name: dataset.name,
            uploadMs,
            uploadedBytes:
              dataset.proxyCount * 2 * 4 * 4 + dataset.rayCount * 2 * 4 * 4,
            timings,
            values: Array.from(lastValues),
          });
        }

        gl.disable(gl.RASTERIZER_DISCARD);
        gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
        gl.deleteTransformFeedback(feedback);
        gl.deleteBuffer(outputBuffer);
        gl.deleteProgram(program);
        gl.deleteShader(vertexShader);
        gl.deleteShader(fragmentShader);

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
        vertexSource: BROAD_PHASE_VERTEX_SHADER,
        fragmentSource: BROAD_PHASE_FRAGMENT_SHADER,
        datasets: payloads,
        runCount: RUNS,
        warmup: WARMUP,
      },
    );
  } finally {
    await browser.close();
  }
}

async function main() {
  const oracle = JSON.parse(readFileSync(ORACLE_PATH, "utf8"));
  const datasets = oracle.datasets;
  const payloads = datasets.map((dataset) => {
    const start = performance.now();
    const payload = buildBroadPhasePayload(dataset);
    payload.buildMs = performance.now() - start;
    return payload;
  });
  const browserResult = await runBrowser(payloads, RUNS);

  const entries = datasets.map((dataset, index) => {
    const payload = payloads[index];
    const result = browserResult.datasets[index];
    const annotations = dataset.records.map((record, rayIndex) => ({
      candidateIds: decodeCandidateMask(
        Float32Array.from(result.values),
        rayIndex,
        dataset.proxies,
      ).candidateIds,
      fallbackReason: null,
    }));
    const annotated = applyBroadPhase(dataset, annotations);
    const broadPhase = evaluateBroadPhase(annotated);
    const cpuControl = dataset.records.map((record, rayIndex) =>
      cpuBroadPhaseCandidates(payload, rayIndex, dataset.proxies),
    );
    const control = evaluateBroadPhase(
      applyBroadPhase(
        dataset,
        cpuControl.map((entry) => ({
          candidateIds: entry.candidateIds,
          fallbackReason: null,
        })),
      ),
    );
    const timings = result.timings;
    return {
      name: dataset.name,
      proxyCount: dataset.proxyCount,
      rayCount: dataset.rayCount,
      inputHash: dataset.inputHash,
      buildBoxTextureMs: payload.buildMs ?? null,
      uploadedBytes: result.uploadedBytes,
      uploadMs: result.uploadMs,
      timings: {
        dispatch: summarize(timings.map((entry) => entry.dispatchMs)),
        finish: summarize(timings.map((entry) => entry.finishMs)),
        readback: summarize(timings.map((entry) => entry.readbackMs)),
        total: summarize(
          timings.map(
            (entry) => entry.dispatchMs + entry.finishMs + entry.readbackMs,
          ),
        ),
      },
      broadPhase,
      falsePositives: countFalsePositives(annotated),
      cpuControl: {
        falseNegatives: control.falseNegatives,
        fallbackCount: control.fallbackCount,
        candidateTotal: control.candidateTotal,
        falsePositives: countFalsePositives(
          applyBroadPhase(
            dataset,
            cpuControl.map((entry) => ({
              candidateIds: entry.candidateIds,
              fallbackReason: null,
            })),
          ),
        ),
      },
    };
  });

  const report = {
    recordedAt: new Date().toISOString(),
    phase: "POC phase 2 — passe 1 conservative",
    source: "scripts/poc-broadphase.mjs",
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
      marginMeters: CONSERVATIVE_MARGIN_METERS,
      maxProxies: MAX_PROXIES,
      decision: "aucune : la passe 1 ne produit que des candidats",
      earlyAbort: "interdit",
      fallback: "repli CPU explicite requis sur débordement",
    },
    methodology: [
      "Boîtes englobantes construites depuis les sphères des proxies, élargies de 2 m dans le repère local du premier rayon.",
      "Un vertex par rayon, balayage exhaustif de tous les proxies, sans arrêt anticipé ni tri par distance.",
      "Sortie transform feedback : compteur puis 16 mots de 32 bits de masque, soit jusqu'à 512 candidats par rayon.",
      "Le masque GPU est comparé à l'oracle POC : zéro faux négatif exigé, les faux positifs sont attendus et mesurés.",
      "Un miroir CPU du même test sert de contrôle indépendant du navigateur.",
      "Les temps mesurés couvrent upload, dispatch, gl.finish() et readback ; ils ne qualification pas le gain intégré.",
    ],
    runsPerDataset: RUNS,
    warmupRuns: WARMUP,
    datasets: entries,
    summary: {
      datasetCount: entries.length,
      rayCount: entries.reduce((sum, entry) => sum + entry.rayCount, 0),
      falseNegatives: entries.reduce(
        (sum, entry) => sum + entry.broadPhase.falseNegatives,
        0,
      ),
      cpuControlFalseNegatives: entries.reduce(
        (sum, entry) => sum + entry.cpuControl.falseNegatives,
        0,
      ),
      fallbacks: entries.reduce(
        (sum, entry) => sum + entry.broadPhase.fallbackCount,
        0,
      ),
      candidateTotal: entries.reduce(
        (sum, entry) => sum + entry.broadPhase.candidateTotal,
        0,
      ),
      falsePositives: entries.reduce(
        (sum, entry) => sum + entry.falsePositives,
        0,
      ),
      buildMedianMs: summarize(
        entries.map((entry) => entry.buildBoxTextureMs).filter(Number.isFinite),
      ).medianMs,
      uploadMedianMs: summarize(
        entries.map((entry) => entry.uploadMs).filter(Number.isFinite),
      ).medianMs,
      gpuTotalMedianMs: summarize(
        entries.map((entry) => entry.timings.total.medianMs),
      ).medianMs,
      criterionMet:
        entries.every((entry) => entry.broadPhase.falseNegatives === 0) &&
        entries.every((entry) => entry.cpuControl.falseNegatives === 0),
      integratedCriterionEvaluated: false,
    },
  };

  let output = JSON.stringify(report, null, 2) + "\n";
  try {
    const { format } = await import("prettier");
    output = await format(output, { parser: "json" });
  } catch {
    // Le rapport reste lisible en JSON brut si Prettier est absent.
  }
  mkdirSync(dirname(REPORT_PATH), { recursive: true });
  writeFileSync(REPORT_PATH, output);

  for (const entry of entries) {
    console.log(
      entry.name.padEnd(22) +
        " candidats " +
        String(entry.broadPhase.candidateTotal).padStart(6) +
        " | faux négatifs " +
        entry.broadPhase.falseNegatives +
        " | faux positifs " +
        String(entry.falsePositives).padStart(6) +
        " | GPU " +
        entry.timings.total.medianMs.toFixed(2).padStart(7) +
        " ms",
    );
  }
  console.log(
    "\nCritère passe 1 : " +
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
