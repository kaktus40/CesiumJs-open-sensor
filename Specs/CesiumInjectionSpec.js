import { configureCesium, getCesium, resetCesium } from "../src/cesium.js";
import { createTestCesium } from "../scripts/cesium-test-double.mjs";

describe("Cesium injection", function () {
  it("returns the explicitly configured Cesium instance", function () {
    const custom = createTestCesium();
    configureCesium(custom);
    expect(getCesium()).toBe(custom);
    expect(typeof getCesium().Cartesian3).toBe("function");
    expect(typeof getCesium().Matrix4).toBe("function");
  });

  it("falls back to an empty object after reset without window.Cesium", function () {
    resetCesium();
    const resolved = getCesium();
    expect(typeof resolved).toBe("object");
    expect(resolved).not.toBeNull();
    configureCesium(createTestCesium());
  });
});
