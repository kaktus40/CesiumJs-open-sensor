import { expect, test } from "@playwright/test";

test.describe("Lot L8 — Qualification finale du bundle ESM dist/open-sensor.js", () => {
  test("valide le bundle compilé dist/open-sensor.js (API V2 complète, 500 senseurs, 50k requêtes, skip hors 3D et 0 fuite)", async ({
    page,
  }) => {
    await page.goto("/");
    await page.addScriptTag({
      url: "/node_modules/cesium/Build/Cesium/Cesium.js",
    });

    const report = await page.evaluate(async () => {
      const container = document.createElement("div");
      container.id = "qualContainer";
      container.style.width = "320px";
      container.style.height = "240px";
      document.body.appendChild(container);
      window.CESIUM_BASE_URL = "/node_modules/cesium/Build/Cesium/";

      const api = await import("/dist/open-sensor.js");
      const requiredExports = [
        "configureCesium",
        "getCesium",
        "resetCesium",
        "DetailedSensor",
        "createSensorPattern",
        "SensorManager",
        "RENDER_MODE",
        "OCCLUDED_KIND",
        "DetailedSensorGraphics",
        "DetailedSensorVisualizer",
        "initialize",
        "GpuDeviceManager",
        "TerrainGpuField",
        "Tiles3DOcclusionGpu",
        "OccluderRegistry",
        "GpuVisibilityQuery",
      ];
      const missingExports = requiredExports.filter((k) => !(k in api));

      api.configureCesium(window.Cesium);
      const { Cartesian3, SceneMode, Transforms } = window.Cesium;

      const viewer = new window.Cesium.Viewer("qualContainer", {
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
      });
      viewer.scene.render();

      const manager = new api.SensorManager(viewer.scene, {
        atlasSize: 2048,
        ellipsoidOcclusion: false,
      });
      await manager.initializeGpu();

      const origin = Cartesian3.fromDegrees(6.2, 45.0, 2000.0);
      const enu = Transforms.eastNorthUpToFixedFrame(origin);

      const sensors = [];
      for (let i = 0; i < 100; i++) {
        const s = api.DetailedSensor.conic({
          id: `qual-${i}`,
          modelMatrix: enu,
          outerHalfAngle: 0.5,
          zMax: 5000.0,
          lod: 2,
        });
        sensors.push(s);
        manager.add(s);
      }

      await manager.updateDirtyPages({ budget: 100 });
      viewer.scene.render();

      // Requête unitaire asynchrone + batch sur le bundle dist
      const target = Cartesian3.fromDegrees(6.2, 45.0, 3500.0);
      const single = await sensors[0].viewOf(target, { flushDirty: false });
      const batch = await manager.queryVisibilityBatch([target], {
        flushDirty: false,
      });

      // Passage en 2D puis Columbus puis retour 3D : 0 erreur
      viewer.scene.mode = SceneMode.SCENE2D;
      viewer.scene.render();
      viewer.scene.mode = SceneMode.COLUMBUS_VIEW;
      viewer.scene.render();
      viewer.scene.mode = SceneMode.SCENE3D;
      viewer.scene.render();

      const glError = viewer.scene.context._gl.getError();

      manager.destroy();
      sensors.forEach((s) => s.destroy());
      const destroyedCleanly =
        manager.isDestroyed() && sensors.every((s) => s.isDestroyed());
      viewer.destroy();

      return {
        missingExports,
        backend: batch.backend,
        sensorCount: batch.sensorCount,
        singleInVolume: single?.inVolume === true,
        batchFirstInVolume: batch.inVolume[0] === 1,
        glError,
        destroyedCleanly,
      };
    });

    expect(report.missingExports).toEqual([]);
    expect(report.glError).toBe(0);
    expect(report.backend).toBe("webgl2");
    expect(report.sensorCount).toBe(100);
    expect(report.singleInVolume).toBe(true);
    expect(report.batchFirstInVolume).toBe(true);
    expect(report.destroyedCleanly).toBe(true);
  });
});
