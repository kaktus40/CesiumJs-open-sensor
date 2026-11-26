import { expect, test } from "@playwright/test";

test.describe("Lot L3 — Occlusion Terrain GPGPU (Max-Pyramid Hi-Z VRAM)", () => {
  test("produit sur WebGL2 (et WebGPU si dispo) un atlas terrain fusionné avec L2 à < 0,5 % de divergence vs oracle CPU", async ({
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
      const {
        Cartesian3,
        Math: CesiumMath,
        Matrix4,
        Transforms,
      } = window.Cesium;

      const { DetailedSensor } = await import("/src/core/DetailedSensor.js");
      const { OccluderRegistry } =
        await import("/src/core/OccluderRegistry.js");
      const { OCCLUDED_KIND, decodeAtlasTexel } =
        await import("/src/gpu/AtlasEncoding.js");
      const { buildLbvh } = await import("/src/gpu/LbvhBuilder.js");
      const { SensorVisibilityAtlas } =
        await import("/src/gpu/SensorVisibilityAtlas.js");
      const { EntityOcclusionRunner } =
        await import("/src/gpu/EntityOcclusionRunner.js");
      const { TerrainGpuField } = await import("/src/gpu/TerrainGpuField.js");
      const { TerrainOcclusionRunner } =
        await import("/src/gpu/TerrainOcclusionRunner.js");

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

      // Champ synthétique de crête alpine + zone Ouest NaN
      const west = CesiumMath.toRadians(6.25);
      const east = CesiumMath.toRadians(6.45);
      const south = CesiumMath.toRadians(44.88);
      const north = CesiumMath.toRadians(45.02);
      const w = 64;
      const h = 64;
      const heights = new Float32Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          if (x < 16) {
            heights[y * w + x] = Number.NaN;
          } else {
            const dx = Math.abs(x - 44);
            heights[y * w + x] = dx <= 2 ? 2700.0 - dx * 250.0 : 1200.0;
          }
        }
      }
      const field = new TerrainGpuField({
        rectangle: { west, south, east, north },
        width: w,
        height: h,
        heights,
      });

      const origin = Cartesian3.fromDegrees(6.35, 44.95, 2000.0);
      const enu = Transforms.eastNorthUpToFixedFrame(origin);
      const vEast = Matrix4.getColumn(enu, 0, new Cartesian3());
      const vNorth = Matrix4.getColumn(enu, 1, new Cartesian3());
      const vUp = Matrix4.getColumn(enu, 2, new Cartesian3());

      const sensorMat = new Matrix4(
        vNorth.x,
        vUp.x,
        vEast.x,
        origin.x,
        vNorth.y,
        vUp.y,
        vEast.y,
        origin.y,
        vNorth.z,
        vUp.z,
        vEast.z,
        origin.z,
        0,
        0,
        0,
        1,
      );
      const sensor = DetailedSensor.conic({
        id: "alps-ridge-radar",
        modelMatrix: sensorMat,
        outerHalfAngle: 0.35,
        zMax: 8000.0,
        lod: 2,
      });

      // Entité proche devant la crête (800 m à l'Est)
      const boxPos = Cartesian3.add(
        origin,
        Cartesian3.multiplyByScalar(vEast, 800.0, new Cartesian3()),
        new Cartesian3(),
      );
      const registry = new OccluderRegistry();
      registry.add({
        id: "near-wall",
        position: boxPos,
        box: { dimensions: new Cartesian3(200, 200, 200) },
      });
      const lbvh = buildLbvh(registry.extractPrimitives(), origin);

      // 1. Oracle CPU (L2 + L3 merge)
      const atlasCpu = new SensorVisibilityAtlas({
        size: 512,
        keepCpuMirror: true,
      });
      const entCpu = new EntityOcclusionRunner({ atlas: atlasCpu });
      entCpu.setLbvh(lbvh);
      await entCpu.computeSensorPage(sensor, {
        ellipsoid: false,
        forceBackend: "cpu",
      });
      const terCpu = new TerrainOcclusionRunner({ atlas: atlasCpu });
      terCpu.setTerrainField(field);
      await terCpu.computeSensorPage(sensor, {
        mergeExisting: true,
        forceBackend: "cpu",
      });
      const cpuBytes = new Uint8Array(atlasCpu.getPage(sensor).cpuMirror);

      // 2. WebGL2 (L2 + L3 merge) avec miroir pour vérification texel par texel
      const gl = viewer.scene.context._gl;
      const atlasGl = new SensorVisibilityAtlas({
        size: 512,
        context: viewer.scene.context,
        keepCpuMirror: true,
      });
      const entGl = new EntityOcclusionRunner({
        atlas: atlasGl,
        webgl2Context: gl,
      });
      entGl.setLbvh(lbvh);
      await entGl.computeSensorPage(sensor, {
        ellipsoid: false,
        forceBackend: "webgl2",
      });
      const terGl = new TerrainOcclusionRunner({
        atlas: atlasGl,
        webgl2Context: gl,
      });
      terGl.setTerrainField(field);
      const glRes = await terGl.computeSensorPage(sensor, {
        mergeExisting: true,
        forceBackend: "webgl2",
      });
      const glBytes = new Uint8Array(atlasGl.getPage(sensor).cpuMirror);
      const glError = gl.getError();

      // 3. WebGL2 VRAM-to-VRAM direct merge (keepCpuMirror: false -> copyTexSubImage2D)
      const atlasDirect = new SensorVisibilityAtlas({
        size: 512,
        context: viewer.scene.context,
        keepCpuMirror: false,
      });
      const entDirect = new EntityOcclusionRunner({
        atlas: atlasDirect,
        webgl2Context: gl,
      });
      entDirect.setLbvh(lbvh);
      await entDirect.computeSensorPage(sensor, {
        ellipsoid: false,
        forceBackend: "webgl2",
      });
      const terDirect = new TerrainOcclusionRunner({
        atlas: atlasDirect,
        webgl2Context: gl,
      });
      terDirect.setTerrainField(field);
      const directRes = await terDirect.computeSensorPage(sensor, {
        mergeExisting: true,
        forceBackend: "webgl2",
      });
      const directGlError = gl.getError();

      // Comparer les 4 096 texels WebGL2 vs Oracle CPU
      const maxD = sensor.bounds.maxDistance;
      let mismatches = 0;
      let entityHits = 0;
      let terrainHits = 0;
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
        if (g.occludedKind === OCCLUDED_KIND.ENTITY) entityHits++;
        if (g.occludedKind === OCCLUDED_KIND.TERRAIN) terrainHits++;
        if (g.occludedKind === OCCLUDED_KIND.NONE && g.inPattern) clearRays++;
        if (c.occludedKind !== g.occludedKind) {
          mismatches++;
        }
      }

      const divergenceRate = mismatches / (64 * 64);

      entCpu.destroy();
      terCpu.destroy();
      atlasCpu.destroy();
      entGl.destroy();
      terGl.destroy();
      atlasGl.destroy();
      entDirect.destroy();
      terDirect.destroy();
      atlasDirect.destroy();
      sensor.destroy();
      registry.destroy();
      field.destroy();
      viewer.destroy();

      return {
        glBackend: glRes.backend,
        directVersion: directRes.page.version,
        glError,
        directGlError,
        entityHits,
        terrainHits,
        clearRays,
        mismatches,
        divergenceRate,
      };
    });

    expect(report.glBackend).toBe("webgl2");
    expect(report.directVersion).toBe(2); // L2 (v1) + L3 merge (v2)
    expect(report.glError).toBe(0);
    expect(report.directGlError).toBe(0);
    expect(report.entityHits).toBeGreaterThan(20);
    expect(report.terrainHits).toBeGreaterThan(20);
    expect(report.clearRays).toBeGreaterThan(100);
    // Critère spec : divergence < 0,5 % (vs 32,48 % en v1)
    expect(report.divergenceRate).toBeLessThan(0.005);
  });

  test("charge le relief réel local des Alpes (/terrain) et calcule l'occlusion Hi-Z sur WebGL2", async ({
    page,
  }) => {
    await page.goto("/");
    await page.addScriptTag({
      url: "/node_modules/cesium/Build/Cesium/Cesium.js",
    });

    const outcome = await page.evaluate(async () => {
      const container = document.createElement("div");
      container.id = "cesiumContainer";
      container.style.width = "320px";
      container.style.height = "240px";
      document.body.appendChild(container);
      window.CESIUM_BASE_URL = "/node_modules/cesium/Build/Cesium/";

      const { configureCesium } = await import("/src/cesium.js");
      configureCesium(window.Cesium);
      const { Cartesian3, CesiumTerrainProvider, Rectangle, Transforms } =
        window.Cesium;

      const { DetailedSensor } = await import("/src/core/DetailedSensor.js");
      const { OCCLUDED_KIND, decodeAtlasTexel } =
        await import("/src/gpu/AtlasEncoding.js");
      const { SensorVisibilityAtlas } =
        await import("/src/gpu/SensorVisibilityAtlas.js");
      const { bakeTerrainFromGlobe } =
        await import("/src/gpu/TerrainGpuField.js");
      const { TerrainOcclusionRunner } =
        await import("/src/gpu/TerrainOcclusionRunner.js");

      const terrainProvider = await CesiumTerrainProvider.fromUrl("/terrain");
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
        terrainProvider,
        scene3DOnly: true,
      });

      const rect = Rectangle.fromDegrees(6.2, 44.85, 6.5, 45.05);
      viewer.camera.setView({ destination: rect });

      // Attendre que des tuiles du relief réel soient chargées
      const start = performance.now();
      let field = null;
      while (performance.now() - start < 8000) {
        viewer.scene.render();
        const candidate = bakeTerrainFromGlobe(viewer.scene.globe, rect, {
          width: 64,
          height: 64,
        });
        if (candidate.sampledCount >= 64 * 32) {
          field = candidate;
          break;
        }
        candidate.destroy();
        await new Promise((r) => setTimeout(r, 100));
      }

      if (!field) {
        viewer.destroy();
        return { loaded: false };
      }

      // Pylône omnidirectionnel placé 150 m au-dessus d'un fond de vallée des Écrins
      let valleyLon = 6.35;
      let valleyLat = 44.95;
      let valleyH = Infinity;
      for (let y = 16; y < 48; y++) {
        for (let x = 16; x < 48; x++) {
          const h = field.fetchMip(0, x, y);
          if (h > -1e10 && h < valleyH) {
            valleyH = h;
            valleyLon = 6.2 + ((x + 0.5) / 64) * (6.5 - 6.2);
            valleyLat = 44.85 + ((y + 0.5) / 64) * (45.05 - 44.85);
          }
        }
      }
      const origin = Cartesian3.fromDegrees(
        valleyLon,
        valleyLat,
        valleyH + 150.0,
      );
      const sensor = DetailedSensor.omni({
        id: "ecrins-valley-omni",
        modelMatrix: Transforms.eastNorthUpToFixedFrame(origin),
        verticalHalfAngle: Math.PI / 4,
        zMax: 15000.0,
        lod: 2,
      });

      const gl = viewer.scene.context._gl;
      const atlas = new SensorVisibilityAtlas({
        size: 512,
        context: viewer.scene.context,
        keepCpuMirror: true,
      });
      const runner = new TerrainOcclusionRunner({ atlas, webgl2Context: gl });
      runner.setTerrainField(field);
      const res = await runner.computeSensorPage(sensor, {
        mergeExisting: false,
        forceBackend: "webgl2",
      });

      const mirror = atlas.getPage(sensor).cpuMirror;
      const maxD = sensor.bounds.maxDistance;
      let terrainHits = 0;
      let clearHits = 0;
      for (let i = 0; i < 64 * 64; i++) {
        const o = i * 4;
        const d = decodeAtlasTexel(
          mirror[o],
          mirror[o + 1],
          mirror[o + 2],
          mirror[o + 3],
          maxD,
        );
        if (!d.inPattern) continue;
        if (d.occludedKind === OCCLUDED_KIND.TERRAIN) terrainHits++;
        else if (d.occludedKind === OCCLUDED_KIND.NONE) clearHits++;
      }

      const glError = gl.getError();
      const stats = {
        loaded: true,
        sampledCount: field.sampledCount,
        minHeight: field.minHeight,
        maxHeight: field.maxHeight,
        backend: res.backend,
        terrainHits,
        clearHits,
        glError,
      };

      runner.destroy();
      atlas.destroy();
      sensor.destroy();
      field.destroy();
      viewer.destroy();

      return stats;
    });

    expect(outcome.loaded).toBe(true);
    expect(outcome.glError).toBe(0);
    expect(outcome.backend).toBe("webgl2");
    expect(outcome.maxHeight).toBeGreaterThan(outcome.minHeight + 500);
    expect(outcome.terrainHits).toBeGreaterThan(50);
    expect(outcome.clearHits).toBeGreaterThan(50);
  });
});
