import { mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";

const STATUS_TIMEOUT = 60000;
const SCENE_TIMEOUT = 90000;
const CAPTURE_DIR = ".tmp/visual";

async function waitForScene(page) {
  await page.goto("/prototype/pylones.html?tiles3d=0");
  await expect(page.locator("#status")).toContainText("100 pylônes", {
    timeout: STATUS_TIMEOUT,
  });
  await page.waitForFunction(
    async () => {
      const prototype = window.openSensorPrototype;
      if (!prototype || !prototype.terrainFieldReady) {
        return false;
      }
      await prototype.terrainFieldReady;
      await prototype.terrainRefinementReady;
      const sensors = prototype.detailedSensors;
      return (
        sensors.length > 0 && sensors.every((s) => s.getTerrainHorizonMap())
      );
    },
    undefined,
    { timeout: SCENE_TIMEOUT },
  );
}

/** Attend que la caméra ait cessé de bouger, sans délai fixe. */
async function waitForCamera(page) {
  await page.evaluate(() => {
    window.__visualCamera = undefined;
  });
  await page.waitForFunction(
    () => {
      const camera = window.openSensorPrototype.viewer.camera;
      const current = [
        camera.positionWC.x,
        camera.positionWC.y,
        camera.positionWC.z,
      ];
      const previous = window.__visualCamera;
      window.__visualCamera = current;
      return (
        previous !== undefined &&
        current.every(
          (value, index) => Math.abs(value - previous[index]) < 1e-6,
        )
      );
    },
    undefined,
    { timeout: SCENE_TIMEOUT },
  );
}

/** Synchronise le visualizer et capture une frame observable. */
async function capture(page, name) {
  await page.evaluate(() => {
    const prototype = window.openSensorPrototype;
    const time = prototype.viewer.clock.currentTime;
    prototype.detailedManager.update(Number.POSITIVE_INFINITY, time);
    prototype.detailedVisualizer.update(time);
    prototype.viewer.scene.requestRender();
  });
  const frame = await page.evaluate(
    () => window.openSensorPrototype.viewer.scene.frameState.frameNumber,
  );
  await page.waitForFunction(
    (before) =>
      window.openSensorPrototype.viewer.scene.frameState.frameNumber > before,
    frame,
    { timeout: SCENE_TIMEOUT },
  );
  await page.screenshot({
    path: `${CAPTURE_DIR}/${test.info().project.name}-${name}.png`,
  });
}

test("captures de validation visuelle du prototype", async ({ page }) => {
  test.setTimeout(15 * 60 * 1000);
  mkdirSync(CAPTURE_DIR, { recursive: true });
  await waitForScene(page);

  await capture(page, "01-vue-disque");

  await page.click("#btn-view-target");
  await waitForCamera(page);
  await capture(page, "02-vue-cible");

  await page.click("#btn-view-occlusion");
  await waitForCamera(page);
  await capture(page, "03-vue-occlusion");

  await page.click("#btn-building");
  await capture(page, "04-mur-off");
  await page.click("#btn-building");
  await capture(page, "05-mur-on");

  await page.click("#btn-beams");
  await capture(page, "06-faisceaux-off");
  await page.click("#btn-beams");
  await capture(page, "07-faisceaux-on");

  await page.click("#btn-relief");
  await capture(page, "08-relief-off");
  await page.click("#btn-relief");
  await capture(page, "09-relief-on");

  await page.click("#btn-view-disc");
  await waitForCamera(page);
  await page.click("#btn-draw");
  const canvas = await page.locator("#cesiumContainer canvas").boundingBox();
  await page.mouse.click(
    canvas.x + canvas.width * 0.42,
    canvas.y + canvas.height * 0.45,
  );
  await page.mouse.click(
    canvas.x + canvas.width * 0.58,
    canvas.y + canvas.height * 0.55,
  );
  await expect(page.locator("#query-results")).toContainText(
    "Rectangle appliqué",
    { timeout: STATUS_TIMEOUT },
  );
  await capture(page, "10-rectangle");
});
