import { expect, test } from "@playwright/test";

test.describe("Lot L7 — Intégration CesiumJS (Entity / CZML) & Prototypes V2", () => {
  test("sert l'accueil /, l'index /prototype/ et les redirections historiques 301", async ({
    page,
    request,
  }) => {
    const rPylones = await request.get("/pylones.html", { maxRedirects: 0 });
    expect(rPylones.status()).toBe(301);
    expect(rPylones.headers().location).toBe("/prototype/pylones.html");

    const rAntennes = await request.get("/antennes.html", { maxRedirects: 0 });
    expect(rAntennes.status()).toBe(301);
    expect(rAntennes.headers().location).toBe("/prototype/antennes.html");

    const rStress = await request.get("/stress-500.html", { maxRedirects: 0 });
    expect(rStress.status()).toBe(301);
    expect(rStress.headers().location).toBe("/prototype/stress-500.html");

    const rApi = await request.get("/api", { maxRedirects: 0 });
    expect(rApi.status()).toBe(301);
    expect(rApi.headers().location).toBe("/api/");

    await page.goto("/");
    await expect(
      page.locator('a[href="/snippets.html"]').first(),
    ).toBeVisible();
    await expect(page.locator('a[href="/api/"]').first()).toBeVisible();
    await expect(
      page.locator('a[href="/prototype/pylones.html"]').first(),
    ).toBeVisible();
    await expect(
      page.locator('a[href="/prototype/antennes.html"]').first(),
    ).toBeVisible();
    await expect(
      page.locator('a[href="/prototype/stress-500.html"]').first(),
    ).toBeVisible();

    await page.goto("/api/");
    await expect(page).toHaveTitle(/JSDoc/);
    await expect(
      page.locator(
        'nav a[href="module-core_DetailedSensor.DetailedSensor.html"]',
      ),
    ).toBeVisible();
    await expect(
      page.locator(
        'nav a[href="module-core_SensorManager.SensorManager.html"]',
      ),
    ).toBeVisible();
    await page
      .locator('nav a[href="module-core_DetailedSensor.DetailedSensor.html"]')
      .click();
    await expect(page.locator("h1.page-title")).toContainText("DetailedSensor");

    await page.goto("/snippets.html", { waitUntil: "networkidle" });
    await expect(page.locator("#snippet-quickstart")).toBeVisible();
    const imgStatus = await page.evaluate(() =>
      Array.from(document.querySelectorAll(".figure-capture img")).map(
        (img) => ({
          src: img.getAttribute("src"),
          ok: img.complete && img.naturalWidth > 0,
        }),
      ),
    );
    expect(imgStatus.length).toBe(7);
    expect(imgStatus.every((i) => i.ok)).toBe(true);
    await page.fill("#snippet-filter", "heatmap");
    await expect(page.locator("#snippet-heatmap")).toBeVisible();
    await expect(page.locator("#snippet-omni")).toBeHidden();

    await page.goto("/prototype/index.html");
    await expect(
      page.locator('a[href="/prototype/stress-500.html"]'),
    ).toBeVisible();
  });

  test("charge le prototype Pylônes V2 (relief, 3D Tiles, mur, heatmap, batch GPU) sans erreur", async ({
    page,
  }) => {
    const pageErrors = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.goto("/prototype/pylones.html?count=20");
    await page.waitForFunction(() => Boolean(window.__openSensorPrototype), {
      timeout: 20000,
    });

    const initial = await page.evaluate(async () => {
      const p = window.__openSensorPrototype;
      const q = await p.runTargetBatchQuery();
      return {
        sensorCount: p.manager.count,
        backend: p.manager.getBackend(),
        errors: p.errors,
        queryCount: q.res.sensorCount,
        queryBackend: q.res.backend,
      };
    });

    expect(pageErrors).toEqual([]);
    expect(initial.errors).toEqual([]);
    expect(initial.sensorCount).toBe(20);
    expect(initial.queryCount).toBe(20);
    expect(initial.queryBackend).toBe("webgl2");

    // Régénération avec un nouveau nombre de pylônes tout en gardant Relief : ON
    await page.fill("#pylon-count", "35");
    await page.click("#btn-regenerate");
    await page.waitForFunction(
      () =>
        window.__openSensorPrototype.manager.count === 35 &&
        window.__openSensorPrototype.manager.atlas.dirtyCount === 0,
      { timeout: 15000 },
    );

    const afterRegen = await page.evaluate(() => {
      const p = window.__openSensorPrototype;
      const sensors = p.manager.getSensors();
      let underground = 0;
      for (const s of sensors) {
        const c = window.Cesium.Cartographic.fromCartesian(s.origin);
        const gh = p.viewer.scene.globe.getHeight(c);
        if (gh !== undefined && gh > -12000 && c.height <= gh) {
          underground++;
        }
      }
      const gl = p.viewer.scene.context._gl;
      const fbo = gl.createFramebuffer();
      const pg = p.manager.atlas.getPage(sensors[0]);
      const tex = p.manager.atlas.getCesiumTexture()._texture;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D,
        tex,
        0,
      );
      const px = new Uint8Array(pg.width * pg.height * 4);
      gl.readPixels(
        pg.x,
        pg.y,
        pg.width,
        pg.height,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        px,
      );
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(fbo);
      let inPatternTexels = 0;
      for (let i = 0; i < px.length; i += 4) {
        if ((px[i + 3] & 192) === 192) inPatternTexels++;
      }
      return {
        count: sensors.length,
        underground,
        inPatternTexels,
        glError: gl.getError(),
      };
    });
    expect(afterRegen.count).toBe(35);
    expect(afterRegen.underground).toBe(0);
    expect(afterRegen.inPatternTexels).toBeGreaterThan(100);
    expect(afterRegen.glError).toBe(0);

    // Commutation du mode de rendu vers Heatmap puis vérification du sélecteur backend
    await expect(page.locator("#backend-select")).toHaveValue("webgl2");
    await page.selectOption("#render-mode", "heatmap");
    const afterHeatmap = await page.evaluate(async () => {
      const p = window.__openSensorPrototype;
      p.viewer.scene.render();
      const cpuLvl = await p.manager.setBackend("cpu");
      const glLvl = await p.manager.setBackend("webgl2");
      return {
        mode: p.manager.renderMode,
        cpuLvl,
        glLvl,
        glError: p.viewer.scene.context._gl.getError(),
      };
    });
    expect(afterHeatmap.mode).toBe("heatmap");
    expect(afterHeatmap.cpuLvl).toBe("cpu");
    expect(afterHeatmap.glLvl).toBe("webgl2");
    expect(afterHeatmap.glError).toBe(0);
  });

  test("charge le prototype Antennes V2 (atténuation native r², mur occulteur, async viewOf, omni)", async ({
    page,
  }) => {
    const pageErrors = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.goto("/prototype/antennes.html");
    await page.waitForFunction(() => Boolean(window.__openSensorPrototype), {
      timeout: 20000,
    });

    const report = await page.evaluate(async () => {
      const p = window.__openSensorPrototype;
      const clearRows = await p.runViewOfChecks();

      // Activation du mur occulteur puis revérification via await viewOf()
      document.getElementById("btn-occluder").click();
      await p.manager.updateDirtyPages({ budget: 1 });
      const blockedRows = await p.runViewOfChecks();

      // Bascule vers omni
      const omniRadio = document.querySelector(
        'input[name="antenna-type"][value="omni"]',
      );
      omniRadio.click();
      await new Promise((r) => setTimeout(r, 150));
      p.viewer.scene.render();

      return {
        errors: p.errors,
        attenuationRadius: p.state.sensor.attenuationRadius,
        clearR0: clearRows[0]?.res,
        blockedR0: blockedRows[0]?.res,
        omniType: p.state.sensor.type,
        glError: p.viewer.scene.context._gl.getError(),
      };
    });

    expect(pageErrors).toEqual([]);
    expect(report.errors).toEqual([]);
    expect(report.glError).toBe(0);
    expect(report.attenuationRadius).toBeGreaterThan(0);
    expect(report.clearR0?.inVolume).toBe(true);
    expect(report.clearR0?.occluded).toBe(false);
    expect(report.blockedR0?.occluded).toBe(true);
    expect(report.blockedR0?.occludedBy).toBe("entity");
    expect(report.omniType).toBe("omni");
  });

  test("charge le prototype Stress-500 (500 mobiles + batch 50k + fixture benchmark-500.czml) sans erreur", async ({
    page,
  }) => {
    test.setTimeout(120000);
    const pageErrors = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.goto("/prototype/stress-500.html");
    await page.waitForFunction(() => Boolean(window.__openSensorPrototype), {
      timeout: 50000,
    });

    const report = await page.evaluate(async () => {
      const p = window.__openSensorPrototype;
      const mobileCount = p.manager.count;
      const batch = await p.runBatch50k();

      const czml = await p.loadBenchmarkCzml();
      const glError = p.viewer.scene.context._gl.getError();

      return {
        errors: p.errors,
        mobileCount,
        batchPairs: batch.pairCount,
        batchBackend: batch.backend,
        czmlEntities: czml.entityCount,
        glError,
      };
    });

    expect(pageErrors).toEqual([]);
    expect(report.errors).toEqual([]);
    expect(report.glError).toBe(0);
    expect(report.mobileCount).toBe(500);
    expect(report.batchPairs).toBe(50000);
    expect(report.batchBackend).toBe("webgl2");
    expect(report.czmlEntities).toBe(500);
  });

  test("charge le prototype LOS + Viewshed (OpenViewshed PCF + LineOfSightAnalysis + profil SVG)", async ({
    page,
  }) => {
    const pageErrors = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.goto("/prototype/los.html");
    await page.waitForFunction(
      () => {
        const p = window.__openSensorPrototype;
        if (!p?.viewer?.scene?.globe) return false;
        const h = p.viewer.scene.globe.getHeight({
          longitude: (6.055 * Math.PI) / 180,
          latitude: (45.068 * Math.PI) / 180,
          height: 0,
        });
        return typeof h === "number" && Number.isFinite(h);
      },
      {
        timeout: 25000,
      },
    );

    const report = await page.evaluate(async () => {
      const p = window.__openSensorPrototype;
      const targetsOut = await p.runAnalysis();
      document.getElementById("los-mode").value = "sector";
      const sectorOut = await p.runAnalysis();
      document.getElementById("los-mode").value = "trajectory";
      const trajOut = await p.runAnalysis();
      document.getElementById("los-network-toggle").click();
      const geo = p.los.toGeoJson();
      return {
        targetsTotal: targetsOut.summary.total,
        targetsOccluded: targetsOut.summary.occluded,
        sectorTotal: sectorOut.summary.total,
        trajTotal: trajOut.totalSamples,
        geoCount: geo.features.length,
        svgChildren: document.getElementById("los-profile-svg").children.length,
        glError: p.viewer.scene.context._gl.getError(),
      };
    });

    expect(pageErrors).toEqual([]);
    expect(report.glError).toBe(0);
    expect(report.targetsTotal).toBe(6);
    expect(report.targetsOccluded).toBeGreaterThan(0);
    expect(report.sectorTotal).toBe(15);
    expect(report.trajTotal).toBe(24);
    expect(report.geoCount).toBeGreaterThan(15);
    expect(report.svgChildren).toBeGreaterThan(0);
  });
});
