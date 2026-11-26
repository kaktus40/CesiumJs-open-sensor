import { expect, test } from "@playwright/test";

test.describe("Lot L2 — Kernels GPGPU d'occlusion (Ellipsoïde DF64 + LBVH Entités & glTF concaves)", () => {
  test("produit sur WebGL2 (et WebGPU si dispo) un atlas conforme à l'oracle CPU Float64, y compris sur arche glTF concave", async ({
    page,
  }) => {
    await page.goto("/");
    await page.addScriptTag({
      url: "/node_modules/cesium/Build/Cesium/Cesium.js",
    });

    const report = await page.evaluate(async () => {
      const container = document.createElement("div");
      container.id = "cesiumContainer";
      container.style.width = "320px";
      container.style.height = "240px";
      document.body.appendChild(container);
      window.CESIUM_BASE_URL = "/node_modules/cesium/Build/Cesium/";

      const { configureCesium } = await import("/src/cesium.js");
      configureCesium(window.Cesium);
      const { Cartesian3, Matrix4 } = window.Cesium;

      const { DetailedSensor } = await import("/src/core/DetailedSensor.js");
      const { OccluderRegistry } =
        await import("/src/core/OccluderRegistry.js");
      const { buildMinimalGlb, parseGlbTriangles } =
        await import("/src/core/GltfTriangles.js");
      const { decodeAtlasTexel, OCCLUDED_KIND } =
        await import("/src/gpu/AtlasEncoding.js");
      const { buildLbvh } = await import("/src/gpu/LbvhBuilder.js");
      const { SensorVisibilityAtlas } =
        await import("/src/gpu/SensorVisibilityAtlas.js");
      const { EntityOcclusionRunner } =
        await import("/src/gpu/EntityOcclusionRunner.js");
      const { GpuDeviceManager } = await import("/src/gpu/GpuDeviceManager.js");

      const viewer = new window.Cesium.Viewer("cesiumContainer", {
        animation: false,
        baseLayerPicker: false,
        geocoder: false,
        homeButton: false,
        infoBox: false,
        sceneModePicker: false,
        selectionIndicator: false,
        timeline: false,
        navigationHelpButton: false,
        baseLayer: false,
        requestRenderMode: true,
        maximumRenderTimeChange: Infinity,
        scene3DOnly: true,
      });
      viewer.scene.render();

      // Construire une arche concave GLB centrée dans le cône du senseur (+Z)
      // Ouverture centrale x ∈ [-10, 10], y ∈ [-10, 10] ; piliers en x ∈ [-35, -10] et [10, 35] à z = 200
      const archBoxes = [
        [-35, -15, -5, -10, 15, 5],
        [10, -15, -5, 35, 15, 5],
      ];
      const pos = [];
      const idx = [];
      for (const [x0, y0, z0, x1, y1, z1] of archBoxes) {
        const b = pos.length / 3;
        pos.push(
          x0,
          y0,
          z0,
          x1,
          y0,
          z0,
          x1,
          y1,
          z0,
          x0,
          y1,
          z0,
          x0,
          y0,
          z1,
          x1,
          y0,
          z1,
          x1,
          y1,
          z1,
          x0,
          y1,
          z1,
        );
        const t = [
          0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 2, 3, 7, 2, 7,
          6, 0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5,
        ];
        for (let i = 0; i < t.length; i++) idx.push(b + t[i]);
      }
      const archMesh = parseGlbTriangles(
        buildMinimalGlb(new Float32Array(pos), new Uint16Array(idx)),
      );

      // Origine réelle en altitude ECEF (~6 378 km + 500 m) pour exercer DF64 + RTC
      const baseOrigin = new Cartesian3(6378137.0 + 500.0, 0.0, 0.0);
      const sensor = DetailedSensor.conic({
        id: "conic-l2",
        modelMatrix: Matrix4.fromTranslation(baseOrigin),
        outerHalfAngle: 0.45,
        zMax: 600.0,
        lod: 2, // 64×64
      });

      const registry = new OccluderRegistry();
      // Arche glTF concave placée à +200 m sur +Z local (dans le cône)
      registry.add({
        id: "arch-model",
        position: new Cartesian3(
          baseOrigin.x,
          baseOrigin.y,
          baseOrigin.z + 200,
        ),
        model: { _trianglesMesh: archMesh },
      });
      // Ellipsoïde à +280 m en (+60, +60)
      registry.add({
        id: "sphere-1",
        position: new Cartesian3(
          baseOrigin.x + 60,
          baseOrigin.y + 60,
          baseOrigin.z + 280,
        ),
        ellipsoid: { radii: new Cartesian3(25, 25, 25) },
      });
      // Boîte exclue devant l'ouverture : doit être ignorée par le kernel
      const excludedBox = {
        id: "excluded-blocker",
        position: new Cartesian3(
          baseOrigin.x,
          baseOrigin.y,
          baseOrigin.z + 100,
        ),
        box: { dimensions: new Cartesian3(30, 30, 10) },
      };
      registry.add(excludedBox);
      const excludedTag = registry.getEntityTag(excludedBox);

      const lbvh = buildLbvh(registry.extractPrimitives(), baseOrigin);

      // 1. Oracle CPU
      const atlasCpu = new SensorVisibilityAtlas({
        size: 512,
        keepCpuMirror: true,
      });
      const runnerCpu = new EntityOcclusionRunner({ atlas: atlasCpu });
      runnerCpu.setLbvh(lbvh);
      await runnerCpu.computeSensorPage(sensor, {
        ellipsoid: true,
        excludedTags: [excludedTag],
        forceBackend: "cpu",
      });
      const cpuBytes = new Uint8Array(atlasCpu.getPage(sensor).cpuMirror);

      // 2. Chemin WebGL2 sur le contexte CesiumJS (avec miroir pour comparaison)
      const atlasGl = new SensorVisibilityAtlas({
        size: 512,
        context: viewer.scene.context,
        keepCpuMirror: true,
      });
      const runnerGl = new EntityOcclusionRunner({
        atlas: atlasGl,
        webgl2Context: viewer.scene.context._gl,
      });
      runnerGl.setLbvh(lbvh);
      const glRes = await runnerGl.computeSensorPage(sensor, {
        ellipsoid: true,
        excludedTags: [excludedTag],
        forceBackend: "webgl2",
      });
      const glBytes = new Uint8Array(atlasGl.getPage(sensor).cpuMirror);
      const glError = viewer.scene.context._gl.getError();

      // 3. Test du chemin WebGL2 direct-into-atlas (zéro copie / zéro readback)
      const atlasDirect = new SensorVisibilityAtlas({
        size: 512,
        context: viewer.scene.context,
        keepCpuMirror: false,
      });
      const runnerDirect = new EntityOcclusionRunner({
        atlas: atlasDirect,
        webgl2Context: viewer.scene.context._gl,
      });
      runnerDirect.setLbvh(lbvh);
      const directRes = await runnerDirect.computeSensorPage(sensor, {
        ellipsoid: true,
        excludedTags: [excludedTag],
        forceBackend: "webgl2",
      });
      const directGlError = viewer.scene.context._gl.getError();

      // Comparer les 4 096 texels WebGL2 vs Oracle CPU
      const maxD = sensor.bounds.maxDistance;
      let kindMismatches = 0;
      let maxDistErr = 0;
      const relErrors = [];
      let entityHits = 0;
      let clearRays = 0;

      for (let i = 0; i < 64 * 64; i++) {
        const o = i * 4;
        const c = decodeAtlasTexel(
          cpuBytes[o],
          cpuBytes[o + 1],
          cpuBytes[o + 2],
          cpuBytes[o + 3],
          maxD,
        );
        const g = decodeAtlasTexel(
          glBytes[o],
          glBytes[o + 1],
          glBytes[o + 2],
          glBytes[o + 3],
          maxD,
        );
        if (c.occludedKind === OCCLUDED_KIND.ENTITY) entityHits++;
        if (c.occludedKind === OCCLUDED_KIND.NONE && c.inPattern) clearRays++;
        if (c.occludedKind !== g.occludedKind) {
          kindMismatches++;
        } else {
          const err = Math.abs(c.distance - g.distance);
          relErrors.push(err / Math.max(c.distance, 1.0));
          if (err > maxDistErr) maxDistErr = err;
        }
      }
      relErrors.sort((a, b) => a - b);
      const p99RelErr =
        relErrors.length > 0
          ? relErrors[Math.floor(relErrors.length * 0.99)]
          : 0;

      // Centre du cône (ligne y=63, x=32, quasi +Z) : passe dans l'ouverture de l'arche
      // ET ignore la boîte exclue -> doit être libre !
      const centerOff = (63 * 64 + 32) * 4;
      const centerDecoded = decodeAtlasTexel(
        glBytes[centerOff],
        glBytes[centerOff + 1],
        glBytes[centerOff + 2],
        glBytes[centerOff + 3],
        maxD,
      );

      // 4. Chemin WebGPU si adaptateur matériel présent
      let webgpuMismatches = null;
      const gpuMgr = new GpuDeviceManager();
      await gpuMgr.init();
      if (gpuMgr.getWebGpuDevice()) {
        const atlasWgpu = new SensorVisibilityAtlas({
          size: 512,
          keepCpuMirror: true,
        });
        const runnerWgpu = new EntityOcclusionRunner({
          atlas: atlasWgpu,
          gpuManager: gpuMgr,
        });
        runnerWgpu.setLbvh(lbvh);
        await runnerWgpu.computeSensorPage(sensor, {
          ellipsoid: true,
          excludedTags: [excludedTag],
          forceBackend: "webgpu",
        });
        const wBytes = atlasWgpu.getPage(sensor).cpuMirror;
        webgpuMismatches = 0;
        for (let i = 0; i < 64 * 64; i++) {
          const o = i * 4;
          const c = decodeAtlasTexel(
            cpuBytes[o],
            cpuBytes[o + 1],
            cpuBytes[o + 2],
            cpuBytes[o + 3],
            maxD,
          );
          const w = decodeAtlasTexel(
            wBytes[o],
            wBytes[o + 1],
            wBytes[o + 2],
            wBytes[o + 3],
            maxD,
          );
          if (c.occludedKind !== w.occludedKind) webgpuMismatches++;
        }
        runnerWgpu.destroy();
        atlasWgpu.destroy();
      }
      gpuMgr.destroy();

      runnerCpu.destroy();
      atlasCpu.destroy();
      runnerGl.destroy();
      atlasGl.destroy();
      runnerDirect.destroy();
      atlasDirect.destroy();
      sensor.destroy();
      registry.destroy();
      viewer.destroy();

      return {
        glBackend: glRes.backend,
        directVersion: directRes.page.version,
        glError,
        directGlError,
        entityHits,
        clearRays,
        kindMismatches,
        p99RelErr,
        maxDistErr,
        centerKind: centerDecoded.occludedKind,
        centerInPattern: centerDecoded.inPattern,
        webgpuMismatches,
      };
    });

    expect(report.glBackend).toBe("webgl2");
    expect(report.directVersion).toBe(1);
    expect(report.glError).toBe(0);
    expect(report.directGlError).toBe(0);
    expect(report.entityHits).toBeGreaterThan(20);
    expect(report.clearRays).toBeGreaterThan(100);
    // Centre libre : l'ouverture de l'arche concave laisse passer et la boîte exclue est ignorée
    expect(report.centerInPattern).toBe(true);
    expect(report.centerKind).toBe(0);
    // Parité stricte GPU WebGL2 vs Oracle CPU Float64 (p99 < 2.5e-4 relatif incluant sin() SwiftShader)
    expect(report.kindMismatches).toBeLessThanOrEqual(4);
    expect(report.p99RelErr).toBeLessThan(2.5e-4);
    expect(report.maxDistErr).toBeLessThan(0.25);
    if (report.webgpuMismatches !== null) {
      expect(report.webgpuMismatches).toBeLessThanOrEqual(4);
    }
  });
});
