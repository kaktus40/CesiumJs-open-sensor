/**
 * Fixture 3D Tiles fictif : dix tours de 1 km × 1 km, hautes de 4 km,
 * alignées parallèlement au mur et à 5 km au-delà de celui-ci.
 *
 * Le dossier `terrain/3dtiles` est servi par `server.js` comme le reste du
 * terrain. Le prototype charge le tileset par défaut et cadre la caméra sur la
 * tuile : les bâtiments doivent être visibles dès l'ouverture.
 */
import { expect, test } from "@playwright/test";

const STATUS_TIMEOUT = 60000;

test.beforeEach(async ({ request }) => {
  const tileset = await request.get("/terrain/3dtiles/tileset.json");
  test.skip(
    !tileset.ok(),
    "fixture 3D Tiles absent (scripts/build-tiles3d-fictif.py)",
  );
});

test("le prototype affiche le fixture 3D Tiles fictif", async ({
  page,
  request,
}) => {
  test.setTimeout(STATUS_TIMEOUT + 30000);
  const manifestResponse = await request.get("/terrain/3dtiles/manifest.json");
  expect(manifestResponse.ok()).toBeTruthy();
  const manifest = await manifestResponse.json();

  const b3dmResponse = await request.get("/terrain/3dtiles/buildings.b3dm");
  expect(b3dmResponse.ok()).toBeTruthy();
  expect((await b3dmResponse.body()).subarray(0, 4).toString("ascii")).toBe(
    "b3dm",
  );

  const layerResponse = await request.get("/terrain/layer.json");
  const layer = await layerResponse.json();

  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto("/prototype/pylones.html?pylons=1");
  await expect(page.locator("#status")).toContainText("senseurs", {
    timeout: STATUS_TIMEOUT,
  });
  await page.evaluate(() => {
    window.openSensorPrototype.viewer.clock.shouldAnimate = false;
  });

  // La vue initiale cadre la tuile : en vue d'ensemble, l'erreur écran est
  // inférieure au seuil et Cesium ne demande pas le contenu. On attend le
  // chargement effectif du b3dm, sans assertion sur la première frame.
  await page.waitForFunction(
    () => {
      const prototype = window.openSensorPrototype;
      if (!prototype || !prototype.tileset3d) {
        return false;
      }
      prototype.viewer.scene.requestRender();
      return (
        prototype.tileset3d.root.contentReady && prototype.tileset3d.tilesLoaded
      );
    },
    null,
    { timeout: STATUS_TIMEOUT },
  );

  // Force une frame complète avant chaque capture : ni délai fixe, ni dépendance
  // à la première frame.
  async function captureAfterRender() {
    await page.evaluate(
      () =>
        new Promise((resolve) => {
          const viewer = window.openSensorPrototype.viewer;
          const frame = viewer.scene.frameState.frameNumber;
          viewer.scene.requestRender();
          const nextFrame = () => {
            if (viewer.scene.frameState.frameNumber > frame) {
              resolve();
            } else {
              window.requestAnimationFrame(nextFrame);
            }
          };
          window.requestAnimationFrame(nextFrame);
        }),
    );
    return page.screenshot();
  }

  const shown = await captureAfterRender();
  await page.evaluate(() => {
    window.openSensorPrototype.tileset3d.show = false;
    window.openSensorPrototype.viewer.scene.requestRender();
  });
  const hidden = await captureAfterRender();
  await page.evaluate(() => {
    window.openSensorPrototype.tileset3d.show = true;
    window.openSensorPrototype.viewer.scene.requestRender();
  });
  const shownAgain = await captureAfterRender();

  const state = await page.evaluate(async () => {
    const prototype = window.openSensorPrototype;
    const tileset = await prototype.tiles3dReady;
    if (tileset === null) {
      return null;
    }
    const cartographic = prototype.Cesium.Cartographic.fromCartesian(
      tileset.boundingSphere.center,
    );
    return {
      show: tileset.show,
      inScene: prototype.viewer.scene.primitives.contains(tileset),
      longitude: prototype.Cesium.Math.toDegrees(cartographic.longitude),
      latitude: prototype.Cesium.Math.toDegrees(cartographic.latitude),
      contentReady: tileset.root.contentReady,
      cameraDistance: tileset.root._distanceToCamera,
      triangles: tileset.statistics.numberOfTrianglesSelected,
    };
  });

  expect(errors).toEqual([]);
  expect(state).not.toBeNull();
  expect(state.show).toBe(true);
  expect(state.inScene).toBe(true);
  expect(state.contentReady).toBe(true);
  expect(state.triangles).toBe(manifest.geometry.triangles);
  // Le cadrage automatique place la caméra à portée de la tuile.
  expect(state.cameraDistance).toBeLessThan(10000);

  // `contentReady` seul ne prouve pas le rendu : comparer les pixels avec le
  // tileset affiché puis masqué garantit que la géométrie est dans le
  // framebuffer. On comparera les deux états affichés à l'état masqué, sans
  // exiger qu'ils soient octet pour octet identiques (le relief peut continuer
  // à se raffiner entre deux captures).
  expect(hidden.equals(shown)).toBe(false);
  expect(hidden.equals(shownAgain)).toBe(false);

  const [west, south, east, north] = layer.bounds;
  expect(manifest.center.longitude).toBeGreaterThan(west);
  expect(manifest.center.longitude).toBeLessThan(east);
  expect(manifest.center.latitude).toBeGreaterThan(south);
  expect(manifest.center.latitude).toBeLessThan(north);
  expect(state.longitude).toBeGreaterThan(west);
  expect(state.longitude).toBeLessThan(east);
  expect(state.latitude).toBeGreaterThan(south);
  expect(state.latitude).toBeLessThan(north);

  // Le fixture fictif remplace l'ancien jeu BDTOPO : on vérifie le manifeste
  // plutôt que de se contenter d'un nombre de bâtiments quelconque.
  expect(manifest.kind).toBe("fictif");
  expect(manifest.generator).toBe("scripts/build-tiles3d-fictif.py");
  expect(manifest.wall.distanceFromTarget).toBe(1200);
  expect(manifest.wall.bearingDeg).toBe(0);
  expect(manifest.wall.height).toBe(2000);
  expect(manifest.wall.clearance).toBeGreaterThanOrEqual(5000);
  expect(manifest.selection.count).toBe(10);
  expect(manifest.geometry.width).toBe(1000);
  expect(manifest.geometry.depth).toBe(1000);
  expect(manifest.geometry.height).toBe(4000);
  expect(manifest.geometry.heightRatioToWall).toBe(2);
  expect(manifest.geometry.baseHeight).toBe(0);
  expect(manifest.geometry.triangles).toBe(120);

  // Les dix tours forment une rangée parallèle au mur, à 5 km au-delà.
  const centers = manifest.geometry.centers;
  expect(centers).toHaveLength(10);
  const rowNorth = manifest.wall.distanceFromTarget + manifest.wall.clearance;
  for (const [eastOffset, northOffset] of centers) {
    expect(northOffset).toBeCloseTo(rowNorth, 5);
    expect(Math.abs(eastOffset)).toBeLessThanOrEqual(6000);
  }
  expect(centers[1][0] - centers[0][0]).toBeCloseTo(
    manifest.geometry.spacing,
    5,
  );
});

test("le prototype active et désactive les bâtiments 3D à la demande", async ({
  page,
}) => {
  test.setTimeout(180000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));

  // `?tiles3d=0` démarre sans tuile : le bouton doit permettre de la charger.
  await page.goto("/prototype/pylones.html?tiles3d=0&pylons=1");
  await expect(page.locator("#status")).toContainText("senseurs", {
    timeout: STATUS_TIMEOUT,
  });
  await expect(page.locator("#btn-tiles3d")).toContainText("OFF");
  expect(
    await page.evaluate(() => window.openSensorPrototype.tileset3d),
  ).toBeNull();

  await page.click("#btn-tiles3d");
  await expect(page.locator("#btn-tiles3d")).toContainText("ON");
  await page.waitForFunction(
    () => {
      const prototype = window.openSensorPrototype;
      if (!prototype || !prototype.tileset3d) {
        return false;
      }
      prototype.viewer.scene.requestRender();
      return (
        prototype.tileset3d.root.contentReady && prototype.tileset3d.tilesLoaded
      );
    },
    null,
    { timeout: STATUS_TIMEOUT },
  );

  const shown = await page.evaluate(() => {
    const prototype = window.openSensorPrototype;
    return {
      visible: prototype.tiles3dVisible,
      show: prototype.tileset3d.show,
      inScene: prototype.viewer.scene.primitives.contains(prototype.tileset3d),
    };
  });
  expect(shown).toEqual({ visible: true, show: true, inScene: true });

  await page.click("#btn-tiles3d");
  await expect(page.locator("#btn-tiles3d")).toContainText("OFF");
  const hidden = await page.evaluate(() => {
    const prototype = window.openSensorPrototype;
    return {
      visible: prototype.tiles3dVisible,
      show: prototype.tileset3d.show,
      inScene: prototype.viewer.scene.primitives.contains(prototype.tileset3d),
    };
  });
  expect(hidden).toEqual({ visible: false, show: false, inScene: true });

  await page.click("#btn-tiles3d");
  await expect(page.locator("#btn-tiles3d")).toContainText("ON");
  const restored = await page.evaluate(
    () => window.openSensorPrototype.tileset3d.show,
  );
  expect(restored).toBe(true);
  expect(errors).toEqual([]);
});
