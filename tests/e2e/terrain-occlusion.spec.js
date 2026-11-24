/**
 * Occlusion par le terrain réel du tileset quantized-mesh des Alpes.
 *
 * Le prototype n'expose qu'un seul pipeline : le champ de hauteurs du disque
 * est compressé en max-pyramid, puis réduit en carte d'horizon par senseur.
 * Cette carte est lue à la fois par le sampler CPU de `DetailedSensor.viewOf`
 * et par la texture `u_maskTexture` du fragment shader du
 * `DetailedSensorVolume`. Aucune assertion ne dépend d'une frame précise : on
 * attend les promesses de cuisson du relief, puis des états observables.
 */
import { expect, test } from "@playwright/test";

const STATUS_TIMEOUT = 120000;
const STATE_TIMEOUT = 120000;

test.beforeEach(async ({ request }) => {
  const layer = await request.get("/terrain/layer.json");
  test.skip(
    !layer.ok(),
    "tileset terrain absent (scripts/build-terrain-tileset.py)",
  );
});

async function waitForPrototype(page) {
  await expect(page.locator("#status")).toContainText("senseurs", {
    timeout: STATUS_TIMEOUT,
  });
  await page.waitForFunction(
    () => {
      const prototype = window.openSensorPrototype;
      if (!prototype) {
        return false;
      }
      prototype.viewer.scene.requestRender();
      prototype.detailedVisualizer.update(prototype.viewer.clock.currentTime);
      return (
        prototype.viewer.scene.globe.tilesLoaded &&
        prototype.detailedSensors.length > 0 &&
        prototype.detailedSensors.every(
          (sensor) => sensor.getMeshVersion() >= 0,
        )
      );
    },
    null,
    { timeout: STATE_TIMEOUT },
  );
}

async function waitForTerrainSampling(page) {
  await page.evaluate(async () => {
    const prototype = window.openSensorPrototype;
    prototype.viewer.scene.requestRender();
    prototype.detailedVisualizer.update(prototype.viewer.clock.currentTime);
    await prototype.terrainFieldReady;
    await prototype.terrainRefinementReady;
    prototype.detailedVisualizer.update(prototype.viewer.clock.currentTime);
  });

  await page.waitForFunction(
    () => {
      const prototype = window.openSensorPrototype;
      if (!prototype || !prototype.terrainField) {
        return false;
      }
      prototype.viewer.scene.requestRender();
      prototype.detailedVisualizer.update(prototype.viewer.clock.currentTime);
      return prototype.detailedSensors.every(
        (sensor) =>
          sensor.getMeshVersion() >= 0 &&
          Boolean(sensor.getTerrainHorizonMap()),
      );
    },
    null,
    { timeout: STATE_TIMEOUT },
  );

  await page.evaluate(() => {
    const prototype = window.openSensorPrototype;
    for (const volume of prototype.detailedVolumes) {
      volume.sync();
    }
  });
}

async function isolateTerrain(page) {
  await page.evaluate(() => {
    const prototype = window.openSensorPrototype;
    prototype.setBuildingVisible(false);
    prototype.setTiles3dVisible(false);
  });
  await page.waitForFunction(
    () => {
      const prototype = window.openSensorPrototype;
      prototype.viewer.scene.requestRender();
      prototype.detailedVisualizer.update(prototype.viewer.clock.currentTime);
      return (
        !prototype.buildingVisible &&
        prototype.detailedManager.getOcclusionOptions().tiles3D === false &&
        prototype.tiles3DProxyCount === 0 &&
        (prototype.tileset3d === null || prototype.tiles3DOcclusion === false)
      );
    },
    null,
    { timeout: STATE_TIMEOUT },
  );
}

function countTotal(counts) {
  return (
    counts.visible +
    counts.ellipsoidOccluded +
    counts.buildingOccluded +
    counts.tiles3DOccluded +
    counts.terrainOccluded
  );
}

test("le prototype sert le tileset quantized-mesh et échantillonne le relief", async ({
  page,
  request,
}) => {
  test.setTimeout(240000);
  const layer = await request.get("/terrain/layer.json");
  const layerJson = await layer.json();
  expect(layerJson.format).toBe("quantized-mesh-1.0");
  expect(layerJson.scheme).toBe("tms");
  expect(layerJson.maxzoom).toBe(13);
  expect(layerJson.available.length).toBe(14);

  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto("/prototype/pylones.html?pylons=12");
  await waitForPrototype(page);
  await waitForTerrainSampling(page);

  const state = await page.evaluate(async () => {
    const {
      Cesium,
      terrainProvider,
      terrainField,
      terrainFieldLevel,
      targetGroundHeight,
      pylonGroundHeights,
      viewer,
    } = window.openSensorPrototype;
    const provider = viewer.terrainProvider;
    const points = [
      Cesium.Cartographic.fromDegrees(5.7243, 45.1888),
      Cesium.Cartographic.fromDegrees(6.3353, 44.925),
    ];
    const sampled = await Cesium.sampleTerrainMostDetailed(provider, points);
    return {
      usesTileset: provider === terrainProvider,
      hasAvailability: Boolean(provider.availability),
      hasWaterMask: provider.hasWaterMask,
      heights: sampled.map((point) => point.height),
      targetGroundHeight,
      pylonMin: Math.min(...pylonGroundHeights),
      pylonMax: Math.max(...pylonGroundHeights),
      sampledCount: terrainField.sampledCount,
      fieldLevel: terrainFieldLevel,
    };
  });

  expect(errors).toEqual([]);
  expect(state.usesTileset).toBe(true);
  expect(state.hasAvailability).toBe(true);
  expect(state.hasWaterMask).toBe(false);
  // Références mesurées sur le MNT : Grenoble ~212 m, haute montagne des
  // Écrins > 3 000 m.
  expect(state.heights[0]).toBeGreaterThan(150);
  expect(state.heights[0]).toBeLessThan(350);
  expect(state.heights[1]).toBeGreaterThan(3000);
  expect(state.heights[1]).toBeLessThan(4100);
  expect(Number.isFinite(state.targetGroundHeight)).toBe(true);
  expect(state.targetGroundHeight).toBeGreaterThan(200);
  expect(state.targetGroundHeight).toBeLessThan(4000);
  expect(state.pylonMin).toBeGreaterThan(200);
  expect(state.pylonMax).toBeLessThan(4000);
  expect(state.sampledCount).toBeGreaterThan(1000);
  expect(state.fieldLevel).toBeGreaterThan(8);
});

test("pylônes, cible et mur sont posés sur le relief du tileset", async ({
  page,
}) => {
  test.setTimeout(180000);
  await page.goto("/prototype/pylones.html?pylons=12");
  await waitForPrototype(page);

  const state = await page.evaluate(() => {
    const {
      Cesium,
      viewer,
      pylons,
      pylonEntities,
      pylonGroundHeights,
      targetBoxEntity,
      targetGroundHeight,
      sensorMeta,
    } = window.openSensorPrototype;
    const time = viewer.clock.currentTime;

    const baseHeights = pylonEntities.map(
      (entity) =>
        Cesium.Cartographic.fromCartesian(
          entity.polyline.positions.getValue(time)[0],
        ).height,
    );
    const topHeights = pylonEntities.map(
      (entity) =>
        Cesium.Cartographic.fromCartesian(
          entity.polyline.positions.getValue(time)[1],
        ).height,
    );

    return {
      pylonCount: pylons.length,
      baseHeights,
      topHeights,
      pylonGroundHeights,
      targetHeight: Cesium.Cartographic.fromCartesian(
        targetBoxEntity.position.getValue(time),
      ).height,
      targetGroundHeight,
      detailedSensorCount: sensorMeta.filter((meta) =>
        Boolean(meta.detailedSensor),
      ).length,
    };
  });

  expect(state.pylonCount).toBe(12);
  expect(state.baseHeights.length).toBe(12);
  expect(state.detailedSensorCount).toBe(12);

  // Chaque pied de pylône est exactement à la hauteur échantillonnée du
  // relief, et le fût mesure 300 m.
  for (let i = 0; i < state.baseHeights.length; i++) {
    expect(
      Math.abs(state.baseHeights[i] - state.pylonGroundHeights[i]),
    ).toBeLessThan(0.5);
    expect(state.topHeights[i] - state.baseHeights[i]).toBeCloseTo(300.0, 3);
  }

  // La cible flotte à 5 m au-dessus du sol, pas au-dessus de l'ellipsoïde.
  expect(state.targetHeight).toBeCloseTo(state.targetGroundHeight + 5.0, 3);
});

test("une crête réelle occulte une ligne de vue dégagée sur ellipsoïde", async ({
  page,
}) => {
  test.setTimeout(240000);
  await page.goto("/prototype/pylones.html?pylons=60");
  await waitForPrototype(page);
  await waitForTerrainSampling(page);
  await isolateTerrain(page);

  const result = await page.evaluate(async () => {
    const prototype = window.openSensorPrototype;
    const { Cesium, detailedManager, targetBoxEntity, viewer } = prototype;
    const {
      Cartesian3,
      Ellipsoid,
      Matrix4,
      Math: CesiumMath,
      Transforms,
    } = Cesium;
    const time = viewer.clock.currentTime;
    const targetPosition = targetBoxEntity.position.getValue(time);
    const viewOptions = {
      time,
      inverseRadii: Ellipsoid.WGS84.oneOverRadii,
      targetId: targetBoxEntity.id,
      includeOccludedVolume: true,
    };

    // Une crête du tileset est retenue quand sa carte d'horizon (construite
    // depuis le champ réel) coupe une ligne de vue que l'ellipsoïde laisse
    // passer : sans relief, le même senseur retrouve une vue dégagée.
    const terrainViews = detailedManager
      .getSensors()
      .map((sensor) => ({
        sensor,
        view: sensor.viewOf(targetBoxEntity, viewOptions),
      }))
      .filter(
        (entry) =>
          entry.view &&
          entry.view.occludedBy &&
          entry.view.occludedBy.kind === "terrain",
      );

    let selected = null;
    for (const entry of terrainViews) {
      const map = entry.sensor.getTerrainHorizonMap();
      if (!map || !(map.visitedCells > 0)) {
        continue;
      }
      const targetDistance = Cartesian3.distance(
        entry.sensor.origin,
        targetPosition,
      );
      const hitDistance = entry.view.occludedBy.distance;
      if (!(hitDistance < targetDistance * 0.95)) {
        continue;
      }

      detailedManager.setTerrainOcclusion(false);
      const without = entry.sensor.viewOf(targetBoxEntity, viewOptions);
      detailedManager.setTerrainOcclusion(true);
      const restored = entry.sensor.viewOf(targetBoxEntity, viewOptions);
      if (
        without &&
        !without.occluded &&
        restored &&
        restored.occludedBy &&
        restored.occludedBy.kind === "terrain" &&
        Math.abs(restored.occludedBy.distance - hitDistance) < 1.0
      ) {
        selected = {
          sensorId: entry.sensor.id,
          hitDistance,
          targetDistance,
          mapBins: map.azimuthCount,
          mapVisited: map.visitedCells,
          hasHorizon: Array.from(map.elevations).some((value) =>
            Number.isFinite(value),
          ),
          withoutOccluded: without.occluded,
          restoredKind: restored.occludedBy.kind,
          restoredDistance: restored.occludedBy.distance,
        };
        break;
      }
    }
    detailedManager.setTerrainOcclusion(true);

    // Carte synthétique suivant le même contrat que celles du relief : elle
    // vérifie la réversibilité sans dépendre du tileset chargé.
    const { DetailedSensor } = await import("/src/core/DetailedSensor.js");
    const { SensorManager } = await import("/src/core/SensorManager.js");
    const { createTerrainFirstHitSampler } =
      await import("/src/core/TerrainOcclusion.js");

    const origin = Cartesian3.fromDegrees(5.8, 45.1, 1200.0);
    const modelMatrix = Transforms.eastNorthUpToFixedFrame(origin);
    const basis = [0, 1, 2].map((index) =>
      Cartesian3.normalize(
        Matrix4.getColumn(modelMatrix, index, new Cartesian3()),
        new Cartesian3(),
      ),
    );
    const horizontal = Cartesian3.multiplyByScalar(
      basis[1],
      8000.0,
      new Cartesian3(),
    );
    const vertical = Cartesian3.multiplyByScalar(
      basis[2],
      250.0,
      new Cartesian3(),
    );
    const offset = Cartesian3.add(horizontal, vertical, new Cartesian3());
    const syntheticTarget = Cartesian3.add(origin, offset, new Cartesian3());

    const sensor = new DetailedSensor({
      conic: {
        // Le motif exige une élévation strictement positive : 0° serait un
        // contour dégénéré pour `createSensorPattern`.
        elevationMin: 1e-3,
        elevationMax: CesiumMath.PI_OVER_TWO - 1e-6,
      },
      zMin: 0.0,
      zMax: 20000.0,
      modelMatrix,
      lod: 2,
      showIntersection: false,
      id: "test-horizon-reversible",
    });
    const azimuthCount = 16;
    const map = {
      origin: Cartesian3.clone(origin),
      basis: basis.map((axis) => Cartesian3.clone(axis)),
      azimuthCount,
      binWidth: (2.0 * Math.PI) / azimuthCount,
      elevations: new Float64Array(azimuthCount).fill(0.05),
      distances: new Float64Array(azimuthCount).fill(4000.0),
      maximumRadius: 20000.0,
      epsilon: 1e-4,
      visitedCells: azimuthCount,
      skippedCells: 0,
    };
    const sampler = createTerrainFirstHitSampler(map);
    sampler.map = map;
    sensor.setTerrainSampler(sampler);

    const manager = new SensorManager({
      ellipsoid: true,
      terrain: true,
      tiles3D: false,
    });
    manager.addSensor(sensor);
    const syntheticViewOptions = {
      time,
      inverseRadii: Ellipsoid.WGS84.oneOverRadii,
      targetId: "test-horizon-cible",
      includeOccludedVolume: true,
    };
    const syntheticTargetObject = {
      id: "test-horizon-cible",
      position: syntheticTarget,
    };
    const on = sensor.viewOf(syntheticTargetObject, syntheticViewOptions);
    manager.setTerrainOcclusion(false);
    const off = sensor.viewOf(syntheticTargetObject, syntheticViewOptions);
    manager.setTerrainOcclusion(true);
    const back = sensor.viewOf(syntheticTargetObject, syntheticViewOptions);
    const synthetic = {
      onKind: on && on.occludedBy ? on.occludedBy.kind : null,
      onDistance: on && on.occludedBy ? on.occludedBy.distance : null,
      offOccluded: off ? off.occluded : null,
      backKind: back && back.occludedBy ? back.occludedBy.kind : null,
      mapShared: sensor.getTerrainHorizonMap() === map,
    };
    manager.removeSensor(sensor);
    manager.destroy();
    sensor.destroy();

    return {
      error: selected ? null : "aucune crête réversible trouvée",
      terrainCount: terrainViews.length,
      real: selected,
      synthetic,
    };
  });

  expect(result.error).toBeNull();
  expect(result.terrainCount).toBeGreaterThan(0);
  expect(result.real.mapVisited).toBeGreaterThan(0);
  expect(result.real.mapBins).toBeGreaterThan(0);
  expect(result.real.hasHorizon).toBe(true);
  // La crête est franchement avant la cible : ce n'est pas un faux positif
  // d'extrémité.
  expect(result.real.hitDistance).toBeLessThan(
    result.real.targetDistance * 0.95,
  );
  expect(result.real.withoutOccluded).toBe(false);
  expect(result.real.restoredKind).toBe("terrain");
  expect(result.real.restoredDistance).toBeCloseTo(result.real.hitDistance, 1);
  expect(result.synthetic.onKind).toBe("terrain");
  expect(result.synthetic.onDistance).toBeGreaterThan(0);
  expect(result.synthetic.onDistance).toBeLessThan(5000.0);
  expect(result.synthetic.offOccluded).toBe(false);
  expect(result.synthetic.backKind).toBe("terrain");
  expect(result.synthetic.mapShared).toBe(true);
});

test("la requête compte les occultations par le relief et reste réversible", async ({
  page,
}) => {
  test.setTimeout(240000);
  await page.goto("/prototype/pylones.html?pylons=60");
  await waitForPrototype(page);
  await waitForTerrainSampling(page);
  await isolateTerrain(page);

  await page.click("#btn-query");
  await page.waitForFunction(
    () => window.openSensorPrototype.lastQuery?.counts.total > 0,
    null,
    { timeout: STATE_TIMEOUT },
  );

  const counts = await page.evaluate(async () => {
    const prototype = window.openSensorPrototype;
    const withTerrain = prototype.lastQuery.counts;
    const withoutTerrain = (await prototype.runQuery({ sceneOcclusion: false }))
      .counts;
    const restored = (await prototype.runQuery()).counts;
    return { withTerrain, withoutTerrain, restored };
  });

  expect(counts.withTerrain.terrainOccluded).toBeGreaterThan(0);
  expect(countTotal(counts.withTerrain)).toBe(counts.withTerrain.total);
  expect(counts.withoutTerrain.terrainOccluded).toBe(0);
  expect(countTotal(counts.withoutTerrain)).toBe(counts.withoutTerrain.total);
  // Les lignes de vue que seule une crête coupait redeviennent visibles.
  expect(counts.withoutTerrain.visible).toBe(
    counts.withTerrain.visible + counts.withTerrain.terrainOccluded,
  );
  // Réactiver le relief restaure exactement la même classification.
  expect(counts.restored).toEqual(counts.withTerrain);
});

test("la scène minimale utilise aussi le tileset des Alpes", async ({
  page,
}) => {
  await page.goto("/prototype/minimal.html");
  await expect(page.locator("#status")).toContainText(
    "Imagerie OpenStreetMap + terrain activés",
    { timeout: STATUS_TIMEOUT },
  );

  const state = await page.evaluate(() => {
    const { terrainProvider } = window.openSensorMinimal;
    return {
      availability: Boolean(terrainProvider.availability),
      // Le tileset quantized-mesh est indexé en tuiles géographiques.
      geographic:
        terrainProvider.tilingScheme instanceof Cesium.GeographicTilingScheme,
      hasWaterMask: terrainProvider.hasWaterMask,
    };
  });

  expect(state.availability).toBe(true);
  expect(state.geographic).toBe(true);
  expect(state.hasWaterMask).toBe(false);
});

test("le bouton Relief agit sur le rendu du volume détaillé", async ({
  page,
}) => {
  test.setTimeout(240000);
  await page.goto("/prototype/pylones.html?pylons=10");
  await waitForPrototype(page);
  await waitForTerrainSampling(page);

  const before = await page.evaluate(() => {
    const prototype = window.openSensorPrototype;
    const sensor = prototype.detailedSensors.find((candidate) =>
      Boolean(candidate.getTerrainHorizonMap()),
    );
    const volume = prototype.detailedVolumes[0];
    if (!sensor || !volume || !volume.primitive) {
      return { error: "volume détaillé indisponible" };
    }
    const uniforms = volume.primitive.appearance.uniforms;
    const source = volume.primitive.appearance.fragmentShaderSource;
    const field = prototype.terrainField;
    const map = sensor.getTerrainHorizonMap();
    return {
      sampledCount: field.sampledCount,
      minimum: field.minimum,
      maximum: field.maximum,
      mapBins: map.azimuthCount,
      mapVisited: map.visitedCells,
      mapRadius: map.maximumRadius,
      enabled: uniforms.u_terrainEnabled,
      maskWidth: uniforms.u_maskTexture.width,
      maskHeight: uniforms.u_maskTexture.height,
      horizonRadius: uniforms.u_terrainHorizonRadius,
      hasHorizonFunction: source.includes("firstTerrainHorizonHit"),
    };
  });

  await page.evaluate(() =>
    window.openSensorPrototype.setTerrainOcclusion(false),
  );
  await page.waitForFunction(
    () => {
      const prototype = window.openSensorPrototype;
      prototype.viewer.scene.requestRender();
      prototype.detailedVisualizer.update(prototype.viewer.clock.currentTime);
      for (const volume of prototype.detailedVolumes) {
        volume.sync();
      }
      return (
        !prototype.terrainOcclusion &&
        prototype.detailedManager.getOcclusionOptions().terrain === false &&
        prototype.detailedSensors.every(
          (sensor) => !sensor.getTerrainHorizonMap(),
        ) &&
        prototype.detailedVolumes.every(
          (volume) =>
            Boolean(volume.primitive) &&
            volume.primitive.appearance.uniforms.u_terrainEnabled === false,
        )
      );
    },
    null,
    { timeout: STATE_TIMEOUT },
  );
  const disabled = await page.evaluate(
    () =>
      window.openSensorPrototype.detailedVolumes[0].primitive.appearance
        .uniforms.u_terrainEnabled,
  );

  await page.evaluate(() =>
    window.openSensorPrototype.setTerrainOcclusion(true),
  );
  await page.waitForFunction(
    () => {
      const prototype = window.openSensorPrototype;
      prototype.viewer.scene.requestRender();
      prototype.detailedVisualizer.update(prototype.viewer.clock.currentTime);
      for (const volume of prototype.detailedVolumes) {
        volume.sync();
      }
      return (
        prototype.terrainOcclusion &&
        prototype.detailedManager.getOcclusionOptions().terrain === true &&
        prototype.detailedSensors.every((sensor) =>
          Boolean(sensor.getTerrainHorizonMap()),
        ) &&
        prototype.detailedVolumes.every(
          (volume) =>
            Boolean(volume.primitive) &&
            volume.primitive.appearance.uniforms.u_terrainEnabled === true,
        )
      );
    },
    null,
    { timeout: STATE_TIMEOUT },
  );
  const restored = await page.evaluate(() => {
    const prototype = window.openSensorPrototype;
    const uniforms = prototype.detailedVolumes[0].primitive.appearance.uniforms;
    return {
      enabled: uniforms.u_terrainEnabled,
      maskWidth: uniforms.u_maskTexture.width,
    };
  });

  expect(before.error).toBeUndefined();
  expect(before.sampledCount).toBeGreaterThan(1000);
  expect(before.maximum).toBeGreaterThan(before.minimum + 1000);
  expect(before.mapVisited).toBeGreaterThan(0);
  expect(before.enabled).toBe(true);
  // La carte d'horizon du senseur est bien la texture du volume détaillé.
  expect(before.maskWidth).toBe(before.mapBins);
  expect(before.maskHeight).toBe(1);
  expect(before.horizonRadius).toBeCloseTo(before.mapRadius, 6);
  expect(before.hasHorizonFunction).toBe(true);
  // Le bouton Relief coupe l'occlusion dans le rendu, pas seulement dans la
  // requête, puis la restaure avec la même texture.
  expect(disabled).toBe(false);
  expect(restored.enabled).toBe(true);
  expect(restored.maskWidth).toBe(before.mapBins);
});
