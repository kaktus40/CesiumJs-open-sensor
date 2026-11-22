import * as Cesium from "cesium";
import { configureCesium } from "../src/cesium.js";

// Injection explicite avant l’import dynamique des modules de la bibliothèque.
configureCesium(Cesium);

const {
  createOccluderUniformArrays,
  packShaderOccluders,
  selectShaderOccluders,
} = await import("../src/core/ShaderOccluderSet.js");
const { DetailedSensor } = await import("../src/core/DetailedSensor.js");

const { Cartesian3, Ellipsoid, Matrix3, Matrix4, Transforms } = Cesium;

const inverseRadii = Ellipsoid.WGS84.oneOverRadii;
const TARGET = Cartesian3.fromDegrees(-75.0, 40.0, 1200000.0);
const VIEW_TARGET = Cartesian3.fromDegrees(-75.0, 40.0, 1300000.0);

function makeSensor(offsetDegrees) {
  const apex = Cartesian3.fromDegrees(-75.0, 40.0 + offsetDegrees, 1200000.0);
  const axis = Cartesian3.normalize(TARGET, new Cartesian3());
  const upRef =
    Math.abs(Cartesian3.dot(axis, Cartesian3.UNIT_Z)) > 0.9
      ? Cartesian3.UNIT_X
      : Cartesian3.UNIT_Z;
  const right = Cartesian3.normalize(
    Cartesian3.cross(upRef, axis, new Cartesian3()),
    new Cartesian3(),
  );
  const trueUp = Cartesian3.cross(axis, right, new Cartesian3());
  return DetailedSensor.conic({
    outerHalfAngle: 0.32,
    zMin: 0.0,
    zMax: 900000.0,
    modelMatrix: Matrix4.fromRotationTranslation(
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
      apex,
      new Matrix4(),
    ),
  });
}

// Senseurs répartis en éventail autour de la cible : chaque cône a sa propre
// direction, comme dans une scène réelle.
function makeSensors(count) {
  const sensors = [];
  for (let i = 0; i < count; i += 1) {
    sensors.push(makeSensor(((i % 50) - 25) * 0.002));
  }
  return sensors;
}

function makeOccluder(index, count) {
  const position = Cartesian3.fromDegrees(
    -75.0,
    40.0,
    1190000.0 - (index * 250000.0) / Math.max(1, count),
  );
  const halfSize = 50.0;
  return {
    id: `occluder-${index}`,
    kind: "box",
    inverseMatrix: Matrix4.inverse(
      Transforms.eastNorthUpToFixedFrame(position),
      new Matrix4(),
    ),
    minimum: new Cartesian3(-halfSize, -halfSize, -halfSize),
    maximum: new Cartesian3(halfSize, halfSize, halfSize),
    boundingSphere: {
      center: position,
      radius: halfSize * Math.sqrt(3.0),
    },
  };
}

function makeOccluders(count) {
  const occluders = [];
  for (let i = 0; i < count; i += 1) {
    occluders.push(makeOccluder(i, count));
  }
  return occluders;
}

function measure(iterations, fn) {
  fn(); // warmup
  const times = [];
  for (let i = 0; i < iterations; i += 1) {
    const start = process.hrtime.bigint();
    fn();
    const end = process.hrtime.bigint();
    times.push(Number(end - start) / 1_000_000);
  }
  times.sort(function (a, b) {
    return a - b;
  });
  return {
    median: times[Math.floor(times.length / 2)],
    max: times[times.length - 1],
  };
}

const OCCLUDER_COUNTS = [1, 8, 32];
const SENSOR_COUNTS = [1, 100, 500];

console.log("Benchmark lot analytique et requête viewOf\n");
console.log(
  "Senseurs | Occluders | Lot + encodage (ms) | viewOf (ms) | µs/senseur",
);
console.log(
  "---------|-----------|---------------------|-------------|-----------",
);

for (const sensorCount of SENSOR_COUNTS) {
  const sensors = makeSensors(sensorCount);
  for (const occluderCount of OCCLUDER_COUNTS) {
    const occluders = makeOccluders(occluderCount);
    const iterations = sensorCount === 1 ? 20 : sensorCount === 100 ? 5 : 3;

    const arrays = sensors.map(function () {
      return createOccluderUniformArrays();
    });

    const batch = measure(iterations, function () {
      for (let i = 0; i < sensors.length; i += 1) {
        const apex = sensors[i].origin;
        const radius = sensors[i].zMax;
        const selected = selectShaderOccluders(occluders, apex, radius, {
          maxOccluders: 8,
        });
        packShaderOccluders(selected, apex, radius, arrays[i]);
      }
    });

    for (const sensor of sensors) {
      sensor.setOccluders(occluders);
    }
    const views = measure(iterations, function () {
      for (let i = 0; i < sensors.length; i += 1) {
        sensors[i].viewOf(VIEW_TARGET, {
          includeOccludedVolume: true,
          inverseRadii: inverseRadii,
        });
      }
    });

    const perSensor = (views.median / sensorCount) * 1000.0;
    console.log(
      `${String(sensorCount).padStart(8)} | ${String(occluderCount).padStart(
        9,
      )} | ${batch.median.toFixed(3).padStart(19)} | ${views.median
        .toFixed(3)
        .padStart(11)} | ${perSensor.toFixed(0).padStart(9)}`,
    );
  }
}
