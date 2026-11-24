import { expect, test } from "@playwright/test";

const STATUS_TIMEOUT = 60000;
const DETAILED_TIMEOUT = 90000;

/** Force une synchronisation explicite du visualizer détaillé avant lecture. */
async function syncDetailed(page) {
  await page.evaluate(() => {
    const prototype = window.openSensorPrototype;
    prototype.detailedManager.update(
      Number.POSITIVE_INFINITY,
      prototype.viewer.clock.currentTime,
    );
    prototype.detailedVisualizer.update(prototype.viewer.clock.currentTime);
  });
}

/** Attend que le champ terrain raffiné alimente tous les senseurs. */
async function waitForTerrainSamplers(page, timeout = DETAILED_TIMEOUT) {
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
        sensors.length > 0 &&
        sensors.every((sensor) => Boolean(sensor.getTerrainHorizonMap()))
      );
    },
    undefined,
    { timeout },
  );
}

/** Attend que les senseurs et volumes détaillés soient créés puis synchronisés. */
async function waitForDetailedScene(page, count, timeout = DETAILED_TIMEOUT) {
  await page.waitForFunction(
    (expected) => {
      const prototype = window.openSensorPrototype;
      if (!prototype || !prototype.detailedVisualizer) {
        return false;
      }
      // Le budget par frame ne publie qu'une partie des maillages : forcer un
      // calcul complet rend l'attente déterministe, sans dépendre du timing.
      prototype.detailedManager.update(
        Number.POSITIVE_INFINITY,
        prototype.viewer.clock.currentTime,
      );
      prototype.detailedVisualizer.update(prototype.viewer.clock.currentTime);
      prototype.viewer.scene.requestRender();
      const sensors = prototype.detailedSensors;
      const volumes = prototype.detailedVolumes;
      return (
        sensors.length === expected &&
        volumes.length === expected &&
        volumes.every((volume) => Boolean(volume && volume.primitive))
      );
    },
    count,
    { timeout },
  );
}

/** Déclenche un rendu et attend une frame observable (sans délai fixe). */
async function waitForRenderedFrame(page) {
  const frame = await page.evaluate(() => {
    const { viewer } = window.openSensorPrototype;
    viewer.scene.requestRender();
    return viewer.scene.frameState.frameNumber;
  });
  await page.waitForFunction(
    (before) =>
      window.openSensorPrototype.viewer.scene.frameState.frameNumber > before,
    frame,
    { timeout: DETAILED_TIMEOUT },
  );
}

test(
  "le mode de placement détermine la visibilité derrière le mur",
  async ({ page }) => {
    await page.goto("/prototype/pylones.html?tiles3d=0&pylons=10");
    await expect(page.locator("#status")).toContainText("10 pylônes", {
      timeout: STATUS_TIMEOUT,
    });

    const everywhereStats = await page.evaluate(
      () => window.openSensorPrototype.stats,
    );

    await page.click('input[name="pylon-mode"][value="behind-wall"]');
    // Le clic déclenche regeneratePylons() qui recharge la page avec
    // ?pylons=10&mode=behind-wall.
    await page.waitForURL(/mode=behind-wall/);
    await expect(page.locator("#status")).toContainText("10 pylônes", {
      timeout: STATUS_TIMEOUT,
    });
    await waitForTerrainSamplers(page);

    const behindStats = await page.evaluate(
      () => window.openSensorPrototype.stats,
    );
    const behindQuery = await page.evaluate(() =>
      window.openSensorPrototype.runQuery(),
    );

    expect(everywhereStats.pylonCount).toBe(10);
    expect(behindStats.pylonCount).toBe(10);
    // Le mode « derrière le mur » place les pylônes de part et d'autre du mur
    // final : le test vérifie que le mur et le relief coupent effectivement des
    // lignes de vue, et que la requête classe toutes les vues sans en perdre.
    expect(behindQuery.counts.total).toBeGreaterThan(0);
    expect(behindQuery.counts.buildingOccluded).toBeGreaterThan(0);
    expect(behindQuery.counts.terrainOccluded).toBeGreaterThan(0);
    expect(behindQuery.counts.visible).toBeLessThan(behindQuery.counts.total);
    expect(
      behindQuery.counts.visible +
        behindQuery.counts.ellipsoidOccluded +
        behindQuery.counts.buildingOccluded +
        behindQuery.counts.tiles3DOccluded +
        behindQuery.counts.terrainOccluded,
    ).toBe(behindQuery.counts.total);
  },
  {
    timeout: 120000,
  },
);

test(
  "liseré réglable de la bibliothèque et mur opaque",
  async ({ page }) => {
    await page.goto("/prototype/pylones.html?tiles3d=0");
    await expect(page.locator("#status")).toContainText("100 pylônes", {
      timeout: STATUS_TIMEOUT,
    });
    await waitForDetailedScene(page, 100);

    const state = await page.evaluate(async () => {
      const prototype = window.openSensorPrototype;
      const time = prototype.viewer.clock.currentTime;
      const meta = prototype.sensorMeta[0];
      const sensor = meta.detailedSensor;
      const index = prototype.detailedSensors.indexOf(sensor);
      const volume = prototype.detailedVolumes[index];
      const uniforms = () => volume.primitive.appearance.uniforms;
      const primitive = volume.primitive;

      // Le liseré est celui de la bibliothèque : le prototype ne construit
      // aucune géométrie de trace.
      const graphicsShow = meta.entity.detailedSensor.showIntersection;
      const outline = {
        graphicsShow:
          typeof graphicsShow.getValue === "function"
            ? graphicsShow.getValue(time)
            : graphicsShow,
        show: sensor.showIntersection,
        uniformShow: uniforms().u_showIntersection,
        width: uniforms().u_intersectionWidth,
      };

      // Le liseré reste réglable sans reconstruction de la primitive : on mute
      // le senseur détaillé puis on force une synchronisation du visualizer.
      sensor.intersectionWidth = 4.0;
      prototype.detailedVisualizer.update(time);
      const widened = uniforms().u_intersectionWidth;
      const keptAfterWiden = volume.primitive === primitive;

      sensor.intersectionWidth = 2.0;
      prototype.detailedVisualizer.update(time);
      const restored = uniforms().u_intersectionWidth;
      const keptAfterRestore = volume.primitive === primitive;

      // Mur opaque : il écrit dans le depth buffer et masque le liseré et les
      // volumes situés derrière lui.
      const colorProperty = prototype.buildingEntity.wall.material.color;
      const wallColor =
        typeof colorProperty.getValue === "function"
          ? colorProperty.getValue(time)
          : colorProperty;

      const query = await prototype.runQuery();

      return {
        // Le volume expose son senseur par `_sensor` ; l'index par ordre garantit
        // l'appariement avec `detailedSensors`.
        sameSensor: volume._sensor === sensor,
        outline,
        widened,
        restored,
        keptAfterWiden,
        keptAfterRestore,
        wallAlpha: wallColor.alpha,
        hasTraceApi:
          typeof prototype.getTraceStats === "function" ||
          typeof prototype.rebuildTraces === "function",
        buildingOccluded: query.counts.buildingOccluded,
      };
    });

    expect(state.sameSensor).toBe(true);
    expect(state.outline.graphicsShow).toBe(true);
    expect(state.outline.show).toBe(true);
    expect(state.outline.uniformShow).toBe(true);
    expect(state.outline.width).toBe(2.0);
    expect(state.widened).toBe(4.0);
    expect(state.restored).toBe(2.0);
    expect(state.keptAfterWiden).toBe(true);
    expect(state.keptAfterRestore).toBe(true);
    expect(state.wallAlpha).toBe(1.0);
    expect(state.hasTraceApi).toBe(false);
    expect(state.buildingOccluded).toBeGreaterThan(0);
  },
  {
    timeout: 120000,
  },
);

test(
  "le mur drapé occulte la requête et sort du registre quand on le masque",
  async ({ page }) => {
    await page.goto(
      "/prototype/pylones.html?tiles3d=0&pylons=10&mode=behind-wall",
    );
    await expect(page.locator("#status")).toContainText("10 pylônes", {
      timeout: STATUS_TIMEOUT,
    });
    await waitForDetailedScene(page, 10);

    const withWall = await page.evaluate(async () => {
      const prototype = window.openSensorPrototype;
      prototype.detailedVisualizer.update(prototype.viewer.clock.currentTime);
      const volume = prototype.detailedVolumes[0];
      const shader = volume.primitive.appearance.fragmentShaderSource;
      const query = await prototype.runQuery();
      return {
        shaderHasBranch: shader.includes("firstOccluderHit"),
        buildingVisible: prototype.buildingVisible,
        counts: query.counts,
        volumeStillInScene: prototype.viewer.scene.primitives.contains(
          volume.primitive,
        ),
      };
    });

    // Le mur est une nappe triangulée : le shader analytique garde sa branche
    // générique, tandis que le premier hit est mesuré côté senseur détaillé.
    expect(withWall.shaderHasBranch).toBe(true);
    expect(withWall.buildingVisible).toBe(true);
    expect(withWall.volumeStillInScene).toBe(true);
    expect(withWall.counts.total).toBeGreaterThan(0);
    expect(withWall.counts.buildingOccluded).toBeGreaterThan(0);

    await page.evaluate(() =>
      window.openSensorPrototype.setBuildingVisible(false),
    );
    const withoutWall = await page.evaluate(async () => {
      const prototype = window.openSensorPrototype;
      prototype.detailedVisualizer.update(prototype.viewer.clock.currentTime);
      const query = await prototype.runQuery();
      return {
        buildingVisible: prototype.buildingVisible,
        counts: query.counts,
        volumeCount: prototype.detailedVolumes.length,
      };
    });

    // Masquer le mur le retire du registre : aucune ligne de vue n'est plus
    // classée comme occultée par lui, les volumes détaillés restent en place.
    expect(withoutWall.buildingVisible).toBe(false);
    expect(withoutWall.counts.buildingOccluded).toBe(0);
    expect(withoutWall.volumeCount).toBe(10);

    await page.evaluate(() =>
      window.openSensorPrototype.setBuildingVisible(true),
    );
    const restored = await page.evaluate(async () => {
      const prototype = window.openSensorPrototype;
      prototype.detailedVisualizer.update(prototype.viewer.clock.currentTime);
      const query = await prototype.runQuery();
      return {
        buildingVisible: prototype.buildingVisible,
        counts: query.counts,
      };
    });

    expect(restored.buildingVisible).toBe(true);
    expect(restored.counts.buildingOccluded).toBeGreaterThan(0);
  },
  {
    timeout: 120000,
  },
);

test("100 pylônes et 100 senseurs dans le disque de 100 km", async ({
  page,
}) => {
  await page.goto("/prototype/pylones.html?tiles3d=0");
  await expect(page.locator("#status")).toContainText("100 pylônes", {
    timeout: STATUS_TIMEOUT,
  });
  await waitForDetailedScene(page, 100);

  const data = await page.evaluate(() => {
    const prototype = window.openSensorPrototype;
    const { Cesium } = prototype;

    const azimuths = prototype.pylons.map((pylon) =>
      pylon.sensors.map((sensor) => sensor.azimuthDeg),
    );
    const tilts = prototype.sensorMeta.map((sensor) => sensor.tiltDeg);
    const types = prototype.sensorMeta.map((sensor) => sensor.type);
    const graphicTypes = prototype.sensorMeta.map((sensor) =>
      sensor.entity.detailedSensor.type.getValue(),
    );

    // Vérifie que l'axe local +Z de chaque volume pointe bien vers l'azimut et
    // l'élévation demandés. L'orientation est exprimée dans le repère ENU du
    // pylône : sur 100 km, le repère ENU du centre du disque diffère de celui
    // du pylône à cause de la courbure terrestre.
    const axisChecks = prototype.sensorMeta.slice(0, 8).map((meta) => {
      const sensor = meta.detailedSensor;
      const axisWorld = new Cesium.Cartesian3(
        sensor.modelMatrix[8],
        sensor.modelMatrix[9],
        sensor.modelMatrix[10],
      );
      const position = new Cesium.Cartesian3(
        sensor.modelMatrix[12],
        sensor.modelMatrix[13],
        sensor.modelMatrix[14],
      );
      const enuToFixed = Cesium.Transforms.eastNorthUpToFixedFrame(position);
      const az = Cesium.Math.toRadians(meta.azimuthDeg);
      const el = Cesium.Math.toRadians(meta.tiltDeg);
      const expectedLocal = new Cesium.Cartesian3(
        Math.sin(az) * Math.cos(el),
        Math.cos(az) * Math.cos(el),
        Math.sin(el),
      );
      const expectedWorld = Cesium.Matrix4.multiplyByPointAsVector(
        enuToFixed,
        expectedLocal,
        new Cesium.Cartesian3(),
      );
      return Cesium.Cartesian3.dot(axisWorld, expectedWorld);
    });

    return {
      stats: prototype.stats,
      pylonCount: prototype.pylons.length,
      sensorCount: prototype.sensorMeta.length,
      registeredSensors: prototype.detailedSensors.length,
      primitiveCount: prototype.viewer.scene.primitives.length,
      maxDistance: Math.max(...prototype.pylons.map((pylon) => pylon.distance)),
      // Déviation d'azimut de chaque senseur par rapport à la direction du
      // centre du disque, calculée dans le navigateur où `prototype` existe.
      aimDeltas: prototype.pylons.map((pylon) => {
        const sensor = pylon.sensors[0];
        const centerAzimuthDeg =
          (((pylon.bearingDeg + 180.0) % 360) + 360) % 360;
        let delta = Math.abs(sensor.azimuthDeg - centerAzimuthDeg);
        if (delta > 180.0) {
          delta = 360.0 - delta;
        }
        return delta;
      }),
      azimuths,
      tilts,
      types,
      graphicTypes,
      axisChecks,
    };
  });

  expect(data.pylonCount).toBe(100);
  expect(data.sensorCount).toBe(100);
  expect(data.registeredSensors).toBe(100);
  expect(data.primitiveCount).toBeGreaterThanOrEqual(100);
  expect(data.maxDistance).toBeLessThanOrEqual(100000.0 + 1e-6);
  expect(data.stats.sensorHalfAngleRad).toBeCloseTo(Math.PI / 3, 12);
  expect(data.stats.sensorTiltDeg).toBe(5);
  expect(data.tilts.every((tilt) => Math.abs(tilt) === 5)).toBe(true);

  // Un seul pylône témoin est migré vers l'antenne à lobes ; les autres
  // conservent le cône existant et toutes les entrées UI restent identiques.
  expect(data.stats.antennaSensorCount).toBe(1);
  expect(data.types.filter((type) => type === "antenna").length).toBe(1);
  expect(data.graphicTypes[0]).toBe("antenna");
  expect(data.graphicTypes.slice(1).every((type) => type === "conic")).toBe(
    true,
  );

  // Visée : chaque pylône a un seul senseur orienté vers le centre du disque,
  // avec une déviation d'azimut de ±10° au plus.
  expect(data.aimDeltas.every((delta) => delta <= 10.0)).toBe(true);

  for (const dot of data.axisChecks) {
    expect(dot).toBeGreaterThan(0.999999);
  }
});

test("choix du nombre de pylônes", async ({ page }) => {
  await page.goto("/prototype/pylones.html?tiles3d=0&pylons=40");
  await expect(page.locator("#status")).toContainText("40 pylônes", {
    timeout: STATUS_TIMEOUT,
  });

  const initial = await page.evaluate(() => ({
    pylonCount: window.openSensorPrototype.pylons.length,
    sensorCount: window.openSensorPrototype.sensorMeta.length,
    inputValue: document.getElementById("pylon-count").value,
  }));

  expect(initial.pylonCount).toBe(40);
  expect(initial.sensorCount).toBe(40);
  expect(initial.inputValue).toBe("40");

  await page.fill("#pylon-count", "25");
  await page.click("#btn-regenerate");
  await expect(page.locator("#status")).toContainText("25 pylônes", {
    timeout: STATUS_TIMEOUT,
  });

  const regenerated = await page.evaluate(() => ({
    pylonCount: window.openSensorPrototype.pylons.length,
    sensorCount: window.openSensorPrototype.sensorMeta.length,
    inputValue: document.getElementById("pylon-count").value,
  }));

  expect(regenerated.pylonCount).toBe(25);
  expect(regenerated.sensorCount).toBe(25);
  expect(regenerated.inputValue).toBe("25");
  expect(page.url()).toContain("pylons=25");
});

test("rendu de la scène télécom : cible 15 m et mur d'occlusion 150 km", async ({
  page,
}) => {
  await page.goto("/prototype/pylones.html?tiles3d=0");
  await expect(page.locator("#status")).toContainText("100 pylônes", {
    timeout: STATUS_TIMEOUT,
  });
  await waitForDetailedScene(page, 100);

  const data = await page.evaluate(() => {
    const prototype = window.openSensorPrototype;
    const { Cesium, viewer } = prototype;
    const time = viewer.clock.currentTime;

    const targetDimensions =
      prototype.targetBoxEntity.box.dimensions.getValue(time);
    const wallPositions =
      prototype.buildingEntity.wall.positions.getValue(time);
    const wallMinimums =
      prototype.buildingEntity.wall.minimumHeights.getValue(time);
    const wallMaximums =
      prototype.buildingEntity.wall.maximumHeights.getValue(time);
    const wallStart = prototype.cartesianToLocal(wallPositions[0]);
    const wallEnd = prototype.cartesianToLocal(
      wallPositions[wallPositions.length - 1],
    );
    const wallCenter = prototype.cartesianToLocal(
      wallPositions[Math.floor(wallPositions.length / 2)],
    );
    const wallLength = Cesium.Cartesian3.distance(
      wallPositions[0],
      wallPositions[wallPositions.length - 1],
    );
    let wallThickness = 0.0;
    let wallMinTop = Infinity;
    let wallMaxTop = -Infinity;
    for (let i = 0; i < wallMinimums.length; i++) {
      wallThickness = Math.max(
        wallThickness,
        wallMaximums[i] - wallMinimums[i],
      );
      wallMinTop = Math.min(wallMinTop, wallMaximums[i]);
      wallMaxTop = Math.max(wallMaxTop, wallMaximums[i]);
    }
    const targetPosition = prototype.targetBoxEntity.position.getValue(time);
    const targetLocal = prototype.cartesianToLocal(targetPosition);
    const pylonPosition =
      prototype.sensorMeta[0].entity.position.getValue(time);
    const pylonLocal = prototype.cartesianToLocal(pylonPosition);
    const pylonBaseLocal = prototype.cartesianToLocal(
      prototype.pylonEntities[0].polyline.positions.getValue(time)[0],
    );

    return {
      targetDimensions: [
        targetDimensions.x,
        targetDimensions.y,
        targetDimensions.z,
      ],
      wallLength: wallLength,
      wallThickness: wallThickness,
      wallProfile: wallPositions.length,
      wallMinTop: wallMinTop,
      wallMaxTop: wallMaxTop,
      wallCenterLocal: [wallCenter.x, wallCenter.y, wallCenter.z],
      buildingWidthAxis: [
        (wallEnd.x - wallStart.x) / wallLength,
        (wallEnd.y - wallStart.y) / wallLength,
      ],
      expectedTangent: (() => {
        const bearing = Cesium.Math.toRadians(prototype.building.bearingDeg);
        return [Math.cos(bearing), -Math.sin(bearing)];
      })(),
      targetLocal: [targetLocal.x, targetLocal.y, targetLocal.z],
      targetGroundHeight: prototype.targetGroundHeight,
      buildingGroundHeight: prototype.buildingGroundHeight,
      wallBottomHeight: prototype.wallBottomHeight,
      wallTopHeight: prototype.wallTopHeight,
      pylonHeight: pylonLocal.z - pylonBaseLocal.z,
      building: prototype.building,
      buildingVisible: prototype.buildingEntity.show,
      primitiveCount: viewer.scene.primitives.length,
    };
  });

  expect(data.targetDimensions).toEqual([15.0, 15.0, 10.0]);
  // Le mur est une nappe posée sur le relief : sa longueur et sa hauteur sont
  // celles du modèle, mais son sommet suit le sol au lieu d'être plat.
  expect(data.wallLength).toBeCloseTo(150000.0, -2);
  expect(data.wallProfile).toBeGreaterThan(80);
  expect(data.wallThickness).toBeCloseTo(2000.0, 6);
  expect(data.wallBottomHeight).toBeGreaterThan(0.0);
  expect(data.wallMaxTop - data.wallMinTop).toBeGreaterThan(100.0);
  expect(data.wallTopHeight).toBeCloseTo(data.wallMaxTop, 6);
  expect(data.wallCenterLocal[0]).toBeCloseTo(0.0, 0);
  expect(data.wallCenterLocal[1]).toBeCloseTo(data.building.distance, 0);
  // Les extrémités sont reconverties dans le repère ENU du centre du disque :
  // la convergence des méridiens sur 150 km déplace l'axe de quelques 1e-5.
  expect(data.buildingWidthAxis[0]).toBeCloseTo(data.expectedTangent[0], 4);
  expect(data.buildingWidthAxis[1]).toBeCloseTo(data.expectedTangent[1], 4);
  expect(data.targetLocal[0]).toBeCloseTo(0.0, 1);
  expect(data.targetLocal[1]).toBeCloseTo(0.0, 1);
  // Le relief des Écrins culmine à ~4 000 m : la cible est posée sur le sol
  // échantillonné, pas à 5 m au-dessus de l'ellipsoïde.
  expect(data.targetLocal[2]).toBeCloseTo(data.targetGroundHeight + 5.0, 2);
  expect(data.pylonHeight).toBeCloseTo(300.0, 2);
  expect(data.building.distance <= 100000.0).toBe(true);
  expect(data.building.blockedSensors).toBeGreaterThan(0);
  expect(data.buildingVisible).toBe(true);
  expect(data.primitiveCount).toBeGreaterThanOrEqual(100);

  await waitForRenderedFrame(page);
  await page.screenshot({ path: "test-results/telecom-100km.png" });
});

// La requête échantillonne le relief pour 200 lignes de vue : elle dépasse le
// timeout par défaut.
test("la requête signale l'occlusion par le mur et le toggle la modifie", async ({
  page,
}) => {
  test.setTimeout(180000);
  await page.goto("/prototype/pylones.html?tiles3d=0");
  await expect(page.locator("#status")).toContainText("100 pylônes", {
    timeout: STATUS_TIMEOUT,
  });
  await waitForTerrainSamplers(page);

  await page.click("#btn-query");
  await expect(page.locator("#query-results")).toContainText(
    "ligne de vue dégagée",
    { timeout: STATUS_TIMEOUT },
  );

  const first = await page.evaluate(() => window.openSensorPrototype.lastQuery);
  expect(first.targetKind).toBe("square");
  expect(first.counts.total).toBeGreaterThan(0);
  expect(first.counts.buildingOccluded).toBeGreaterThan(0);
  // Le relief des Écrins coupe lui aussi des lignes de vue : c'est ce que
  // mesure le compteur terrain, indépendant du mur.
  expect(first.counts.terrainOccluded).toBeGreaterThan(0);
  expect(first.buildingVisible).toBe(true);
  expect(
    first.counts.visible +
      first.counts.buildingOccluded +
      first.counts.terrainOccluded +
      first.counts.ellipsoidOccluded +
      first.counts.tiles3DOccluded,
  ).toBe(first.counts.total);

  await page.click("#btn-building");
  await expect(page.locator("#btn-building")).toHaveText("Mur : OFF");
  await page.click("#btn-query");
  await page.waitForFunction(
    () => window.openSensorPrototype.lastQuery?.buildingVisible === false,
    null,
    // Mur désactivé, chaque ligne de vue échantillonne le relief jusqu'au bout
    // au lieu de s'arrêter au mur : la requête est nettement plus longue.
    { timeout: 120000 },
  );

  const second = await page.evaluate(
    () => window.openSensorPrototype.lastQuery,
  );
  expect(second.counts.buildingOccluded).toBe(0);
  // Le mur est testé avant le relief : les lignes de vue qu'il coupait
  // deviennent visibles, sauf celles qu'une crête occulte désormais.
  expect(second.counts.visible + second.counts.terrainOccluded).toBe(
    first.counts.visible +
      first.counts.terrainOccluded +
      first.counts.buildingOccluded,
  );
  await expect(page.locator("#query-results")).toContainText("occultés mur");
});

test("remplacement de la cible carrée par un rectangle dessiné, puis restauration", async ({
  page,
}) => {
  await page.goto("/prototype/pylones.html?tiles3d=0");
  await expect(page.locator("#status")).toContainText("100 pylônes", {
    timeout: STATUS_TIMEOUT,
  });
  await syncDetailed(page);

  const applied = await page.evaluate(() => {
    const prototype = window.openSensorPrototype;
    const bounds = prototype.applyRectangleFromEnu({
      east: 600.0,
      north: 0.0,
      width: 2000.0,
      depth: 2000.0,
    });
    const time = prototype.viewer.clock.currentTime;
    const targetPosition = prototype.activeTarget.position.getValue(time);
    const targetLocal = prototype.cartesianToLocal(targetPosition);

    return {
      bounds,
      targetLocal: [targetLocal.x, targetLocal.y, targetLocal.z],
      squareShow: prototype.targetBoxEntity.show,
      markerShow: prototype.targetMarkerEntity.show,
      activeKind: prototype.activeTargetKind,
      activeId: prototype.activeTarget.id,
      rectangleId: prototype.rectangleEntity?.id,
      rectangleTargetId: prototype.rectangleTargetEntity?.id,
    };
  });

  expect(applied.squareShow).toBe(false);
  expect(applied.markerShow).toBe(false);
  expect(applied.activeKind).toBe("rectangle");
  expect(applied.activeId).toBe("target-rectangle-marker");
  expect(applied.rectangleId).toBe("target-rectangle");
  expect(applied.rectangleTargetId).toBe("target-rectangle-marker");
  expect(applied.targetLocal[0]).toBeCloseTo(600.0, 0);
  expect(applied.targetLocal[1]).toBeCloseTo(0.0, 0);
  expect(applied.targetLocal[2]).toBeCloseTo(5.0, 1);

  await page.click("#btn-query");
  await expect(page.locator("#query-results")).toContainText(
    "Cible : rectangle",
    { timeout: STATUS_TIMEOUT },
  );
  const query = await page.evaluate(() => window.openSensorPrototype.lastQuery);
  expect(query.targetKind).toBe("rectangle");
  expect(query.counts.total).toBeGreaterThan(0);

  await page.click("#btn-square");
  const restored = await page.evaluate(() => ({
    squareShow: window.openSensorPrototype.targetBoxEntity.show,
    activeKind: window.openSensorPrototype.activeTargetKind,
    activeId: window.openSensorPrototype.activeTarget.id,
    rectangle: window.openSensorPrototype.rectangleEntity,
  }));
  expect(restored.squareShow).toBe(true);
  expect(restored.activeKind).toBe("square");
  expect(restored.activeId).toBe("target-square");
  expect(restored.rectangle).toBeNull();
});

test("shader d'occlusion ellipsoïde : uniform exposé et modifiable", async ({
  page,
}) => {
  const shaderErrors = [];
  page.on("console", (message) => {
    if (
      message.type() === "error" &&
      /shader|webgl|program/i.test(message.text())
    ) {
      shaderErrors.push(message.text());
    }
  });

  await page.goto("/prototype/pylones.html?tiles3d=0");
  await expect(page.locator("#status")).toContainText("100 pylônes", {
    timeout: STATUS_TIMEOUT,
  });
  await waitForDetailedScene(page, 100);

  const state = await page.evaluate(() => {
    const { detailedManager, detailedVolumes } = window.openSensorPrototype;
    const volume = detailedVolumes[0];
    const uniforms = () => volume.primitive.appearance.uniforms;
    const source = volume.primitive.appearance.fragmentShaderSource;

    const initial = uniforms().u_ellipsoidOcclusion;
    const hasEllipsoidBranch = source.includes("u_ellipsoidOcclusion");

    // Le gestionnaire pilote le booléen d'occlusion ellipsoïde ; la
    // synchronisation du volume répercute la valeur dans l'uniform du shader.
    detailedManager.setEllipsoidOcclusion(false);
    volume.sync();
    const disabled = uniforms().u_ellipsoidOcclusion;
    const optionsOff = detailedManager.getOcclusionOptions().ellipsoid;

    detailedManager.setEllipsoidOcclusion(true);
    volume.sync();
    const restored = uniforms().u_ellipsoidOcclusion;
    const optionsOn = detailedManager.getOcclusionOptions().ellipsoid;

    return {
      initial,
      disabled,
      restored,
      optionsOff,
      optionsOn,
      hasEllipsoidBranch,
    };
  });

  expect(state.initial).toBe(true);
  expect(state.hasEllipsoidBranch).toBe(true);
  expect(state.optionsOff).toBe(false);
  expect(state.disabled).toBe(false);
  expect(state.optionsOn).toBe(true);
  expect(state.restored).toBe(true);

  await syncDetailed(page);
  await waitForRenderedFrame(page);
  await expect(page.getByText("An error occurred while rendering")).toHaveCount(
    0,
  );
  await page.screenshot({
    path: "test-results/telecom-ellipsoid-occlusion.png",
  });
  expect(shaderErrors).toEqual([]);
});

test("cycle de vie du visualizer : création, déplacement, mise à jour et suppression", async ({
  page,
}) => {
  const shaderErrors = [];
  page.on("console", (message) => {
    if (
      message.type() === "error" &&
      /shader|webgl|program|render/i.test(message.text())
    ) {
      shaderErrors.push(message.text());
    }
  });
  page.on("pageerror", (error) => shaderErrors.push(error.message));

  await page.goto("/prototype/pylones.html?tiles3d=0");
  await expect(page.locator("#status")).toContainText("100 pylônes", {
    timeout: STATUS_TIMEOUT,
  });
  await waitForDetailedScene(page, 100);

  const result = await page.evaluate(async () => {
    const prototype = window.openSensorPrototype;
    const { Cesium, viewer, detailedVisualizer } = prototype;
    const { Cartesian3, Color, Quaternion } = Cesium;
    const { DetailedSensorGraphics } =
      await import("/src/dataSources/DetailedSensorGraphics.js");
    const time = viewer.clock.currentTime;
    const primitives = viewer.scene.primitives;
    const id = "e2e-lifecycle-sensor";

    const findSensor = () =>
      detailedVisualizer.getSensors().find((sensor) => sensor.id === id);
    const findVolume = (sensor) =>
      detailedVisualizer
        .getVolumes()
        .find((volume) => (volume.sensor || volume._sensor) === sensor);
    const syncUntilReady = (sensor) => {
      let volume = findVolume(sensor);
      for (
        let attempt = 0;
        attempt < 20 && (!volume || !volume.primitive);
        attempt++
      ) {
        // Budget infini : le maillage du nouveau senseur est publié en une
        // seule passe, sans dépendre du budget par frame du prototype.
        detailedVisualizer.getManager().update(Number.POSITIVE_INFINITY, time);
        detailedVisualizer.update(time);
        volume = findVolume(sensor);
      }
      return volume;
    };

    const entity = viewer.entities.add({
      id: id,
      position: Cartesian3.fromDegrees(-74.8, 40.8, 5000.0),
      orientation: Quaternion.IDENTITY,
    });
    entity.addProperty("detailedSensor");
    entity.detailedSensor = new DetailedSensorGraphics({
      id,
      type: "conic",
      zMax: 50000.0,
      outerHalfAngle: 0.3,
      color: Color.LIME.withAlpha(0.6),
      showVolume: true,
      showIntersection: true,
      intersectionWidth: 2.0,
      lod: 2,
      show: true,
    });

    detailedVisualizer.update(time);
    const sensor = findSensor();
    if (!sensor) {
      return { error: "senseur détaillé non créé" };
    }
    const volume = syncUntilReady(sensor);
    if (!volume || !volume.primitive) {
      return { error: "primitive détaillée non créée" };
    }
    const firstPrimitive = volume.primitive;
    const initialOrigin = Cartesian3.clone(sensor.origin);
    const created = {
      matchesSensor: volume._sensor === sensor,
      inScene: primitives.contains(firstPrimitive),
      show: firstPrimitive.show,
    };

    // 1. Déplacement de l'entité : la signature change, l'ancien couple
    // senseur/volume est détruit et un nouveau primitive est publié.
    entity.position = Cartesian3.fromDegrees(-74.8, 40.8, 7000.0);
    detailedVisualizer.update(time);
    const movedSensor = findSensor();
    const movedVolume = movedSensor ? syncUntilReady(movedSensor) : undefined;
    if (!movedSensor || !movedVolume || !movedVolume.primitive) {
      return { error: "primitive non reconstruit après déplacement" };
    }
    const movedPrimitive = movedVolume.primitive;
    const moved = {
      replaced: movedSensor !== sensor,
      primitiveReplaced: movedPrimitive !== firstPrimitive,
      matchesSensor: movedVolume._sensor === movedSensor,
      inScene: primitives.contains(movedPrimitive),
      oldRemoved: !primitives.contains(firstPrimitive),
      oldDestroyed: firstPrimitive.isDestroyed(),
      // Le déplacement vertical de 5 000 m à 7 000 m vaut 2 000 m en ECEF.
      originShift: Cartesian3.distance(initialOrigin, movedSensor.origin),
    };

    // 2. Changement d'une propriété géométrique : même contrôle de rebuild.
    entity.detailedSensor.zMax = 80000.0;
    detailedVisualizer.update(time);
    const resizedSensor = findSensor();
    const resizedVolume = resizedSensor
      ? syncUntilReady(resizedSensor)
      : undefined;
    if (!resizedSensor || !resizedVolume || !resizedVolume.primitive) {
      return { error: "primitive non reconstruit après mise à jour" };
    }
    const resizedPrimitive = resizedVolume.primitive;
    const resized = {
      replaced: resizedSensor !== movedSensor,
      primitiveReplaced: resizedPrimitive !== movedPrimitive,
      matchesSensor: resizedVolume._sensor === resizedSensor,
      inScene: primitives.contains(resizedPrimitive),
      oldRemoved: !primitives.contains(movedPrimitive),
      oldDestroyed: movedPrimitive.isDestroyed(),
      zMax: resizedSensor.zMax,
    };

    // 3. La visibilité des graphiques reste la source de vérité : le senseur
    // et son volume sont retirés, puis recréés quand la visibilité revient.
    entity.detailedSensor.show = false;
    detailedVisualizer.update(time);
    const hidden = {
      sensorRemoved: findSensor() === undefined,
      volumeRemoved: detailedVisualizer
        .getVolumes()
        .every((candidate) => candidate._sensor !== resizedSensor),
      inScene: primitives.contains(resizedPrimitive),
      destroyed: resizedPrimitive.isDestroyed(),
    };

    entity.detailedSensor.show = true;
    detailedVisualizer.update(time);
    const shownSensor = findSensor();
    const shownVolume = shownSensor ? syncUntilReady(shownSensor) : undefined;
    // `destroy()` retire la primitive du volume : on garde une référence pour
    // vérifier ensuite sa destruction effective.
    const shownPrimitive = shownVolume && shownVolume.primitive;
    const visible = {
      sensorRecreated: Boolean(shownSensor) && shownSensor !== resizedSensor,
      inScene: Boolean(shownPrimitive && primitives.contains(shownPrimitive)),
      show: shownPrimitive ? shownPrimitive.show : null,
    };

    // 4. Suppression de l'entité : aucun volume orphelin ne doit rester.
    viewer.entities.remove(entity);
    detailedVisualizer.update(time);
    const removed = {
      sensorGone: findSensor() === undefined,
      volumeGone: detailedVisualizer
        .getVolumes()
        .every((candidate) => candidate._sensor !== shownSensor),
      inScene: Boolean(shownPrimitive && primitives.contains(shownPrimitive)),
      destroyed: Boolean(
        shownPrimitive &&
        typeof shownPrimitive.isDestroyed === "function" &&
        shownPrimitive.isDestroyed(),
      ),
      sensorCount: detailedVisualizer.getSensors().length,
    };

    return {
      error: null,
      created,
      moved,
      resized,
      hidden,
      visible,
      removed,
    };
  });

  expect(result.error).toBeNull();
  expect(result.created.matchesSensor).toBe(true);
  expect(result.created.inScene).toBe(true);
  expect(result.created.show).toBe(true);

  expect(result.moved.replaced).toBe(true);
  expect(result.moved.primitiveReplaced).toBe(true);
  expect(result.moved.matchesSensor).toBe(true);
  expect(result.moved.inScene).toBe(true);
  expect(result.moved.oldRemoved).toBe(true);
  expect(result.moved.oldDestroyed).toBe(true);
  expect(result.moved.originShift).toBeCloseTo(2000.0, 0);

  expect(result.resized.replaced).toBe(true);
  expect(result.resized.primitiveReplaced).toBe(true);
  expect(result.resized.matchesSensor).toBe(true);
  expect(result.resized.inScene).toBe(true);
  expect(result.resized.oldRemoved).toBe(true);
  expect(result.resized.oldDestroyed).toBe(true);
  expect(result.resized.zMax).toBe(80000.0);

  expect(result.hidden.sensorRemoved).toBe(true);
  expect(result.hidden.volumeRemoved).toBe(true);
  expect(result.hidden.inScene).toBe(false);
  expect(result.hidden.destroyed).toBe(true);

  expect(result.visible.sensorRecreated).toBe(true);
  expect(result.visible.inScene).toBe(true);
  expect(result.visible.show).toBe(true);

  expect(result.removed.sensorGone).toBe(true);
  expect(result.removed.volumeGone).toBe(true);
  expect(result.removed.inScene).toBe(false);
  expect(result.removed.destroyed).toBe(true);
  expect(result.removed.sensorCount).toBe(100);

  await expect(page.getByText("An error occurred while rendering")).toHaveCount(
    0,
  );
  expect(shaderErrors).toEqual([]);
});
