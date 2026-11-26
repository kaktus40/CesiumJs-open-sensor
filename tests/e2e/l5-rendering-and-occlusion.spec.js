import { expect, test } from "@playwright/test";

test.describe("Lot L5 — Rendu 3D anti-overdraw (PostProcessStage + VTF + Picking + Skip hors 3D)", () => {
  test("rend empreinte + liseré, coupe derrière un obstacle, et commute FOOTPRINT / HEATMAP / VIEWSHED", async ({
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
      const { Cartesian3, Color, Matrix4, Transforms } = window.Cesium;

      const { DetailedSensor } = await import("/src/core/DetailedSensor.js");
      const { OccluderRegistry } =
        await import("/src/core/OccluderRegistry.js");
      const { buildLbvh } = await import("/src/gpu/LbvhBuilder.js");
      const { SensorMetadataTexture } =
        await import("/src/gpu/SensorMetadataTexture.js");
      const { SensorVisibilityAtlas } =
        await import("/src/gpu/SensorVisibilityAtlas.js");
      const { EntityOcclusionRunner } =
        await import("/src/gpu/EntityOcclusionRunner.js");
      const { RENDER_MODE, SensorDeferredStage } =
        await import("/src/render/SensorDeferredStage.js");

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
      viewer.scene.globe.baseColor = new Color(0.08, 0.08, 0.08, 1.0);
      viewer.scene.globe.enableLighting = false;
      viewer.scene.skyAtmosphere.show = false;

      // Origine sol (0 m) et caméra regardant verticalement vers le sol depuis 600 m
      const groundCenter = Cartesian3.fromDegrees(6.35, 44.95, 0.0);
      const enu = Transforms.eastNorthUpToFixedFrame(groundCenter);
      const vEast = Matrix4.getColumn(enu, 0, new Cartesian3());
      const vNorth = Matrix4.getColumn(enu, 1, new Cartesian3());
      const vUp = Matrix4.getColumn(enu, 2, new Cartesian3());

      const atEnu = (e, n, u) =>
        new Cartesian3(
          groundCenter.x + e * vEast.x + n * vNorth.x + u * vUp.x,
          groundCenter.y + e * vEast.y + n * vNorth.y + u * vUp.y,
          groundCenter.z + e * vEast.z + n * vNorth.z + u * vUp.z,
        );

      // Senseur 1 placé à (0, 0, 120 m) pointant vers le bas (-Up)
      const s1Origin = atEnu(0, 0, 120);
      const s1Mat = new Matrix4(
        vEast.x,
        -vNorth.x,
        -vUp.x,
        s1Origin.x,
        vEast.y,
        -vNorth.y,
        -vUp.y,
        s1Origin.y,
        vEast.z,
        -vNorth.z,
        -vUp.z,
        s1Origin.z,
        0,
        0,
        0,
        1,
      );
      const sensor1 = DetailedSensor.conic({
        id: "down-cone-1",
        modelMatrix: s1Mat,
        outerHalfAngle: 0.9,
        zMax: 300.0,
        lod: 2,
        color: new Color(0.1, 0.9, 0.2, 0.75),
        intersectionColor: new Color(1.0, 1.0, 0.0, 1.0),
        intersectionWidth: 3.0,
      });

      // Senseur 2 placé à (-60, 0, 120 m) recouvrant la moitié Ouest pour tester la heatmap
      const s2Origin = atEnu(-60, 0, 120);
      const s2Mat = new Matrix4(
        vEast.x,
        -vNorth.x,
        -vUp.x,
        s2Origin.x,
        vEast.y,
        -vNorth.y,
        -vUp.y,
        s2Origin.y,
        vEast.z,
        -vNorth.z,
        -vUp.z,
        s2Origin.z,
        0,
        0,
        0,
        1,
      );
      const sensor2 = DetailedSensor.conic({
        id: "down-cone-2",
        modelMatrix: s2Mat,
        outerHalfAngle: 0.9,
        zMax: 300.0,
        lod: 2,
        color: new Color(0.1, 0.5, 0.95, 0.7),
      });

      // Plateau opaque suspendu à (e=+50, n=0, u=60) bloquant la zone Est (e∈[20..80]) du senseur 1
      const blockerCenter = atEnu(50, 0, 60);
      const registry = new OccluderRegistry();
      registry.add({
        id: "east-blocker",
        position: blockerCenter,
        box: { dimensions: new Cartesian3(60, 160, 10) },
      });

      const gl = viewer.scene.context._gl;
      const atlas = new SensorVisibilityAtlas({
        size: 512,
        context: viewer.scene.context,
      });
      const metadata = new SensorMetadataTexture({ initialCapacity: 4 });
      const runner = new EntityOcclusionRunner({ atlas, webgl2Context: gl });

      // Calculer les pages d'atlas sur WebGL2 (avec occulteur pour s1, libre pour s2)
      runner.setLbvh(buildLbvh(registry.extractPrimitives(), s1Origin));
      await runner.computeSensorPage(sensor1, {
        ellipsoid: false,
        forceBackend: "webgl2",
      });
      runner.setLbvh(buildLbvh([], s2Origin));
      await runner.computeSensorPage(sensor2, {
        ellipsoid: false,
        forceBackend: "webgl2",
      });

      const sensors = [sensor1, sensor2];
      metadata.packAll(
        sensors.map((s) => ({ sensor: s, page: atlas.getPage(s) })),
      );
      metadata.syncToCesiumContext(viewer.scene.context);

      const deferred = new SensorDeferredStage({
        scene: viewer.scene,
        atlas,
        metadata,
        getSensors: () => sensors,
        renderMode: RENDER_MODE.FOOTPRINT,
        heatmapMax: 2,
      });

      // Caméra verticale regardant le centre au sol depuis 600 m (Est = droite écran, Nord = haut)
      viewer.camera.setView({
        destination: atEnu(0, 0, 600),
        orientation: {
          direction: Cartesian3.negate(vUp, new Cartesian3()),
          up: vNorth,
        },
      });

      // Attendre que les tuiles du globe ellipsoïdal soient rendues dans le depthTexture
      for (let f = 0; f < 30; f++) {
        viewer.scene.render();
        if (viewer.scene.globe.tilesLoaded && f >= 3) {
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }

      const readPixelAtWorld = (worldPos) => {
        const win = viewer.scene.cartesianToCanvasCoordinates(worldPos);
        const w = gl.drawingBufferWidth;
        const h = gl.drawingBufferHeight;
        const px = Math.max(0, Math.min(w - 1, Math.round(win.x)));
        const py = Math.max(0, Math.min(h - 1, h - 1 - Math.round(win.y)));
        const buf = new Uint8Array(4);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.readPixels(px, py, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        return [buf[0], buf[1], buf[2], buf[3]];
      };

      // Référence SANS stage (fond neutre sombre)
      deferred.enabled = false;
      viewer.scene.render();
      const baseClear = readPixelAtWorld(atEnu(-40, 0, 0));
      const baseBehind = readPixelAtWorld(atEnu(115, 0, 0));

      // 1. Mode FOOTPRINT
      deferred.enabled = true;
      deferred.renderMode = RENDER_MODE.FOOTPRINT;
      viewer.scene.render();
      const fpVisible = readPixelAtWorld(atEnu(-40, 0, 0)); // dans s1+s2, dégagé
      const fpBehind = readPixelAtWorld(atEnu(115, 0, 0)); // dans s1 seul, derrière le plateau bloquant Est -> ombré !
      const fpOutside = readPixelAtWorld(atEnu(220, 0, 0)); // hors empreinte

      // 2. Mode HEATMAP
      deferred.renderMode = RENDER_MODE.HEATMAP;
      viewer.scene.render();
      const hmTwo = readPixelAtWorld(atEnu(-40, 0, 0)); // 2 senseurs (rouge/chaud)
      const hmOne = readPixelAtWorld(atEnu(-165, 0, 0)); // 1 seul senseur (bleu/cyan)

      // 3. Mode VIEWSHED
      deferred.renderMode = RENDER_MODE.VIEWSHED;
      viewer.scene.render();
      const vsVisible = readPixelAtWorld(atEnu(-40, 0, 0)); // vert
      const vsOccluded = readPixelAtWorld(atEnu(115, 0, 0)); // rouge

      const glError = gl.getError();

      deferred.destroy();
      runner.destroy();
      metadata.destroy();
      atlas.destroy();
      sensor1.destroy();
      sensor2.destroy();
      registry.destroy();
      viewer.destroy();

      return {
        baseClear,
        baseBehind,
        fpVisible,
        fpBehind,
        fpOutside,
        hmTwo,
        hmOne,
        vsVisible,
        vsOccluded,
        glError,
      };
    });

    expect(report.glError).toBe(0);
    // Zone visible colorée en FOOTPRINT (forte hausse du vert/bleu vs fond sombre)
    expect(report.fpVisible[1]).toBeGreaterThan(report.baseClear[1] + 40);
    // Derrière l'obstacle : 0 coloration supplémentaire (identique au fond)
    expect(Math.abs(report.fpBehind[1] - report.baseBehind[1])).toBeLessThan(6);
    expect(Math.abs(report.fpBehind[0] - report.baseBehind[0])).toBeLessThan(6);
    // Hors empreinte : identique au fond
    expect(Math.abs(report.fpOutside[1] - report.baseBehind[1])).toBeLessThan(
      6,
    );
    // HEATMAP : zone 2 senseurs plus rouge que zone 1 senseur (plus bleue/cyan)
    expect(report.hmTwo[0]).toBeGreaterThan(report.hmOne[0] + 40);
    expect(report.hmOne[2]).toBeGreaterThan(report.hmTwo[2] + 30);
    // VIEWSHED : visible = vert > rouge ; occulté = rouge > vert
    expect(report.vsVisible[1]).toBeGreaterThan(report.vsVisible[0] + 30);
    expect(report.vsOccluded[0]).toBeGreaterThan(report.vsOccluded[1] + 30);
  });

  test("rend les 5 formes en 1 DrawCommand instancié VTF avec atténuation et picking natif scene.pick()", async ({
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
      const { Cartesian3, Color, Matrix4, Transforms } = window.Cesium;

      const { DetailedSensor } = await import("/src/core/DetailedSensor.js");
      const { createSensorPattern } =
        await import("/src/core/SensorPattern.js");
      const { buildLbvh } = await import("/src/gpu/LbvhBuilder.js");
      const { SensorMetadataTexture } =
        await import("/src/gpu/SensorMetadataTexture.js");
      const { SensorVisibilityAtlas } =
        await import("/src/gpu/SensorVisibilityAtlas.js");
      const { EntityOcclusionRunner } =
        await import("/src/gpu/EntityOcclusionRunner.js");
      const { InstancedSensorVolume } =
        await import("/src/render/InstancedSensorVolume.js");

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
      viewer.scene.globe.show = false;
      viewer.scene.backgroundColor = Color.BLACK;

      const base = Cartesian3.fromDegrees(6.35, 44.95, 1000.0);
      const enu = Transforms.eastNorthUpToFixedFrame(base);
      const vEast = Matrix4.getColumn(enu, 0, new Cartesian3());
      const vNorth = Matrix4.getColumn(enu, 1, new Cartesian3());
      const vUp = Matrix4.getColumn(enu, 2, new Cartesian3());

      const matAt = (e, n, u) => {
        const p = new Cartesian3(
          base.x + e * vEast.x + n * vNorth.x + u * vUp.x,
          base.y + e * vEast.y + n * vNorth.y + u * vUp.y,
          base.z + e * vEast.z + n * vNorth.z + u * vUp.z,
        );
        return new Matrix4(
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
      };

      const sensors = [
        DetailedSensor.conic({
          id: "shape-conic",
          modelMatrix: matAt(0, 0, 0),
          outerHalfAngle: 0.6,
          zMax: 150.0,
          lod: 2,
          color: new Color(0.2, 0.9, 0.3, 0.8),
        }),
        DetailedSensor.rectangular({
          id: "shape-rect",
          modelMatrix: matAt(-240, 0, 0),
          xHalfAngle: 0.5,
          yHalfAngle: 0.4,
          zMax: 140.0,
          lod: 2,
          color: new Color(0.9, 0.4, 0.1, 0.8),
        }),
        DetailedSensor.antenna({
          id: "shape-antenna",
          modelMatrix: matAt(240, 0, 0),
          horizontalHalfAngle: 0.5,
          verticalHalfAngle: 0.4,
          zMax: 140.0,
          attenuationRadius: 80.0,
          lod: 2,
          color: new Color(0.2, 0.6, 1.0, 0.85),
        }),
        DetailedSensor.omni({
          id: "shape-omni",
          modelMatrix: matAt(0, 220, 0),
          verticalHalfAngle: 0.8,
          zMax: 120.0,
          attenuationRadius: 60.0,
          lod: 2,
          color: new Color(0.9, 0.2, 0.9, 0.8),
        }),
        new DetailedSensor({
          id: "shape-arbitrary",
          modelMatrix: matAt(0, -220, 0),
          pattern: createSensorPattern([
            [
              { clock: 0.0, elevation: 1.0 },
              { clock: 2.0, elevation: 1.0 },
              { clock: 4.2, elevation: 1.0 },
            ],
          ]),
          zMax: 140.0,
          lod: 2,
          color: new Color(1.0, 0.9, 0.1, 0.8),
        }),
      ];

      const gl = viewer.scene.context._gl;
      const atlas = new SensorVisibilityAtlas({
        size: 512,
        context: viewer.scene.context,
      });
      const metadata = new SensorMetadataTexture({ initialCapacity: 8 });
      const runner = new EntityOcclusionRunner({ atlas, webgl2Context: gl });
      runner.setLbvh(buildLbvh([], base));

      for (const s of sensors) {
        await runner.computeSensorPage(s, {
          ellipsoid: false,
          forceBackend: "webgl2",
        });
      }
      metadata.packAll(
        sensors.map((s) => ({ sensor: s, page: atlas.getPage(s) })),
      );
      metadata.syncToCesiumContext(viewer.scene.context);

      const volume = new InstancedSensorVolume({
        atlas,
        metadata,
        getSensors: () => sensors,
      });
      viewer.scene.primitives.add(volume);

      // Caméra regardant droit vers le cône central (shape-conic à base + 150 m Up)
      const camPos = new Cartesian3(
        base.x + 500 * vUp.x,
        base.y + 500 * vUp.y,
        base.z + 500 * vUp.z,
      );
      viewer.camera.setView({
        destination: camPos,
        orientation: {
          direction: Cartesian3.negate(vUp, new Cartesian3()),
          up: vNorth,
        },
      });
      viewer.scene.render();

      // Compter les pixels colorés rendus sur le canvas noir
      const w = gl.drawingBufferWidth;
      const h = gl.drawingBufferHeight;
      const frame = new Uint8Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      let litPixels = 0;
      for (let i = 0; i < frame.length; i += 4) {
        if (frame[i] > 15 || frame[i + 1] > 15 || frame[i + 2] > 15) {
          litPixels++;
        }
      }

      // Picking natif scene.pick() au centre écran (doit identifier "shape-conic")
      const centerWin = viewer.scene.cartesianToCanvasCoordinates(
        new Cartesian3(
          base.x + 150 * vUp.x,
          base.y + 150 * vUp.y,
          base.z + 150 * vUp.z,
        ),
      );
      const picked = viewer.scene.pick(centerWin);
      const pickedId = picked?.id || picked?.sensor?.id || null;
      const glError = gl.getError();

      viewer.scene.primitives.remove(volume);
      runner.destroy();
      metadata.destroy();
      atlas.destroy();
      sensors.forEach((s) => s.destroy());
      viewer.destroy();

      return { litPixels, pickedId, glError };
    });

    expect(report.glError).toBe(0);
    expect(report.litPixels).toBeGreaterThan(200);
    expect(report.pickedId).toBe("shape-conic");
  });

  test("désactive proprement le rendu en 2D / Columbus / Morphing et ne fuit aucune ressource sur 100 cycles", async ({
    page,
  }) => {
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));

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
      const { Cartesian3, SceneMode, Transforms } = window.Cesium;

      const { DetailedSensor } = await import("/src/core/DetailedSensor.js");
      const { SensorMetadataTexture } =
        await import("/src/gpu/SensorMetadataTexture.js");
      const { SensorVisibilityAtlas } =
        await import("/src/gpu/SensorVisibilityAtlas.js");
      const { SensorDeferredStage } =
        await import("/src/render/SensorDeferredStage.js");
      const { InstancedSensorVolume } =
        await import("/src/render/InstancedSensorVolume.js");

      // Viewer multi-modes (scene3DOnly: false) pour tester 2D / Columbus / Morphing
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
        scene3DOnly: false,
      });

      const origin = Cartesian3.fromDegrees(6.35, 44.95, 500.0);
      const sensor = DetailedSensor.omni({
        id: "mode-test-omni",
        modelMatrix: Transforms.eastNorthUpToFixedFrame(origin),
        verticalHalfAngle: 0.7,
        zMax: 1000.0,
        lod: 2,
      });
      const atlas = new SensorVisibilityAtlas({
        size: 256,
        context: viewer.scene.context,
      });
      const page = atlas.allocate(sensor, 2);
      const bytes = new Uint8Array(page.width * page.height * 4);
      for (let i = 0; i < bytes.length; i += 4) {
        bytes[i] = 255;
        bytes[i + 1] = 255;
        bytes[i + 2] = 255;
        bytes[i + 3] = 0xc0; // valid | inPattern
      }
      atlas.uploadPageBytes(sensor, bytes);

      const metadata = new SensorMetadataTexture({ initialCapacity: 2 });
      metadata.packAll([{ sensor, page }]);
      metadata.syncToCesiumContext(viewer.scene.context);

      const deferred = new SensorDeferredStage({
        scene: viewer.scene,
        atlas,
        metadata,
        getSensors: () => [sensor],
      });
      const volume = new InstancedSensorVolume({
        atlas,
        metadata,
        getSensors: () => [sensor],
      });
      viewer.scene.primitives.add(volume);

      viewer.camera.setView({
        destination: Cartesian3.fromDegrees(6.35, 44.95, 2500.0),
      });
      viewer.scene.render();
      const enabledIn3dBefore = deferred.stage.enabled;

      viewer.scene.morphTo2D(0);
      viewer.scene.render();
      const enabledIn2d = deferred.stage.enabled;

      viewer.scene.morphToColumbusView(0);
      viewer.scene.render();
      const enabledInColumbus = deferred.stage.enabled;

      // Retour en 3D
      viewer.scene.morphTo3D(0);
      viewer.camera.setView({
        destination: Cartesian3.fromDegrees(6.35, 44.95, 2500.0),
      });
      viewer.scene.render();
      const enabledIn3dAfter = deferred.stage.enabled;

      deferred.destroy();
      viewer.scene.primitives.remove(volume);
      metadata.destroy();
      atlas.destroy();
      sensor.destroy();

      // 100 cycles création / rendu / destruction sans fuite WebGL
      const gl = viewer.scene.context._gl;
      for (let c = 0; c < 100; c++) {
        const s = DetailedSensor.conic({
          id: `cycle-${c}`,
          modelMatrix: Transforms.eastNorthUpToFixedFrame(origin),
          outerHalfAngle: 0.4,
          zMax: 500.0,
          lod: 2,
        });
        const a = new SensorVisibilityAtlas({
          size: 256,
          context: viewer.scene.context,
        });
        const p = a.allocate(s, 2);
        const m = new SensorMetadataTexture({ initialCapacity: 2 });
        m.packAll([{ sensor: s, page: p }]);
        m.syncToCesiumContext(viewer.scene.context);
        const d = new SensorDeferredStage({
          scene: viewer.scene,
          atlas: a,
          metadata: m,
          getSensors: () => [s],
        });
        const v = new InstancedSensorVolume({
          atlas: a,
          metadata: m,
          getSensors: () => [s],
        });
        viewer.scene.primitives.add(v);
        if (c % 25 === 0) {
          viewer.scene.render();
        }
        d.destroy();
        viewer.scene.primitives.remove(v);
        m.destroy();
        a.destroy();
        s.destroy();
      }

      const glError = gl.getError();
      const remainingStages = viewer.scene.postProcessStages.length;
      viewer.destroy();

      return {
        enabledIn3dBefore,
        enabledIn2d,
        enabledInColumbus,
        enabledIn3dAfter,
        glError,
        remainingStages,
        sceneMode3d: SceneMode.SCENE3D,
      };
    });

    expect(errors).toEqual([]);
    expect(report.glError).toBe(0);
    expect(report.enabledIn3dBefore).toBe(true);
    expect(report.enabledIn2d).toBe(false);
    expect(report.enabledInColumbus).toBe(false);
    expect(report.enabledIn3dAfter).toBe(true);
    expect(report.remainingStages).toBe(0);
  });
});
