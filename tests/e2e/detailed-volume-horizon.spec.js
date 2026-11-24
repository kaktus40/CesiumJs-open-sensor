/**
 * Validation visuelle de la carte d'horizon injectée dans `DetailedSensorVolume`
 * (P11.11c / P11.11d).
 *
 * La scène est isolée (globe masqué, fond noir, seules les primitives de test
 * visibles). Une horizon map synthétique est attachée au sampler CPU du senseur
 * après la publication du maillage : le maillage reste donc identique entre les
 * deux mesures, et la disparition des fragments ne peut venir que de la variante
 * `horizon` du shader. Aucune assertion ne dépend du temps : on rend un nombre
 * fixe de frames et on retient le comptage maximal de pixels.
 */
import { expect, test } from "@playwright/test";

const STATUS_TIMEOUT = 60000;
const Z_MAX = 20000.0;
const HORIZON = 0.45;
const DOMINANT_DISTANCE = 4000.0;

async function prepareScene(page) {
  await page.goto("/prototype/pylones.html?tiles3d=0&pylons=10");
  await expect(page.locator("#status")).toContainText("10 pylônes", {
    timeout: STATUS_TIMEOUT,
  });

  return page.evaluate(
    async (options) => {
      const { Cesium, viewer } = window.openSensorPrototype;
      const { DetailedSensor } = await import("/src/core/DetailedSensor.js");
      const { createTerrainFirstHitSampler } =
        await import("/src/core/TerrainOcclusion.js");
      const { DetailedSensorVolume } =
        await import("/src/DetailedSensorVolume.js");
      const {
        Cartesian3,
        Color,
        Math: CesiumMath,
        Matrix4,
        Transforms,
      } = Cesium;

      const pos = Cartesian3.fromDegrees(-75.0, 40.0, 1200000.0);
      const modelMatrix = Transforms.eastNorthUpToFixedFrame(pos);
      const north = Cartesian3.normalize(
        Matrix4.getColumn(modelMatrix, 1, new Cartesian3()),
        new Cartesian3(),
      );
      const up = Cartesian3.normalize(
        Matrix4.getColumn(modelMatrix, 2, new Cartesian3()),
        new Cartesian3(),
      );

      viewer.scene.globe.show = false;
      viewer.scene.backgroundColor = Color.BLACK;
      const hiddenPrimitives = [];
      for (let i = 0; i < viewer.scene.primitives.length; i++) {
        const primitive = viewer.scene.primitives.get(i);
        if (primitive && primitive.show !== false) {
          hiddenPrimitives.push(primitive);
          primitive.show = false;
        }
      }
      const entitiesWereVisible = viewer.entities.show;
      viewer.entities.show = false;

      const sensor = new DetailedSensor({
        conic: {
          elevationMin: 0.25,
          elevationMax: CesiumMath.PI_OVER_TWO - 1e-6,
        },
        zMin: 0.0,
        zMax: options.zMax,
        modelMatrix: modelMatrix,
        lod: 1,
        showIntersection: false,
        color: Color.fromCssColorString("rgba(0,255,0,0.9)"),
        id: "test-detailed-horizon",
      });
      sensor.setOcclusionOptions({
        ellipsoid: false,
        terrain: false,
        tiles3D: false,
      });
      sensor.update(Infinity);

      const volume = new DetailedSensorVolume({
        sensor: sensor,
        scene: viewer.scene,
      });
      volume.sync();

      const cameraPosition = Cartesian3.add(
        pos,
        Cartesian3.add(
          Cartesian3.multiplyByScalar(north, -40000.0, new Cartesian3()),
          Cartesian3.multiplyByScalar(up, 12000.0, new Cartesian3()),
          new Cartesian3(),
        ),
        new Cartesian3(),
      );
      viewer.camera.setView({
        destination: cameraPosition,
        orientation: {
          heading: 0.0,
          pitch: CesiumMath.toRadians(-18.0),
          roll: 0.0,
        },
      });

      // Carte synthétique partagée par le CPU et le GPU : même origin et même
      // base locale que le senseur, horizon constant sur tous les azimuts.
      const azimuthCount = 16;
      const basis = [0, 1, 2].map(function (index) {
        return Cartesian3.normalize(
          Matrix4.getColumn(modelMatrix, index, new Cartesian3()),
          new Cartesian3(),
        );
      });
      const map = {
        origin: Cartesian3.clone(pos),
        basis: basis,
        azimuthCount: azimuthCount,
        binWidth: (2.0 * Math.PI) / azimuthCount,
        elevations: new Float64Array(azimuthCount).fill(options.horizon),
        distances: new Float64Array(azimuthCount).fill(options.dominant),
        maximumRadius: options.zMax * 4.0,
        epsilon: 1e-4,
        visitedCells: azimuthCount,
        skippedCells: 0,
      };
      const sampler = createTerrainFirstHitSampler(map);
      sampler.map = map;

      window.__horizonTestState = {
        sensor,
        volume,
        sampler,
        map,
        hiddenPrimitives,
        entitiesWereVisible,
        meshVersion: sensor.getMeshVersion(),
      };
      return {
        primitiveReady: Boolean(volume.primitive),
        meshIndices: sensor.getMesh().indices.length,
        meshVersion: sensor.getMeshVersion(),
      };
    },
    {
      zMax: Z_MAX,
      horizon: HORIZON,
      dominant: DOMINANT_DISTANCE,
    },
  );
}

async function countGreenPixels(page) {
  return page.evaluate(() => {
    const { viewer } = window.openSensorPrototype;
    const canvas = viewer.scene.canvas;
    const copy = document.createElement("canvas");
    copy.width = canvas.width;
    copy.height = canvas.height;
    const context2D = copy.getContext("2d");
    if (!context2D) {
      return -1;
    }

    let bestCount = 0;
    let bestSum = 0;
    for (let frame = 0; frame < 3; frame++) {
      viewer.scene.requestRender();
      viewer.scene.render();
      context2D.clearRect(0, 0, copy.width, copy.height);
      context2D.drawImage(canvas, 0, 0);
      const pixels = context2D.getImageData(0, 0, copy.width, copy.height).data;
      let count = 0;
      let sum = 0;
      for (let i = 0; i < copy.width * copy.height; i++) {
        const r = pixels[i * 4];
        const g = pixels[i * 4 + 1];
        const b = pixels[i * 4 + 2];
        const a = pixels[i * 4 + 3];
        if (a > 100 && g > 150 && r < 100 && b < 100) {
          count++;
          sum += g;
        }
      }
      if (sum > bestSum) {
        bestSum = sum;
        bestCount = count;
      }
    }
    return { count: bestCount, sum: bestSum };
  });
}

test(
  "l'horizon map découpe le volume GPU sans modifier le maillage CPU",
  async ({ page }) => {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));

    const prepared = await prepareScene(page);
    const before = await countGreenPixels(page);

    const result = await page.evaluate(() => {
      const state = window.__horizonTestState;
      state.sensor.setTerrainSampler(state.sampler);
      state.sensor.setOcclusionOptions({
        ellipsoid: false,
        terrain: true,
        tiles3D: false,
      });
      state.volume.sync();

      const uniforms = state.volume.primitive.appearance.uniforms;
      const source = state.volume.primitive.appearance.fragmentShaderSource;
      return {
        enabled: uniforms.u_terrainEnabled,
        sharedMap: state.sensor.getTerrainHorizonMap() === state.map,
        textureWidth: uniforms.u_maskTexture.width,
        textureHeight: uniforms.u_maskTexture.height,
        horizonMin: uniforms.u_terrainHorizonRange.x,
        horizonRange: uniforms.u_terrainHorizonRange.y,
        radius: uniforms.u_terrainHorizonRadius,
        epsilon: uniforms.u_terrainHorizonEpsilon,
        hasHorizonFunction: source.includes("firstTerrainHorizonHit"),
        hasRayMarching: source.includes("firstTerrainHit("),
        meshVersion: state.sensor.getMeshVersion(),
      };
    });

    const after = await countGreenPixels(page);

    await page.evaluate(() => {
      const state = window.__horizonTestState;
      state.volume.primitive.appearance.uniforms.u_terrainEnabled = false;
    });
    const disabled = await countGreenPixels(page);

    await page.evaluate(() => {
      const { viewer } = window.openSensorPrototype;
      const state = window.__horizonTestState;
      viewer.scene.primitives.remove(state.volume.primitive);
      state.volume.destroy();
      state.sensor.destroy();
      for (const primitive of state.hiddenPrimitives) {
        primitive.show = true;
      }
      viewer.entities.show = state.entitiesWereVisible;
      viewer.scene.globe.show = true;
      window.__horizonTestState = undefined;
    });

    expect(errors).toEqual([]);
    expect(prepared.primitiveReady).toBe(true);
    expect(prepared.meshIndices > 0).toBe(true);
    expect(before.count).toBeGreaterThan(1000);
    expect(result.enabled).toBe(true);
    expect(result.sharedMap).toBe(true);
    expect(result.textureWidth).toBe(16);
    expect(result.textureHeight).toBe(1);
    expect(result.horizonMin).toBeCloseTo(HORIZON, 6);
    expect(result.horizonRange < 1e-6).toBe(true);
    expect(result.radius).toBe(Z_MAX * 4.0);
    expect(result.epsilon).toBe(1e-4);
    expect(result.hasHorizonFunction).toBe(true);
    expect(result.hasRayMarching).toBe(false);
    expect(result.meshVersion).toBe(prepared.meshVersion);
    expect(after.count).toBeGreaterThan(0);
    expect(after.sum).toBeLessThan(before.sum * 0.85);
    expect(disabled.sum).toBeGreaterThan(after.sum * 1.15);
  },
  { timeout: 180000 },
);
