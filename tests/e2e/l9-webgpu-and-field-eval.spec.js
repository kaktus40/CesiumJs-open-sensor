import { expect, test } from "@playwright/test";

test.describe("Lot L9 — WebGPU + WebGL2 Parity, ScalarFieldGrid & Full Prototypes", () => {
  test("verifies WebGPU + WebGL2 browser capabilities and GpuDeviceManager WebGPU init", async ({
    page,
  }) => {
    await page.goto("/");

    const caps = await page.evaluate(async () => {
      const { GpuDeviceManager } = await import("/src/gpu/GpuDeviceManager.js");
      const canvas = document.createElement("canvas");
      const hasWebGl2 = !!canvas.getContext("webgl2");
      const hasNavigatorGpu = !!navigator.gpu;
      const adapter = hasNavigatorGpu
        ? await navigator.gpu.requestAdapter()
        : null;
      const webgpuDevice = adapter ? await adapter.requestDevice() : null;
      webgpuDevice?.destroy?.();

      const gpuMgr = new GpuDeviceManager();
      const info = await gpuMgr.init();
      gpuMgr.destroy();

      return {
        hasWebGl2,
        hasNavigatorGpu,
        hasAdapter: !!adapter,
        hasWebGpuDevice: !!webgpuDevice,
        level: info.level,
      };
    });

    expect(caps.hasWebGl2).toBe(true);
    expect(caps.hasNavigatorGpu).toBe(true);
    expect(caps.hasAdapter).toBe(true);
    expect(caps.hasWebGpuDevice).toBe(true);
    expect(["webgpu", "webgl2"]).toContain(caps.level);
  });

  test("executes evaluateScalarFieldGrid on WebGPU, WebGL2 and CPU with strict parity and zero WebGL errors", async ({
    page,
  }) => {
    test.setTimeout(60000);
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error" && !msg.text().includes("404 (Not Found)")) {
        errors.push(msg.text());
      }
    });

    await page.goto("/");
    await page.addScriptTag({
      url: "/node_modules/cesium/Build/Cesium/Cesium.js",
    });

    const result = await page.evaluate(async () => {
      window.CESIUM_BASE_URL = "/node_modules/cesium/Build/Cesium/";
      const Cesium = window.Cesium;
      const {
        configureCesium,
        DetailedSensor,
        FALLOFF_SCALE,
        RENDER_MODE,
        SensorManager,
      } = await import("/src/index.js");
      configureCesium(Cesium);

      const container = document.createElement("div");
      container.style.width = "320px";
      container.style.height = "240px";
      document.body.appendChild(container);

      const viewer = new Cesium.Viewer(container, {
        animation: false,
        timeline: false,
        geocoder: false,
        homeButton: false,
        sceneModePicker: false,
        baseLayerPicker: false,
        navigationHelpButton: false,
        infoBox: false,
        selectionIndicator: false,
        imageryProvider: false,
      });

      const mgr = new SensorManager(viewer.scene, {
        ellipsoidOcclusion: false,
      });
      viewer.scene.render();
      const gw = 32;
      const gh = 32;
      const heights = new Float32Array(gw * gh).fill(100.0);
      for (let x = 0; x < gw; x++) {
        heights[12 * gw + x] = 900.0;
      }
      const bounds = { west: 5.99, south: 45.0, east: 6.01, north: 45.02 };
      mgr.attachHeightGrid({ heights, width: gw, height: gh, ...bounds });

      const northRot = Cesium.Matrix3.fromRotationX(-Math.PI / 2);
      const makeNorthFrame = (lon, lat, h) =>
        Cesium.Matrix4.multiplyByMatrix3(
          Cesium.Transforms.eastNorthUpToFixedFrame(
            Cesium.Cartesian3.fromDegrees(lon, lat, h),
          ),
          northRot,
          new Cesium.Matrix4(),
        );

      const s1 = DetailedSensor.conic({
        id: "l9-s1",
        modelMatrix: makeNorthFrame(6.0, 45.002, 200.0),
        outerHalfAngle: Math.PI * 0.35,
        zMax: 15000.0,
        weight: 12.0,
        falloffExponent: 2.0,
        falloffRefDist: 1000.0,
        angularFalloff: 0.5,
        lod: 2,
        gainLut: {
          horizontal: new Float32Array(360).fill(0.8),
          vertical: new Float32Array(181).fill(0.9),
          mode: "linear",
        },
      });
      const s2 = DetailedSensor.conic({
        id: "l9-s2",
        modelMatrix: makeNorthFrame(6.002, 45.003, 200.0),
        outerHalfAngle: Math.PI * 0.35,
        zMax: 15000.0,
        weight: 8.0,
        falloffExponent: 1.5,
        falloffRefDist: 1000.0,
        lod: 2,
        gainLut: {
          horizontal: new Float32Array(360).fill(-3.0),
          vertical: new Float32Array(181).fill(-1.0),
          mode: "db",
        },
      });
      mgr.add(s1);
      mgr.add(s2);

      // Ensure dirty pages & GPU manager are initialized on WebGL2 (<1s), then
      // attach SwiftShader WebGPU device if GpuDeviceManager skipped software
      // WebGPU in headless CI so `forceBackend: "webgpu"` executes real WGSL.
      await mgr.updateDirtyPages();
      let extraWgpuDevice = null;
      if (
        mgr._gpuManager &&
        !mgr._gpuManager.getWebGpuDevice() &&
        navigator.gpu
      ) {
        const ad = await navigator.gpu.requestAdapter();
        if (ad) {
          extraWgpuDevice = await ad.requestDevice();
          mgr._gpuManager.getWebGpuDevice = () => extraWgpuDevice;
        }
      }

      const commonOpts = {
        bounds,
        width: 16,
        height: 16,
        heightAboveGroundM: 50.0,
        mode: RENDER_MODE.WEIGHTED_MAX,
        falloffScale: FALLOFF_SCALE.POWER,
        flushDirty: false,
      };

      const resCpu = await mgr.evaluateScalarFieldGrid({
        ...commonOpts,
        forceBackend: "cpu",
      });
      const resGl2 = await mgr.evaluateScalarFieldGrid({
        ...commonOpts,
        forceBackend: "webgl2",
      });
      const resGpu = await mgr.evaluateScalarFieldGrid({
        ...commonOpts,
        forceBackend: "webgpu",
      });

      let maxDiffGl2Gpu = 0;
      for (let i = 0; i < resCpu.values.length; i++) {
        maxDiffGl2Gpu = Math.max(
          maxDiffGl2Gpu,
          Math.abs(resGl2.values[i] - resGpu.values[i]),
        );
      }

      // Symmetric customField (glsl + wgsl + cpu) across WebGPU, WebGL2 & CPU
      const customField = {
        glsl: "float evaluateCustomField(OpenSensorFieldSample s) { return s.visible ? (s.weight / (1.0 + s.dist * 0.001)) : 0.0; }",
        wgsl: "fn evaluateCustomField(s: OpenSensorFieldSample) -> f32 { if (s.visible) { return s.weight / (1.0 + s.dist * 0.001); } return 0.0; }",
        cpu: (s) => (s.visible ? s.weight / (1.0 + s.dist * 0.001) : 0.0),
      };
      const customCpu = await mgr.evaluateScalarFieldGrid({
        ...commonOpts,
        mode: RENDER_MODE.WEIGHTED_SUM,
        customField,
        forceBackend: "cpu",
      });
      const customGl2 = await mgr.evaluateScalarFieldGrid({
        ...commonOpts,
        mode: RENDER_MODE.WEIGHTED_SUM,
        customField,
        forceBackend: "webgl2",
      });
      const customGpu = await mgr.evaluateScalarFieldGrid({
        ...commonOpts,
        mode: RENDER_MODE.WEIGHTED_SUM,
        customField,
        forceBackend: "webgpu",
      });

      let maxCustomDiffGl2Gpu = 0;
      for (let i = 0; i < customCpu.values.length; i++) {
        maxCustomDiffGl2Gpu = Math.max(
          maxCustomDiffGl2Gpu,
          Math.abs(customGl2.values[i] - customGpu.values[i]),
        );
      }

      extraWgpuDevice?.destroy?.();
      mgr.destroy();
      viewer.destroy();
      container.remove();

      return {
        backends: [resCpu.backend, resGl2.backend, resGpu.backend],
        covered: [
          resCpu.coveredCount,
          resGl2.coveredCount,
          resGpu.coveredCount,
        ],
        occluded: [
          resCpu.occludedCount,
          resGl2.occludedCount,
          resGpu.occludedCount,
        ],
        maxDiffGl2Gpu,
        maxCustomDiffGl2Gpu,
        interiorCpu: resCpu.values[10 * 16 + 8],
        interiorGl2: resGl2.values[10 * 16 + 8],
        interiorGpu: resGpu.values[10 * 16 + 8],
        customInteriorCpu: customCpu.values[12 * 16 + 8],
        customInteriorGl2: customGl2.values[12 * 16 + 8],
        customInteriorGpu: customGpu.values[12 * 16 + 8],
      };
    });

    expect(errors).toEqual([]);
    expect(result.backends).toEqual(["cpu", "webgl2", "webgpu"]);
    expect(result.covered[0]).toBeGreaterThan(0);
    expect(result.occluded[0]).toBeGreaterThan(0);
    expect(result.covered[1]).toBeGreaterThan(0);
    expect(result.covered[2]).toBe(result.covered[1]);
    expect(result.occluded[2]).toBe(result.occluded[1]);
    expect(Math.abs(result.covered[1] - result.covered[0])).toBeLessThanOrEqual(
      10,
    );
    expect(result.maxDiffGl2Gpu).toBeLessThan(1e-3);
    expect(result.maxCustomDiffGl2Gpu).toBeLessThan(1e-3);
    expect(Math.abs(result.interiorGl2 - result.interiorCpu)).toBeLessThan(
      0.05,
    );
    expect(Math.abs(result.interiorGpu - result.interiorCpu)).toBeLessThan(
      0.05,
    );
    expect(
      Math.abs(result.customInteriorGl2 - result.customInteriorCpu),
    ).toBeLessThan(0.05);
    expect(
      Math.abs(result.customInteriorGpu - result.customInteriorCpu),
    ).toBeLessThan(0.05);
  });

  test("renders WEIGHTED_MAX + LOG10 + gainLut + angularFalloff + customField in Cesium Viewer without shader errors", async ({
    page,
  }) => {
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "info") console.log(msg.text());
      if (msg.type() === "error" && !msg.text().includes("404 (Not Found)")) {
        errors.push(msg.text());
      }
    });

    await page.goto("/");
    await page.addScriptTag({
      url: "/node_modules/cesium/Build/Cesium/Cesium.js",
    });

    const ok = await page.evaluate(async () => {
      window.CESIUM_BASE_URL = "/node_modules/cesium/Build/Cesium/";
      const Cesium = window.Cesium;
      const {
        configureCesium,
        DetailedSensor,
        FALLOFF_SCALE,
        RENDER_MODE,
        SensorManager,
      } = await import("/src/index.js");
      configureCesium(Cesium);

      const container = document.createElement("div");
      container.style.width = "320px";
      container.style.height = "240px";
      document.body.appendChild(container);

      const viewer = new Cesium.Viewer(container, {
        animation: false,
        timeline: false,
        geocoder: false,
        homeButton: false,
        sceneModePicker: false,
        baseLayerPicker: false,
        navigationHelpButton: false,
        infoBox: false,
        selectionIndicator: false,
        imageryProvider: false,
      });

      const mgr = new SensorManager(viewer.scene, {
        renderMode: RENDER_MODE.WEIGHTED_MAX,
        falloffScale: FALLOFF_SCALE.LOG,
        fieldThreshold: -85,
        belowThresholdColor: new Cesium.Color(0.2, 0.2, 0.8, 0.35),
        customField: {
          glsl: "float evaluateCustomField(OpenSensorFieldSample s) { return s.weight - 10.0 * log(max(s.dist, 1.0)) / 2.302585; }",
          wgsl: "fn evaluateCustomField(s: OpenSensorFieldSample) -> f32 { return s.weight - 10.0 * log(max(s.dist, 1.0)) / 2.302585; }",
        },
      });

      const origin = Cesium.Cartesian3.fromDegrees(6.0, 45.0, 200.0);
      mgr.add(
        DetailedSensor.omni({
          id: "viewer-lut",
          modelMatrix: Cesium.Transforms.eastNorthUpToFixedFrame(origin),
          verticalHalfAngle: 0.05,
          zMax: 5000.0,
          weight: -30.0,
          angularFalloff: 1.0,
          gainLut: {
            horizontal: new Float32Array(360).fill(-2.0),
            vertical: new Float32Array(181).fill(-1.0),
            mode: "db",
          },
        }),
      );

      viewer.camera.lookAt(
        origin,
        new Cesium.HeadingPitchRange(0, -0.7, 3000.0),
      );
      for (let i = 0; i < 4; i++) {
        viewer.scene.render();
      }

      const gl = viewer.scene.context._gl;
      const glErr = gl ? gl.getError() : 0;

      mgr.destroy();
      viewer.destroy();
      container.remove();
      return { glErr };
    });

    expect(errors).toEqual([]);
    expect(ok.glErr).toBe(0);
  });

  test("exercises Pylônes Gain LUT + Eval Grid 128x128 and verifies Catalog & PMTiles prototypes", async ({
    page,
  }) => {
    test.setTimeout(60000);
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "info") console.log(msg.text());
      if (msg.type() === "error" && !msg.text().includes("404 (Not Found)")) {
        errors.push(msg.text());
      }
    });

    await page.goto("/prototype/pylones.html?count=20");
    await page.waitForSelector("#gain-lut-toggle", { timeout: 25000 });
    await page.waitForSelector("#btn-eval-grid", { timeout: 25000 });

    await page.locator("#gain-lut-toggle").scrollIntoViewIfNeeded();
    await page.click("#gain-lut-toggle");
    await page.locator("#btn-eval-grid").scrollIntoViewIfNeeded();
    await page.click("#btn-eval-grid");
    await page.waitForFunction(
      () => {
        const el = document.getElementById("query-results");
        return (
          el && el.textContent && el.textContent.includes("Eval Grid 128x128")
        );
      },
      null,
      { timeout: 20000 },
    );

    const gridText = await page.locator("#query-results").textContent();
    expect(gridText).toContain("Eval Grid 128x128");

    // Verify Catalog prototype loads cleanly
    await page.goto("/prototype/catalog.html");
    await page.waitForSelector("canvas", { timeout: 20000 });

    // Verify PMTiles LOS prototype loads cleanly
    await page.goto("/prototype/pmtiles-los.html");
    await page.waitForSelector("canvas", { timeout: 20000 });

    expect(errors).toEqual([]);
  });

  test("verifies WebGPU/WebGL2/CPU parity for attenuationGrid + shadow geometry and log10 normalization", async ({
    page,
  }) => {
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error" && !msg.text().includes("404 (Not Found)")) {
        errors.push(msg.text());
      }
    });
    await page.goto("/");
    await page.addScriptTag({
      url: "/node_modules/cesium/Build/Cesium/Cesium.js",
    });

    const result = await page.evaluate(async () => {
      window.CESIUM_BASE_URL = "/node_modules/cesium/Build/Cesium/";
      const Cesium = window.Cesium;
      const OpenSensor = await import("/src/index.js");
      OpenSensor.configureCesium(Cesium);

      const bounds = { west: 6.0, south: 45.0, east: 6.02, north: 45.02 };
      const tW = 8;
      const tH = 8;
      const terrainHeights = new Float32Array(tW * tH).fill(100.0);
      for (let x = 0; x < tW; x++) {
        terrainHeights[3 * tW + x] = 350.0;
        terrainHeights[4 * tW + x] = 350.0;
      }
      const attenHeights = new Float32Array(tW * tH).fill(30.0);

      const hook = {
        glsl: `float evaluateCustomField(OpenSensorFieldSample s) {
          if (!s.visible) {
            return (s.shadowDepthM > 0.0 && s.grazingAngleRad > 0.0 && s.shadowClearanceM > 0.0) ? (1000.0 + s.mediaPathLength) : -1.0;
          }
          return s.mediaPathLength;
        }`,
        wgsl: `fn evaluateCustomField(s: OpenSensorFieldSample) -> f32 {
          if (!s.visible) {
            return select(-1.0, 1000.0 + s.mediaPathLength, s.shadowDepthM > 0.0 && s.grazingAngleRad > 0.0 && s.shadowClearanceM > 0.0);
          }
          return s.mediaPathLength;
        }`,
        cpu: (s) => {
          if (!s.visible) {
            return s.shadowDepthM > 0.0 &&
              s.grazingAngleRad > 0.0 &&
              s.shadowClearanceM > 0.0
              ? 1000.0 + s.mediaPathLength
              : -1.0;
          }
          return s.mediaPathLength;
        },
      };

      const container = document.createElement("div");
      container.style.width = "320px";
      container.style.height = "240px";
      document.body.appendChild(container);
      const viewer = new Cesium.Viewer(container, {
        animation: false,
        timeline: false,
        baseLayer: false,
        baseLayerPicker: false,
        geocoder: false,
        homeButton: false,
        infoBox: false,
        sceneModePicker: false,
        selectionIndicator: false,
        navigationHelpButton: false,
        creditContainer: document.createElement("div"),
        contextOptions: { webgl: { preserveDrawingBuffer: true } },
      });

      const mgr = new OpenSensor.SensorManager(viewer.scene, {
        ellipsoidOcclusion: false,
      });
      await mgr.initializeGpu();
      mgr.attachHeightGrid(
        { ...bounds, width: tW, height: tH, heights: terrainHeights },
        { units: "degrees" },
      );
      mgr.attachAttenuationGrid(
        { ...bounds, width: tW, height: tH, heights: attenHeights },
        { units: "degrees", steps: 10 },
      );
      const enu = Cesium.Transforms.eastNorthUpToFixedFrame(
        Cesium.Cartesian3.fromDegrees(6.01, 45.002, 120.0),
      );
      const rotNorth = Cesium.Matrix3.fromRotationX(-Math.PI * 0.5);
      const northModelMatrix = Cesium.Matrix4.multiplyByMatrix3(
        enu,
        rotNorth,
        new Cesium.Matrix4(),
      );
      mgr.add(
        OpenSensor.DetailedSensor.conic({
          id: "parity-atten-sensor",
          modelMatrix: northModelMatrix,
          outerHalfAngle: Math.PI * 0.45,
          zMax: 15000.0,
          weight: 100.0,
          falloffExponent: 0.0,
          occludedTransmission: 0.5,
          mediaAttenuationPerMeter: 0.01,
        }),
      );

      await mgr.updateDirtyPages();
      if (
        mgr._gpuManager &&
        !mgr._gpuManager.getWebGpuDevice() &&
        navigator.gpu
      ) {
        const ad = await navigator.gpu.requestAdapter();
        if (ad) {
          const extraWgpuDevice = await ad.requestDevice();
          mgr._gpuManager.getWebGpuDevice = () => extraWgpuDevice;
        }
      }

      const opts = {
        bounds,
        width: 8,
        height: 8,
        heightAboveGroundM: 5.0,
        mode: OpenSensor.RENDER_MODE.WEIGHTED_MAX,
        customField: hook,
        flushDirty: false,
      };

      const resWebGpu = await mgr.evaluateScalarFieldGrid({
        ...opts,
        forceBackend: "webgpu",
      });
      const resWebGl2 = await mgr.evaluateScalarFieldGrid({
        ...opts,
        forceBackend: "webgl2",
      });
      const resCpu = await mgr.evaluateScalarFieldGrid({
        ...opts,
        forceBackend: "cpu",
      });

      let maxDiffGpuGl2 = 0;
      for (let i = 0; i < resCpu.values.length; i++) {
        maxDiffGpuGl2 = Math.max(
          maxDiffGpuGl2,
          Math.abs(resWebGpu.values[i] - resWebGl2.values[i]),
        );
      }

      mgr.destroy();

      // Also test Viewer + SensorDeferredStage with fieldNormalization: "log10" + attenuationGrid + colorRamp + fieldParams
      const vMgr = new OpenSensor.SensorManager(viewer.scene, {
        renderMode: OpenSensor.RENDER_MODE.WEIGHTED_SUM,
        falloffScale: OpenSensor.FALLOFF_SCALE.POWER,
        fieldNormalization: "log10",
        fieldMin: 1e-4,
        fieldMax: 100.0,
        fieldParams: [1.0, 2.0, 3.0, 4.0],
        colorRamp: [
          { stop: 0.0, color: "#440154" },
          { stop: 0.5, color: "#21918c" },
          { stop: 1.0, color: "#fde725" },
        ],
        showVolumes: false,
      });
      await vMgr.initializeGpu();
      vMgr.attachAttenuationGrid(
        { ...bounds, width: tW, height: tH, heights: attenHeights },
        { units: "degrees", steps: 8 },
      );
      const origin = Cesium.Cartesian3.fromDegrees(6.01, 45.01, 150.0);
      vMgr.add(
        OpenSensor.DetailedSensor.omni({
          id: "viewer-log10",
          modelMatrix: Cesium.Transforms.eastNorthUpToFixedFrame(origin),
          verticalHalfAngle: 1.4,
          zMax: 5000.0,
          weight: 50.0,
          mediaAttenuationPerMeter: 0.01,
        }),
      );
      viewer.entities.add({
        position: Cesium.Cartesian3.fromDegrees(6.01, 45.01, 0.0),
        box: {
          dimensions: new Cesium.Cartesian3(3000, 3000, 10),
          material: Cesium.Color.DARKSLATEGRAY,
        },
      });
      viewer.camera.lookAt(
        origin,
        new Cesium.HeadingPitchRange(0, -0.7, 3000.0),
      );
      for (let f = 0; f < 30; f++) {
        viewer.dataSourceDisplay.update(viewer.clock.currentTime);
        viewer.scene.render();
        if (viewer.scene.globe.tilesLoaded) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      await vMgr.updateDirtyPages();
      viewer.scene.render();
      const gl = viewer.scene.context._gl;
      const readCanvasSum = () => {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        const buf = new Uint8Array(320 * 240 * 4);
        gl.readPixels(0, 0, 320, 240, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        return buf;
      };
      vMgr.fieldOpacity = 0.0;
      viewer.scene.render();
      const pxZero = readCanvasSum();
      vMgr.fieldOpacity = 0.5;
      viewer.scene.render();
      vMgr.fieldOpacity = 1.0;
      viewer.scene.render();
      const pxFull = readCanvasSum();
      let opacityDelta = 0;
      for (let i = 0; i < pxZero.length; i += 4) {
        opacityDelta +=
          Math.abs(pxFull[i] - pxZero[i]) +
          Math.abs(pxFull[i + 1] - pxZero[i + 1]) +
          Math.abs(pxFull[i + 2] - pxZero[i + 2]);
      }

      // Verify PCF shadow smoothing across rectangular, parabolic, torus & omni in all modes
      const mmOrigin = Cesium.Transforms.eastNorthUpToFixedFrame(origin);
      vMgr.add(
        OpenSensor.DetailedSensor.rectangular({
          id: "pcf-rect",
          modelMatrix: mmOrigin,
          xHalfAngle: 0.6,
          yHalfAngle: 0.4,
          zMax: 4000.0,
          weight: 30.0,
        }),
      );
      vMgr.add(
        OpenSensor.DetailedSensor.parabolic({
          id: "pcf-para",
          modelMatrix: mmOrigin,
          beamHalfAngle: 0.25,
          zMax: 4000.0,
          weight: 30.0,
        }),
      );
      vMgr.add(
        OpenSensor.DetailedSensor.torus({
          id: "pcf-torus",
          modelMatrix: mmOrigin,
          verticalHalfAngle: 0.35,
          zMax: 4000.0,
          weight: 30.0,
        }),
      );
      await vMgr.updateDirtyPages();
      vMgr.pcfEnabled = true;
      vMgr.pcfRadius = 1.5;
      for (const taps of [4, 9, 12]) {
        vMgr.pcfTaps = taps;
        vMgr.pcssEnabled = taps === 12;
        vMgr.pcssScale = 3.5;
        for (const mode of [
          OpenSensor.RENDER_MODE.WEIGHTED_SUM,
          OpenSensor.RENDER_MODE.WEIGHTED_MAX,
          OpenSensor.RENDER_MODE.HEATMAP,
          OpenSensor.RENDER_MODE.FOOTPRINT,
        ]) {
          vMgr.renderMode = mode;
          viewer.scene.render();
        }
      }
      vMgr.falloffScale = OpenSensor.FALLOFF_SCALE.LOG;
      vMgr.renderMode = OpenSensor.RENDER_MODE.WEIGHTED_SUM;
      viewer.scene.render();

      // Verify observerHeightOffsetM = 0 (shadowed behind 15m wall) vs 30 (lit above 15m wall)
      vMgr.destroy();
      const obsOrigin = Cesium.Cartesian3.fromDegrees(6.05, 45.05, 5.0);
      const wallPos = Cesium.Cartesian3.fromDegrees(6.0508, 45.05, 7.5);
      const wallEntity = viewer.entities.add({
        position: wallPos,
        box: {
          dimensions: new Cesium.Cartesian3(20, 400, 15),
          material: Cesium.Color.GRAY,
        },
      });
      const obsMgr = new OpenSensor.SensorManager(viewer.scene, {
        renderMode: OpenSensor.RENDER_MODE.VIEWSHED,
        ellipsoidOcclusion: false,
        showVolumes: false,
        observerHeightOffsetM: 0.0,
      });
      await obsMgr.initializeGpu();
      obsMgr.addOccluder(wallEntity);
      obsMgr.add(
        OpenSensor.DetailedSensor.omni({
          id: "obs-height-test",
          modelMatrix: Cesium.Transforms.eastNorthUpToFixedFrame(obsOrigin),
          verticalHalfAngle: 1.4,
          zMax: 3000.0,
        }),
      );
      viewer.camera.lookAt(
        Cesium.Cartesian3.fromDegrees(6.0518, 45.05, 0.0),
        new Cesium.HeadingPitchRange(0, -0.8, 350.0),
      );
      viewer.dataSourceDisplay.update(viewer.clock.currentTime);
      await obsMgr.updateDirtyPages();
      viewer.scene.render();
      const pxObs0 = readCanvasSum();
      obsMgr.observerHeightOffsetM = 30.0;
      viewer.scene.render();
      const pxObs30 = readCanvasSum();
      let observerHeightDelta = 0;
      for (let i = 0; i < pxObs0.length; i += 4) {
        observerHeightDelta +=
          Math.abs(pxObs30[i] - pxObs0[i]) +
          Math.abs(pxObs30[i + 1] - pxObs0[i + 1]) +
          Math.abs(pxObs30[i + 2] - pxObs0[i + 2]);
      }
      obsMgr.destroy();

      // Verify headless renderStage=false (zero PostProcessStage added), setRenderSuspended & maxBudgetMs
      const stageCountBefore = viewer.scene.postProcessStages.length;
      const hdMgr = new OpenSensor.SensorManager(viewer.scene, {
        renderStage: false,
        autoUpdateAtlas: false,
        ellipsoidOcclusion: false,
      });
      const hdStageCount = viewer.scene.postProcessStages.length;
      hdMgr.add(
        OpenSensor.DetailedSensor.omni({
          id: "hd-omni",
          modelMatrix: Cesium.Transforms.eastNorthUpToFixedFrame(
            Cesium.Cartesian3.fromDegrees(6.01, 45.01, 150.0),
          ),
          verticalHalfAngle: Math.PI * 0.45,
          zMax: 10000.0,
        }),
      );
      const hdPages = await hdMgr.updateDirtyPages({
        budget: 4,
        maxBudgetMs: 50,
      });
      const hdGrid = await hdMgr.evaluateScalarFieldGrid({
        bounds,
        width: 4,
        height: 4,
        heightAboveGroundM: 200.0,
        mode: OpenSensor.RENDER_MODE.WEIGHTED_MAX,
        flushDirty: false,
      });
      hdMgr.setRenderStage(true);
      const hdStageCountAfter = viewer.scene.postProcessStages.length;
      hdMgr.setRenderSuspended(true);
      const hdSuspended = hdMgr.isRenderSuspended();
      hdMgr.setRenderSuspended(false);
      hdMgr.destroy();
      const glErr = gl ? gl.getError() : 0;

      const resExclGpu = await (async () => {
        const em = new OpenSensor.SensorManager(viewer.scene, {
          ellipsoidOcclusion: false,
          fieldParams: [3.0, 4.0, 0.0, 0.0],
        });
        await em.initializeGpu();
        const sA = OpenSensor.DetailedSensor.omni({
          id: "excl-a",
          modelMatrix: Cesium.Transforms.eastNorthUpToFixedFrame(
            Cesium.Cartesian3.fromDegrees(6.01, 45.01, 150.0),
          ),
          verticalHalfAngle: Math.PI * 0.45,
          zMax: 15000.0,
          userData: 10.0,
          userData2: 20.0,
        });
        const sB = OpenSensor.DetailedSensor.omni({
          id: "excl-b",
          modelMatrix: Cesium.Transforms.eastNorthUpToFixedFrame(
            Cesium.Cartesian3.fromDegrees(6.01, 45.01, 150.0),
          ),
          verticalHalfAngle: Math.PI * 0.45,
          zMax: 15000.0,
          userData: 500.0,
          userData2: 500.0,
        });
        em.add(sA);
        em.add(sB);
        await em.updateDirtyPages();
        if (
          em._gpuManager &&
          !em._gpuManager.getWebGpuDevice() &&
          navigator.gpu
        ) {
          const ad = await navigator.gpu.requestAdapter();
          if (ad) {
            const dev = await ad.requestDevice();
            em._gpuManager.getWebGpuDevice = () => dev;
          }
        }
        const uHook = {
          glsl: `float evaluateCustomField(OpenSensorFieldSample s) {
            return s.userData + s.userData2 + s.fieldParams.x + s.fieldParams.y;
          }`,
          wgsl: `fn evaluateCustomField(s: OpenSensorFieldSample) -> f32 {
            return s.userData + s.userData2 + s.fieldParams.x + s.fieldParams.y;
          }`,
          cpu: (s) =>
            s.userData + s.userData2 + s.fieldParams[0] + s.fieldParams[1],
        };
        const commonExcl = {
          bounds,
          width: 4,
          height: 4,
          heightAboveGroundM: 200.0,
          mode: OpenSensor.RENDER_MODE.WEIGHTED_SUM,
          customField: uHook,
          excludeSensorIds: ["excl-b"],
          polygon: [
            [6.0, 45.0],
            [6.015, 45.0],
            [6.015, 45.015],
            [6.0, 45.015],
          ],
          flushDirty: false,
        };
        const gRes = await em.evaluateScalarFieldGrid({
          ...commonExcl,
          forceBackend: "webgpu",
        });
        const lRes = await em.evaluateScalarFieldGrid({
          ...commonExcl,
          forceBackend: "webgl2",
        });
        const cRes = await em.evaluateScalarFieldGrid({
          ...commonExcl,
          forceBackend: "cpu",
        });
        em.destroy();
        return {
          gpuMax: Math.max(...gRes.values),
          glMax: Math.max(...lRes.values),
          cpuMax: Math.max(...cRes.values),
          gpuMin: Math.min(...gRes.values),
          glMin: Math.min(...lRes.values),
          cpuMin: Math.min(...cRes.values),
        };
      })();

      vMgr.destroy();
      viewer.destroy();
      container.remove();

      const visibleSample = resCpu.values.find((v) => v > 0 && v < 1000) || 0;
      const shadowSample = resCpu.values.find((v) => v > 1000) || 0;

      return {
        gpuBackend: resWebGpu.backend,
        glBackend: resWebGl2.backend,
        cpuBackend: resCpu.backend,
        visibleSample,
        shadowSample,
        gpuVisibleSample: resWebGpu.values.find((v) => v > 0 && v < 1000) || 0,
        gpuShadowSample: resWebGpu.values.find((v) => v > 1000) || 0,
        maxDiffGpuGl2,
        opacityDelta,
        observerHeightDelta,
        headlessStageDelta: hdStageCount - stageCountBefore,
        headlessStageAfterEnable: hdStageCountAfter - stageCountBefore,
        headlessPages: hdPages,
        headlessGridMax: Math.max(...hdGrid.values),
        hdSuspended,
        exclGpuMax: resExclGpu.gpuMax,
        exclGlMax: resExclGpu.glMax,
        exclCpuMax: resExclGpu.cpuMax,
        exclGpuMin: resExclGpu.gpuMin,
        exclGlMin: resExclGpu.glMin,
        exclCpuMin: resExclGpu.cpuMin,
        glErr,
      };
    });

    expect(errors).toEqual([]);
    expect(result.gpuBackend).toBe("webgpu");
    expect(result.glBackend).toBe("webgl2");
    expect(result.cpuBackend).toBe("cpu");
    expect(result.visibleSample).toBeGreaterThan(0);
    expect(result.shadowSample).toBeGreaterThan(1000);
    expect(result.gpuVisibleSample).toBeGreaterThan(0);
    expect(result.gpuShadowSample).toBeGreaterThan(1000);
    expect(result.maxDiffGpuGl2).toBeLessThan(1.0);
    expect(result.opacityDelta).toBeGreaterThan(0);
    expect(result.observerHeightDelta).toBeGreaterThan(0);
    expect(result.headlessStageDelta).toBe(0);
    expect(result.headlessStageAfterEnable).toBeGreaterThan(0);
    expect(result.headlessPages).toBe(1);
    expect(result.headlessGridMax).toBeGreaterThan(0);
    expect(result.hdSuspended).toBe(true);
    expect(result.exclGpuMax).toBeCloseTo(37.0, 2);
    expect(result.exclGlMax).toBeCloseTo(37.0, 2);
    expect(result.exclCpuMax).toBeCloseTo(37.0, 2);
    expect(result.exclGpuMin).toBe(0);
    expect(result.exclGlMin).toBe(0);
    expect(result.exclCpuMin).toBe(0);
    expect(result.glErr).toBe(0);
  });
});
