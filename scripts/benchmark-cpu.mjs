import process from "node:process";
import * as Cesium from "cesium";
import { configureCesium } from "../src/cesium.js";

// Injection explicite avant l’import dynamique des modules de la bibliothèque.
configureCesium(Cesium);

const {
  Cartesian3,
  Color,
  ConstantPositionProperty,
  Event,
  JulianDate,
  Matrix3,
  Matrix4,
  Transforms,
} = Cesium;
const { DetailedSensor } = await import("../src/core/DetailedSensor.js");
const { SensorManager } = await import("../src/core/SensorManager.js");
const { createSpatialHashGrid, createAabbTree } =
  await import("../src/core/SpatialIndex.js");
const { createTerrainHeightField } =
  await import("../src/core/TerrainHeightField.js");
const { createTerrainSampler } =
  await import("../src/core/TerrainOcclusion.js");

const reportPath = process.env.OPEN_SENSOR_CPU_REPORT;
const repetitions = 3;
const sensorCounts = [100, 500];
const fullBudgetMs = 1e7;
const occluderCount = 20;

// Scénarios « samplers réels » : même protocole que le banc de référence, mais
// avec les fabriques de production pour le relief et les proxies 3D Tiles. La
// géométrie est celle d'un senseur nadiral à 12 km, au-dessus d'un champ de
// hauteurs de 33 km de côté : les samplers produisent donc de vrais hits dans
// la portée du senseur.
const scenarioOriginHeight = 12000.0;
const scenarioMaximumRadius = 900000.0;
const scenarioTerrainWidth = 96;
const scenarioTerrainHeight = 96;
const scenarioTileCount = 200;
const scenarioDefinitions = [
  {
    id: "reference",
    terrain: false,
    tiles3D: false,
    excludedCount: 0,
    cellSizeFactor: 1,
  },
  {
    id: "terrain",
    terrain: true,
    tiles3D: false,
    excludedCount: 0,
    cellSizeFactor: 1,
  },
  {
    id: "tiles3d",
    terrain: false,
    tiles3D: true,
    excludedCount: 0,
    cellSizeFactor: 1,
  },
  {
    id: "combined",
    terrain: true,
    tiles3D: true,
    excludedCount: 0,
    cellSizeFactor: 1,
  },
  {
    id: "exclusions",
    terrain: true,
    tiles3D: true,
    excludedCount: Math.floor(occluderCount / 2),
    cellSizeFactor: 1,
  },
  {
    id: "cellSize-half",
    terrain: false,
    tiles3D: false,
    excludedCount: 0,
    cellSizeFactor: 0.5,
  },
  {
    id: "cellSize-double",
    terrain: false,
    tiles3D: false,
    excludedCount: 0,
    cellSizeFactor: 2,
  },
];

function elapsedMs(fn) {
  const start = process.hrtime.bigint();
  fn();
  return Number(process.hrtime.bigint() - start) / 1_000_000;
}

function average(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

function summarize(values) {
  return {
    runs: values,
    avgMs: average(values),
    medianMs: median(values),
    minMs: Math.min(...values),
    maxMs: Math.max(...values),
  };
}

function summarizeBytes(values) {
  return {
    runs: values,
    avgBytes: average(values),
    medianBytes: median(values),
    minBytes: Math.min(...values),
    maxBytes: Math.max(...values),
  };
}

function warmup(fn) {
  fn();
}

function measureWithHeap(fn) {
  if (typeof global.gc === "function") {
    global.gc();
  }
  const before = process.memoryUsage().heapUsed;
  const durationMs = elapsedMs(fn);
  const after = process.memoryUsage().heapUsed;
  return { durationMs, heapDeltaBytes: after - before };
}

function makeOccluder(id, position, halfSize) {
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

function occluderPosition(index) {
  return Cartesian3.fromDegrees(-75.0, 40.0, 1201000.0 + index * 50000.0);
}

function makeOccluders() {
  const occluders = [];
  for (let i = 0; i < occluderCount; i++) {
    occluders.push(makeOccluder(`occluder-${i}`, occluderPosition(i), 400.0));
  }
  return occluders;
}

function makeOccluderEntity(index) {
  const position = occluderPosition(index);
  return {
    id: `occluder-${index}`,
    definitionChanged: new Event(),
    position: new ConstantPositionProperty(position),
    computeModelMatrix: () => Transforms.eastNorthUpToFixedFrame(position),
    box: {
      dimensions: new Cartesian3(800.0, 800.0, 800.0),
      material: { color: Color.WHITE },
    },
  };
}

function scenarioOrigin() {
  return Cartesian3.fromDegrees(-75.0, 40.0, scenarioOriginHeight);
}

// Repère local du senseur nadiral : nord, est, bas. La colonne d'axe est le
// bas, ce qui donne une rotation directe (nord × est = -haut).
function scenarioModelMatrix(origin) {
  const enu = Transforms.eastNorthUpToFixedFrame(origin);
  const east = Matrix4.getColumn(enu, 0, new Cartesian3());
  const north = Matrix4.getColumn(enu, 1, new Cartesian3());
  const up = Matrix4.getColumn(enu, 2, new Cartesian3());
  const rotation = new Matrix3(
    north.x,
    east.x,
    -up.x,
    north.y,
    east.y,
    -up.y,
    north.z,
    east.z,
    -up.z,
  );
  return Matrix4.fromRotationTranslation(rotation, origin, new Matrix4());
}

function makeScenarioOccluderEntity(index) {
  const position = Cartesian3.fromDegrees(-75.0, 40.0, 2000.0 + index * 400.0);
  return {
    id: `scenario-occluder-${index}`,
    definitionChanged: new Event(),
    position: new ConstantPositionProperty(position),
    computeModelMatrix: () => Transforms.eastNorthUpToFixedFrame(position),
    box: {
      dimensions: new Cartesian3(800.0, 800.0, 800.0),
      material: { color: Color.WHITE },
    },
  };
}

function makeScenarioSensor(id, origin, modelMatrix, index, cellSizeFactor) {
  const sensor = DetailedSensor.conic({
    id,
    zMin: 0.0,
    zMax: scenarioMaximumRadius,
    maximumRadius: scenarioMaximumRadius,
    modelMatrix,
    outerHalfAngle: 0.32 + (index % 10) * 0.01,
  });
  // Formule effective de `_beginScan()` : `max(1, bounds.radius * 0.25)`.
  const effectiveCellSize = Math.max(1.0, sensor.bounds.radius * 0.25);
  sensor.cellSize = effectiveCellSize * cellSizeFactor;
  return { sensor, effectiveCellSize };
}

function makeScenarioTerrainField() {
  const centerLongitude = Cesium.Math.toRadians(-75.0);
  const centerLatitude = Cesium.Math.toRadians(40.0);
  const halfSpan = 0.15;
  const heights = new Float64Array(
    scenarioTerrainWidth * scenarioTerrainHeight,
  );
  for (let j = 0; j < scenarioTerrainHeight; j++) {
    const v = j / (scenarioTerrainHeight - 1);
    for (let i = 0; i < scenarioTerrainWidth; i++) {
      const u = i / (scenarioTerrainWidth - 1);
      const crest = 0.5 + 0.15 * Math.sin(4.0 * Math.PI * u);
      const ridge = 600.0 * Math.exp(-Math.pow((v - crest) / 0.08, 2.0));
      const peak =
        900.0 *
        Math.exp(-(Math.pow(u - 0.7, 2.0) + Math.pow(v - 0.3, 2.0)) / 0.004);
      const index = j * scenarioTerrainWidth + i;
      // Quelques tuiles non chargées : la max-pyramid doit rester conservative.
      heights[index] = (i * 7 + j * 11) % 97 === 0 ? NaN : 40.0 + ridge + peak;
    }
  }
  return createTerrainHeightField({
    rectangle: {
      west: centerLongitude - halfSpan,
      east: centerLongitude + halfSpan,
      south: centerLatitude - halfSpan,
      north: centerLatitude + halfSpan,
    },
    width: scenarioTerrainWidth,
    height: scenarioTerrainHeight,
    heights,
  });
}

function makeScenarioTiles(origin) {
  const enu = Transforms.eastNorthUpToFixedFrame(origin);
  const tiles = [];
  for (let i = 0; i < scenarioTileCount; i++) {
    const angle = i * Math.PI * (3.0 - Math.sqrt(5.0));
    const horizontal =
      1500.0 + 8000.0 * Math.sqrt((i + 0.5) / scenarioTileCount);
    const local = new Cartesian3(
      horizontal * Math.cos(angle),
      horizontal * Math.sin(angle),
      -2500.0 - (i % 6) * 1000.0,
    );
    const center = Matrix4.multiplyByPoint(enu, local, new Cartesian3());
    const radius = 500.0 + (i % 4) * 150.0;
    tiles.push({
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
  return tiles;
}

function makeSensor(id, occluders, index, type = "conic") {
  const origin = Cartesian3.fromDegrees(-75.0, 40.0, 1200000.0);
  const target = Cartesian3.fromDegrees(-75.0, 40.0, 1300000.0);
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
  const rotation = new Matrix3(
    right.x,
    trueUp.x,
    axis.x,
    right.y,
    trueUp.y,
    axis.y,
    right.z,
    trueUp.z,
    axis.z,
  );
  const modelMatrix = Matrix4.fromRotationTranslation(
    rotation,
    origin,
    new Matrix4(),
  );
  const maximumRadius = 900000.0;
  const halfAngle = 0.32 + (index % 10) * 0.01;
  const options = {
    id,
    zMin: 0.0,
    zMax: maximumRadius,
    maximumRadius,
    modelMatrix,
  };
  let sensor;
  if (type === "antenna") {
    sensor = DetailedSensor.antenna(
      Object.assign(options, {
        horizontalHalfAngle: halfAngle,
        verticalHalfAngle: (32.5 * Math.PI) / 180.0,
        sideLobeCount: 1,
        sideLobeRatio: 0.35,
        frontToBackRatio: 0.25,
      }),
    );
  } else if (type === "omni") {
    sensor = DetailedSensor.omni(
      Object.assign(options, { verticalHalfAngle: Math.PI / 6.0 }),
    );
  } else {
    sensor = DetailedSensor.conic(
      Object.assign(options, { outerHalfAngle: halfAngle }),
    );
  }
  sensor.setOccluders(occluders);
  return sensor;
}

function makeSensors(count, type = "conic") {
  const occluders = makeOccluders();
  const sensors = [];
  for (let i = 0; i < count; i++) {
    sensors.push(
      makeSensor(
        type === "conic" ? `cpu-${i}` : `cpu-${type}-${i}`,
        occluders,
        i,
        type,
      ),
    );
  }
  return sensors;
}

function aggregateStats(sensors) {
  return sensors.reduce(
    (total, sensor) => ({
      rays: total.rays + sensor._stats.rays,
      candidates: total.candidates + sensor._stats.candidates,
      vertices: total.vertices + (sensor._mesh.vertexCount || 0),
      triangles: total.triangles + (sensor._mesh.triangleCount || 0),
    }),
    { rays: 0, candidates: 0, vertices: 0, triangles: 0 },
  );
}

// Décomposition des phases sans modifier la production : des wrappers locaux
// sont posés sur les méthodes privées des instances puis retirés dans un
// `finally`. Le surcoût des wrappers est consigné avec le total instrumenté.
function timedAccumulate(accum, key, fn) {
  const start = process.hrtime.bigint();
  const value = fn();
  accum[key] += Number(process.hrtime.bigint() - start) / 1_000_000;
  return value;
}

function measurePhases(sensors, runUpdate, manager) {
  const accum = {
    totalMs: 0,
    beginScanMs: 0,
    firstHitMs: 0,
    finalizeMeshMs: 0,
    raycastMs: 0,
    raycastCalls: 0,
    terrainSamplerMs: 0,
    terrainSamplerCalls: 0,
    tiles3DSamplerMs: 0,
    tiles3DSamplerCalls: 0,
  };
  const restores = [];

  // Le manager réapplique son sampler 3D Tiles à chaque `update()`. Une seule
  // fonction enveloppée, partagée par le manager et les senseurs, évite qu'un
  // wrapper posé sur une instance soit écrasé et déclenche une invalidation.
  const samplerOriginals = sensors.map((sensor) => ({
    sensor,
    terrain: sensor._terrainSampler,
    tiles: sensor._tiles3DSampler,
  }));
  const terrainOriginal = samplerOriginals.find(
    (entry) => typeof entry.terrain === "function",
  )?.terrain;
  const managerTilesOriginal = manager ? manager._tiles3DSampler : undefined;
  const tilesOriginal =
    typeof managerTilesOriginal === "function"
      ? managerTilesOriginal
      : samplerOriginals.find((entry) => typeof entry.tiles === "function")
          ?.tiles;

  if (typeof terrainOriginal === "function") {
    const wrapped = function () {
      accum.terrainSamplerCalls++;
      return timedAccumulate(accum, "terrainSamplerMs", () =>
        terrainOriginal.apply(this, arguments),
      );
    };
    for (const entry of samplerOriginals) {
      if (typeof entry.terrain === "function") {
        entry.sensor._terrainSampler = wrapped;
      }
    }
  }
  if (typeof tilesOriginal === "function") {
    const wrapped = function () {
      accum.tiles3DSamplerCalls++;
      return timedAccumulate(accum, "tiles3DSamplerMs", () =>
        tilesOriginal.apply(this, arguments),
      );
    };
    for (const entry of samplerOriginals) {
      if (typeof entry.tiles === "function") {
        entry.sensor._tiles3DSampler = wrapped;
      }
    }
    if (manager) {
      manager._tiles3DSampler = wrapped;
    }
  }

  for (const sensor of sensors) {
    const originalBeginScan = sensor._beginScan;
    const originalFirstHit = sensor._firstHit;
    const originalFinalizeMesh = sensor._finalizeMesh;

    sensor._beginScan = function () {
      const result = timedAccumulate(accum, "beginScanMs", () =>
        originalBeginScan.call(this),
      );
      const tree = this._scan && this._scan.tree;
      if (tree && tree.raycast && !tree.__benchmarkWrapped) {
        const originalRaycast = tree.raycast;
        tree.raycast = function () {
          accum.raycastCalls++;
          return timedAccumulate(accum, "raycastMs", () =>
            originalRaycast.apply(this, arguments),
          );
        };
        tree.__benchmarkWrapped = true;
      }
      return result;
    };
    sensor._firstHit = function (direction, maxT, skipId) {
      return timedAccumulate(accum, "firstHitMs", () =>
        originalFirstHit.call(this, direction, maxT, skipId),
      );
    };
    sensor._finalizeMesh = function () {
      return timedAccumulate(accum, "finalizeMeshMs", () =>
        originalFinalizeMesh.call(this),
      );
    };
    restores.push(function () {
      sensor._beginScan = originalBeginScan;
      sensor._firstHit = originalFirstHit;
      sensor._finalizeMesh = originalFinalizeMesh;
    });
  }

  try {
    accum.totalMs = elapsedMs(runUpdate);
  } finally {
    for (const restore of restores) {
      restore();
    }
    if (manager && typeof tilesOriginal === "function") {
      manager._tiles3DSampler = managerTilesOriginal;
    }
    for (const entry of samplerOriginals) {
      entry.sensor._terrainSampler = entry.terrain;
      entry.sensor._tiles3DSampler = entry.tiles;
    }
  }

  const cleanTotalMs = accum.totalMs;
  const rayLoopMs = Math.max(
    0,
    cleanTotalMs - accum.beginScanMs - accum.firstHitMs - accum.finalizeMeshMs,
  );
  return {
    beginScanMs: Number(accum.beginScanMs.toFixed(3)),
    rayLoopMs: Number(rayLoopMs.toFixed(3)),
    firstHitMs: Number(accum.firstHitMs.toFixed(3)),
    raycastMs: Number(accum.raycastMs.toFixed(3)),
    raycastCalls: accum.raycastCalls,
    finalizeMeshMs: Number(accum.finalizeMeshMs.toFixed(3)),
    terrainSamplerMs: Number(accum.terrainSamplerMs.toFixed(3)),
    terrainSamplerCalls: accum.terrainSamplerCalls,
    tiles3DSamplerMs: Number(accum.tiles3DSamplerMs.toFixed(3)),
    tiles3DSamplerCalls: accum.tiles3DSamplerCalls,
    instrumentedTotalMs: Number(cleanTotalMs.toFixed(3)),
  };
}

function measureDetailedSensorUpdate(count) {
  const sensors = makeSensors(count);
  warmup(() => {
    sensors.forEach((sensor) => sensor.update(fullBudgetMs));
  });
  const durations = [];
  const heapDeltas = [];
  let stats;
  for (let run = 0; run < repetitions; run++) {
    sensors.forEach((sensor) => sensor._invalidate());
    const measurement = measureWithHeap(() => {
      for (const sensor of sensors) {
        sensor.update(fullBudgetMs);
      }
    });
    durations.push(measurement.durationMs);
    heapDeltas.push(measurement.heapDeltaBytes);
    stats = aggregateStats(sensors);
  }

  sensors.forEach((sensor) => sensor._invalidate());
  const phases = measurePhases(sensors, () => {
    for (const sensor of sensors) {
      sensor.update(fullBudgetMs);
    }
  });
  phases.wrapperOverhead = Number(
    (phases.instrumentedTotalMs / median(durations)).toFixed(3),
  );
  for (const sensor of sensors) {
    sensor.destroy();
  }

  return {
    timing: summarize(durations),
    heapDeltaBytes: summarizeBytes(heapDeltas.map(Number)),
    stats,
    candidatesPerRay: stats.rays > 0 ? stats.candidates / stats.rays : 0,
    phases,
  };
}

// Volet measure-only ajouté pour les fabriques antenna/omni : même protocole
// que detailedSensorUpdate, sans instrumentation de phases, afin de comparer
// uniquement le coût global de update() avant toute optimisation éventuelle.
function measureSensorTypeUpdate(type, count) {
  const sensors = makeSensors(count, type);
  warmup(() => {
    sensors.forEach((sensor) => sensor.update(fullBudgetMs));
  });
  const durations = [];
  const heapDeltas = [];
  let stats;
  for (let run = 0; run < repetitions; run++) {
    sensors.forEach((sensor) => sensor._invalidate());
    const measurement = measureWithHeap(() => {
      for (const sensor of sensors) {
        sensor.update(fullBudgetMs);
      }
    });
    durations.push(measurement.durationMs);
    heapDeltas.push(measurement.heapDeltaBytes);
    stats = aggregateStats(sensors);
  }
  sensors.forEach((sensor) => sensor.destroy());
  return {
    timing: summarize(durations),
    heapDeltaBytes: summarizeBytes(heapDeltas.map(Number)),
    stats,
    candidatesPerRay: stats.rays > 0 ? stats.candidates / stats.rays : 0,
  };
}

function measureSensorManagerUpdate(count) {
  const time = JulianDate.now();
  const manager = new SensorManager();
  for (let i = 0; i < occluderCount; i++) {
    manager.addOccluder(makeOccluderEntity(i));
  }
  const sensors = makeSensors(count);
  sensors.forEach((sensor) => manager.addSensor(sensor));
  warmup(() => manager.update(fullBudgetMs, time));
  const durations = [];
  const heapDeltas = [];
  let stats;
  for (let run = 0; run < repetitions; run++) {
    manager._sensors.forEach((_state, sensor) => sensor._invalidate());
    const measurement = measureWithHeap(() =>
      manager.update(fullBudgetMs, time),
    );
    durations.push(measurement.durationMs);
    heapDeltas.push(measurement.heapDeltaBytes);
    stats = aggregateStats(sensors);
  }
  manager.destroy();
  return {
    timing: summarize(durations),
    heapDeltaBytes: summarizeBytes(heapDeltas.map(Number)),
    stats,
    candidatesPerRay: stats.rays > 0 ? stats.candidates / stats.rays : 0,
  };
}

function measureScenario(
  count,
  definition,
  field,
  tiles,
  origin,
  modelMatrix,
  excludedEntities,
) {
  const time = JulianDate.now();
  const manager = new SensorManager({
    terrain: definition.terrain,
    tiles3D: definition.tiles3D,
  });
  for (let i = 0; i < occluderCount; i++) {
    manager.addOccluder(makeScenarioOccluderEntity(i));
  }
  if (definition.tiles3D) {
    for (const tile of tiles) {
      manager.syncTiles3DVisibility(tile, true);
    }
  }

  // Une seule carte de horizon et un seul index de tuiles pour tous les
  // senseurs : la construction n'entre pas dans la mesure de `update()`.
  const terrainSampler = definition.terrain
    ? createTerrainSampler(field, origin, {
        azimuthCount: 64,
        maximumRadius: scenarioMaximumRadius,
        modelMatrix,
      })
    : undefined;

  const sensors = [];
  let effectiveCellSize = 0;
  let requestedCellSize = 0;
  for (let i = 0; i < count; i++) {
    const built = makeScenarioSensor(
      `scenario-${definition.id}-${count}-${i}`,
      origin,
      modelMatrix,
      i,
      definition.cellSizeFactor,
    );
    manager.addSensor(built.sensor, {
      excludedEntities: excludedEntities.slice(0, definition.excludedCount),
    });
    if (terrainSampler) {
      built.sensor.setTerrainSampler(terrainSampler);
    }
    sensors.push(built.sensor);
    effectiveCellSize = built.effectiveCellSize;
    requestedCellSize = built.sensor.cellSize;
  }

  warmup(() => manager.update(fullBudgetMs, time));
  const durations = [];
  const heapDeltas = [];
  let stats;
  for (let run = 0; run < repetitions; run++) {
    manager._sensors.forEach((_state, sensor) => sensor._invalidate());
    const measurement = measureWithHeap(() =>
      manager.update(fullBudgetMs, time),
    );
    durations.push(measurement.durationMs);
    heapDeltas.push(measurement.heapDeltaBytes);
    stats = aggregateStats(sensors);
  }

  manager._sensors.forEach((_state, sensor) => sensor._invalidate());
  const phases = measurePhases(
    sensors,
    () => manager.update(fullBudgetMs, time),
    manager,
  );
  phases.wrapperOverhead = Number(
    (phases.instrumentedTotalMs / median(durations)).toFixed(3),
  );
  manager.destroy();
  sensors.forEach((sensor) => sensor.destroy());

  return {
    definition: {
      id: definition.id,
      terrain: definition.terrain,
      tiles3D: definition.tiles3D,
      excludedCount: definition.excludedCount,
      cellSizeFactor: definition.cellSizeFactor,
    },
    timing: summarize(durations),
    heapDeltaBytes: summarizeBytes(heapDeltas.map(Number)),
    stats,
    candidatesPerRay: stats.rays > 0 ? stats.candidates / stats.rays : 0,
    cellSize: {
      effectiveDefault: Number(effectiveCellSize.toFixed(3)),
      requested: Number(requestedCellSize.toFixed(3)),
    },
    tiles3DProxyCount: definition.tiles3D ? tiles.length : 0,
    phases,
  };
}

function measureCandidatesPerRay() {
  const sensors = makeSensors(1);
  const sensor = sensors[0];
  const scan = sensor._ensureScan();
  let visits = 0;
  if (scan && scan.tree) {
    const raycast = scan.tree.raycast.bind(scan.tree);
    scan.tree.raycast = function (origin, direction, maxT, visitor) {
      return raycast(origin, direction, maxT, function (item, distance) {
        visits++;
        return visitor(item, distance);
      });
    };
  }
  sensor.update(fullBudgetMs);
  return {
    treeVisits: visits,
    rays: sensor._stats.rays,
    visitsPerRay: sensor._stats.rays > 0 ? visits / sensor._stats.rays : 0,
    broadPhaseCandidates: sensor._stats.candidates,
  };
}

function makeIndexEntries(count) {
  const entries = [];
  for (let i = 0; i < count; i++) {
    const x = i * 10;
    entries.push({
      item: i,
      minimum: { x, y: x, z: x },
      maximum: { x: x + 5, y: x + 5, z: x + 5 },
    });
  }
  return entries;
}

function measureSpatialIndex() {
  const entries = makeIndexEntries(500);
  const cellSizes = [1, 10, 100, 1000];
  const gridResults = {};
  for (const cellSize of cellSizes) {
    warmup(() => {
      const grid = createSpatialHashGrid({ cellSize });
      for (const entry of entries) {
        grid.insert(entry, entry.minimum, entry.maximum);
      }
      for (const entry of entries) {
        grid.query(entry.minimum, entry.maximum, []);
      }
    });
    const builds = [];
    const queries = [];
    const candidateCounts = [];
    for (let run = 0; run < repetitions; run++) {
      let grid;
      builds.push(
        elapsedMs(() => {
          grid = createSpatialHashGrid({ cellSize });
          for (const entry of entries) {
            grid.insert(entry, entry.minimum, entry.maximum);
          }
        }),
      );
      let found = 0;
      queries.push(
        elapsedMs(() => {
          for (const entry of entries) {
            found += grid.query(entry.minimum, entry.maximum, []).length;
          }
        }),
      );
      candidateCounts.push(found / entries.length);
    }
    gridResults[cellSize] = {
      build: summarize(builds),
      query: summarize(queries),
      candidatesPerQuery: average(candidateCounts),
    };
  }

  const treeResults = {};
  for (const leafSize of [1, 4, 16]) {
    warmup(() => {
      const tree = createAabbTree(entries, { leafSize });
      for (const entry of entries) {
        tree.query(entry.minimum, entry.maximum, []);
      }
    });
    const builds = [];
    const queries = [];
    const candidateCounts = [];
    for (let run = 0; run < repetitions; run++) {
      let tree;
      builds.push(
        elapsedMs(() => {
          tree = createAabbTree(entries, { leafSize });
        }),
      );
      let found = 0;
      queries.push(
        elapsedMs(() => {
          for (const entry of entries) {
            found += tree.query(entry.minimum, entry.maximum, []).length;
          }
        }),
      );
      candidateCounts.push(found / entries.length);
    }
    treeResults[leafSize] = {
      build: summarize(builds),
      query: summarize(queries),
      candidatesPerQuery: average(candidateCounts),
    };
  }

  return { cellSizes: gridResults, treeLeafSizes: treeResults };
}

const report = {
  generatedAt: new Date().toISOString(),
  node: process.versions.node,
  gcAvailable: typeof global.gc === "function",
  environment: {
    renderer: process.env.OPEN_SENSOR_CPU_RENDERER || "non renseigné",
    browser: process.env.OPEN_SENSOR_CPU_BROWSER || "non renseigné",
    resolution: process.env.OPEN_SENSOR_CPU_RESOLUTION || "non renseigné",
  },
  methodology: {
    repetitions,
    sensorCounts,
    occludersPerSensor: occluderCount,
    fullBudgetMs,
    description:
      "Chaque exécution invalide les senseurs puis mesure update() ou manager.update() avec un budget illimité. Les deltas de tas sont indicatifs et fiables seulement avec --expose-gc.",
    phaseInterpretation:
      "Les phases de detailedSensorUpdate et des scénarios proviennent d'une passe supplémentaire instrumentée par wrappers locaux sur _beginScan, _firstHit et _finalizeMesh, ainsi que sur tree.raycast et sur les samplers terrain / 3D Tiles. Aucun hook de production. Le surcoût des wrappers est consigné dans wrapperOverhead : les valeurs absolues ne doivent pas être comparées au total propre, seulement entre phases et entre scénarios. rayLoopMs est le résidu de la boucle de faisceaux hors premier hit.",
    scenarioInterpretation:
      "Les scénarios utilisent les fabriques de production createTerrainSampler et createTiles3DFirstHitSampler (via SensorManager.syncTiles3DVisibility), les exclusions par entité du SensorManager et le cellSize effectif de _beginScan. Une seule carte d'horizon et un seul index de tuiles sont construits par scénario, hors mesure. Les compteurs de samplers sont des appels pendant la passe instrumentée.",
    typeInterpretation:
      "sensorTypes compare update() pour les fabriques conique, antenna et omni avec la même origine, le même repère, la même portée et les mêmes occulteurs. Mesure sans optimisation ni changement de production ; les valeurs absolues ne sont pas des métriques de qualité visuelle.",
  },
  detailedSensorUpdate: {},
  sensorManagerUpdate: {},
  sensorTypes: {},
  scenarios: {},
  rayStatistics: {},
  spatialIndex: {},
};

for (const count of sensorCounts) {
  report.detailedSensorUpdate[count] = measureDetailedSensorUpdate(count);
  report.sensorManagerUpdate[count] = measureSensorManagerUpdate(count);
}

for (const type of ["conic", "antenna", "omni"]) {
  report.sensorTypes[type] = {};
  for (const count of sensorCounts) {
    report.sensorTypes[type][count] = measureSensorTypeUpdate(type, count);
  }
}

const groundOrigin = scenarioOrigin();
const nadirModelMatrix = scenarioModelMatrix(groundOrigin);
const scenarioField = makeScenarioTerrainField();
const scenarioTiles = makeScenarioTiles(groundOrigin);
const scenarioExcludedEntities = Array.from(
  { length: occluderCount },
  (_unused, index) => makeScenarioOccluderEntity(index),
);

report.scenarioGeometry = {
  originHeight: scenarioOriginHeight,
  maximumRadius: scenarioMaximumRadius,
  terrainField: {
    width: scenarioTerrainWidth,
    height: scenarioTerrainHeight,
    sampledCount: scenarioField.sampledCount,
  },
  tiles3DProxyCount: scenarioTileCount,
  occluders: occluderCount,
  definition: "Senseur nadiral à 12 km, champ de relief 33 km de côté.",
};

for (const definition of scenarioDefinitions) {
  report.scenarios[definition.id] = {};
  for (const count of sensorCounts) {
    report.scenarios[definition.id][count] = measureScenario(
      count,
      definition,
      scenarioField,
      scenarioTiles,
      groundOrigin,
      nadirModelMatrix,
      scenarioExcludedEntities,
    );
  }
}

report.rayStatistics = measureCandidatesPerRay();
report.spatialIndex = measureSpatialIndex();

const json = JSON.stringify(report, null, 2) + "\n";
if (reportPath) {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(reportPath, json);
  console.log(`Rapport CPU écrit dans ${reportPath}`);
} else {
  console.log(json);
}
