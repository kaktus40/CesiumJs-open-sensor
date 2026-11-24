/**
 * Occlusion GPU par un occluder analytique enregistré dans le manager.
 *
 * Scène isolée : volume conique horizontal de 2 km, mur invisible de 100 m
 * d'épaisseur à mi-portée, caméra perpendiculaire à l'axe. Le maillage CPU est
 * calculé une seule fois, avant l'ajout du mur : la disparition des pixels ne
 * peut donc venir que du test analytique du fragment shader. Le retrait du mur
 * doit restaurer le comptage initial.
 *
 * Synchronisation explicite : `volume.sync()`, puis rendu et lecture groupés
 * dans le même `evaluate`. Aucun délai fixe.
 */
import { expect, test } from "@playwright/test";

const STATUS_TIMEOUT = 60000;
const STATE_TIMEOUT = 30000;
const STATE_KEY = "__shaderOcclusionTestState";

async function openPrototype(page) {
  // Simple opt-out initial des tuiles 3D pour isoler la scène, sans changer
  // le pipeline de rendu.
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

async function waitForUniform(page, name, expected) {
  await page.waitForFunction(
    ({ key, uniform, value }) => {
      const { viewer } = window.openSensorPrototype;
      viewer.scene.requestRender();
      const uniforms = window[key]?.volume?.primitive?.appearance?.uniforms;
      return Boolean(uniforms && uniforms[uniform] === value);
    },
    { key: STATE_KEY, uniform: name, value: expected },
    { timeout: STATE_TIMEOUT },
  );
}

async function countGreenPixels(page) {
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
      return 0;
    }
    let best = 0;
    for (let attempt = 0; attempt < 6; attempt++) {
      viewer.scene.requestRender();
      viewer.scene.render();
      context.clearRect(0, 0, copy.width, copy.height);
      context.drawImage(canvas, 0, 0);
      const pixels = context.getImageData(0, 0, copy.width, copy.height).data;
      let green = 0;
      for (let i = 0; i < copy.width * copy.height; i++) {
        const r = pixels[i * 4];
        const g = pixels[i * 4 + 1];
        const b = pixels[i * 4 + 2];
        const a = pixels[i * 4 + 3];
        if (a > 100 && g > 150 && r < 100 && b < 100) {
          green++;
        }
      }
      if (green > best) {
        best = green;
      }
    }
    return best;
  });
}

async function prepareScene(page) {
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

    // Colonnes du repère local : X = nord, Y = haut, Z = est (axe du volume).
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

    const sensor = new ConicDetailedSensor({
      id: "test-occluder-gpu",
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

    // Mur entièrement invisible : il n'est pas ajouté aux entités de la scène,
    // mais reste convertible en descripteur pour le manager.
    const center = Cartesian3.add(
      pos,
      Cartesian3.multiplyByScalar(east, 1000.0, new Cartesian3()),
      new Cartesian3(),
    );
    const wall = new Cesium.Entity({
      id: "test-mur-gpu",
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

    window[key] = {
      sensor,
      manager,
      volume,
      wall,
      hiddenPrimitives,
      entitiesWereVisible,
      previousBackground,
      globeWasVisible,
    };

    return {
      meshIndices: sensor.getMesh().indices.length,
      meshVersion: sensor.getMeshVersion(),
    };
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
  "un occluder GPU découpe le volume et son retrait restaure les pixels",
  async ({ page }) => {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (
        message.type() === "error" &&
        /Cesium|shader|WebGL|Error/.test(message.text())
      ) {
        errors.push(message.text());
      }
    });

    await openPrototype(page);
    const prepared = await prepareScene(page);
    await waitForUniform(page, "u_occluderCount", 0);

    const withoutOccluder = await countGreenPixels(page);

    const withOccluderState = await page.evaluate((key) => {
      const state = window[key];
      const versionBefore = state.sensor.getMeshVersion();
      state.manager.addOccluder(state.wall);
      // Le maillage reste volontairement inchangé : seul l'uniforme change.
      state.volume.sync();
      return {
        meshVersionBefore: versionBefore,
        meshVersionAfter: state.sensor.getMeshVersion(),
        occluderCount:
          state.volume.primitive.appearance.uniforms.u_occluderCount,
        hasAnalyticTest:
          state.volume.primitive.appearance.fragmentShaderSource.includes(
            "firstOccluderHit",
          ),
      };
    }, STATE_KEY);
    await waitForUniform(page, "u_occluderCount", 1);
    const withOccluder = await countGreenPixels(page);

    await page.evaluate((key) => {
      const state = window[key];
      state.manager.removeOccluder(state.wall);
      state.volume.sync();
    }, STATE_KEY);
    await waitForUniform(page, "u_occluderCount", 0);
    const afterRemoval = await countGreenPixels(page);

    expect(errors).toEqual([]);
    expect(prepared.meshIndices).toBeGreaterThan(0);
    expect(withOccluderState.meshVersionAfter).toBe(
      withOccluderState.meshVersionBefore,
    );
    expect(withOccluderState.occluderCount).toBe(1);
    expect(withOccluderState.hasAnalyticTest).toBe(true);
    expect(withoutOccluder).toBeGreaterThan(1000);
    expect(withOccluder).toBeGreaterThan(0);
    expect(withOccluder).toBeLessThan(withoutOccluder * 0.75);
    expect(afterRemoval).toBeGreaterThan(withoutOccluder * 0.9);

    await cleanup(page);
  },
  { timeout: 180000 },
);
