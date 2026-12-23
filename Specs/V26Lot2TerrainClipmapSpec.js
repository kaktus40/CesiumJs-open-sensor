import { getCesium } from "../src/cesium.js";
import { SensorManager } from "../src/core/SensorManager.js";
import {
  bakeLocalClipmapFromTerrainProvider,
  clearLocalClipmapCache,
} from "../src/gpu/TerrainGpuField.js";

describe("v2.6 Lot 2 — Frustum-Independent TerrainProvider Clipmap & LRU Cache", () => {
  it("bakes a 64x64 clipmap from a TerrainProvider and hits the LRU cache on repeated calls", async () => {
    clearLocalClipmapCache();
    const { Cartesian3 } = getCesium();
    const origin = Cartesian3.fromDegrees(6.03, 45.05, 1450);

    let providerCalls = 0;
    const fakeProvider = {
      async sampleTerrainMostDetailed(cartos) {
        providerCalls++;
        for (let i = 0; i < cartos.length; i++) {
          const lonDeg = (cartos[i].longitude * 180) / Math.PI;
          // Synthetic off-screen mountain ridge around lon=6.05
          cartos[i].height = Math.abs(lonDeg - 6.05) < 0.01 ? 1850 : 900;
        }
        return cartos;
      },
    };

    const f1 = await bakeLocalClipmapFromTerrainProvider(
      fakeProvider,
      origin,
      4000,
    );
    expect(f1.width).toBe(64);
    expect(f1.height).toBe(64);
    expect(f1.sampledCount).toBe(4096);
    expect(f1.maxHeight).toBe(1850);
    expect(providerCalls).toBe(1);

    // Second call for same region hits LRU cache (no extra provider call).
    const f2 = await bakeLocalClipmapFromTerrainProvider(
      fakeProvider,
      origin,
      4000,
    );
    expect(providerCalls).toBe(1);
    expect(f2.maxHeight).toBe(1850);

    f1.destroy();
    f2.destroy();
    clearLocalClipmapCache();
  });

  it("rebakes SensorManager clipmap only when moving beyond 25% of maxRangeM", async () => {
    clearLocalClipmapCache();
    const { Cartesian3 } = getCesium();
    const origin = Cartesian3.fromDegrees(6.03, 45.05, 1450);

    let providerCalls = 0;
    const fakeProvider = {
      async sampleTerrainMostDetailed(cartos) {
        providerCalls++;
        for (let i = 0; i < cartos.length; i++) {
          cartos[i].height = 1000 + providerCalls * 10;
        }
        return cartos;
      },
    };

    const manager = new SensorManager(null, { backend: "cpu" });
    await manager.attachLocalTerrainProviderClipmap(fakeProvider, origin, 4000);
    expect(providerCalls).toBe(1);

    // Small displacement (~400 m < 25% of 4000 m = 1000 m): skipped.
    const smallMove = Cartesian3.fromDegrees(6.035, 45.05, 1450);
    const didRebakeSmall =
      await manager.updateTerrainProviderClipmapOrigin(smallMove);
    expect(didRebakeSmall).toBe(false);
    expect(providerCalls).toBe(1);

    // Large displacement (~2500 m > 1000 m): rebakes.
    const largeMove = Cartesian3.fromDegrees(6.062, 45.05, 1450);
    const didRebakeLarge =
      await manager.updateTerrainProviderClipmapOrigin(largeMove);
    expect(didRebakeLarge).toBe(true);
    expect(providerCalls).toBe(2);

    manager.destroy();
    clearLocalClipmapCache();
  });
});
