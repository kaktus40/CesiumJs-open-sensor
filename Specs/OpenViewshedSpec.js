import { getCesium } from "../src/cesium.js";
import {
  OpenViewshed,
  buildViewshedModelMatrix,
} from "../src/render/OpenViewshed.js";
import {
  normalizeObserverHeightOffsetM,
  normalizeObserverHeightReference,
  normalizePcfTaps,
  normalizePcssScale,
} from "../src/render/FieldRampUtils.js";
import {
  RENDER_MODE,
  SENSOR_DEFERRED_FRAG_GLSL,
} from "../src/render/SensorDeferredStage.js";

describe("OpenViewshed & PCF Viewshed Stage", () => {
  it("constructs, updates in place, toggles enabled state, and destroys cleanly", () => {
    const { Cartesian3 } = getCesium();
    const origin = new Cartesian3(4510000, 510000, 4490000);

    const viewshed = new OpenViewshed({
      origin,
      azimuth: 45,
      elevation: -10,
      roll: 0,
      fovHorizontal: 90,
      fovVertical: 60,
      minRange: 10,
      maxRange: 2500,
      opacity: 0.5,
      pcfEnabled: true,
      pcfRadius: 1.5,
    });

    expect(viewshed.isEnabled()).toBe(true);
    expect(viewshed.isDestroyed()).toBe(false);
    expect(viewshed.getManager()).not.toBeNull();
    expect(viewshed.getSensor()).not.toBeNull();

    const firstSensor = viewshed.getSensor();
    const initialVersion = firstSensor.version;

    // Pose-only update keeps the same DetailedSensor instance
    viewshed.update({ azimuth: 120, elevation: -5 });
    expect(viewshed.getSensor()).toBe(firstSensor);
    expect(firstSensor.version).toBeGreaterThan(initialVersion);

    // Geometry update replaces the underlying sensor cleanly
    viewshed.update({ fovHorizontal: 110, maxRange: 3000 });
    expect(viewshed.getSensor()).not.toBe(firstSensor);
    expect(viewshed.getManager().getStats().sensorCount).toBe(1);

    viewshed.setEnabled(false);
    expect(viewshed.isEnabled()).toBe(false);
    expect(viewshed.getSensor().show).toBe(false);

    viewshed.destroy();
    expect(viewshed.isDestroyed()).toBe(true);
    expect(viewshed.getSensor()).toBeNull();
    expect(viewshed.getManager()).toBeNull();
  });

  it("validates FOV and range bounds and builds right-handed model matrices", () => {
    const { Cartesian3 } = getCesium();
    const origin = new Cartesian3(4510000, 510000, 4490000);

    expect(() => new OpenViewshed({ origin, fovHorizontal: 0 })).toThrow();
    expect(() => new OpenViewshed({ origin, fovVertical: 180 })).toThrow();
    expect(
      () => new OpenViewshed({ origin, minRange: 500, maxRange: 200 }),
    ).toThrow();

    const m = buildViewshedModelMatrix(origin, 90, 0, 0);
    // Translation column must match origin
    expect(m[12]).toBeCloseTo(origin.x, 3);
    expect(m[13]).toBeCloseTo(origin.y, 3);
    expect(m[14]).toBeCloseTo(origin.z, 3);
  });

  it("includes PCF filtering and configurable viewshed color uniforms in deferred shader", () => {
    expect(RENDER_MODE.VIEWSHED).toBe("viewshed");
    expect(SENSOR_DEFERRED_FRAG_GLSL.includes("u_pcfEnabled")).toBe(true);
    expect(SENSOR_DEFERRED_FRAG_GLSL.includes("u_pcfRadius")).toBe(true);
    expect(SENSOR_DEFERRED_FRAG_GLSL.includes("u_viewshedVisibleColor")).toBe(
      true,
    );
    expect(SENSOR_DEFERRED_FRAG_GLSL.includes("u_viewshedOccludedColor")).toBe(
      true,
    );
    expect(
      SENSOR_DEFERRED_FRAG_GLSL.includes("u_viewshedOutOfRangeColor"),
    ).toBe(true);
    expect(SENSOR_DEFERRED_FRAG_GLSL.includes("evalSampleContribution")).toBe(
      true,
    );
    expect(SENSOR_DEFERRED_FRAG_GLSL.includes("coverageSum += visFactor")).toBe(
      true,
    );
    expect(SENSOR_DEFERRED_FRAG_GLSL.includes("lobeGain * visFactor")).toBe(
      true,
    );
    expect(SENSOR_DEFERRED_FRAG_GLSL.includes("u_pcfTaps")).toBe(true);
    expect(SENSOR_DEFERRED_FRAG_GLSL.includes("u_pcssEnabled")).toBe(true);
    expect(SENSOR_DEFERRED_FRAG_GLSL.includes("u_pcssScale")).toBe(true);
    expect(SENSOR_DEFERRED_FRAG_GLSL.includes("computePcfVisibility")).toBe(
      true,
    );
    expect(SENSOR_DEFERRED_FRAG_GLSL.includes("estimatePcssBlockerDist")).toBe(
      true,
    );
    expect(normalizePcfTaps(undefined)).toBe(4);
    expect(normalizePcfTaps(9)).toBe(9);
    expect(normalizePcfTaps(12)).toBe(12);
    expect(normalizePcfTaps(7)).toBe(4);
    expect(normalizePcssScale(undefined)).toBe(3.0);
    expect(normalizePcssScale(-2)).toBe(0.0);
    expect(normalizePcssScale(50)).toBe(20.0);
    expect(SENSOR_DEFERRED_FRAG_GLSL.includes("u_observerHeightOffsetM")).toBe(
      true,
    );
    expect(
      SENSOR_DEFERRED_FRAG_GLSL.includes("u_observerHeightReference"),
    ).toBe(true);
    expect(normalizeObserverHeightOffsetM(undefined)).toBe(0.0);
    expect(normalizeObserverHeightOffsetM(-5)).toBe(0.0);
    expect(normalizeObserverHeightOffsetM(30)).toBe(30.0);
    expect(normalizeObserverHeightReference(undefined)).toBe("surface");
    expect(normalizeObserverHeightReference("terrain")).toBe("terrain");
    expect(normalizeObserverHeightReference("invalid")).toBe("surface");
  });
});
