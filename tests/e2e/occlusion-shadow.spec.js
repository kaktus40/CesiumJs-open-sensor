/**
 * Ombres portées dans le modèle détaillé : occulteur d'entité puis crête de
 * relief synthétique.
 *
 * Le premier test recalcule le maillage après l'ajout d'un mur enregistré dans
 * le manager : l'extrémité du volume doit s'arrêter au mur, puis revenir à sa
 * portée initiale quand l'occulteur est retiré. Le second test injecte une
 * horizon map directionnelle avec une crête sur une partie des azimuts : seuls
 * les fragments au-delà de la crête doivent disparaître.
 *
 * Toute synchronisation est explicite : `volume.sync()`, version du maillage
 * publiée, uniforme observable, puis rendu et lecture groupés dans le même
 * `evaluate`. Aucun délai fixe, aucune dépendance à la première frame.
 */
import { expect, test } from "@playwright/test";

const STATUS_TIMEOUT = 60000;
const STATE_TIMEOUT = 30000;
const STATE_KEY = "__shadowTestState";
const Z_MAX = 20000.0;
const AZIMUTHS = 16;
const HORIZON_FOND = 0.2;
const HORIZON_CRET = 0.45;
const DISTANCE_CRET = 4000.0;

async function openPrototype(page) {
  // Les tuiles 3D sont désactivées au chargement pour isoler la scène ; cela
  // ne modifie en rien le pipeline de rendu utilisé par les tests.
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

async function waitForMeshVersion(page, version) {
  await page.waitForFunction(
    ({ key, expected }) => {
      const { viewer } = window.openSensorPrototype;
      viewer.scene.requestRender();
      const state = window[key];
      const primitive = state?.volume?.primitive;
      return Boolean(
        primitive &&
        primitive.ready &&
        state.sensor.getMeshVersion() === expected,
      );
    },
    { key: STATE_KEY, expected: version },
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

async function isolateScene(page) {
  await page.evaluate((key) => {
    const { Cesium, viewer } = window.openSensorPrototype;
    const globeWasVisible = viewer.scene.globe.show;
    viewer.scene.globe.show = false;
    const previousBackground = Cesium.Color.clone(
      viewer.scene.backgroundColor,
      new Cesium.Color(),
    );
    viewer.scene.backgroundColor = Cesium.Color.BLACK;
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
    window[key].hiddenPrimitives = hiddenPrimitives;
    window[key].entitiesWereVisible = entitiesWereVisible;
    window[key].previousBackground = previousBackground;
    window[key].globeWasVisible = globeWasVisible;
  }, STATE_KEY);
}

async function createState(page) {
  await page.evaluate((key) => {
    window[key] = {};
  }, STATE_KEY);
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
    for (const primitive of state.hiddenPrimitives || []) {
      primitive.show = true;
    }
    if (state.entitiesWereVisible !== undefined) {
      viewer.entities.show = state.entitiesWereVisible;
    }
    if (state.previousBackground) {
      viewer.scene.backgroundColor = state.previousBackground;
    }
    if (state.globeWasVisible !== undefined) {
      viewer.scene.globe.show = state.globeWasVisible;
    }
    window[key] = undefined;
  }, STATE_KEY);
}

async function prepareHorizontalScene(page) {
  return page.evaluate(async (key) => {
    const { Cesium, viewer } = window.openSensorPrototype;
    const { ConicDetailedSensor } = await import("/src/core/SensorTypes.js");
    const { DetailedSensorVolume } =
      await import("/src/DetailedSensorVolume.js");
    const { SensorManager } = await import("/src/core/SensorManager.js");
    const {
      Cartesian3,
      Color,
      HeadingPitchRoll,
      Math: CesiumMath,
      Matrix3,
      Matrix4,
      Transforms,
    } = Cesium;

    const pos = Cartesian3.fromDegrees(-75.0, 40.0, 400.0);
    const up = Cartesian3.normalize(pos, new Cartesian3());
    const east = Cartesian3.normalize(
      Cartesian3.cross(Cesium.Cartesian3.UNIT_Z, up, new Cartesian3()),
      new Cartesian3(),
    );
    const north = Cartesian3.cross(up, east, new Cartesian3());
    const rotation = new Matrix3(
      north.x,
      up.x,
      east.x,
      north.y,
      up.y,
      east.y,
      north.z,
      up.z,
      east.z,
    );
    const modelMatrix = Matrix4.fromRotationTranslation(
      rotation,
      pos,
      new Matrix4(),
    );

    const sensor = new ConicDetailedSensor({
      id: "test-ombre-occulteur",
      modelMatrix,
      zMax: 2000.0,
      outerHalfAngle: CesiumMath.toRadians(30.0),
      lod: 2,
      showVolume: true,
      showIntersection: false,
      color: Color.fromCssColorString("rgba(0,255,0,0.9)"),
    });
    const manager = new SensorManager({
      ellipsoid: true,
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

    const center = Cartesian3.add(
      pos,
      Cartesian3.multiplyByScalar(east, 1000.0, new Cartesian3()),
      new Cartesian3(),
    );
    const wall = new Cesium.Entity({
      id: "test-mur-ombre",
      position: center,
      orientation: Transforms.headingPitchRollQuaternion(
        center,
        new HeadingPitchRoll(0.0, 0.0, 0.0),
      ),
      box: {
        dimensions: new Cartesian3(100.0, 1600.0, 1600.0),
        material: Color.WHITE,
      },
    });

    const cameraPosition = Cartesian3.add(
      pos,
      Cartesian3.add(
        Cartesian3.multiplyByScalar(north, -3200.0, new Cartesian3()),
        Cartesian3.multiplyByScalar(up, 1100.0, new Cartesian3()),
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

    Object.assign(window[key], {
      sensor,
      manager,
      volume,
      wall,
      pos,
      east,
    });

    return { meshVersion: sensor.getMeshVersion() };
  }, STATE_KEY);
}

async function prepareRidgeScene(page) {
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

      const sensor = new ConicDetailedSensor({
        id: "test-ombre-cretes",
        modelMatrix,
        zMax,
        outerHalfAngle: CesiumMath.PI_OVER_TWO - 0.25,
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

      Object.assign(window[key], { sensor, manager, volume });
      return { meshVersion: sensor.getMeshVersion() };
    },
    { key: STATE_KEY, zMax: Z_MAX },
  );
}

test(
  "l'ombre d'un occulteur recadre le maillage et disparaît avec lui",
  async ({ page }) => {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));

    await openPrototype(page);
    await createState(page);
    await isolateScene(page);
    const prepared = await prepareHorizontalScene(page);
    await waitForMeshVersion(page, prepared.meshVersion);

    const reachAlongAxis = () =>
      page.evaluate((key) => {
        const state = window[key];
        const positions = state.sensor.getMesh().positions;
        let maximum = -Infinity;
        for (let i = 0; i < positions.length; i += 3) {
          const dx = positions[i] - state.pos.x;
          const dy = positions[i + 1] - state.pos.y;
          const dz = positions[i + 2] - state.pos.z;
          const projection =
            dx * state.east.x + dy * state.east.y + dz * state.east.z;
          maximum = Math.max(maximum, projection);
        }
        return maximum;
      }, STATE_KEY);

    const before = await samplePixels(page);
    const beforeReach = await reachAlongAxis();

    const shadowedVersion = await page.evaluate((key) => {
      const state = window[key];
      state.manager.addOccluder(state.wall);
      state.sensor.update(Infinity);
      state.volume.sync();
      return state.sensor.getMeshVersion();
    }, STATE_KEY);
    await waitForMeshVersion(page, shadowedVersion);
    const after = await samplePixels(page);
    const afterReach = await reachAlongAxis();
    const occluderCount = await page.evaluate((key) => {
      const uniforms = window[key].volume.primitive.appearance.uniforms;
      return uniforms.u_occluderCount;
    }, STATE_KEY);

    const restoredVersion = await page.evaluate((key) => {
      const state = window[key];
      state.manager.removeOccluder(state.wall);
      state.sensor.update(Infinity);
      state.volume.sync();
      return state.sensor.getMeshVersion();
    }, STATE_KEY);
    await waitForMeshVersion(page, restoredVersion);
    const restored = await samplePixels(page);
    const restoredReach = await reachAlongAxis();

    expect(errors).toEqual([]);
    expect(before).not.toBeNull();
    expect(before.green).toBeGreaterThan(1000);
    expect(beforeReach).toBeGreaterThan(1800.0);
    expect(occluderCount).toBe(1);
    expect(afterReach).toBeLessThan(1100.0);
    expect(after.green).toBeGreaterThan(0);
    expect(after.green).toBeLessThan(before.green * 0.75);
    expect(restoredReach).toBeGreaterThan(1800.0);
    expect(restored.green).toBeGreaterThan(before.green * 0.9);
    expect(shadowedVersion).not.toBe(prepared.meshVersion);
    expect(restoredVersion).not.toBe(shadowedVersion);

    await cleanup(page);
  },
  { timeout: 180000 },
);

test(
  "une crête de l'horizon coupe le volume au-delà du point dominateur",
  async ({ page }) => {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));

    await openPrototype(page);
    await createState(page);
    await isolateScene(page);
    const prepared = await prepareRidgeScene(page);
    await waitForTerrainFlag(page, false);
    const before = await samplePixels(page);

    const applied = await page.evaluate(
      async ({ key, zMax, azimuths, fond, cret, distance }) => {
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
        const elevations = new Float64Array(azimuths).fill(fond);
        const distances = new Float64Array(azimuths).fill(zMax);
        // La caméra est au sud du senseur et regarde vers le nord : la crête
        // doit frapper la moitié sud (azimuts π..2π), sinon elle est cachée
        // derrière le volume et le comptage de pixels ne bouge presque pas.
        for (let i = azimuths / 2; i < azimuths; i++) {
          elevations[i] = cret;
          distances[i] = distance;
        }
        const map = {
          origin: Cesium.Cartesian3.clone(state.sensor.origin),
          basis,
          azimuthCount: azimuths,
          binWidth: (2.0 * Math.PI) / azimuths,
          elevations,
          distances,
          maximumRadius: zMax * 2.0,
          epsilon: 1e-4,
          visitedCells: azimuths / 2,
          skippedCells: azimuths / 2,
        };
        const sampler = createTerrainFirstHitSampler(map);
        sampler.map = map;
        state.sensor.setTerrainSampler(sampler);
        state.manager.setTerrainOcclusion(true);
        state.volume.sync();
        return {
          meshVersion: state.sensor.getMeshVersion(),
          enabled: state.volume.primitive.appearance.uniforms.u_terrainEnabled,
          sharedMap: state.sensor.getTerrainHorizonMap() === map,
          functionPresent:
            state.volume.primitive.appearance.fragmentShaderSource.includes(
              "firstTerrainHorizonHit",
            ),
        };
      },
      {
        key: STATE_KEY,
        zMax: Z_MAX,
        azimuths: AZIMUTHS,
        fond: HORIZON_FOND,
        cret: HORIZON_CRET,
        distance: DISTANCE_CRET,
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
    expect(before).not.toBeNull();
    expect(before.green).toBeGreaterThan(1000);
    expect(applied.enabled).toBe(true);
    expect(applied.sharedMap).toBe(true);
    expect(applied.functionPresent).toBe(true);
    expect(applied.meshVersion).toBe(prepared.meshVersion);
    expect(after).not.toBeNull();
    expect(after.green).toBeGreaterThan(0);
    expect(after.sum).toBeLessThan(before.sum * 0.85);
    expect(restored.sum).toBeGreaterThan(after.sum * 1.15);

    await cleanup(page);
  },
  { timeout: 180000 },
);
