import * as Cesium from "cesium";
import { configureCesium } from "../src/cesium.js";

// Injection explicite avant l’import dynamique des modules de la bibliothèque.
configureCesium(Cesium);

const { DetailedSensor } = await import("../src/core/DetailedSensor.js");
const { Cartesian3, Ellipsoid, Matrix3, Matrix4, Transforms } = Cesium;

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

function bench(sensorCount, options, iterations = 10) {
  const sensors = [];
  for (let i = 0; i < sensorCount; i += 1) {
    sensors.push(makeSensor(`sensor-${i}`, 900000.0, 0.32 + (i % 10) * 0.01));
  }

  const occluders = makeOccluders(options.occluderCount || 0);
  for (const sensor of sensors) {
    sensor.setOccluders(occluders);
  }

  const queryOptions = {
    includeOccludedVolume: false,
    inverseRadii: inverseRadii,
  };

  // Warmup
  runViews(sensors, queryOptions);

  const times = [];
  for (let i = 0; i < iterations; i += 1) {
    const start = process.hrtime.bigint();
    runViews(sensors, queryOptions);
    const end = process.hrtime.bigint();
    times.push(Number(end - start) / 1_000_000); // ms
  }

  const avg = times.reduce((a, b) => a + b, 0) / times.length;
  const min = Math.min(...times);
  const max = Math.max(...times);

  return {
    sensorCount,
    iterations,
    avgMs: avg.toFixed(3),
    minMs: min.toFixed(3),
    maxMs: max.toFixed(3),
  };
}

console.log("Benchmark viewOf (DetailedSensor)\n");
console.log(
  "Sensors | Occluders | Iterations | Avg (ms) | Min (ms) | Max (ms)",
);
console.log(
  "--------|-----------|------------|----------|----------|----------",
);

function report(sensorCount, options) {
  const result = bench(sensorCount, options);
  console.log(
    `${String(sensorCount).padStart(7)} | ${String(
      options.occluderCount || 0,
    ).padStart(
      9,
    )} | ${String(result.iterations).padStart(10)} | ${result.avgMs.padStart(8)} | ${result.minMs.padStart(8)} | ${result.maxMs.padStart(8)}`,
  );
}

for (const sensorCount of [1, 100, 500]) {
  report(sensorCount, { occluderCount: 0 });
}

for (const occluderCount of [10, 100, 1000]) {
  report(100, { occluderCount });
}
