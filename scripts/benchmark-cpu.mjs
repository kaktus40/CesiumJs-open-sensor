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

const reportPath = process.env.OPEN_SENSOR_CPU_REPORT;
const repetitions = 3;
const sensorCounts = [100, 500];
const fullBudgetMs = 1e7;
const occluderCount = 20;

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

function makeSensor(id, occluders, index) {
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
  const sensor = DetailedSensor.conic({
    id,
    zMin: 0.0,
    zMax: maximumRadius,
    maximumRadius,
    modelMatrix,
    outerHalfAngle: 0.32 + (index % 10) * 0.01,
  });
  sensor.setOccluders(occluders);
  return sensor;
}

function makeSensors(count) {
  const occluders = makeOccluders();
  const sensors = [];
  for (let i = 0; i < count; i++) {
    sensors.push(makeSensor(`cpu-${i}`, occluders, i));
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
  },
  detailedSensorUpdate: {},
  sensorManagerUpdate: {},
  rayStatistics: {},
  spatialIndex: {},
};

for (const count of sensorCounts) {
  report.detailedSensorUpdate[count] = measureDetailedSensorUpdate(count);
  report.sensorManagerUpdate[count] = measureSensorManagerUpdate(count);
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
