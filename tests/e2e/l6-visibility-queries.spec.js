import { expect, test } from "@playwright/test";

test.describe("Lot L6 — Requêtes GPGPU (queryVisibilityBatch + viewOf + requestRenderMode)", () => {
  test("assure la parité WebGL2 queryVisibilityBatch() vs viewOf() sous requestRenderMode: true sur scène immobile", async ({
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
        Event,
        Math: CesiumMath,
        Matrix4,
        Transforms,
      } = window.Cesium;

      const { DetailedSensor } = await import("/src/core/DetailedSensor.js");
      const { buildMinimalGlb } = await import("/src/core/GltfTriangles.js");
      const { SensorManager } = await import("/src/core/SensorManager.js");
      const { OCCLUDED_KIND } = await import("/src/gpu/AtlasEncoding.js");
      const { TerrainGpuField } = await import("/src/gpu/TerrainGpuField.js");
      const { buildMinimalB3dm } =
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
        requestRenderMode: true,
        maximumRenderTimeChange: Infinity,
        scene3DOnly: true,
      });
      viewer.scene.render();

      const origin = Cartesian3.fromDegrees(6.35, 44.95, 2000.0);
      const enu = Transforms.eastNorthUpToFixedFrame(origin);
      const vEast = Matrix4.getColumn(enu, 0, new Cartesian3());
      const vNorth = Matrix4.getColumn(enu, 1, new Cartesian3());
      const vUp = Matrix4.getColumn(enu, 2, new Cartesian3());

      const atEnu = (e, n, u) =>
        new Cartesian3(
          origin.x + e * vEast.x + n * vNorth.x + u * vUp.x,
          origin.y + e * vEast.y + n * vNorth.y + u * vUp.y,
          origin.z + e * vEast.z + n * vNorth.z + u * vUp.z,
        );

      const eastMat = new Matrix4(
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

      const manager = new SensorManager(viewer.scene, {
        atlasSize: 1024,
        ellipsoidOcclusion: true,
      });

      const sConic = DetailedSensor.conic({
        id: "gl-conic",
        modelMatrix: eastMat,
        outerHalfAngle: 0.45,
        zMax: 8000.0,
        lod: 2,
      });
      const sOmni = DetailedSensor.omni({
        id: "gl-omni",
        modelMatrix: enu,
        verticalHalfAngle: 0.7,
        zMax: 6000.0,
        lod: 2,
      });
      const sHidden = DetailedSensor.conic({
        id: "gl-hidden",
        modelMatrix: eastMat,
        outerHalfAngle: 0.45,
        zMax: 8000.0,
        show: false,
        lod: 2,
      });
      manager.add(sConic);
      manager.add(sOmni);
      manager.add(sHidden);

      // Entité + 3D Tiles b3dm + crête terrain Hi-Z
      manager.addOccluder({
        id: "self-box",
        position: atEnu(800, -150, 0),
        box: { dimensions: new Cartesian3(120, 120, 120) },
      });

      const verts = [
        [1150, 160, -100],
        [1250, 160, -100],
        [1250, 280, -100],
        [1150, 280, -100],
        [1150, 160, 100],
        [1250, 160, 100],
        [1250, 280, 100],
        [1150, 280, 100],
      ];
      const quads = [
        [4, 5, 6, 7],
        [3, 2, 1, 0],
        [0, 1, 5, 4],
        [2, 3, 7, 6],
        [1, 2, 6, 5],
        [3, 0, 4, 7],
      ];
      const posYUp = [];
      const idx = [];
      for (const [x, y, z] of verts) posYUp.push(x, z, -y);
      for (const [a, b, c, d] of quads) idx.push(a, b, c, a, c, d);
      const b3dm = buildMinimalB3dm(
        buildMinimalGlb(new Float32Array(posYUp), new Uint16Array(idx)),
        { ids: ["B3DM_WALL"] },
      );
      const fakeTileset = {
        show: true,
        asset: { gltfUpAxis: "Y" },
        tileLoad: new Event(),
        tileUnload: new Event(),
        tileVisible: new Event(),
      };
      manager.attachTileset(fakeTileset);
      fakeTileset.tileLoad.raiseEvent({
        content: { _b3dmBuffer: b3dm, ready: true },
        computedTransform: enu,
      });

      const w = 64;
      const h = 64;
      const heights = new Float32Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const dx = Math.abs(x - 44);
          heights[y * w + x] = dx <= 2 ? 2700.0 - dx * 250.0 : 1200.0;
        }
      }
      manager.setTerrainField(
        new TerrainGpuField({
          rectangle: {
            west: CesiumMath.toRadians(6.25),
            east: CesiumMath.toRadians(6.45),
            south: CesiumMath.toRadians(44.88),
            north: CesiumMath.toRadians(45.02),
          },
          width: w,
          height: h,
          heights,
        }),
      );

      // 6 cibles canoniques + 94 cibles réparties dans la scène
      const targets = [
        { id: "clear-sky", position: atEnu(5000, 0, 1800) },
        { id: "behind-entity", position: atEnu(1500, -280, 0) },
        { id: "self-box", position: atEnu(820, -150, 0) },
        { id: "behind-tiles3d", position: atEnu(2000, 360, 0) },
        { id: "behind-ridge", position: atEnu(5500, 0, 0) },
        { id: "outside", position: atEnu(-500, 0, 0) },
      ];
      for (let i = 0; i < 94; i++) {
        const e = 400 + (i % 10) * 550;
        const n = (Math.floor(i / 10) - 4.5) * 350;
        const u = ((i % 5) - 1) * 450;
        targets.push({ id: `grid-${i}`, position: atEnu(e, n, u) });
      }

      // Requête WebGL2 asynchrone alors que la scène est totalement immobile (requestRenderMode: true)
      const batch = await manager.queryVisibilityBatch(targets, {
        forceBackend: "webgl2",
      });

      const sensors = [sConic, sOmni, sHidden];
      let mismatches = 0;
      let singleBackend = null;
      // Parité stricte WebGL2 sur les 6 cibles canoniques + échantillon de la grille
      const checkedIndices = [
        0, 1, 2, 3, 4, 5, 6, 15, 25, 35, 45, 55, 65, 75, 85, 95,
      ];
      for (let s = 0; s < sensors.length; s++) {
        for (const t of checkedIndices) {
          const pIdx = s * targets.length + t;
          const single = await sensors[s].viewOf(targets[t].position, {
            targetId: targets[t].id,
            forceBackend: "webgl2",
            flushDirty: false,
          });
          if (single && !singleBackend) {
            singleBackend = single.backend;
          }
          const bIn = batch.inVolume[pIdx] === 1;
          const sIn = Boolean(single && single.inVolume);
          const bOcc = batch.occluded[pIdx] === 1;
          const sOcc = Boolean(single && single.occluded);
          if (bIn !== sIn || bOcc !== sOcc) {
            mismatches++;
          }
        }
      }

      const glError = viewer.scene.context._gl.getError();
      const canonical = {
        clearIn: batch.inVolume[0],
        entityKind: batch.occludedKind[1],
        selfExcludedIn: batch.inVolume[2],
        tiles3dKind: batch.occludedKind[3],
        terrainKind: batch.occludedKind[4],
        hiddenIn: batch.inVolume[2 * targets.length],
        kinds: OCCLUDED_KIND,
      };
      const hasCpuMirror = Boolean(manager.atlas.getPage(sConic)?.cpuMirror);

      manager.destroy();
      sensors.forEach((s) => s.destroy());
      viewer.destroy();

      return {
        backend: batch.backend,
        singleBackend,
        hasCpuMirror,
        totalPairs: batch.inVolume.length,
        mismatches,
        canonical,
        glError,
      };
    });

    expect(report.glError).toBe(0);
    expect(report.backend).toBe("webgl2");
    expect(report.singleBackend).toBe("webgl2");
    expect(report.hasCpuMirror).toBe(false);
    expect(report.totalPairs).toBe(300);
    expect(report.canonical.clearIn).toBe(1);
    expect(report.canonical.entityKind).toBe(report.canonical.kinds.ENTITY);
    expect(report.canonical.selfExcludedIn).toBe(1);
    expect(report.canonical.tiles3dKind).toBe(report.canonical.kinds.TILES3D);
    expect(report.canonical.terrainKind).toBe(report.canonical.kinds.TERRAIN);
    expect(report.canonical.hiddenIn).toBe(0);
    // Parité bit-à-bit exacte WebGL2 queryVisibilityBatch() vs async viewOf()
    expect(report.mismatches).toBe(0);
  });

  test("évalue un batch de 50 000 paires (50 senseurs × 1 000 cibles) en WebGL2 asynchrone sans gl.finish()", async ({
    page,
  }) => {
    await page.goto("/");
    await page.addScriptTag({
      url: "/node_modules/cesium/Build/Cesium/Cesium.js",
    });

    const report = await page.evaluate(async () => {
      const container = document.createElement("div");
      container.id = "cesiumContainer";
      container.style.width = "256px";
      container.style.height = "192px";
      document.body.appendChild(container);
      window.CESIUM_BASE_URL = "/node_modules/cesium/Build/Cesium/";

      const { configureCesium } = await import("/src/cesium.js");
      configureCesium(window.Cesium);
      const { Cartesian3, Matrix4, Transforms } = window.Cesium;

      const { DetailedSensor } = await import("/src/core/DetailedSensor.js");
      const { SensorManager } = await import("/src/core/SensorManager.js");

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

      const origin = Cartesian3.fromDegrees(6.35, 44.95, 1500.0);
      const enu = Transforms.eastNorthUpToFixedFrame(origin);
      const vEast = Matrix4.getColumn(enu, 0, new Cartesian3());
      const vNorth = Matrix4.getColumn(enu, 1, new Cartesian3());
      const vUp = Matrix4.getColumn(enu, 2, new Cartesian3());

      const atEnu = (e, n, u) =>
        new Cartesian3(
          origin.x + e * vEast.x + n * vNorth.x + u * vUp.x,
          origin.y + e * vEast.y + n * vNorth.y + u * vUp.y,
          origin.z + e * vEast.z + n * vNorth.z + u * vUp.z,
        );

      const manager = new SensorManager(viewer.scene, {
        atlasSize: 1024,
        keepCpuMirror: false,
        ellipsoidOcclusion: false,
      });

      const sensors = [];
      for (let i = 0; i < 50; i++) {
        const p = atEnu((i % 10) * 300, Math.floor(i / 10) * 300, 0);
        const m = new Matrix4(
          vEast.x,
          vNorth.x,
          vUp.x,
          p.x,
          vEast.y,
          vNorth.y,
          vUp.y,
          p.y,
          vEast.z,
          vNorth.z,
          vUp.z,
          p.z,
          0,
          0,
          0,
          1,
        );
        const s = DetailedSensor.conic({
          id: `s50-${i}`,
          modelMatrix: m,
          outerHalfAngle: 0.7,
          zMax: 1500.0,
          lod: 2,
        });
        sensors.push(s);
        manager.add(s);
      }

      // Pré-cuisson des 50 pages d'atlas
      await manager.updateDirtyPages({ forceBackend: "webgl2" });

      const targets = [];
      for (let t = 0; t < 1000; t++) {
        targets.push(
          atEnu(
            (t % 25) * 120,
            (Math.floor(t / 25) % 20) * 100,
            200 + (t % 10) * 100,
          ),
        );
      }

      // Surveiller qu'aucun gl.finish() n'est appelé durant la requête 50 000 paires
      const gl = viewer.scene.context._gl;
      let finishCalls = 0;
      const origFinish = gl.finish.bind(gl);
      gl.finish = () => {
        finishCalls++;
        return origFinish();
      };

      const t0 = performance.now();
      const batch = await manager.queryVisibilityBatch(targets, {
        flushDirty: false,
        forceBackend: "webgl2",
      });
      const elapsedMs = performance.now() - t0;

      gl.finish = origFinish;
      let visiblePairs = 0;
      for (let i = 0; i < batch.inVolume.length; i++) {
        visiblePairs += batch.inVolume[i];
      }
      const glError = gl.getError();

      manager.destroy();
      sensors.forEach((s) => s.destroy());
      viewer.destroy();

      return {
        backend: batch.backend,
        sensorCount: batch.sensorCount,
        targetCount: batch.targetCount,
        pairCount: batch.inVolume.length,
        visiblePairs,
        finishCalls,
        elapsedMs,
        glError,
      };
    });

    expect(report.glError).toBe(0);
    expect(report.backend).toBe("webgl2");
    expect(report.sensorCount).toBe(50);
    expect(report.targetCount).toBe(1000);
    expect(report.pairCount).toBe(50000);
    expect(report.finishCalls).toBe(0);
    expect(report.visiblePairs).toBeGreaterThan(500);
  });

  test("analyse les zones d'ombre sur un polygone plaqué au sol sur WebGL2 (relief + entité)", async ({
    page,
  }) => {
    await page.goto("/");
    await page.addScriptTag({
      url: "/node_modules/cesium/Build/Cesium/Cesium.js",
    });

    const report = await page.evaluate(async () => {
      const container = document.createElement("div");
      container.id = "cesiumContainer";
      container.style.width = "256px";
      container.style.height = "192px";
      document.body.appendChild(container);
      window.CESIUM_BASE_URL = "/node_modules/cesium/Build/Cesium/";

      const {
        configureCesium,
        DetailedSensor,
        OCCLUDED_KIND,
        SensorManager,
        TerrainGpuField,
      } = await import("/src/index.js");
      configureCesium(window.Cesium);
      const {
        Cartesian3,
        Math: CesiumMath,
        Matrix4,
        Rectangle,
      } = window.Cesium;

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

      const manager = new SensorManager(viewer.scene, {
        atlasSize: 1024,
        backend: "webgl2",
        keepCpuMirror: false,
        ellipsoidOcclusion: false,
      });
      await manager.initializeGpu();

      // Crête terrain 64×64 culminant à 1 200 m au centre du polygone
      const rect = Rectangle.fromDegrees(6.18, 44.86, 6.26, 44.94);
      const W = 64;
      const H = 64;
      const heights = new Float32Array(W * H);
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const u = (x + 0.5) / W;
          heights[y * W + x] = Math.abs(u - 0.5) < 0.08 ? 1200.0 : 200.0;
        }
      }
      manager.setTerrainField(
        new TerrainGpuField({ rectangle: rect, width: W, height: H, heights }),
      );

      const origin = Cartesian3.fromDegrees(6.19, 44.9, 800.0);
      const look = Cartesian3.fromDegrees(6.25, 44.9, 500.0);
      const dir = Cartesian3.normalize(
        Cartesian3.subtract(look, origin, new Cartesian3()),
        new Cartesian3(),
      );
      const right = Cartesian3.normalize(
        Cartesian3.cross(new Cartesian3(0, 0, 1), dir, new Cartesian3()),
        new Cartesian3(),
      );
      const up = Cartesian3.cross(dir, right, new Cartesian3());
      const pose = new Matrix4(
        right.x,
        up.x,
        dir.x,
        origin.x,
        right.y,
        up.y,
        dir.y,
        origin.y,
        right.z,
        up.z,
        dir.z,
        origin.z,
        0,
        0,
        0,
        1,
      );

      const sensor = DetailedSensor.conic({
        id: "shadow-e2e-radar",
        modelMatrix: pose,
        outerHalfAngle: CesiumMath.toRadians(50),
        zMax: 8000,
        lod: 1,
      });
      manager.add(sensor);

      const poly = Cartesian3.fromDegreesArray([
        6.2, 44.89, 6.245, 44.89, 6.245, 44.91, 6.2, 44.91,
      ]);

      const lowRes = await manager.analyzeShadowZones(poly, {
        height: 50,
        gridWidth: 24,
        gridHeight: 16,
      });
      const highRes = await manager.analyzeShadowZones(poly, {
        height: 1400,
        gridWidth: 24,
        gridHeight: 16,
      });

      const glError = viewer.scene.context._gl.getError();
      const terrainZone = lowRes.shadowZones.find(
        (z) => z.dominantOccludedKind === OCCLUDED_KIND.TERRAIN,
      );

      manager.destroy();
      sensor.destroy();
      viewer.destroy();

      return {
        glError,
        backend: lowRes.backend,
        lowVisible: lowRes.summary.visibleCells,
        lowOccluded: lowRes.summary.occludedCells,
        lowTerrain: lowRes.summary.occludedByBreakdown.terrain,
        lowZoneCount: lowRes.shadowZones.length,
        hasTerrainZone: Boolean(terrainZone),
        terrainZoneVerts: terrainZone?.positions.length || 0,
        highOccluded: highRes.summary.occludedCells,
        highCoverageRatio: highRes.summary.coverageRatio,
        lowCoverageRatio: lowRes.summary.coverageRatio,
      };
    });

    expect(report.glError).toBe(0);
    expect(report.backend).toBe("webgl2");
    expect(report.lowVisible).toBeGreaterThan(20);
    expect(report.lowOccluded).toBeGreaterThan(20);
    expect(report.lowTerrain).toBeGreaterThan(20);
    expect(report.lowZoneCount).toBeGreaterThan(0);
    expect(report.hasTerrainZone).toBe(true);
    expect(report.terrainZoneVerts).toBeGreaterThan(3);
    expect(report.highOccluded).toBeLessThan(report.lowOccluded);
    expect(report.highCoverageRatio).toBeGreaterThan(report.lowCoverageRatio);
  });

  test("calcule le volume théorique, visible et occulté sur WebGL2 réel et valide torus/lidar/elliptical/sar", async ({
    page,
  }) => {
    await page.goto("/");
    await page.addScriptTag({
      url: "/node_modules/cesium/Build/Cesium/Cesium.js",
    });
    const report = await page.evaluate(async () => {
      window.CESIUM_BASE_URL = "/node_modules/cesium/Build/Cesium/";
      const { Cartesian3, Matrix4, Transforms, Viewer } = window.Cesium;
      const { configureCesium, DetailedSensor, SensorManager } =
        await import("/src/index.js");
      configureCesium(window.Cesium);

      const container = document.createElement("div");
      container.style.width = "320px";
      container.style.height = "240px";
      document.body.appendChild(container);
      const viewer = new Viewer(container, {
        animation: false,
        timeline: false,
        baseLayerPicker: false,
        geocoder: false,
        homeButton: false,
        sceneModePicker: false,
        navigationHelpButton: false,
        fullscreenButton: false,
      });

      const origin = Cartesian3.fromDegrees(5.0, 45.0, 100.0);
      const enu = Transforms.eastNorthUpToFixedFrame(origin);
      const manager = new SensorManager(viewer.scene, {
        backend: "webgl2",
        ellipsoid: false,
      });
      await manager.initializeGpu();

      const conic = DetailedSensor.conic({
        id: "e2e-vol-conic",
        outerHalfAngle: Math.PI / 6,
        zMax: 120.0,
        modelMatrix: enu,
      });
      const wall = {
        id: "e2e-vol-wall",
        box: { dimensions: new Cartesian3(240, 240, 10) },
        position: Matrix4.multiplyByPoint(
          enu,
          new Cartesian3(0, 0, 60),
          new Cartesian3(),
        ),
      };
      manager.addOccluder(wall);
      manager.add(conic);

      const vol = await manager.computeSensorVolume(conic, {
        forceBackend: "webgl2",
      });

      const torus = DetailedSensor.torus({
        id: "e2e-torus",
        zMax: 500,
        modelMatrix: enu,
      });
      const lidar = DetailedSensor.lidar({
        id: "e2e-lidar",
        zMax: 200,
        modelMatrix: enu,
      });
      const elliptical = DetailedSensor.elliptical({
        id: "e2e-elliptical",
        xHalfAngle: 0.4,
        yHalfAngle: 0.2,
        zMax: 300,
        modelMatrix: enu,
      });
      const sar = DetailedSensor.sar({
        id: "e2e-sar",
        zMax: 400,
        modelMatrix: enu,
      });
      manager.add(torus);
      manager.add(lidar);
      manager.add(elliptical);
      manager.add(sar);
      await manager.updateDirtyPages({ forceBackend: "webgl2" });

      const glError = viewer.scene.context._gl.getError();
      manager.destroy();
      [conic, torus, lidar, elliptical, sar].forEach((s) => s.destroy());
      viewer.destroy();

      return {
        glError,
        theoreticalVolume: vol?.theoreticalVolume || 0,
        visibleVolume: vol?.visibleVolume || 0,
        occludedVolume: vol?.occludedVolume || 0,
        occludedRatio: vol?.occludedRatio || 0,
      };
    });

    expect(report.glError).toBe(0);
    expect(report.theoreticalVolume).toBeGreaterThan(0);
    expect(report.occludedVolume).toBeGreaterThan(0);
    expect(report.visibleVolume).toBeLessThan(report.theoreticalVolume);
    expect(report.occludedRatio).toBeGreaterThan(0.5);
  });
});
