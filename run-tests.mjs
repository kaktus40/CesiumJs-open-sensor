import { configureCesium } from "./src/cesium.js";
import { createTestCesium } from "./scripts/cesium-test-double.mjs";

// Injection explicite : les tests Node ne dépendent plus d'un global navigateur.
configureCesium(createTestCesium());

// Minimal Jasmine-compatible test runner for Node.js ESM.
// Async specs must be awaited, otherwise rejected promises silently pass.

const results = { pass: 0, fail: 0, errors: [] };
const suites = [];
let currentTests = null;

function describe(name, fn) {
  suites.push({ name, fn });
}

function it(name, fn) {
  if (currentTests === null) {
    throw new Error(`Test "${name}" must be declared inside describe.`);
  }
  currentTests.push({ name, fn });
}

function expect(actual) {
  const api = {
    toBe(expected) {
      if (Object.is(actual, expected)) return;
      throw new Error(`Expected ${actual} to be ${expected}`);
    },
    toBeNull() {
      if (actual !== null) throw new Error(`Expected ${actual} to be null`);
    },
    not: {
      toBeNull() {
        if (actual === null) throw new Error(`Expected not to be null`);
      },
      toBe(expected) {
        if (Object.is(actual, expected))
          throw new Error(`Expected not to be ${expected}`);
      },
    },
    toBeGreaterThan(expected) {
      if (!(actual > expected))
        throw new Error(`Expected ${actual} to be > ${expected}`);
    },
    toBeLessThanOrEqual(expected) {
      if (!(actual <= expected))
        throw new Error(`Expected ${actual} to be <= ${expected}`);
    },
    toBeLessThan(expected) {
      if (!(actual < expected))
        throw new Error(`Expected ${actual} to be < ${expected}`);
    },
    toBeCloseTo(expected, precision) {
      const expectedRounded = Math.round(expected * Math.pow(10, precision));
      const actualRounded = Math.round(actual * Math.pow(10, precision));
      if (actualRounded !== expectedRounded) {
        throw new Error(
          `Expected ${actual} to be close to ${expected} (precision ${precision})`,
        );
      }
    },
    toThrow() {
      if (typeof actual !== "function") {
        throw new Error("Expected a function");
      }
      try {
        actual();
      } catch (e) {
        return;
      }
      throw new Error("Expected function to throw");
    },
  };
  return api;
}

function toThrowDeveloperError() {
  return function (fn) {
    try {
      fn();
      throw new Error("Expected function to throw");
    } catch (e) {
      // Expected
    }
  };
}

// Make globals available for spec files
globalThis.describe = describe;
globalThis.it = it;
globalThis.expect = expect;
globalThis.beforeEach = (fn) => fn();
globalThis.afterEach = (fn) => {};

// Import specs (registration only), then run each suite sequentially.
await import("./Specs/SensorPatternSpec.js");
await import("./Specs/SensorBoundsSpec.js");
await import("./Specs/SpatialIndexSpec.js");
await import("./Specs/DetailedSensorSpec.js");
await import("./Specs/RayTangencySpec.js");
await import("./Specs/SensorManagerSpec.js");
await import("./Specs/SensorComputeBackendSpec.js");
await import("./Specs/SensorComputeCacheSpec.js");
await import("./Specs/SensorMeshFingerprintSpec.js");
await import("./Specs/SensorComputeWebGL2Spec.js");
await import("./Specs/SensorComputeWebGPUSpec.js");
await import("./Specs/SensorTypesSpec.js");
await import("./Specs/DetailedSensorViewSpec.js");
await import("./Specs/SensorOccludersAllTypesSpec.js");
await import("./Specs/SensorBenchmarkSpec.js");
await import("./Specs/DetailedSensorVolumeSpec.js");
await import("./Specs/SensorFactorySpec.js");
await import("./Specs/DetailedSensorVisualizerSpec.js");
await import("./Specs/CzmlModelSpec.js");
await import("./Specs/SensorOcclusionSpec.js");
await import("./Specs/OccluderRegistrySpec.js");
await import("./Specs/RayShapesSpec.js");
await import("./Specs/EntityOccluderSpec.js");
await import("./Specs/SensorTraceSpec.js");
await import("./Specs/ShaderOccluderSetSpec.js");
await import("./Specs/GltfBoundsSpec.js");
await import("./Specs/TerrainHeightFieldSpec.js");
await import("./Specs/TerrainOcclusionSpec.js");
await import("./Specs/TerrainHorizonCpuGpuSpec.js");
await import("./Specs/Tiles3DOcclusionSpec.js");
await import("./Specs/Tiles3DOracleSpec.js");
await import("./Specs/PrototypeSimulationSpec.js");

for (const suite of suites) {
  currentTests = [];
  suite.fn();
  process.stdout.write(`${suite.name}\n`);

  for (const test of currentTests) {
    try {
      await test.fn();
      results.pass++;
      process.stdout.write(`  ✓ ${test.name}\n`);
    } catch (e) {
      results.fail++;
      results.errors.push({ name: test.name, error: e.message });
      process.stdout.write(`  ✗ ${test.name}: ${e.message}\n`);
    }
  }
  currentTests = null;
}

process.stdout.write(`\n${results.pass} passed, ${results.fail} failed\n`);
if (results.fail > 0) {
  process.exit(1);
}
