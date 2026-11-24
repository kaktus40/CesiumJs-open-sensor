/**
 * Câblage des options 1 et 2 : raffinement du terrain et occlusion 3D Tiles
 * dans les volumes détaillés.
 *
 * Aucune assertion ne dépend d'un délai ou de la première frame : on attend
 * des états observables (promesses de cuisson, `contentReady`, nombre de
 * proxies) puis on force une frame complète avant chaque lecture.
 */
import { expect, test } from "@playwright/test";

const STATUS_TIMEOUT = 60000;
const STATE_TIMEOUT = 90000;

/** Force une frame observable après une synchronisation explicite du visualizer. */
async function framedSnapshot(page) {
  const frame = await page.evaluate(() => {
    const prototype = window.openSensorPrototype;
    prototype.detailedVisualizer.update(prototype.viewer.clock.currentTime);
    prototype.viewer.scene.requestRender();
    return prototype.viewer.scene.frameState.frameNumber;
  });
  await page.waitForFunction(
    (before) =>
      window.openSensorPrototype.viewer.scene.frameState.frameNumber > before,
    frame,
    { timeout: STATE_TIMEOUT },
  );
  return page.evaluate(async () => {
    const prototype = window.openSensorPrototype;
    prototype.detailedVisualizer.update(prototype.viewer.clock.currentTime);
    const query = await prototype.runQuery();
    const views = prototype.detailedSensors
      .map((sensor) =>
        sensor.viewOf(prototype.targetBoxEntity, {
          time: prototype.viewer.clock.currentTime,
          inverseRadii: prototype.Cesium.Ellipsoid.WGS84.oneOverRadii,
          includeOccludedVolume: true,
        }),
      )
      .filter(Boolean);
    const tiles3DView = views.find(
      (view) => view.occludedBy && view.occludedBy.kind === "tiles3D",
    );

    return {
      tilesetShown: prototype.tileset3d ? prototype.tileset3d.show : null,
      tiles3dVisible: prototype.tiles3dVisible,
      tiles3DOcclusion: prototype.tiles3DOcclusion,
      proxyCount: prototype.tiles3DProxyCount,
      visibleTiles: prototype.tiles3DVisibleTileCount,
      terrainLevel: prototype.terrainFieldLevel,
      sensorCount: prototype.detailedSensors.length,
      volumeCount: prototype.detailedVolumes.length,
      options: prototype.detailedManager.getOcclusionOptions(),
      counts: query.counts,
      detailedViewCount: views.length,
      tiles3DKind: tiles3DView ? tiles3DView.occludedBy.kind : null,
    };
  });
}

test("le raffinement terrain alimente les samplers des volumes détaillés", async ({
  page,
}) => {
  test.setTimeout(180000);
  await page.goto("/prototype/pylones.html?tiles3d=0&pylons=10");
  await expect(page.locator("#status")).toContainText("10 pylônes", {
    timeout: STATUS_TIMEOUT,
  });

  const state = await page.evaluate(async () => {
    const prototype = window.openSensorPrototype;
    const guarded = (promise) =>
      Promise.race([
        promise,
        new Promise((_resolve, reject) =>
          window.setTimeout(
            () => reject(new Error("cuisson terrain trop lente")),
            120000,
          ),
        ),
      ]);
    const initial = await guarded(prototype.terrainFieldReady);
    const refined = await guarded(prototype.terrainRefinementReady);
    const horizonMaps = () =>
      prototype.detailedSensors
        .map((sensor) => sensor.getTerrainHorizonMap())
        .filter(Boolean);

    const maps = horizonMaps();
    const field = prototype.terrainField;
    prototype.setTerrainOcclusion(false);
    const mapsOff = horizonMaps().length;
    const flagOff = prototype.detailedManager.getOcclusionOptions().terrain;
    prototype.setTerrainOcclusion(true);
    const mapsOn = horizonMaps().length;

    return {
      initialCount: initial ? initial.sampledCount : 0,
      refinedCount: refined ? refined.sampledCount : 0,
      fieldIsRefined: field === refined,
      level: prototype.terrainFieldLevel,
      sensorCount: prototype.detailedSensors.length,
      maps: maps.length,
      visited: maps.length ? maps[0].visitedCells : 0,
      mapsOff,
      flagOff,
      mapsOn,
      flagOn: prototype.detailedManager.getOcclusionOptions().terrain,
    };
  });

  expect(state.initialCount).toBeGreaterThan(1000);
  expect(state.refinedCount).toBeGreaterThanOrEqual(state.initialCount);
  expect(state.fieldIsRefined).toBe(true);
  // Le premier champ est cuit au niveau 8 ; la file de tuiles vidée déclenche
  // la recuisson au niveau maximal du provider quantized-mesh.
  expect(state.level).toBeGreaterThan(8);
  expect(state.sensorCount).toBe(10);
  expect(state.maps).toBe(10);
  expect(state.visited).toBeGreaterThan(0);
  expect(state.mapsOff).toBe(0);
  expect(state.flagOff).toBe(false);
  expect(state.mapsOn).toBe(10);
  expect(state.flagOn).toBe(true);
});

test("les tuiles 3D classent l'occlusion et disparaissent quand elles quittent la vue", async ({
  page,
}) => {
  test.setTimeout(240000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto("/prototype/pylones.html?pylons=40");
  await expect(page.locator("#status")).toContainText("40 pylônes", {
    timeout: STATUS_TIMEOUT,
  });
  await page.waitForFunction(
    () => {
      const prototype = window.openSensorPrototype;
      if (!prototype || !prototype.tileset3d) {
        return false;
      }
      prototype.detailedVisualizer.update(prototype.viewer.clock.currentTime);
      prototype.viewer.scene.requestRender();
      return (
        prototype.tileset3d.root.contentReady &&
        prototype.tileset3d.tilesLoaded &&
        prototype.tiles3DProxyCount > 0
      );
    },
    null,
    { timeout: STATE_TIMEOUT },
  );

  const on = await framedSnapshot(page);
  expect(on.sensorCount).toBe(40);
  expect(on.volumeCount).toBe(40);
  expect(on.options.tiles3D).toBe(true);
  expect(on.tiles3DOcclusion).toBe(true);
  expect(on.proxyCount).toBeGreaterThan(0);
  expect(on.visibleTiles).toBeGreaterThan(0);
  expect(on.counts.total).toBeGreaterThan(0);
  expect(on.counts.tiles3DOccluded).toBeGreaterThan(0);
  expect(on.tiles3DKind).toBe("tiles3D");

  await page.click("#btn-tiles3d");
  await page.waitForFunction(
    () => {
      const prototype = window.openSensorPrototype;
      prototype.detailedVisualizer.update(prototype.viewer.clock.currentTime);
      prototype.viewer.scene.requestRender();
      // L'opt-out ne touche que les tuiles : les volumes détaillés restent actifs.
      return (
        !prototype.tiles3DOcclusion &&
        prototype.tiles3DProxyCount === 0 &&
        prototype.tiles3DVisibleTileCount === 0 &&
        prototype.detailedSensors.length === 40 &&
        prototype.detailedVolumes.length === 40
      );
    },
    null,
    { timeout: STATE_TIMEOUT },
  );
  const hidden = await framedSnapshot(page);
  expect(hidden.tilesetShown).toBe(false);
  expect(hidden.tiles3DOcclusion).toBe(false);
  expect(hidden.options.tiles3D).toBe(false);
  expect(hidden.sensorCount).toBe(40);
  expect(hidden.volumeCount).toBe(40);
  expect(hidden.proxyCount).toBe(0);
  expect(hidden.counts.total).toBeGreaterThan(0);
  expect(hidden.counts.tiles3DOccluded).toBe(0);
  expect(hidden.tiles3DKind).toBeNull();

  await page.click("#btn-tiles3d");
  await page.waitForFunction(
    () => {
      const prototype = window.openSensorPrototype;
      prototype.detailedVisualizer.update(prototype.viewer.clock.currentTime);
      prototype.viewer.scene.requestRender();
      return (
        prototype.tiles3DOcclusion &&
        prototype.tileset3d.root.contentReady &&
        prototype.tiles3DProxyCount > 0
      );
    },
    null,
    { timeout: STATE_TIMEOUT },
  );
  const restored = await framedSnapshot(page);
  expect(restored.tiles3DOcclusion).toBe(true);
  expect(restored.options.tiles3D).toBe(true);
  expect(restored.sensorCount).toBe(40);
  expect(restored.volumeCount).toBe(40);
  expect(restored.counts.tiles3DOccluded).toBeGreaterThan(0);
  expect(restored.tiles3DKind).toBe("tiles3D");

  // Le tileset reste dans la scène : ce sont bien les proxies liés aux tuiles
  // visibles qui doivent disparaître quand la caméra quitte le fixture.
  await page.click("#btn-view-disc");
  await page.waitForFunction(
    () => {
      const prototype = window.openSensorPrototype;
      prototype.detailedVisualizer.update(prototype.viewer.clock.currentTime);
      prototype.viewer.scene.requestRender();
      return (
        prototype.tiles3DProxyCount === 0 &&
        prototype.tiles3DVisibleTileCount === 0 &&
        prototype.detailedSensors.length === 40 &&
        prototype.detailedVolumes.length === 40
      );
    },
    null,
    { timeout: STATE_TIMEOUT },
  );
  const away = await framedSnapshot(page);
  expect(away.tilesetShown).toBe(true);
  expect(away.tiles3DOcclusion).toBe(true);
  expect(away.sensorCount).toBe(40);
  expect(away.volumeCount).toBe(40);
  expect(away.proxyCount).toBe(0);
  expect(away.counts.tiles3DOccluded).toBe(0);
  expect(away.tiles3DKind).toBeNull();
  expect(errors).toEqual([]);
});

test("sans tuiles 3D, les volumes détaillés restent actifs sans occlusion 3D Tiles", async ({
  page,
}) => {
  test.setTimeout(180000);
  await page.goto("/prototype/pylones.html?tiles3d=0&pylons=10");
  await expect(page.locator("#status")).toContainText("10 pylônes", {
    timeout: STATUS_TIMEOUT,
  });
  await page.waitForFunction(
    () => {
      const prototype = window.openSensorPrototype;
      prototype.detailedVisualizer.update(prototype.viewer.clock.currentTime);
      prototype.viewer.scene.requestRender();
      return (
        prototype.detailedVolumes.length === 10 &&
        Boolean(
          prototype.detailedVolumes[0] &&
          prototype.detailedVolumes[0].primitive,
        )
      );
    },
    null,
    { timeout: STATE_TIMEOUT },
  );

  const state = await page.evaluate(() => {
    const prototype = window.openSensorPrototype;
    prototype.detailedVisualizer.update(prototype.viewer.clock.currentTime);
    const volume = prototype.detailedVolumes[0];
    return {
      tileset: prototype.tileset3d,
      tiles3DOcclusion: prototype.tiles3DOcclusion,
      proxyCount: prototype.tiles3DProxyCount,
      options: prototype.detailedManager.getOcclusionOptions(),
      sensorCount: prototype.detailedSensors.length,
      volumeCount: prototype.detailedVolumes.length,
      beamsVisible: prototype.beamsVisible,
      primitiveShown: Boolean(
        volume && volume.primitive && volume.primitive.show,
      ),
      inScene: Boolean(
        volume &&
        volume.primitive &&
        prototype.viewer.scene.primitives.contains(volume.primitive),
      ),
    };
  });

  expect(state.tileset).toBeNull();
  expect(state.tiles3DOcclusion).toBe(false);
  expect(state.proxyCount).toBe(0);
  expect(state.options.tiles3D).toBe(false);
  expect(state.sensorCount).toBe(10);
  expect(state.volumeCount).toBe(10);
  expect(state.beamsVisible).toBe(true);
  expect(state.primitiveShown).toBe(true);
  expect(state.inScene).toBe(true);

  const query = await page.evaluate(() =>
    window.openSensorPrototype.runQuery(),
  );
  expect(query.counts.total).toBeGreaterThan(0);
  expect(query.counts.tiles3DOccluded).toBe(0);
  expect(query.tiles3DOcclusion).toBe(false);
});
