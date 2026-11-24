/**
 * Rendu des volumes de senseurs détaillés : géométrie, pixels, liseré et picking.
 *
 * Chaque test isole un senseur construit avec l'API publique actuelle
 * (`DetailedSensor.conic()`, `DetailedSensorVolume`, `SensorManager`) : le globe,
 * les entités et les primitives du prototype sont masqués, le fond est noir.
 * Les mesures de pixels passent par une copie 2D du canvas WebGL, seul chemin
 * fiable sous SwiftShader en headless.
 *
 * Aucune assertion ne dépend d'un délai ou de la première frame : on attend
 * `volume.primitive.ready`, puis le rendu et la lecture du canvas sont
 * regroupés dans le même `evaluate` (le tampon WebGL n'est pas préservé).
 */
import { expect, test } from "@playwright/test";

const STATUS_TIMEOUT = 60000;
const STATE_TIMEOUT = 30000;
const STATE_KEY = "__sensorRenderingTestState";

async function openPrototype(page) {
  // `tiles3d=0` désactive uniquement les tuiles 3D au chargement pour isoler
  // la scène ; le pipeline de rendu détaillé reste identique.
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

async function waitForReadyVolume(page) {
  await page.waitForFunction(
    (key) => {
      const { viewer } = window.openSensorPrototype;
      viewer.scene.requestRender();
      const primitive = window[key]?.volume?.primitive;
      return Boolean(primitive && primitive.ready);
    },
    STATE_KEY,
    { timeout: STATE_TIMEOUT },
  );
}

async function renderOneFrame(page) {
  const previous = await page.evaluate(() => {
    const { viewer } = window.openSensorPrototype;
    const frame = viewer.scene.frameState.frameNumber;
    viewer.scene.requestRender();
    return frame;
  });
  await page.waitForFunction(
    (frame) =>
      window.openSensorPrototype.viewer.scene.frameState.frameNumber > frame,
    previous,
    { timeout: STATE_TIMEOUT },
  );
}

/**
 * Rendu et lecture doivent rester dans le même contexte d'exécution : sous
 * SwiftShader, le tampon WebGL n'est pas préservé après la frame. On retient le
 * meilleur comptage sur quelques rendus explicites, sans délai fixe ni
 * dépendance à la première frame.
 */
async function samplePixels(page) {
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
      let greenSum = 0;
      let red = 0;
      let opaque = 0;
      for (let i = 0; i < copy.width * copy.height; i++) {
        const r = pixels[i * 4];
        const g = pixels[i * 4 + 1];
        const b = pixels[i * 4 + 2];
        const a = pixels[i * 4 + 3];
        if (a <= 100) {
          continue;
        }
        opaque++;
        if (g > 150 && r < 100 && b < 100) {
          green++;
          greenSum += g;
        }
        if (r > 150 && g < 100 && b < 100) {
          red++;
        }
      }
      const sample = {
        width: copy.width,
        height: copy.height,
        green,
        greenSum,
        red,
        opaque,
      };
      if (!best || sample.greenSum > best.greenSum) {
        best = sample;
      }
    }
    return best;
  });
}

async function prepareScene(page, options) {
  return page.evaluate(
    async ({ key, settings }) => {
      const { Cesium, viewer } = window.openSensorPrototype;
      const { ConicDetailedSensor } = await import("/src/core/SensorTypes.js");
      const { DetailedSensorVolume } =
        await import("/src/DetailedSensorVolume.js");
      const { SensorManager } = await import("/src/core/SensorManager.js");
      const { Cartesian3, Color, Math: CesiumMath, Matrix3, Matrix4 } = Cesium;

      const pos = Cartesian3.fromDegrees(-75.0, 40.0, settings.altitude);
      const east = Cartesian3.normalize(
        Cartesian3.cross(Cesium.Cartesian3.UNIT_Z, pos, new Cartesian3()),
        new Cartesian3(),
      );
      const up = Cartesian3.normalize(pos, new Cartesian3());
      const north = Cartesian3.cross(up, east, new Cartesian3());

      // Repère local droit : X × Y = Z. Le senseur conique est axial autour
      // de +Z : soit vers le haut ici, soit vers le sol pour le liseré.
      const axisX = settings.down ? north : east;
      const axisY = settings.down ? east : north;
      const axisZ = settings.down
        ? Cartesian3.negate(up, new Cartesian3())
        : up;
      const rotation = new Matrix3(
        axisX.x,
        axisY.x,
        axisZ.x,
        axisX.y,
        axisY.y,
        axisZ.y,
        axisX.z,
        axisY.z,
        axisZ.z,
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
        id: settings.id,
        modelMatrix,
        zMax: settings.zMax,
        outerHalfAngle: settings.outerHalfAngle,
        lod: 2,
        showVolume: true,
        showIntersection: settings.showIntersection === true,
        intersectionColor: Color.fromCssColorString(
          settings.intersectionColorCss,
        ),
        intersectionWidth: settings.intersectionWidth,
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

      const cameraPosition = Cartesian3.add(
        pos,
        Cartesian3.add(
          Cartesian3.multiplyByScalar(
            east,
            settings.cameraEast,
            new Cartesian3(),
          ),
          Cartesian3.multiplyByScalar(up, settings.cameraUp, new Cartesian3()),
          new Cartesian3(),
        ),
        new Cartesian3(),
      );
      viewer.camera.setView({
        destination: cameraPosition,
        orientation: {
          heading: CesiumMath.toRadians(270.0),
          pitch: CesiumMath.toRadians(settings.cameraPitchDeg),
          roll: 0.0,
        },
      });

      window[key] = {
        sensor,
        manager,
        volume,
        pos,
        axisZ,
        zMax: settings.zMax,
        hiddenPrimitives,
        entitiesWereVisible,
        previousBackground,
        globeWasVisible,
      };

      return {
        pos: [pos.x, pos.y, pos.z],
        zMax: sensor.zMax,
        outerHalfAngle: sensor.outerHalfAngle,
        meshIndices: sensor.getMesh().indices.length,
        meshVersion: sensor.getMeshVersion(),
        modelMatrixTranslation: [
          modelMatrix[12],
          modelMatrix[13],
          modelMatrix[14],
        ],
        modelMatrixAxisZ: [modelMatrix[8], modelMatrix[9], modelMatrix[10]],
      };
    },
    {
      key: STATE_KEY,
      settings: {
        altitude: options.altitude ?? 400.0,
        zMax: options.zMax ?? 2000.0,
        outerHalfAngle: options.outerHalfAngle ?? 0.5,
        down: options.down === true,
        showIntersection: options.showIntersection === true,
        intersectionColorCss:
          options.intersectionColorCss ?? "rgba(255,255,255,0.85)",
        intersectionWidth: options.intersectionWidth ?? 5.0,
        cameraEast: options.cameraEast ?? 1500.0,
        cameraUp: options.cameraUp ?? 1000.0,
        cameraPitchDeg: options.cameraPitchDeg ?? -15.0,
        id: options.id ?? "test-volume-rendu",
      },
    },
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

test("rend un volume vert et vérifie sa géométrie et ses pixels", async ({
  page,
}) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await openPrototype(page);
  const geometry = await prepareScene(page, { id: "test-volume-vert" });
  await waitForReadyVolume(page);
  const pixels = await samplePixels(page);

  const uniforms = await page.evaluate((key) => {
    const primitive = window[key].volume.primitive;
    return {
      ellipsoid: primitive.appearance.uniforms.u_ellipsoidOcclusion,
      volumeAlpha: primitive.appearance.uniforms.u_volumeAlpha,
      source: primitive.appearance.vertexShaderSource,
    };
  }, STATE_KEY);

  expect(errors).toEqual([]);
  expect(geometry.meshIndices).toBeGreaterThan(0);
  expect(geometry.zMax).toBe(2000.0);
  expect(geometry.outerHalfAngle).toBe(0.5);
  const translation = geometry.modelMatrixTranslation;
  expect(
    translation[0] !== 0 || translation[1] !== 0 || translation[2] !== 0,
  ).toBe(true);
  expect(geometry.modelMatrixAxisZ[2]).toBeGreaterThan(0.5);
  expect(uniforms.ellipsoid).toBe(true);
  expect(uniforms.volumeAlpha).toBe(1.0);
  expect(uniforms.source.includes("czm_modelViewProjectionRelativeToEye")).toBe(
    true,
  );
  expect(pixels).not.toBeNull();
  expect(pixels.green).toBeGreaterThan(500);
  expect(pixels.opaque).toBeGreaterThan(pixels.green);

  await cleanup(page);
});

test("conserve le volume rendu quand l'occlusion ellipsoïde est active", async ({
  page,
}) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await openPrototype(page);
  const geometry = await prepareScene(page, { id: "test-volume-ellipsoide" });
  await waitForReadyVolume(page);
  const pixels = await samplePixels(page);

  expect(errors).toEqual([]);
  expect(geometry.meshIndices).toBeGreaterThan(0);
  expect(pixels).not.toBeNull();
  expect(pixels.green).toBeGreaterThan(500);

  await cleanup(page);
});

test("affiche le liseré d'intersection avec l'ellipsoïde", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await openPrototype(page);
  const geometry = await prepareScene(page, {
    id: "test-lisere",
    down: true,
    showIntersection: true,
    intersectionColorCss: "rgba(255,0,0,1)",
    intersectionWidth: 4.0,
    cameraEast: 2500.0,
    cameraUp: 300.0,
    cameraPitchDeg: -10.0,
  });
  await waitForReadyVolume(page);
  const pixels = await samplePixels(page);

  const outline = await page.evaluate((key) => {
    const uniforms = window[key].volume.primitive.appearance.uniforms;
    const source = window[key].volume.primitive.appearance.fragmentShaderSource;
    return {
      shown: uniforms.u_showIntersection,
      width: uniforms.u_intersectionWidth,
      color: [
        uniforms.u_intersectionColor.x,
        uniforms.u_intersectionColor.y,
        uniforms.u_intersectionColor.z,
      ],
      hasBoundary: source.includes("isOnBoundary("),
    };
  }, STATE_KEY);

  expect(errors).toEqual([]);
  expect(geometry.meshIndices).toBeGreaterThan(0);
  expect(outline.shown).toBe(true);
  expect(outline.width).toBe(4.0);
  expect(outline.color[0]).toBeGreaterThan(0.9);
  expect(outline.color[1]).toBeLessThan(0.1);
  expect(outline.hasBoundary).toBe(true);
  expect(pixels).not.toBeNull();
  expect(pixels.green).toBeGreaterThan(100);
  expect(pixels.red).toBeGreaterThan(20);

  await cleanup(page);
});

test("sélectionne la primitive du volume lors du picking", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await openPrototype(page);
  await prepareScene(page, { id: "test-pick" });
  await waitForReadyVolume(page);
  await renderOneFrame(page);

  const picked = await page.evaluate((key) => {
    const { Cesium, viewer } = window.openSensorPrototype;
    const { Cartesian2, Cartesian3, SceneTransforms } = Cesium;
    const state = window[key];
    const target = Cartesian3.add(
      state.pos,
      Cartesian3.multiplyByScalar(
        state.axisZ,
        state.zMax * 0.5,
        new Cartesian3(),
      ),
      new Cartesian3(),
    );
    const screen = SceneTransforms.worldToWindowCoordinates(
      viewer.scene,
      target,
    );
    const hit = screen
      ? viewer.scene.pick(new Cartesian2(screen.x, screen.y))
      : undefined;
    const background = viewer.scene.pick(new Cartesian2(2, 2));
    return {
      screenX: screen ? screen.x : null,
      screenY: screen ? screen.y : null,
      pickedSomething: Boolean(hit),
      isVolumePrimitive: Boolean(
        hit && hit.primitive === state.volume.primitive,
      ),
      picksBackground:
        !background || background.primitive !== state.volume.primitive,
    };
  }, STATE_KEY);

  expect(errors).toEqual([]);
  expect(picked.screenX).not.toBeNull();
  expect(picked.screenY).not.toBeNull();
  expect(picked.pickedSomething).toBe(true);
  expect(picked.isVolumePrimitive).toBe(true);
  expect(picked.picksBackground).toBe(true);

  await cleanup(page);
});
