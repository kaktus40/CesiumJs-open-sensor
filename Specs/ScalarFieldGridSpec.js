import { getCesium } from "../src/cesium.js";
import {
  DetailedSensor,
  FALLOFF_SCALE,
  OPEN_SENSOR_FIELD_CONTRACT_VERSION,
  OPEN_SENSOR_FIELD_SAMPLE_GLSL,
  OPEN_SENSOR_FIELD_SAMPLE_WGSL,
  RENDER_MODE,
  SensorManager,
  validateCustomFieldHook,
} from "../src/index.js";
import {
  GainLutTexture,
  normalizeGainLut,
  sampleGainLutCpu,
} from "../src/gpu/GainLutTexture.js";
import {
  METADATA_FLAG_GAIN_LUT,
  METADATA_FLAG_GAIN_LUT_DB,
  SensorMetadataTexture,
} from "../src/gpu/SensorMetadataTexture.js";
import { SensorVisibilityAtlas } from "../src/gpu/SensorVisibilityAtlas.js";
import {
  buildGridComputeWgsl,
  buildGridFragGlsl,
} from "../src/gpu/shaders/scalarFieldGrid.shaders.js";
import { evaluateDefaultFieldCpu } from "../src/render/FieldHookContract.js";
import {
  bakeColorRampBytes,
  buildDeferredFragmentShader,
} from "../src/render/SensorDeferredStage.js";

describe("ScalarFieldGrid & Symmetric GLSL/WGSL Custom Field Contract", function () {
  it("enforces symmetric GLSL + WGSL customField contract (rejects partial hooks)", function () {
    expect(OPEN_SENSOR_FIELD_CONTRACT_VERSION).toBe(2);
    expect(
      OPEN_SENSOR_FIELD_SAMPLE_GLSL.includes("OpenSensorFieldSample"),
    ).toBe(true);
    expect(
      OPEN_SENSOR_FIELD_SAMPLE_WGSL.includes("OpenSensorFieldSample"),
    ).toBe(true);

    let threwGlslOnly = false;
    try {
      validateCustomFieldHook({
        glsl: "float evaluateCustomField(OpenSensorFieldSample s) { return s.weight; }",
      });
    } catch {
      threwGlslOnly = true;
    }
    expect(threwGlslOnly).toBe(true);

    let threwWgslOnly = false;
    try {
      validateCustomFieldHook({
        wgsl: "fn evaluateCustomField(s: OpenSensorFieldSample) -> f32 { return s.weight; }",
      });
    } catch {
      threwWgslOnly = true;
    }
    expect(threwWgslOnly).toBe(true);

    const validHook = {
      glsl: "float evaluateCustomField(OpenSensorFieldSample s) { return s.weight * 2.0; }",
      wgsl: "fn evaluateCustomField(s: OpenSensorFieldSample) -> f32 { return s.weight * 2.0; }",
      cpu: (s) => s.weight * 2.0,
    };
    const validated = validateCustomFieldHook(validHook);
    expect(validated).not.toBeNull();

    const glsl = buildDeferredFragmentShader(64, validHook);
    expect(glsl.includes("return s.weight * 2.0;")).toBe(true);
  });

  it("evaluates weightedMax, weightedSum, coverageCount & customField on regular grid with terrain occlusion", async function () {
    const { Cartesian3, Transforms } = getCesium();
    const mgr = new SensorManager(null, { ellipsoidOcclusion: false });

    const gw = 64;
    const gh = 64;
    const heights = new Float32Array(gw * gh).fill(100.0);
    // Ridge blocking the northern half (north-to-south row 24)
    for (let x = 0; x < gw; x++) {
      heights[24 * gw + x] = 900.0;
    }
    const bounds = { west: 5.99, south: 45.0, east: 6.01, north: 45.02 };
    mgr.attachHeightGrid({
      heights,
      width: gw,
      height: gh,
      ...bounds,
    });

    const s1 = DetailedSensor.omni({
      id: "grid-s1",
      modelMatrix: Transforms.eastNorthUpToFixedFrame(
        Cartesian3.fromDegrees(6.0, 45.005, 101.0),
      ),
      verticalHalfAngle: Math.PI * 0.45,
      zMax: 15000.0,
      weight: 2.0,
      falloffExponent: 2.0,
      falloffRefDist: 1000.0,
    });
    const s2 = DetailedSensor.omni({
      id: "grid-s2",
      modelMatrix: Transforms.eastNorthUpToFixedFrame(
        Cartesian3.fromDegrees(6.0, 45.006, 101.0),
      ),
      verticalHalfAngle: Math.PI * 0.45,
      zMax: 15000.0,
      weight: 1.5,
      falloffExponent: 2.0,
      falloffRefDist: 1000.0,
    });
    mgr.add(s1);
    mgr.add(s2);

    const resMax = await mgr.evaluateScalarFieldGrid({
      bounds,
      width: 16,
      height: 16,
      heightAboveGroundM: 5.0,
      mode: RENDER_MODE.WEIGHTED_MAX,
      falloffScale: FALLOFF_SCALE.POWER,
    });
    expect(resMax.values instanceof Float32Array).toBe(true);
    expect(resMax.values.length).toBe(256);
    expect(resMax.coveredCount).toBeGreaterThan(0);
    expect(resMax.occludedCount).toBeGreaterThan(0);

    const resSum = await mgr.evaluateScalarFieldGrid({
      bounds,
      width: 16,
      height: 16,
      heightAboveGroundM: 5.0,
      mode: RENDER_MODE.WEIGHTED_SUM,
    });
    // Southern clear cell near sensors (row 12, col 8) should have sum > max
    const sampleIdx = 12 * 16 + 8;
    expect(resSum.values[sampleIdx]).toBeGreaterThan(resMax.values[sampleIdx]);

    const resCov = await mgr.evaluateScalarFieldGrid({
      bounds,
      width: 16,
      height: 16,
      heightAboveGroundM: 5.0,
      mode: "coverageCount",
    });
    expect(resCov.values[sampleIdx]).toBe(2);

    const resCustom = await mgr.evaluateScalarFieldGrid({
      bounds,
      width: 8,
      height: 8,
      heightAboveGroundM: 5.0,
      mode: RENDER_MODE.WEIGHTED_MAX,
      customField: {
        glsl: "float evaluateCustomField(OpenSensorFieldSample s) { return s.weight * 10.0; }",
        wgsl: "fn evaluateCustomField(s: OpenSensorFieldSample) -> f32 { return s.weight * 10.0; }",
        cpu: (s) => s.weight * 10.0,
      },
    });
    expect(resCustom.values[6 * 8 + 4]).toBeCloseTo(20.0, 3);

    // Test GainLut (linear multiplicative & db additive) parity on CPU/GPU grid
    const sLut = DetailedSensor.omni({
      id: "grid-lut",
      modelMatrix: Transforms.eastNorthUpToFixedFrame(
        Cartesian3.fromDegrees(6.0, 45.005, 100.0),
      ),
      verticalHalfAngle: Math.PI * 0.45,
      zMax: 15000.0,
      weight: 10.0,
      falloffExponent: 0.0,
      gainLut: {
        horizontal: new Float32Array(360).fill(0.5),
        vertical: new Float32Array(181).fill(0.5),
        mode: "linear",
      },
    });
    const mgrLut = new SensorManager(null, { ellipsoidOcclusion: false });
    mgrLut.add(sLut);
    const resLut = await mgrLut.evaluateScalarFieldGrid({
      bounds,
      width: 4,
      height: 4,
      heightAboveGroundM: 120.0,
      mode: RENDER_MODE.WEIGHTED_MAX,
    });
    // weight=10 / (1+1) = 5.0 * 0.5 * 0.5 = 1.25
    expect(resLut.values[2 * 4 + 2]).toBeCloseTo(1.25, 2);

    // Test outValues reuse + radians units + 0-sensor empty manager
    const outBuf = new Float32Array(16);
    const resReuse = await mgrLut.evaluateScalarFieldGrid({
      bounds: {
        west: (bounds.west * Math.PI) / 180,
        south: (bounds.south * Math.PI) / 180,
        east: (bounds.east * Math.PI) / 180,
        north: (bounds.north * Math.PI) / 180,
      },
      units: "radians",
      width: 4,
      height: 4,
      heightAboveGroundM: 120.0,
      outValues: outBuf,
    });
    expect(resReuse.values).toBe(outBuf);
    expect(resReuse.values[2 * 4 + 2]).toBeCloseTo(1.25, 2);
    mgrLut.destroy();

    const emptyMgr = new SensorManager(null, { ellipsoidOcclusion: false });
    const resEmpty = await emptyMgr.evaluateScalarFieldGrid({
      bounds,
      width: 4,
      height: 4,
    });
    expect(resEmpty.outOfRangeCount).toBe(16);
    expect(resEmpty.coveredCount).toBe(0);
    emptyMgr.destroy();

    // GainLutTexture lazy allocation & sampleGainLutCpu periodic/dB parity
    const lutTex = new GainLutTexture({ initialCapacity: 4 });
    lutTex.packAll([]);
    expect(lutTex.hasAny).toBe(false);
    expect(lutTex.getData()).toBeNull();
    const normDb = normalizeGainLut({
      horizontal: [0, -3, -6, -3],
      vertical: [-10, 0, -10],
      mode: "db",
    });
    expect(normDb.mode).toBe("db");
    const sampled0 = sampleGainLutCpu(normDb, 0, 0);
    expect(sampled0.hGain).toBeCloseTo(0, 2);
    expect(Math.abs(sampled0.vGain)).toBeLessThan(0.05);
    lutTex.packAll([{ gainLut: normDb }]);
    expect(lutTex.hasAny).toBe(true);
    expect(lutTex.getData()).not.toBeNull();
    lutTex.destroy();

    mgr.destroy();
  });

  it("enforces FieldHookContract edge cases, shader injection & evaluateDefaultFieldCpu parity", function () {
    expect(validateCustomFieldHook(null)).toBeNull();
    expect(validateCustomFieldHook(undefined)).toBeNull();
    expect(() => validateCustomFieldHook("invalid")).toThrow();
    expect(() =>
      validateCustomFieldHook({
        glsl: "float wrongName(OpenSensorFieldSample s) { return 1.0; }",
        wgsl: "fn evaluateCustomField(s: OpenSensorFieldSample) -> f32 { return 1.0; }",
      }),
    ).toThrow();
    expect(() =>
      validateCustomFieldHook({
        glsl: "float evaluateCustomField(OpenSensorFieldSample s) { return 1.0; }",
        wgsl: "fn wrongName(s: OpenSensorFieldSample) -> f32 { return 1.0; }",
      }),
    ).toThrow();

    const hook = validateCustomFieldHook({
      glsl: "float evaluateCustomField(OpenSensorFieldSample s) { return s.weight * 0.5; }",
      wgsl: "fn evaluateCustomField(s: OpenSensorFieldSample) -> f32 { return s.weight * 0.5; }",
    });
    const fragGlsl = buildGridFragGlsl(16, hook);
    const compWgsl = buildGridComputeWgsl(hook);
    expect(fragGlsl.includes("return s.weight * 0.5;")).toBe(true);
    expect(fragGlsl.includes("sampleGainLutHV")).toBe(true);
    expect(compWgsl.includes("return s.weight * 0.5;")).toBe(true);
    expect(/\b(?:let|var)\s+meta\b/.test(compWgsl)).toBe(false);

    // Power law clear vs occluded
    const pClear = evaluateDefaultFieldCpu({
      dist: 1000,
      maxDist: 5000,
      localDir: [0, 0, 1],
      localUv: [0.5, 0.5],
      azimuthRad: 0,
      elevationRad: 0,
      visible: true,
      occludedKind: 0,
      occluderDist: 5000,
      weight: 10,
      falloffExponent: 2,
      falloffRefDist: 1000,
      occludedTransmission: 0.25,
      angularFalloff: 0,
      falloffScale: 0,
    });
    expect(pClear).toBeCloseTo(5.0, 4);

    const pOcc = evaluateDefaultFieldCpu({
      dist: 1000,
      maxDist: 5000,
      localDir: [0, 0, 1],
      localUv: [0.5, 0.5],
      azimuthRad: 0,
      elevationRad: 0,
      visible: false,
      occludedKind: 3,
      occluderDist: 500,
      weight: 10,
      falloffExponent: 2,
      falloffRefDist: 1000,
      occludedTransmission: 0.25,
      angularFalloff: 0,
      falloffScale: 0,
    });
    expect(pOcc).toBeCloseTo(1.25, 4);

    // Log10 dB scale clear vs occluded + angularFalloff
    const logClear = evaluateDefaultFieldCpu({
      dist: 1000,
      maxDist: 5000,
      localDir: [0, 0, 1],
      localUv: [0.5, 0.5],
      azimuthRad: 0,
      elevationRad: 0,
      visible: true,
      occludedKind: 0,
      occluderDist: 5000,
      weight: -40,
      falloffExponent: 20,
      falloffRefDist: 100,
      occludedTransmission: 15,
      angularFalloff: 1.0,
      falloffScale: 1,
    });
    expect(logClear).toBeCloseTo(-60.0, 4);

    const logOcc = evaluateDefaultFieldCpu({
      dist: 1000,
      maxDist: 5000,
      localDir: [0, 0, 1],
      localUv: [0.5, 0.5],
      azimuthRad: 0,
      elevationRad: 0,
      visible: false,
      occludedKind: 3,
      occluderDist: 500,
      weight: -40,
      falloffExponent: 20,
      falloffRefDist: 100,
      occludedTransmission: 15,
      angularFalloff: 1.0,
      falloffScale: 1,
    });
    expect(logOcc).toBeCloseTo(-75.0, 4);
  });

  it("packs GainLut flags in SensorMetadataTexture, grows GainLutTexture capacity & handles dB grid + idempotent destroy", async function () {
    const { Cartesian3, Transforms } = getCesium();
    const bounds = { west: 5.99, south: 45.0, east: 6.01, north: 45.02 };

    // GainLutTexture capacity growth (> initialCapacity)
    const lutTex = new GainLutTexture({ initialCapacity: 1 });
    const luts = [
      {
        gainLut: normalizeGainLut({ horizontal: [1, 0.5], vertical: [1, 0.5] }),
      },
      {
        gainLut: normalizeGainLut({
          horizontal: [0, -3],
          vertical: [0, -6],
          mode: "db",
        }),
      },
      { gainLut: null },
    ];
    lutTex.packAll(luts);
    expect(lutTex.hasAny).toBe(true);
    expect(lutTex._capacity).toBeGreaterThan(1);
    expect(lutTex.getData().length).toBeGreaterThan(2 * 360);
    lutTex.destroy();

    // SensorMetadataTexture flags for linear vs dB gainLut
    const sDb = DetailedSensor.omni({
      id: "meta-db",
      modelMatrix: Transforms.eastNorthUpToFixedFrame(
        Cartesian3.fromDegrees(6.0, 45.005, 100.0),
      ),
      verticalHalfAngle: Math.PI * 0.45,
      zMax: 15000.0,
      weight: -30.0,
      falloffExponent: 0.0,
      angularFalloff: 0.75,
      gainLut: {
        horizontal: new Float32Array(360).fill(-3.0),
        vertical: new Float32Array(181).fill(-2.0),
        mode: "db",
      },
    });
    const atlas = new SensorVisibilityAtlas({ size: 512 });
    const page = atlas.allocate(sDb, 2);
    const meta = new SensorMetadataTexture({ initialCapacity: 2 });
    meta.writeSensor(0, sDb, page);
    const flags = meta.getData()[27];
    expect((flags & METADATA_FLAG_GAIN_LUT) !== 0).toBe(true);
    expect((flags & METADATA_FLAG_GAIN_LUT_DB) !== 0).toBe(true);
    expect(meta.getData()[44]).toBeCloseTo(0.75, 4);
    meta.destroy();
    atlas.destroy();

    // ScalarFieldGrid with FALLOFF_SCALE.LOG + gainLut mode "db" + invalid dims + double destroy
    const mgr = new SensorManager(null, { ellipsoidOcclusion: false });
    mgr.add(sDb);
    const resDbAng = await mgr.evaluateScalarFieldGrid({
      bounds,
      width: 4,
      height: 4,
      heightAboveGroundM: 120.0,
      mode: RENDER_MODE.WEIGHTED_MAX,
      falloffScale: FALLOFF_SCALE.LOG,
    });
    expect(resDbAng.backend).toBe("cpu");
    // With angularFalloff > 0 in LOG mode, value is strictly <= -35 dB
    expect(resDbAng.values[2 * 4 + 2]).toBeLessThan(-35.0);

    sDb.angularFalloff = 0.0;
    const resDb = await mgr.evaluateScalarFieldGrid({
      bounds,
      width: 4,
      height: 4,
      heightAboveGroundM: 120.0,
      mode: RENDER_MODE.WEIGHTED_MAX,
      falloffScale: FALLOFF_SCALE.LOG,
    });
    // -30 (weight) + (-3 hGain) + (-2 vGain) = -35 dB
    expect(resDb.values[2 * 4 + 2]).toBeCloseTo(-35.0, 2);

    let threwMissingBounds = false;
    try {
      await mgr.evaluateScalarFieldGrid({});
    } catch {
      threwMissingBounds = true;
    }
    expect(threwMissingBounds).toBe(true);

    mgr.destroy();
    mgr.destroy();
  });

  it("exposes contract v2 shadow geometry, attenuationGrid Beer-Lambert & fieldNormalization", async () => {
    const { Cartesian3, Transforms } = getCesium();
    expect(OPEN_SENSOR_FIELD_CONTRACT_VERSION).toBe(2);

    const bounds = { west: 6.0, south: 45.0, east: 6.02, north: 45.02 };
    const mgr = new SensorManager(null, {
      ellipsoidOcclusion: false,
      fieldNormalization: "log10",
    });
    expect(mgr.fieldNormalization).toBe("log10");
    expect(mgr.fieldOpacity).toBeCloseTo(0.65, 6);
    mgr.fieldOpacity = 1.5;
    expect(mgr.fieldOpacity).toBe(1.0);
    mgr.fieldOpacity = -0.25;
    expect(mgr.fieldOpacity).toBe(0.0);
    mgr.fieldOpacity = 0.4;
    expect(mgr.fieldOpacity).toBeCloseTo(0.4, 6);
    expect(buildDeferredFragmentShader().includes("u_fieldOpacity")).toBe(true);

    // 1. Flat terrain at 100 m + 30 m thick canopy attenuation layer
    const tW = 8;
    const tH = 8;
    const terrainHeights = new Float32Array(tW * tH).fill(100.0);
    // Add a 250 m ridge along the middle latitude row (row 3..4) to trigger shadow geometry
    for (let x = 0; x < tW; x++) {
      terrainHeights[3 * tW + x] = 350.0;
      terrainHeights[4 * tW + x] = 350.0;
    }
    mgr.attachHeightGrid(
      { ...bounds, width: tW, height: tH, heights: terrainHeights },
      { units: "degrees" },
    );

    const attenHeights = new Float32Array(tW * tH).fill(30.0);
    mgr.attachAttenuationGrid(
      { ...bounds, width: tW, height: tH, heights: attenHeights },
      { units: "degrees", steps: 10 },
    );

    const sensor = DetailedSensor.omni({
      id: "canopy-ridge-sensor",
      modelMatrix: Transforms.eastNorthUpToFixedFrame(
        Cartesian3.fromDegrees(6.01, 45.003, 120.0),
      ),
      verticalHalfAngle: Math.PI * 0.45,
      zMax: 15000.0,
      weight: 100.0,
      falloffExponent: 0.0,
      occludedTransmission: 0.5,
      mediaAttenuationPerMeter: 0.01,
    });
    mgr.add(sensor);

    // Default POWER mode with Beer-Lambert attenuation
    const resPower = await mgr.evaluateScalarFieldGrid({
      bounds,
      width: 6,
      height: 6,
      heightAboveGroundM: 5.0,
      mode: RENDER_MODE.WEIGHTED_MAX,
      falloffScale: FALLOFF_SCALE.POWER,
    });
    // Visible cell near sensor has positive value attenuated below 100.0 by canopy
    const nearVisible = resPower.values[3 * 6 + 3];
    expect(nearVisible).toBeGreaterThan(0.0);
    expect(nearVisible).toBeLessThan(100.0);

    // Custom hook inspecting mediaPathLength + shadow geometry directly (no double-counting)
    const resCustom = await mgr.evaluateScalarFieldGrid({
      bounds,
      width: 6,
      height: 6,
      heightAboveGroundM: 5.0,
      mode: RENDER_MODE.WEIGHTED_MAX,
      customField: {
        glsl: `float evaluateCustomField(OpenSensorFieldSample s) {
          return s.visible ? s.mediaPathLength : (1000.0 + s.shadowClearanceM + s.grazingAngleRad * 100.0 + s.shadowDepthM);
        }`,
        wgsl: `fn evaluateCustomField(s: OpenSensorFieldSample) -> f32 {
          return select(1000.0 + s.shadowClearanceM + s.grazingAngleRad * 100.0 + s.shadowDepthM, s.mediaPathLength, s.visible);
        }`,
        cpu: (s) =>
          s.visible
            ? s.mediaPathLength
            : 1000.0 +
              s.shadowClearanceM +
              s.grazingAngleRad * 100.0 +
              s.shadowDepthM,
      },
    });
    // Visible cell near sensor has positive mediaPathLength
    expect(resCustom.values[3 * 6 + 3]).toBeGreaterThan(0.0);
    // Occluded cell north of ridge (row 0) has > 1000.0 (shadowDepthM + grazingAngleRad + shadowClearanceM > 0)
    expect(resCustom.values[0 * 6 + 3]).toBeGreaterThan(1000.0);

    mgr.detachAttenuationGrid();
    mgr.destroy();
  });

  it("supports userData, userData2, fieldParams, colorRamp, excludeSensorIds & polygon mask", async () => {
    const { Cartesian3, Transforms } = getCesium();
    const bounds = { west: 6.0, south: 45.0, east: 6.02, north: 45.02 };
    const mgr = new SensorManager(null, {
      ellipsoidOcclusion: false,
      fieldParams: [2.0, 3.0, 0.5, 1.0],
    });
    expect(JSON.stringify(mgr.fieldParams)).toBe(
      JSON.stringify([2.0, 3.0, 0.5, 1.0]),
    );
    expect(mgr.colorRampInterpolation).toBe("linear");
    mgr.colorRampInterpolation = "nearest";
    expect(mgr.colorRampInterpolation).toBe("nearest");

    // bakeColorRampBytes interpolates RGBA8 stops cleanly
    const rampBytes = bakeColorRampBytes([
      { stop: 0.0, color: [0.0, 0.0, 1.0, 1.0] },
      { stop: 1.0, color: [1.0, 0.0, 0.0, 1.0] },
    ]);
    expect(rampBytes.length).toBe(256 * 4);
    expect(rampBytes[0]).toBe(0);
    expect(rampBytes[2]).toBe(255);
    expect(rampBytes[255 * 4]).toBe(255);
    expect(rampBytes[255 * 4 + 2]).toBe(0);
    expect(bakeColorRampBytes(null)).toBe(null);

    const s1 = DetailedSensor.omni({
      id: "emitter-a",
      modelMatrix: Transforms.eastNorthUpToFixedFrame(
        Cartesian3.fromDegrees(6.01, 45.01, 150.0),
      ),
      verticalHalfAngle: Math.PI * 0.45,
      zMax: 15000.0,
      userData: 7.0,
      userData2: 11.0,
    });
    const s2 = DetailedSensor.omni({
      id: "emitter-b",
      modelMatrix: Transforms.eastNorthUpToFixedFrame(
        Cartesian3.fromDegrees(6.01, 45.01, 150.0),
      ),
      verticalHalfAngle: Math.PI * 0.45,
      zMax: 15000.0,
      userData: 100.0,
      userData2: 200.0,
    });
    mgr.add(s1);
    mgr.add(s2);

    // Mutate runtime userData + fieldParams
    s1.userData = 9.0;
    mgr.fieldParams = [4.0, 5.0, 0.0, 0.0];

    const hook = {
      glsl: `float evaluateCustomField(OpenSensorFieldSample s) {
        return s.userData + s.userData2 + s.fieldParams.x + s.fieldParams.y;
      }`,
      wgsl: `fn evaluateCustomField(s: OpenSensorFieldSample) -> f32 {
        return s.userData + s.userData2 + s.fieldParams.x + s.fieldParams.y;
      }`,
      cpu: (s) =>
        s.userData + s.userData2 + s.fieldParams[0] + s.fieldParams[1],
    };

    // Exclude emitter-b -> only emitter-a contributes: 9 + 11 + 4 + 5 = 29
    const resExcl = await mgr.evaluateScalarFieldGrid({
      bounds,
      width: 6,
      height: 6,
      heightAboveGroundM: 150.0,
      mode: RENDER_MODE.WEIGHTED_SUM,
      customField: hook,
      excludeSensorIds: ["emitter-b"],
    });
    const maxExcl = Math.max(...resExcl.values);
    expect(maxExcl).toBeCloseTo(29.0, 3);

    // Polygon mask covering only the NE quadrant ([6.01, 6.02] x [45.01, 45.02])
    const resPoly = await mgr.evaluateScalarFieldGrid({
      bounds,
      width: 6,
      height: 6,
      heightAboveGroundM: 150.0,
      mode: RENDER_MODE.WEIGHTED_SUM,
      customField: hook,
      excludeSensorIds: ["emitter-b"],
      polygon: [
        [6.01, 45.01],
        [6.02, 45.01],
        [6.02, 45.02],
        [6.01, 45.02],
      ],
    });
    // Bottom-left cell (row 5, col 0) is outside the NE polygon -> masked to 0
    expect(resPoly.values[5 * 6 + 0]).toBe(0.0);
    expect(resPoly.coveredCount).toBeLessThan(resExcl.coveredCount);

    // Spatial culling: evaluating far away bounds returns 0 immediately
    const farRes = await mgr.evaluateScalarFieldGrid({
      bounds: { west: 15.0, south: 15.0, east: 15.02, north: 15.02 },
      width: 4,
      height: 4,
      heightAboveGroundM: 150.0,
      mode: RENDER_MODE.WEIGHTED_SUM,
      customField: hook,
    });
    expect(farRes.coveredCount).toBe(0);
    expect(farRes.outOfRangeCount).toBe(16);

    mgr.destroy();
  });

  it("supports headless renderStage=false, setRenderSuspended, and maxBudgetMs time-slicing", async () => {
    const { Cartesian3, Transforms } = getCesium();
    const mgr = new SensorManager(null, {
      ellipsoidOcclusion: false,
      renderStage: false,
      autoUpdateAtlas: false,
    });
    expect(mgr.renderStage).toBe(false);
    expect(mgr.isRenderSuspended()).toBe(false);
    mgr.setRenderSuspended(true);
    expect(mgr.isRenderSuspended()).toBe(true);
    mgr.setRenderSuspended(false);
    expect(mgr.isRenderSuspended()).toBe(false);

    for (let i = 0; i < 4; i++) {
      mgr.add(
        DetailedSensor.omni({
          id: `headless-${i}`,
          modelMatrix: Transforms.eastNorthUpToFixedFrame(
            Cartesian3.fromDegrees(6.01 + i * 0.001, 45.01, 150.0),
          ),
          verticalHalfAngle: Math.PI * 0.45,
          zMax: 10000.0,
        }),
      );
    }

    // Time-sliced updateDirtyPages processes at least 1 page without losing remaining dirty pages
    const first = await mgr.updateDirtyPages({ budget: 4, maxBudgetMs: 1e-6 });
    expect(first).toBeGreaterThan(0);
    let total = first;
    while (true) {
      const n = await mgr.updateDirtyPages({ budget: 4, maxBudgetMs: 1000 });
      if (n === 0) break;
      total += n;
    }
    expect(total).toBe(4);

    mgr.destroy();
  });
});
