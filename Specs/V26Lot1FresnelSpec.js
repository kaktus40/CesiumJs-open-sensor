import { getCesium } from "../src/cesium.js";
import { DetailedSensor } from "../src/core/DetailedSensor.js";
import { TerrainGpuField } from "../src/gpu/TerrainGpuField.js";
import {
  LOS_MODE,
  LineOfSightAnalysis,
} from "../src/queries/LineOfSightAnalysis.js";
import { OpenViewshed } from "../src/render/OpenViewshed.js";

describe("v2.6 Lot 1 — RF Fresnel Zone (60% Clearance) & k=4/3 Refraction", () => {
  it("computes 1st Fresnel radius and detects 60% Fresnel intrusion on optically visible rays", async () => {
    const { Cartesian3, Math: CesiumMath, Rectangle } = getCesium();
    const west = CesiumMath.toRadians(6.0);
    const east = CesiumMath.toRadians(6.1);
    const south = CesiumMath.toRadians(45.0);
    const north = CesiumMath.toRadians(45.1);

    // Flat 1000 m terrain except a ridge at the midpoint rising to 1094 m.
    // Ray is at 1100 m (optically visible with +6 m clearance),
    // while 2.4 GHz 1st Fresnel radius over ~7.8 km midpoint is ~15.6 m (60% = ~9.4 m).
    const w = 16;
    const h = 16;
    const heights = new Float32Array(w * h).fill(1000);
    for (let y = 0; y < h; y++) {
      heights[y * w + 7] = 1094;
      heights[y * w + 8] = 1094;
    }
    const terrainField = new TerrainGpuField({
      width: w,
      height: h,
      rectangle: new Rectangle(west, south, east, north),
      heights,
    });

    const origin = Cartesian3.fromDegrees(6.01, 45.05, 1100);
    const target = Cartesian3.fromDegrees(6.09, 45.05, 1100);

    const los = new LineOfSightAnalysis({
      origin,
      targets: [target],
      terrainField,
      ellipsoidOcclusion: false,
      mode: LOS_MODE.ANALYTIC,
      includeProfile: true,
      profileSamples: 25,
      frequencyGhz: 2.4,
      kFactor: 1.0,
      fresnelClearanceRatio: 0.6,
    });

    const out = await los.analyze();
    expect(out.summary.total).toBe(1);
    expect(out.summary.visible).toBe(1);
    expect(out.summary.fresnelClear).toBe(0);
    expect(out.summary.fresnelObstructed).toBe(1);

    const r = out.results[0];
    expect(r.visible).toBe(true);
    expect(r.fresnelClear).toBe(false);
    expect(r.minFresnelClearanceM).toBeLessThan(0);

    const mid = r.profile[12];
    expect(mid.fresnelRadiusM).toBeGreaterThan(10);
    expect(mid.fresnelRequiredM).toBeCloseTo(mid.fresnelRadiusM * 0.6, 4);

    // At 24 GHz (10x higher frequency -> ~3.16x smaller Fresnel radius), 6 m clears 60% Fresnel.
    los.update({ frequencyGhz: 24 });
    const out24 = await los.analyze();
    expect(out24.results[0].fresnelClear).toBe(true);
    expect(out24.results[0].minFresnelClearanceM).toBeGreaterThan(0);

    los.destroy();
    terrainField.destroy();
  });

  it("raises refractedRayHeightM with kFactor=4/3 compared to optical kFactor=1", async () => {
    const { Cartesian3 } = getCesium();
    const origin = Cartesian3.fromDegrees(6.0, 45.0, 1000);
    const target = Cartesian3.fromDegrees(6.2, 45.0, 1000);

    const losOptical = new LineOfSightAnalysis({
      origin,
      targets: [target],
      ellipsoidOcclusion: false,
      mode: LOS_MODE.ANALYTIC,
      includeProfile: true,
      profileSamples: 11,
      kFactor: 1.0,
    });
    const outOpt = await losOptical.analyze();

    const losRf = new LineOfSightAnalysis({
      origin,
      targets: [target],
      ellipsoidOcclusion: false,
      mode: LOS_MODE.ANALYTIC,
      includeProfile: true,
      profileSamples: 11,
      kFactor: 4 / 3,
    });
    const outRf = await losRf.analyze();

    const midOpt = outOpt.results[0].profile[5];
    const midRf = outRf.results[0].profile[5];
    expect(midOpt.refractedRayHeightM).toBeCloseTo(midOpt.rayHeightM, 6);
    expect(midRf.refractedRayHeightM).toBeGreaterThan(midOpt.rayHeightM);

    losOptical.destroy();
    losRf.destroy();
  });

  it("samples an elevation + RF Fresnel profile along any local azimuth for DetailedSensor and OpenViewshed", async () => {
    const { Cartesian3, Transforms, HeadingPitchRoll } = getCesium();
    const origin = Cartesian3.fromDegrees(6.0, 45.0, 1200);
    const sensor = DetailedSensor.omni({
      id: "az-profile-omni",
      modelMatrix: Transforms.headingPitchRollToFixedFrame(
        origin,
        new HeadingPitchRoll(0, 0, 0),
      ),
      zMax: 3000,
    });
    const prof = await sensor.sampleElevationProfile({
      azimuthDeg: 135,
      rangeM: 2000,
      samples: 12,
      frequencyGhz: 2.4,
      kFactor: 4 / 3,
    });
    expect(prof.azimuthDeg).toBe(135);
    expect(prof.profile.length).toBe(12);
    expect(prof.profile[6].fresnelRadiusM).toBeGreaterThan(5);

    const vs = new OpenViewshed({ origin, azimuth: 45, maxRange: 2500 });
    const vsProf = await vs.sampleElevationProfile({
      azimuthDeg: 225,
      samples: 10,
    });
    expect(vsProf.azimuthDeg).toBe(225);
    expect(vsProf.profile.length).toBe(10);

    vs.destroy();
    sensor.destroy();
  });
});
