import { expect, test } from "@playwright/test";

test.describe("Lot L4 — Occlusion 3D Tiles réels (b3dm / glb → LBVH GPU)", () => {
  test("charge le vrai tileset local (/terrain/3dtiles/tileset.json), découpe les tours, bascule ON/OFF et nettoie au detach()", async ({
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
      const { Cartesian3, Cesium3DTileset, Matrix4, Transforms } =
        window.Cesium;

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
      const { Tiles3DOcclusionGpu } =
        await import("/src/gpu/Tiles3DOcclusionGpu.js");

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
        scene3DOnly: true,
      });

      const tileset = await Cesium3DTileset.fromUrl(
        "/terrain/3dtiles/tileset.json",
        {
          maximumScreenSpaceError: 1,
          dynamicScreenSpaceError: false,
        },
      );
      viewer.scene.primitives.add(tileset);
      viewer.camera.viewBoundingSphere(tileset.boundingSphere);

      const registry = new OccluderRegistry();
      const tilesBridge = new Tiles3DOcclusionGpu({ registry });
      const detach = tilesBridge.attachTileset(tileset);

      // Attendre que Cesium charge buildings.b3dm et que le pont l'extraie
      const start = performance.now();
      while (performance.now() - start < 8000) {
        viewer.scene.render();
        await tilesBridge.whenReady(tileset);
        if (tilesBridge.getStats().triangleCount >= 120) {
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }

      const loadedStats = tilesBridge.getStats();

      // Senseur au centre de simulation (6.0303°, 45.0553°, 1500 m), regardant
      // plein Nord vers la rangée des 10 tours (façade avant à 5 700 m, couloir
      // libre de 200 m au centre entre la tour #5 à -600 m Est et #6 à +600 m Est).
      const origin = Cartesian3.fromDegrees(6.0303, 45.0553, 1500.0);
      const enu = Transforms.eastNorthUpToFixedFrame(origin);
      const vEast = Matrix4.getColumn(enu, 0, new Cartesian3());
      const vNorth = Matrix4.getColumn(enu, 1, new Cartesian3());
      const vUp = Matrix4.getColumn(enu, 2, new Cartesian3());

      // +Z senseur = Nord, +X = Est, +Y = Haut
      const sensorMat = new Matrix4(
        vEast.x,
        vUp.x,
        vNorth.x,
        origin.x,
        vEast.y,
        vUp.y,
        vNorth.y,
        origin.y,
        vEast.z,
        vUp.z,
        vNorth.z,
        origin.z,
        0,
        0,
        0,
        1,
      );
      const sensor = DetailedSensor.rectangular({
        id: "tower-row-scanner",
        modelMatrix: sensorMat,
        xHalfAngle: 0.35,
        yHalfAngle: 0.2,
        zMax: 15000.0,
        lod: 2,
      });

      const gl = viewer.scene.context._gl;
      const atlas = new SensorVisibilityAtlas({
        size: 512,
        context: viewer.scene.context,
        keepCpuMirror: true,
      });
      const runner = new EntityOcclusionRunner({ atlas, webgl2Context: gl });

      const samplePage = async () => {
        const lbvh = buildLbvh(registry.extractPrimitives(), origin);
        runner.setLbvh(lbvh);
        await runner.computeSensorPage(sensor, {
          ellipsoid: false,
          forceBackend: "webgl2",
        });
        const mirror = atlas.getPage(sensor).cpuMirror;
        const maxD = sensor.bounds.maxDistance;
        let tilesHits = 0;
        let clearHits = 0;
        let minTileDist = Infinity;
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
          if (d.occludedKind === OCCLUDED_KIND.TILES3D) {
            tilesHits++;
            if (d.distance < minTileDist) minTileDist = d.distance;
          } else if (d.occludedKind === OCCLUDED_KIND.NONE) {
            clearHits++;
          }
        }
        // Axe de visée exact (+Z → elev ≈ π/2, dernière ligne y = 63) = plein Nord dans le couloir entre tour #5 et #6
        const centerIdx = (63 * 64 + 32) * 4;
        const centerTexel = decodeAtlasTexel(
          mirror[centerIdx],
          mirror[centerIdx + 1],
          mirror[centerIdx + 2],
          mirror[centerIdx + 3],
          maxD,
        );
        return { tilesHits, clearHits, minTileDist, centerTexel };
      };

      // 1. Bâtiments 3D : ON
      const onState = await samplePage();

      // 2. Bascule Bâtiments 3D : OFF
      tilesBridge.setTilesetEnabled(tileset, false);
      const offState = await samplePage();

      // 3. Re-bascule ON
      tilesBridge.setTilesetEnabled(tileset, true);
      const reOnState = await samplePage();

      // 4. Nettoyage complet au detach()
      detach();
      const afterDetachPrims = registry.extractPrimitives().length;
      const afterDetachState = await samplePage();
      const glError = gl.getError();

      runner.destroy();
      atlas.destroy();
      sensor.destroy();
      tilesBridge.destroy();
      registry.destroy();
      viewer.destroy();

      return {
        loadedStats,
        onState,
        offState,
        reOnState,
        afterDetachPrims,
        afterDetachState,
        glError,
      };
    });

    expect(report.glError).toBe(0);
    expect(report.loadedStats.triangleCount).toBe(120);
    // Tours touchées autour de ~5 700 m (façade avant) + couloir central dégagé
    expect(report.onState.tilesHits).toBeGreaterThan(200);
    expect(report.onState.clearHits).toBeGreaterThan(200);
    expect(report.onState.minTileDist).toBeGreaterThan(5600);
    expect(report.onState.minTileDist).toBeLessThan(5850);
    expect(report.onState.centerTexel.occludedKind).toBe(0);

    // Bascule OFF : 0 hit 3D Tiles
    expect(report.offState.tilesHits).toBe(0);
    // Re-bascule ON : hits restaurés à l'identique
    expect(report.reOnState.tilesHits).toBe(report.onState.tilesHits);
    // detach() : registre totalement vide et 0 hit
    expect(report.afterDetachPrims).toBe(0);
    expect(report.afterDetachState.tilesHits).toBe(0);
  });

  test("préserve une rue / cour intérieure concave sur b3dm complexe sur WebGL2 vs oracle CPU", async ({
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
      const { Cartesian3, Event, Matrix4, Transforms } = window.Cesium;

      const { DetailedSensor } = await import("/src/core/DetailedSensor.js");
      const { buildMinimalGlb } = await import("/src/core/GltfTriangles.js");
      const { OccluderRegistry } =
        await import("/src/core/OccluderRegistry.js");
      const { OCCLUDED_KIND, decodeAtlasTexel } =
        await import("/src/gpu/AtlasEncoding.js");
      const { buildLbvh } = await import("/src/gpu/LbvhBuilder.js");
      const { SensorVisibilityAtlas } =
        await import("/src/gpu/SensorVisibilityAtlas.js");
      const { EntityOcclusionRunner } =
        await import("/src/gpu/EntityOcclusionRunner.js");
      const { Tiles3DOcclusionGpu, buildMinimalB3dm } =
        await import("/src/gpu/Tiles3DOcclusionGpu.js");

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
        scene3DOnly: true,
      });
      viewer.scene.render();

      // Construire un b3dm en U (rue/cour intérieure de 40 m de large, 80 m de profondeur)
      const boxes = [
        [-60, 40, -20, -20, 120, 40], // aile Ouest
        [20, 40, -20, 60, 120, 40], // aile Est
        [-20, 110, -20, 20, 120, 40], // mur de fond à y = 110 m
      ];
      const posYUp = [];
      const indices = [];
      let vBase = 0;
      const quads = [
        [4, 5, 6, 7],
        [3, 2, 1, 0],
        [0, 1, 5, 4],
        [2, 3, 7, 6],
        [1, 2, 6, 5],
        [3, 0, 4, 7],
      ];
      for (const [x0, y0, z0, x1, y1, z1] of boxes) {
        const verts = [
          [x0, y0, z0],
          [x1, y0, z0],
          [x1, y1, z0],
          [x0, y1, z0],
          [x0, y0, z1],
          [x1, y0, z1],
          [x1, y1, z1],
          [x0, y1, z1],
        ];
        for (const [x, y, z] of verts) {
          posYUp.push(x, z, -y);
        }
        for (const [a, b, c, d] of quads) {
          indices.push(
            a + vBase,
            b + vBase,
            c + vBase,
            a + vBase,
            c + vBase,
            d + vBase,
          );
        }
        vBase += 8;
      }
      const b3dm = buildMinimalB3dm(
        buildMinimalGlb(new Float32Array(posYUp), new Uint16Array(indices)),
        { ids: ["U_COURTYARD"] },
      );

      const origin = Cartesian3.fromDegrees(6.35, 44.95, 1000.0);
      const enu = Transforms.eastNorthUpToFixedFrame(origin);
      const vEast = Matrix4.getColumn(enu, 0, new Cartesian3());
      const vNorth = Matrix4.getColumn(enu, 1, new Cartesian3());
      const vUp = Matrix4.getColumn(enu, 2, new Cartesian3());

      const registry = new OccluderRegistry();
      const tilesBridge = new Tiles3DOcclusionGpu({
        registry,
        fetcher: async () => b3dm,
      });
      const fakeTileset = {
        show: true,
        asset: { gltfUpAxis: "Y" },
        tileLoad: new Event(),
        tileUnload: new Event(),
        tileVisible: new Event(),
      };
      tilesBridge.attachTileset(fakeTileset);
      fakeTileset.tileLoad.raiseEvent({
        content: { url: "memory://u-courtyard.b3dm", ready: true },
        computedTransform: enu,
      });
      await tilesBridge.whenReady(fakeTileset);

      const sensorMat = new Matrix4(
        vEast.x,
        vUp.x,
        vNorth.x,
        origin.x,
        vEast.y,
        vUp.y,
        vNorth.y,
        origin.y,
        vEast.z,
        vUp.z,
        vNorth.z,
        origin.z,
        0,
        0,
        0,
        1,
      );
      const sensor = DetailedSensor.rectangular({
        id: "courtyard-sensor",
        modelMatrix: sensorMat,
        xHalfAngle: 0.7,
        yHalfAngle: 0.45,
        zMax: 300.0,
        lod: 2,
      });

      const lbvh = buildLbvh(registry.extractPrimitives(), origin);
      const gl = viewer.scene.context._gl;

      const atlasCpu = new SensorVisibilityAtlas({
        size: 512,
        keepCpuMirror: true,
      });
      const runCpu = new EntityOcclusionRunner({ atlas: atlasCpu });
      runCpu.setLbvh(lbvh);
      await runCpu.computeSensorPage(sensor, {
        ellipsoid: false,
        forceBackend: "cpu",
      });
      const cpuBytes = atlasCpu.getPage(sensor).cpuMirror;

      const atlasGl = new SensorVisibilityAtlas({
        size: 512,
        context: viewer.scene.context,
        keepCpuMirror: true,
      });
      const runGl = new EntityOcclusionRunner({
        atlas: atlasGl,
        webgl2Context: gl,
      });
      runGl.setLbvh(lbvh);
      await runGl.computeSensorPage(sensor, {
        ellipsoid: false,
        forceBackend: "webgl2",
      });
      const glBytes = atlasGl.getPage(sensor).cpuMirror;

      const maxD = sensor.bounds.maxDistance;
      let wingHits = 0; // d ~ 40..60 m (façades avant)
      let backWallHits = 0; // d ~ 105..120 m (fond de cour)
      let skyClear = 0; // au-dessus des toits
      let mismatches = 0;
      let maxRelErr = 0;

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
        if (g.occludedKind === OCCLUDED_KIND.TILES3D) {
          if (g.distance < 65) wingHits++;
          else if (g.distance > 105 && g.distance < 125) backWallHits++;
        } else if (g.inPattern && g.occludedKind === OCCLUDED_KIND.NONE) {
          skyClear++;
        }
        if (c.occludedKind !== g.occludedKind) {
          mismatches++;
        } else if (c.occludedKind === OCCLUDED_KIND.TILES3D) {
          const rel =
            Math.abs(c.distance - g.distance) / Math.max(c.distance, 1);
          if (rel > maxRelErr) maxRelErr = rel;
        }
      }

      const glError = gl.getError();
      runCpu.destroy();
      runGl.destroy();
      atlasCpu.destroy();
      atlasGl.destroy();
      sensor.destroy();
      tilesBridge.destroy();
      registry.destroy();
      viewer.destroy();

      return {
        wingHits,
        backWallHits,
        skyClear,
        mismatches,
        maxRelErr,
        glError,
      };
    });

    expect(report.glError).toBe(0);
    expect(report.wingHits).toBeGreaterThan(200);
    expect(report.backWallHits).toBeGreaterThan(100);
    expect(report.skyClear).toBeGreaterThan(200);
    expect(report.mismatches).toBeLessThanOrEqual(4);
    expect(report.maxRelErr).toBeLessThan(2.5e-4);
  });
});
