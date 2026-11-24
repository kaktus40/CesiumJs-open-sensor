/**
 * Coupe GPU par carte d'horizon partagée entre le sampler CPU et le fragment
 * shader du volume détaillé.
 *
 * Une horizon map synthétique est attachée au senseur après la publication de
 * son maillage : la géométrie reste donc identique entre les mesures, et la
 * disparition des pixels ne peut venir que de la texture d'horizon. La carte
 * est désactivée puis réactivée pour vérifier la réversibilité.
 *
 * Synchronisation explicite : `volume.sync()`, état observable des uniforms,
 * puis rendu et lecture groupés dans le même `evaluate`.
 */
import { expect, test } from "@playwright/test";

const STATUS_TIMEOUT = 60000;
const STATE_TIMEOUT = 30000;
const STATE_KEY = "__horizonMaskTestState";
const HORIZON = 0.45;
const DOMINANT_DISTANCE = 4000.0;
const Z_MAX = 20000.0;
const AZIMUTHS = 16;

async function openPrototype(page) {
  // Opt-out initial des tuiles 3D uniquement ; aucun changement de pipeline.
  await page.goto("/prototype/pylones.html?tiles3d=0&pylons=10");
  await expect(page.locator("#status")).toContainText("10 pylônes", {
    timeout: STATUS_TIMEOUT,
  });
  await page.waitForFunction(
    () =>
      Boolean(window.openSensorPrototype && window.openSensorPrototype.viewer),
    null,
    { timeout: STATE_TIMEOUT },
  );
}

async function waitForTerrainFlag(page, expected) {
  await page.waitForFunction(
    ({ key, value }) => {
      const { viewer } = window.openSensorPrototype;
      viewer.scene.requestRender();
      const uniforms = window[key]?.volume?.primitive?.appearance?.uniforms;
      return Boolean(uniforms && uniforms.u_terrainEnabled === value);
    },
    { key: STATE_KEY, value: expected },
    { timeout: STATE_TIMEOUT },
  );
}

async function samplePixels(page) {
  // Le tampon WebGL n'étant pas préservé sous SwiftShader, rendu et lecture
  // doivent rester dans le même evaluate.
  return page.evaluate(() => {
    const { viewer } = window.openSensorPrototype;
    const canvas = viewer.scene.canvas;
    const copy = document.createElement("canvas");
    copy.width = canvas.width;
    copy.height = canvas.height;
    const context = copy.getContext("2d");
    if (!context) {
      return null;
    }
    let best = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      viewer.scene.requestRender();
      viewer.scene.render();
      context.clearRect(0, 0, copy.width, copy.height);
      context.drawImage(canvas, 0, 0);
      const pixels = context.getImageData(0, 0, copy.width, copy.height).data;
      let green = 0;
      let sum = 0;
      for (let i = 0; i < copy.width * copy.height; i++) {
        const r = pixels[i * 4];
        const g = pixels[i * 4 + 1];
        const b = pixels[i * 4 + 2];
        const a = pixels[i * 4 + 3];
        if (a > 100 && g > 150 && r < 100 && b < 100) {
          green++;
          sum += g;
        }
      }
      const sample = { green, sum };
      if (!best || sample.sum > best.sum) {
        best = sample;
      }
    }
    return best;
  });
}

async function prepareScene(page) {
  return page.evaluate(
    async ({ key, zMax }) => {
      const { Cesium, viewer } = window.openSensorPrototype;
      const { ConicDetailedSensor } = await import("/src/core/SensorTypes.js");
      const { DetailedSensorVolume } =
        await import("/src/DetailedSensorVolume.js");
      const { SensorManager } = await import("/src/core/SensorManager.js");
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

      const globeWasVisible = viewer.scene.globe.show;
      viewer.scene.globe.show = false;
      const previousBackground = Color.clone(
        viewer.scene.backgroundColor,
        new Color(),
      );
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

      const outerHalfAngle = CesiumMath.PI_OVER_TWO - 0.25;
      const sensor = new ConicDetailedSensor({
        id: "test-carte-horizon",
        modelMatrix,
        zMax,
        outerHalfAngle,
        lod: 1,
        showVolume: true,
        showIntersection: false,
        color: Color.fromCssColorString("rgba(0,255,0,0.9)"),
      });
      const manager = new SensorManager({
        ellipsoid: false,
        terrain: false,
        tiles3D: false,
      });
      manager.addSensor(sensor);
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

      window[key] = {
        sensor,
        manager,
        volume,
        hiddenPrimitives,
        entitiesWereVisible,
        previousBackground,
        globeWasVisible,
        meshVersion: sensor.getMeshVersion(),
      };

      return {
        meshIndices: sensor.getMesh().indices.length,
        meshVersion: sensor.getMeshVersion(),
        outerHalfAngle,
      };
    },
    { key: STATE_KEY, zMax: Z_MAX },
  );
}

async function cleanup(page) {
  await page.evaluate((key) => {
    const { viewer } = window.openSensorPrototype;
    const state = window[key];
    if (!state) {
      return;
    }
    state.manager.removeSensor(state.sensor);
    state.volume.destroy();
    state.sensor.destroy();
    state.manager.destroy();
    for (const primitive of state.hiddenPrimitives) {
      primitive.show = true;
    }
    viewer.entities.show = state.entitiesWereVisible;
    viewer.scene.backgroundColor = state.previousBackground;
    viewer.scene.globe.show = state.globeWasVisible;
    window[key] = undefined;
  }, STATE_KEY);
}

test(
  "la carte d'horizon découpe le volume puis la désactivation le restaure",
  async ({ page }) => {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));

    await openPrototype(page);
    const prepared = await prepareScene(page);
    await waitForTerrainFlag(page, false);
    const before = await samplePixels(page);

    const applied = await page.evaluate(
      async ({ key, horizon, dominant, zMax, azimuths }) => {
        const { Cesium } = window.openSensorPrototype;
        const { createTerrainFirstHitSampler } =
          await import("/src/core/TerrainOcclusion.js");
        const state = window[key];
        const basis = [0, 1, 2].map((index) =>
          Cesium.Matrix4.getColumn(
            state.sensor.modelMatrix,
            index,
            new Cesium.Cartesian3(),
          ),
        );
        const map = {
          origin: Cesium.Cartesian3.clone(state.sensor.origin),
          basis,
          azimuthCount: azimuths,
          binWidth: (2.0 * Math.PI) / azimuths,
          elevations: new Float64Array(azimuths).fill(horizon),
          distances: new Float64Array(azimuths).fill(dominant),
          maximumRadius: zMax * 2.0,
          epsilon: 1e-4,
          visitedCells: azimuths,
          skippedCells: 0,
        };
        const sampler = createTerrainFirstHitSampler(map);
        sampler.map = map;
        state.sensor.setTerrainSampler(sampler);
        state.manager.setTerrainOcclusion(true);
        state.volume.sync();

        const primitive = state.volume.primitive;
        const uniforms = primitive.appearance.uniforms;
        const source = primitive.appearance.fragmentShaderSource;
        return {
          enabled: uniforms.u_terrainEnabled,
          sharedMap: state.sensor.getTerrainHorizonMap() === map,
          textureWidth: uniforms.u_maskTexture.width,
          textureHeight: uniforms.u_maskTexture.height,
          rangeMin: uniforms.u_terrainHorizonRange.x,
          rangeSpan: uniforms.u_terrainHorizonRange.y,
          radius: uniforms.u_terrainHorizonRadius,
          hasHorizonFunction: source.includes("firstTerrainHorizonHit"),
          meshVersion: state.sensor.getMeshVersion(),
        };
      },
      {
        key: STATE_KEY,
        horizon: HORIZON,
        dominant: DOMINANT_DISTANCE,
        zMax: Z_MAX,
        azimuths: AZIMUTHS,
      },
    );
    await waitForTerrainFlag(page, true);
    const after = await samplePixels(page);

    await page.evaluate((key) => {
      const state = window[key];
      state.manager.setTerrainOcclusion(false);
      state.volume.sync();
    }, STATE_KEY);
    await waitForTerrainFlag(page, false);
    const restored = await samplePixels(page);

    expect(errors).toEqual([]);
    expect(prepared.meshIndices).toBeGreaterThan(0);
    expect(before).not.toBeNull();
    expect(before.green).toBeGreaterThan(1000);
    expect(applied.enabled).toBe(true);
    expect(applied.sharedMap).toBe(true);
    expect(applied.textureWidth).toBe(AZIMUTHS);
    expect(applied.textureHeight).toBe(1);
    expect(applied.rangeMin).toBeCloseTo(HORIZON, 6);
    expect(applied.rangeSpan < 1e-6).toBe(true);
    expect(applied.radius).toBe(Z_MAX * 2.0);
    expect(applied.hasHorizonFunction).toBe(true);
    expect(applied.meshVersion).toBe(prepared.meshVersion);
    expect(after).not.toBeNull();
    expect(after.green).toBeGreaterThan(0);
    expect(after.sum).toBeLessThan(before.sum * 0.85);
    expect(restored.sum).toBeGreaterThan(after.sum * 1.15);

    await cleanup(page);
  },
  { timeout: 180000 },
);
