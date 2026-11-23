import process from "node:process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import { chromium } from "@playwright/test";
import * as Cesium from "cesium";
import { configureCesium } from "../src/cesium.js";

// Micro-banc measure-only du sampler 3D Tiles (ADR-0015). Aucun prototype dans
// src/ : un contexte WebGL2 indépendant, créé dans un onglet nu, exécute le BVH
// CPU avec une arithmétique double émulée (deux float32 par valeur). Le rapport
// compare classification, distance, upload, synchronisation et readback à
// l'oracle CPU. Ce banc ne qualification pas le gain intégré avec rendu Cesium.

configureCesium(Cesium);
const { Cartesian3, Matrix3 } = Cesium;
const { createTiles3DFirstHitSampler, createTiles3DProxyIndex } =
  await import("../src/core/Tiles3DOcclusion.js");
const { createAabbTree } = await import("../src/core/SpatialIndex.js");

const ORACLE_PATH =
  process.env.OPEN_SENSOR_TILES3D_ORACLE ||
  "docs/performance/runs/tiles3d-cpu-oracle.json";
const REPORT_PATH =
  process.env.OPEN_SENSOR_TILES3D_GPU_REPORT ||
  "docs/performance/runs/tiles3d-gpu-microbench.json";
const RUNS = Math.max(
  1,
  Number.parseInt(process.env.OPEN_SENSOR_TILES3D_GPU_RUNS || "5", 10),
);
const WARMUP = Math.max(
  1,
  Number.parseInt(process.env.OPEN_SENSOR_TILES3D_GPU_WARMUP || "2", 10),
);
const EXECUTABLE =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || chromium.executablePath();

const VERTEX_SHADER = `#version 300 es
precision highp float;

uniform sampler2D uProxies;
uniform sampler2D uRays;
uniform sampler2D uNodes;
uniform sampler2D uEntries;

out float v_result;

const int MAX_STACK = 32;
const int MAX_ITERATIONS = 512;
const int LEAF_SIZE = 4;

// Double émulé : chaque nombre est une paire (haute, basse) en float32.
vec2 dfAdd(vec2 a, vec2 b) {
  float s = a.x + b.x;
  float v = s - a.x;
  float e = (a.x - (s - v)) + (b.x - v);
  e += a.y + b.y;
  float hi = s + e;
  return vec2(hi, e - (hi - s));
}

vec2 dfSub(vec2 a, vec2 b) {
  return dfAdd(a, vec2(-b.x, -b.y));
}

vec2 dfSplit(float a) {
  float temp = 4097.0 * a;
  float hi = temp - (temp - a);
  return vec2(hi, a - hi);
}

vec2 dfMul(vec2 a, vec2 b) {
  vec2 as = dfSplit(a.x);
  vec2 bs = dfSplit(b.x);
  float p = a.x * b.x;
  float err = ((as.x * bs.x - p) + as.x * bs.y + as.y * bs.x) + as.y * bs.y;
  err += a.x * b.y + a.y * b.x;
  float hi = p + err;
  return vec2(hi, err - (hi - p));
}

vec2 dfDiv(vec2 a, vec2 b) {
  float q1 = a.x / b.x;
  vec2 r = dfSub(a, dfMul(b, vec2(q1, 0.0)));
  float q2 = r.x / b.x;
  r = dfSub(r, dfMul(b, vec2(q2, 0.0)));
  float q3 = r.x / b.x;
  return dfAdd(vec2(q1, 0.0), dfAdd(vec2(q2, 0.0), vec2(q3, 0.0)));
}

vec2 dfSqrt(vec2 a) {
  if (a.x <= 0.0) {
    return vec2(0.0);
  }
  vec2 y = vec2(sqrt(a.x), 0.0);
  for (int i = 0; i < 2; i++) {
    vec2 next = dfAdd(y, dfDiv(a, y));
    y = vec2(next.x * 0.5, next.y * 0.5);
  }
  return y;
}

vec2 dfAbs(vec2 a) {
  return a.x < 0.0 ? vec2(-a.x, -a.y) : a;
}

bool dfLess(vec2 a, vec2 b) {
  return a.x < b.x || (a.x == b.x && a.y < b.y);
}

bool dfGreater(vec2 a, vec2 b) {
  return a.x > b.x || (a.x == b.x && a.y > b.y);
}

bool dfLessEqual(vec2 a, vec2 b) {
  return !dfGreater(a, b);
}

bool dfGreaterEqual(vec2 a, vec2 b) {
  return !dfLess(a, b);
}

vec2 dfMax(vec2 a, vec2 b) {
  return dfGreater(a, b) ? a : b;
}

vec2 dfMin(vec2 a, vec2 b) {
  return dfLess(a, b) ? a : b;
}

vec2 dfProxy(int proxy, int pair, int component) {
  vec4 hi = texelFetch(uProxies, ivec2(pair, proxy), 0);
  vec4 lo = texelFetch(uProxies, ivec2(pair + 1, proxy), 0);
  return vec2(hi[component], lo[component]);
}

vec2 dfRay(int ray, int pair, int component) {
  vec4 hi = texelFetch(uRays, ivec2(pair, ray), 0);
  vec4 lo = texelFetch(uRays, ivec2(pair + 1, ray), 0);
  return vec2(hi[component], lo[component]);
}

vec2 dfNode(int node, int pair, int component) {
  vec4 hi = texelFetch(uNodes, ivec2(pair, node), 0);
  vec4 lo = texelFetch(uNodes, ivec2(pair + 1, node), 0);
  return vec2(hi[component], lo[component]);
}

bool dfGreaterEqualZero(vec2 value) {
  return !dfLess(value, vec2(0.0));
}

bool rayAabb(vec3 originHigh, vec3 originLow, vec3 directionHigh, vec3 directionLow, vec3 minimumHigh, vec3 minimumLow, vec3 maximumHigh, vec3 maximumLow, vec2 maximumRadius, out vec2 nearDistance) {
  vec2 near = vec2(0.0);
  vec2 far = maximumRadius;
  for (int axis = 0; axis < 3; axis++) {
    vec2 component = vec2(directionHigh[axis], directionLow[axis]);
    if (dfAbs(component).x < 1.0e-9) {
      if (originHigh[axis] < minimumHigh[axis] || originHigh[axis] > maximumHigh[axis]) {
        return false;
      }
      continue;
    }
    vec2 first = dfDiv(dfSub(vec2(minimumHigh[axis], minimumLow[axis]), vec2(originHigh[axis], originLow[axis])), component);
    vec2 second = dfDiv(dfSub(vec2(maximumHigh[axis], maximumLow[axis]), vec2(originHigh[axis], originLow[axis])), component);
    if (dfGreater(first, second)) {
      vec2 swap = first;
      first = second;
      second = swap;
    }
    near = dfMax(near, first);
    far = dfMin(far, second);
    if (dfGreater(near, far)) {
      return false;
    }
  }
  nearDistance = near;
  return true;
}

vec2 dotDf(vec3 aHigh, vec3 aLow, vec3 bHigh, vec3 bLow) {
  vec2 result = vec2(0.0);
  for (int axis = 0; axis < 3; axis++) {
    result = dfAdd(
      result,
      dfMul(vec2(aHigh[axis], aLow[axis]), vec2(bHigh[axis], bLow[axis]))
    );
  }
  return result;
}

vec2 sphereDistance(vec3 originHigh, vec3 originLow, vec3 directionHigh, vec3 directionLow, int proxy, vec2 maximumRadius) {
  vec3 centerHigh;
  vec3 centerLow;
  for (int axis = 0; axis < 3; axis++) {
    vec2 value = dfProxy(proxy, 0, axis);
    centerHigh[axis] = value.x;
    centerLow[axis] = value.y;
  }
  vec2 radius = dfProxy(proxy, 0, 3);
  vec3 offsetHigh;
  vec3 offsetLow;
  for (int axis = 0; axis < 3; axis++) {
    offsetHigh[axis] = originHigh[axis] - centerHigh[axis];
    offsetLow[axis] = originLow[axis] - centerLow[axis];
  }
  vec2 c = dfSub(dotDf(offsetHigh, offsetLow, offsetHigh, offsetLow), dfMul(radius, radius));
  vec2 b = dotDf(offsetHigh, offsetLow, directionHigh, directionLow);
  vec2 discriminant = dfSub(dfMul(b, b), c);
  if (dfLess(discriminant, vec2(0.0))) {
    return vec2(-1.0);
  }
  vec2 root = dfSqrt(discriminant);
  vec2 distance = dfSub(vec2(0.0), dfAdd(b, root));
  if (dfLessEqual(distance, vec2(0.0))) {
    if (dfLessEqual(c, vec2(0.0))) {
      return vec2(-1.0);
    }
    distance = dfSub(root, b);
  }
  if (!(dfGreater(distance, vec2(0.0)) && dfLessEqual(distance, maximumRadius))) {
    return vec2(-1.0);
  }
  return distance;
}

void obbLocal(
  int proxy,
  int row,
  vec3 originHigh,
  vec3 originLow,
  vec3 directionHigh,
  vec3 directionLow,
  out vec2 localOrigin,
  out vec2 localDirection
) {
  localOrigin = vec2(0.0);
  localDirection = vec2(0.0);
  for (int column = 0; column < 3; column++) {
    vec2 axisValue = dfProxy(proxy, 4 + 2 * column, row);
    vec2 centerValue = dfProxy(proxy, 2, column);
    vec2 offset = dfSub(
      vec2(originHigh[column], originLow[column]),
      centerValue
    );
    localOrigin = dfAdd(localOrigin, dfMul(axisValue, offset));
    localDirection = dfAdd(
      localDirection,
      dfMul(axisValue, vec2(directionHigh[column], directionLow[column]))
    );
  }
}

vec2 obbDistance(vec3 originHigh, vec3 originLow, vec3 directionHigh, vec3 directionLow, int proxy, vec2 maximumRadius) {
  vec2 localOriginX;
  vec2 localOriginY;
  vec2 localOriginZ;
  vec2 localDirectionX;
  vec2 localDirectionY;
  vec2 localDirectionZ;
  obbLocal(proxy, 0, originHigh, originLow, directionHigh, directionLow, localOriginX, localDirectionX);
  obbLocal(proxy, 1, originHigh, originLow, directionHigh, directionLow, localOriginY, localDirectionY);
  obbLocal(proxy, 2, originHigh, originLow, directionHigh, directionLow, localOriginZ, localDirectionZ);

  vec2 nearDistance = vec2(-1.0e30, 0.0);
  vec2 farDistance = vec2(1.0e30, 0.0);
  for (int axis = 0; axis < 3; axis++) {
    vec2 originValue = axis == 0 ? localOriginX : axis == 1 ? localOriginY : localOriginZ;
    vec2 directionValue = axis == 0 ? localDirectionX : axis == 1 ? localDirectionY : localDirectionZ;
    if (dfAbs(directionValue).x < 1.0e-12) {
      if (dfGreater(dfAbs(originValue), vec2(1.0, 0.0))) {
        return vec2(-1.0);
      }
      continue;
    }
    vec2 first = dfDiv(dfSub(vec2(-1.0, 0.0), originValue), directionValue);
    vec2 second = dfDiv(dfSub(vec2(1.0, 0.0), originValue), directionValue);
    nearDistance = dfMax(nearDistance, dfMin(first, second));
    farDistance = dfMin(farDistance, dfMax(first, second));
  }
  if (dfLess(farDistance, dfMax(nearDistance, vec2(0.0)))) {
    return vec2(-1.0);
  }
  vec2 distance = dfGreaterEqualZero(nearDistance) ? nearDistance : farDistance;
  if (dfGreater(distance, vec2(0.0)) && dfLessEqual(distance, maximumRadius)) {
    return distance;
  }
  return vec2(-1.0);
}

void main() {
  int ray = gl_VertexID;
  vec3 originHigh;
  vec3 originLow;
  vec3 directionHigh;
  vec3 directionLow;
  for (int axis = 0; axis < 3; axis++) {
    vec2 originValue = dfRay(ray, 0, axis);
    vec2 directionValue = dfRay(ray, 2, axis);
    originHigh[axis] = originValue.x;
    originLow[axis] = originValue.y;
    directionHigh[axis] = directionValue.x;
    directionLow[axis] = directionValue.y;
  }
  vec2 maximumRadius = dfRay(ray, 0, 3);

  // Rejeu fidèle du BVH CPU : ordre d'insertion, pile, arrêt anticipé du
  // visiteur et arithmétique double émulée pour les comparaisons sensibles.
  int stackNodes[MAX_STACK];
  vec2 stackNear[MAX_STACK];
  int stackSize = 1;
  stackNodes[0] = 0;
  stackNear[0] = vec2(0.0);
  vec2 closest = vec2(-1.0);
  bool terminated = false;

  for (int iteration = 0; iteration < MAX_ITERATIONS; iteration++) {
    if (stackSize <= 0 || terminated) {
      break;
    }
    int best = 0;
    for (int slot = 1; slot < stackSize; slot++) {
      if (dfLessEqual(stackNear[slot], stackNear[best])) {
        best = slot;
      }
    }
    int node = stackNodes[best];
    for (int slot = best; slot < stackSize - 1; slot++) {
      stackNodes[slot] = stackNodes[slot + 1];
      stackNear[slot] = stackNear[slot + 1];
    }
    stackSize--;

    vec3 minimumHigh;
    vec3 minimumLow;
    vec3 maximumHigh;
    vec3 maximumLow;
    for (int axis = 0; axis < 3; axis++) {
      vec2 minimumValue = dfNode(node, 0, axis);
      vec2 maximumValue = dfNode(node, 2, axis);
      minimumHigh[axis] = minimumValue.x;
      minimumLow[axis] = minimumValue.y;
      maximumHigh[axis] = maximumValue.x;
      maximumLow[axis] = maximumValue.y;
    }
    vec2 nodeNear = vec2(0.0);
    if (!rayAabb(originHigh, originLow, directionHigh, directionLow, minimumHigh, minimumLow, maximumHigh, maximumLow, maximumRadius, nodeNear)) {
      continue;
    }

    bool isLeaf = dfNode(node, 4, 2).x > 0.5;
    if (isLeaf) {
      int start = int(dfNode(node, 4, 0).x + 0.5);
      int count = int(dfNode(node, 4, 1).x + 0.5);
      int hitProxies[LEAF_SIZE];
      vec2 hitNear[LEAF_SIZE];
      int hitCount = 0;
      for (int offset = 0; offset < LEAF_SIZE; offset++) {
        if (offset >= count) {
          break;
        }
        int proxy = int(texelFetch(uEntries, ivec2(0, start + offset), 0).r + 0.5);
        vec3 sphereHigh;
        vec3 sphereLow;
        vec2 radius;
        for (int axis = 0; axis < 3; axis++) {
          vec2 value = dfProxy(proxy, 0, axis);
          sphereHigh[axis] = value.x;
          sphereLow[axis] = value.y;
        }
        radius = dfProxy(proxy, 0, 3);
        vec3 sphereMinimumHigh;
        vec3 sphereMinimumLow;
        vec3 sphereMaximumHigh;
        vec3 sphereMaximumLow;
        for (int axis = 0; axis < 3; axis++) {
          vec2 minimumValue = dfSub(vec2(sphereHigh[axis], sphereLow[axis]), radius);
          vec2 maximumValue = dfAdd(vec2(sphereHigh[axis], sphereLow[axis]), radius);
          sphereMinimumHigh[axis] = minimumValue.x;
          sphereMinimumLow[axis] = minimumValue.y;
          sphereMaximumHigh[axis] = maximumValue.x;
          sphereMaximumLow[axis] = maximumValue.y;
        }
        vec2 entryNear = vec2(0.0);
        if (rayAabb(originHigh, originLow, directionHigh, directionLow, sphereMinimumHigh, sphereMinimumLow, sphereMaximumHigh, sphereMaximumLow, maximumRadius, entryNear)) {
          hitProxies[hitCount] = proxy;
          hitNear[hitCount] = entryNear;
          hitCount++;
        }
      }
      for (int i = 1; i < hitCount; i++) {
        int proxy = hitProxies[i];
        vec2 near = hitNear[i];
        int previous = i - 1;
        while (previous >= 0 && dfGreater(hitNear[previous], near)) {
          hitProxies[previous + 1] = hitProxies[previous];
          hitNear[previous + 1] = hitNear[previous];
          previous--;
        }
        hitProxies[previous + 1] = proxy;
        hitNear[previous + 1] = near;
      }

      for (int i = 0; i < hitCount; i++) {
        vec2 near = hitNear[i];
        if (!dfLess(closest, vec2(-0.5)) && dfGreaterEqual(near, closest)) {
          terminated = true;
          break;
        }
        int proxy = hitProxies[i];
        vec2 distance = sphereDistance(originHigh, originLow, directionHigh, directionLow, proxy, maximumRadius);
        if (dfGreaterEqualZero(distance)) {
          vec2 refined = obbDistance(originHigh, originLow, directionHigh, directionLow, proxy, maximumRadius);
          if (dfLess(refined, vec2(0.0))) {
            continue;
          }
          distance = refined;
        }
        if (dfGreaterEqualZero(distance) && (dfLess(closest, vec2(-0.5)) || dfLess(distance, closest))) {
          closest = distance;
        }
        if (!dfLess(closest, vec2(-0.5)) && dfGreaterEqual(near, closest)) {
          terminated = true;
          break;
        }
      }
      continue;
    }

    int left = int(dfNode(node, 0, 3).x + 0.5);
    int right = int(dfNode(node, 2, 3).x + 0.5);
    for (int childIndex = 0; childIndex < 2; childIndex++) {
      int child = childIndex == 0 ? left : right;
      vec3 childMinimumHigh;
      vec3 childMinimumLow;
      vec3 childMaximumHigh;
      vec3 childMaximumLow;
      for (int axis = 0; axis < 3; axis++) {
        vec2 minimumValue = dfNode(child, 0, axis);
        vec2 maximumValue = dfNode(child, 2, axis);
        childMinimumHigh[axis] = minimumValue.x;
        childMinimumLow[axis] = minimumValue.y;
        childMaximumHigh[axis] = maximumValue.x;
        childMaximumLow[axis] = maximumValue.y;
      }
      vec2 childNear = vec2(0.0);
      if (stackSize < MAX_STACK && rayAabb(originHigh, originLow, directionHigh, directionLow, childMinimumHigh, childMinimumLow, childMaximumHigh, childMaximumLow, maximumRadius, childNear)) {
        stackNodes[stackSize] = child;
        stackNear[stackSize] = childNear;
        stackSize++;
      }
    }
  }

  v_result = closest.x;
  gl_Position = vec4(0.0, 0.0, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
out vec4 outColor;
void main() {
  outColor = vec4(1.0);
}
`;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? 0.5 * (sorted[middle - 1] + sorted[middle])
    : sorted[middle];
}

function summarize(values) {
  return {
    runs: values,
    medianMs: median(values),
    minMs: Math.min(...values),
    maxMs: Math.max(...values),
  };
}

function writeGroups(target, groups) {
  groups.forEach((group, groupIndex) => {
    const base = groupIndex * 8;
    group.forEach((value, component) => {
      target[base + component] = Math.fround(value);
    });
    group.forEach((value, component) => {
      target[base + 4 + component] = value - Math.fround(value);
    });
  });
}

function local(value, reference) {
  return value - reference;
}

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

export function buildBvh(dataset, reference) {
  const byId = new Map(
    dataset.proxies.map((proxy, index) => [proxy.id, index]),
  );
  const entries = dataset.insertionOrder.map((id) => {
    const index = byId.get(id);
    const proxy = dataset.proxies[index];
    const center = proxy.sphere.center;
    const radius = proxy.sphere.radius;
    return {
      item: index,
      minimum: {
        x: center[0] - radius,
        y: center[1] - radius,
        z: center[2] - radius,
      },
      maximum: {
        x: center[0] + radius,
        y: center[1] + radius,
        z: center[2] + radius,
      },
    };
  });
  const tree = createAabbTree(entries, { leafSize: 4 });
  if (!tree) {
    throw new Error(`BVH vide pour ${dataset.name}.`);
  }
  const nodes = [];
  const flatEntries = [];
  function serialize(node) {
    const index = nodes.length;
    nodes.push(node);
    if (node.entries) {
      node.entryStart = flatEntries.length;
      node.entryCount = node.entries.length;
      node.leftIndex = -1;
      node.rightIndex = -1;
      for (const entry of node.entries) {
        flatEntries.push(entry.item);
      }
    } else {
      node.entryStart = 0;
      node.entryCount = 0;
      node.leftIndex = serialize(node.left);
      node.rightIndex = serialize(node.right);
    }
    return index;
  }
  serialize(tree.root);

  const nodeData = new Float32Array(nodes.length * 6 * 4);
  nodes.forEach((node, index) => {
    writeGroups(nodeData.subarray(index * 24, index * 24 + 24), [
      [
        local(node.minimum.x, reference[0]),
        local(node.minimum.y, reference[1]),
        local(node.minimum.z, reference[2]),
        node.leftIndex,
      ],
      [
        local(node.maximum.x, reference[0]),
        local(node.maximum.y, reference[1]),
        local(node.maximum.z, reference[2]),
        node.rightIndex,
      ],
      [node.entryStart, node.entryCount, node.entries ? 1 : 0, 0],
    ]);
  });
  const entryData = new Float32Array(flatEntries.length * 4);
  flatEntries.forEach((proxyIndex, index) => {
    entryData[index * 4] = proxyIndex;
  });
  return {
    nodes: Array.from(nodeData),
    nodeCount: nodes.length,
    entries: Array.from(entryData),
    entryCount: flatEntries.length,
  };
}

function buildGpuPayload(dataset) {
  const reference = dataset.rays[0].origin;
  const proxyCount = dataset.proxies.length;
  const rayCount = dataset.rays.length;
  const proxies = new Float32Array(proxyCount * 10 * 4);
  const rays = new Float32Array(rayCount * 4 * 4);

  dataset.proxies.forEach((proxy, index) => {
    const columns = inverseColumns(proxy);
    writeGroups(proxies.subarray(index * 40, index * 40 + 40), [
      [
        local(proxy.sphere.center[0], reference[0]),
        local(proxy.sphere.center[1], reference[1]),
        local(proxy.sphere.center[2], reference[2]),
        proxy.sphere.radius,
      ],
      [
        local(proxy.obb.center[0], reference[0]),
        local(proxy.obb.center[1], reference[1]),
        local(proxy.obb.center[2], reference[2]),
        0,
      ],
      [columns[0][0], columns[0][1], columns[0][2], 0],
      [columns[1][0], columns[1][1], columns[1][2], 0],
      [columns[2][0], columns[2][1], columns[2][2], 0],
    ]);
  });

  dataset.rays.forEach((ray, index) => {
    writeGroups(rays.subarray(index * 16, index * 16 + 16), [
      [
        local(ray.origin[0], reference[0]),
        local(ray.origin[1], reference[1]),
        local(ray.origin[2], reference[2]),
        ray.maximumRadius,
      ],
      [ray.direction[0], ray.direction[1], ray.direction[2], 0],
    ]);
  });

  return {
    name: dataset.name,
    proxyCount,
    rayCount,
    reference,
    proxies: Array.from(proxies),
    rays: Array.from(rays),
    ...buildBvh(dataset, reference),
  };
}

function measureCpu(dataset, runs) {
  const byId = new Map(dataset.proxies.map((proxy) => [proxy.id, proxy]));
  const index = createTiles3DProxyIndex();
  for (const id of dataset.insertionOrder) {
    const proxy = byId.get(id);
    index.add({
      boundingSphere: {
        center: Cartesian3.fromArray(proxy.sphere.center),
        radius: proxy.sphere.radius,
      },
      orientedBoundingBox: {
        center: Cartesian3.fromArray(proxy.obb.center),
        halfAxes: Matrix3.fromArray(proxy.obb.columns.flat()),
      },
    });
  }
  const sampler = createTiles3DFirstHitSampler(index);
  const rays = dataset.rays.map((ray) => ({
    origin: Cartesian3.fromArray(ray.origin),
    direction: Cartesian3.fromArray(ray.direction),
    maximumRadius: ray.maximumRadius,
  }));

  function dispatch() {
    for (let i = 0; i < rays.length; i++) {
      sampler(rays[i].origin, rays[i].direction, rays[i].maximumRadius);
    }
  }

  for (let i = 0; i < WARMUP; i++) {
    dispatch();
  }
  const durations = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    dispatch();
    durations.push(performance.now() - start);
  }
  index.clear();
  return summarize(durations);
}

function compare(dataset, gpuValues) {
  let classificationMismatches = 0;
  let distanceMismatches = 0;
  let maxAbsoluteError = 0;
  const errors = [];
  const hits = [];
  const mismatchExamples = [];

  for (let i = 0; i < dataset.expectedDistances.length; i++) {
    const expected = dataset.expectedDistances[i];
    const raw = gpuValues[i];
    const actual = Number.isFinite(raw) && raw > 0.0 ? raw : null;
    if ((expected === null) !== (actual === null)) {
      classificationMismatches++;
      continue;
    }
    if (expected === null) {
      continue;
    }
    const error = Math.abs(actual - expected);
    const tolerance = Math.max(1e-3, 1e-5 * expected);
    errors.push(error);
    hits.push({ error, tolerance });
    if (error > tolerance) {
      distanceMismatches++;
      if (mismatchExamples.length < 12) {
        mismatchExamples.push({
          ray: i,
          cpuDistance: expected,
          gpuDistance: actual,
          error,
          tolerance,
        });
      }
    }
    if (error > maxAbsoluteError) {
      maxAbsoluteError = error;
    }
  }

  const sorted = [...errors].sort((a, b) => a - b);
  const p95 =
    sorted.length > 0
      ? sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)]
      : 0;
  const maxRatio = hits.reduce(
    (current, entry) => Math.max(current, entry.error / entry.tolerance),
    0,
  );

  return {
    raysCompared: dataset.expectedDistances.length,
    classificationMismatches,
    distanceMismatches,
    maxAbsoluteErrorMeters: maxAbsoluteError,
    p95AbsoluteErrorMeters: p95,
    maxErrorOverTolerance: maxRatio,
    mismatchExamples,
    pass: classificationMismatches === 0 && distanceMismatches === 0,
  };
}

async function runBrowser(payloads, runs) {
  const browser = await chromium.launch({
    headless: true,
    executablePath: EXECUTABLE,
    args: ["--use-gl=angle", "--use-angle=swiftshader"],
  });
  try {
    const page = await browser.newPage();
    await page.setContent("<canvas id='gpu' width='8' height='8'></canvas>");
    return await page.evaluate(
      async ({ vertexSource, fragmentSource, datasets, runCount }) => {
        const canvas = document.getElementById("gpu");
        const creationStart = performance.now();
        const gl = canvas.getContext("webgl2", {
          antialias: false,
          depth: false,
          stencil: false,
          preserveDrawingBuffer: false,
        });
        if (!gl) {
          throw new Error("WebGL2 indisponible dans le micro-banc.");
        }
        const contextCreationMs = performance.now() - creationStart;
        const debugInfo = gl.getExtension("WEBGL_debug_renderer_info");
        const timerExtension = gl.getExtension(
          "EXT_disjoint_timer_query_webgl2",
        );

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

        const compileStart = performance.now();
        const vertexShader = compile(gl.VERTEX_SHADER, vertexSource);
        const fragmentShader = compile(gl.FRAGMENT_SHADER, fragmentSource);
        const program = gl.createProgram();
        gl.attachShader(program, vertexShader);
        gl.attachShader(program, fragmentShader);
        gl.transformFeedbackVaryings(
          program,
          ["v_result"],
          gl.SEPARATE_ATTRIBS,
        );
        gl.linkProgram(program);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
          throw new Error(gl.getProgramInfoLog(program) || "Liaison échouée");
        }
        const compileMs = performance.now() - compileStart;
        gl.useProgram(program);

        gl.uniform1i(gl.getUniformLocation(program, "uProxies"), 0);
        gl.uniform1i(gl.getUniformLocation(program, "uRays"), 1);
        gl.uniform1i(gl.getUniformLocation(program, "uNodes"), 2);
        gl.uniform1i(gl.getUniformLocation(program, "uEntries"), 3);

        const feedback = gl.createTransformFeedback();
        const outputBuffer = gl.createBuffer();
        gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, feedback);
        gl.enable(gl.RASTERIZER_DISCARD);

        function createFloatTexture(unit, width, height, values) {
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
          const proxyTexture = createFloatTexture(
            0,
            10,
            dataset.proxyCount,
            dataset.proxies,
          );
          const rayTexture = createFloatTexture(
            1,
            4,
            dataset.rayCount,
            dataset.rays,
          );
          const nodeTexture = createFloatTexture(
            2,
            6,
            dataset.nodeCount,
            dataset.nodes,
          );
          const entryTexture = createFloatTexture(
            3,
            1,
            dataset.entryCount,
            dataset.entries,
          );
          const uploadMs = performance.now() - uploadStart;

          gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, outputBuffer);
          gl.bufferData(
            gl.TRANSFORM_FEEDBACK_BUFFER,
            dataset.rayCount * 4,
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
            const values = new Float32Array(dataset.rayCount);
            gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, values);
            const readbackMs = performance.now() - readbackStart;
            return { dispatchMs, finishMs, readbackMs, values };
          }

          execute();

          const runs = [];
          let gpuValues = null;
          for (let i = 0; i < runCount; i++) {
            let query = null;
            if (timerExtension) {
              query = gl.createQuery();
              gl.beginQuery(timerExtension.TIME_ELAPSED_EXT, query);
            }
            const executed = execute();
            let gpuMs = null;
            if (timerExtension) {
              gl.endQuery(timerExtension.TIME_ELAPSED_EXT);
              for (let attempt = 0; attempt < 20; attempt++) {
                if (gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) {
                  const disjoint = gl.getParameter(
                    timerExtension.GPU_DISJOINT_EXT,
                  );
                  gpuMs = disjoint
                    ? null
                    : gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6;
                  break;
                }
                await new Promise((resolve) => requestAnimationFrame(resolve));
              }
              gl.deleteQuery(query);
            }
            gpuValues = Array.from(executed.values);
            runs.push({
              dispatchMs: executed.dispatchMs,
              finishMs: executed.finishMs,
              readbackMs: executed.readbackMs,
              gpuMs,
            });
          }

          for (const texture of [
            proxyTexture,
            rayTexture,
            nodeTexture,
            entryTexture,
          ]) {
            gl.deleteTexture(texture);
          }
          results.push({
            name: dataset.name,
            uploadMs,
            uploadedBytes:
              dataset.proxyCount * 10 * 4 * 4 +
              dataset.rayCount * 4 * 4 * 4 +
              dataset.nodeCount * 6 * 4 * 4 +
              dataset.entryCount * 4,
            runs,
            gpuValues,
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
            timerQuery: !!timerExtension,
            contextCreationMs,
            compileMs,
          },
          datasets: results,
        };
      },
      {
        vertexSource: VERTEX_SHADER,
        fragmentSource: FRAGMENT_SHADER,
        datasets: payloads,
        runCount: RUNS,
      },
    );
  } finally {
    await browser.close();
  }
}

function aggregateTimings(runs) {
  const dispatch = summarize(
    runs.map((run) => run.dispatchMs).filter(Number.isFinite),
  );
  const finish = summarize(
    runs.map((run) => run.finishMs).filter(Number.isFinite),
  );
  const readback = summarize(
    runs.map((run) => run.readbackMs).filter(Number.isFinite),
  );
  const gpu = summarize(
    runs.map((run) => run.gpuMs).filter((value) => Number.isFinite(value)),
  );
  const totals = runs.map(
    (run) => run.dispatchMs + run.finishMs + run.readbackMs,
  );
  return {
    dispatch,
    finish,
    readback,
    gpu: gpu.runs.length > 0 ? gpu : null,
    total: summarize(totals),
  };
}

async function main() {
  const oracle = JSON.parse(readFileSync(ORACLE_PATH, "utf8"));
  const payloads = oracle.datasets.map((dataset) => buildGpuPayload(dataset));
  const browserResult = await runBrowser(payloads, RUNS);

  const datasets = oracle.datasets.map((dataset, index) => {
    const gpuResult = browserResult.datasets[index];
    const cpu = measureCpu(dataset, RUNS);
    return {
      name: dataset.name,
      proxyCount: dataset.proxyCount,
      rayCount: dataset.rayCount,
      inputHash: dataset.inputHash,
      referenceOrigin: payloads[index].reference,
      cpuSampler: cpu,
      gpu: {
        uploadMs: gpuResult.uploadMs,
        uploadedBytes: gpuResult.uploadedBytes,
        timings: aggregateTimings(gpuResult.runs),
      },
      oracle: compare(dataset, gpuResult.gpuValues),
    };
  });

  const totalCpuMs = datasets.reduce(
    (sum, entry) => sum + entry.cpuSampler.medianMs,
    0,
  );
  const totalGpuMs = datasets.reduce(
    (sum, entry) => sum + entry.gpu.timings.total.medianMs,
    0,
  );
  const netGainPercent =
    totalCpuMs > 0 ? (100.0 * (totalCpuMs - totalGpuMs)) / totalCpuMs : 0;
  const allPass = datasets.every((entry) => entry.oracle.pass);

  const report = {
    recordedAt: new Date().toISOString(),
    source: "scripts/tiles3d-gpu-microbench.mjs",
    invariant:
      "ADR-0015 : le CPU reste la référence ; le micro-banc est measure-only et ne modifie pas src/.",
    environment: {
      node: process.version,
      browserExecutable: EXECUTABLE,
      browserArguments: ["--use-gl=angle", "--use-angle=swiftshader"],
      doubleEmulation: "deux float32 par valeur (paire haute/basse), sans FMA",
      ...browserResult.environment,
    },
    methodology: [
      "Jeux et distances CPU lus depuis l'oracle archivé, sans recalcul ni ajustement.",
      "Noyau WebGL2 en transform feedback, un vertex par rayon, rejeu du BVH CPU dans l'ordre d'insertion archivé, avec la même pile et le même arrêt anticipé du visiteur.",
      "Chaque valeur double est encodée en deux float32 ; addition, soustraction, multiplication, division et racine sont émulées en double-float pour réduire les bascules de comparaison.",
      "Upload, dispatch, gl.finish(), readback et horloge GPU optionnelle mesurés séparément ; compilation exclue des totaux.",
      "Le gain calculé ici concerne le sampler isolé, hors rendu Cesium : il ne satisfait pas seul le critère intégré de l'ADR-0015.",
    ],
    criterion: {
      classification: "zéro désaccord hit / pas de hit",
      distance: "max(1e-3 m, 1e-5 x distance CPU)",
      integratedNetGain: "≥ 25 % avec rendu Cesium actif, non mesuré ici",
    },
    runsPerDataset: RUNS,
    cpuWarmupRuns: WARMUP,
    gpuWarmupRuns: 1,
    datasets,
    summary: {
      datasetCount: datasets.length,
      rayCount: datasets.reduce((sum, entry) => sum + entry.rayCount, 0),
      classificationMismatches: datasets.reduce(
        (sum, entry) => sum + entry.oracle.classificationMismatches,
        0,
      ),
      distanceMismatches: datasets.reduce(
        (sum, entry) => sum + entry.oracle.distanceMismatches,
        0,
      ),
      cpuSamplerMedianMs: totalCpuMs,
      gpuSamplerMedianMs: totalGpuMs,
      isolatedSpeedup: totalGpuMs > 0 ? totalCpuMs / totalGpuMs : null,
      isolatedNetGainPercent: netGainPercent,
      oraclePass: allPass,
      integratedCriterionEvaluated: false,
    },
  };

  mkdirSync(dirname(REPORT_PATH), { recursive: true });
  writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2) + "\n");

  for (const entry of datasets) {
    console.log(
      entry.name.padEnd(22) +
        " CPU " +
        entry.cpuSampler.medianMs.toFixed(2).padStart(8) +
        " ms | GPU " +
        entry.gpu.timings.total.medianMs.toFixed(2).padStart(8) +
        " ms | divergences " +
        entry.oracle.classificationMismatches +
        "/" +
        entry.oracle.distanceMismatches,
    );
  }
  console.log(
    "\nOracle : " +
      (allPass ? "OK" : "ÉCHEC") +
      " | gain isolé : " +
      netGainPercent.toFixed(1) +
      " % | rapport : " +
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
