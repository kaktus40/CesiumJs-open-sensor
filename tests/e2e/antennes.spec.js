import { expect, test } from "@playwright/test";

const READY_TIMEOUT = 90000;

async function waitForReady(page, type) {
  await expect(page.locator("#status")).toContainText(`Prêt — ${type}`, {
    timeout: READY_TIMEOUT,
  });
  await page.waitForFunction(
    () => Boolean(window.openSensorAntennas?.primitive),
    undefined,
    { timeout: READY_TIMEOUT },
  );
}

async function waitForRenderedFrame(page) {
  const frame = await page.evaluate(() => {
    const { viewer } = window.openSensorAntennas;
    viewer.scene.requestRender();
    return viewer.scene.frameState.frameNumber;
  });
  await page.waitForFunction(
    (before) =>
      window.openSensorAntennas.viewer.scene.frameState.frameNumber > before,
    frame,
    { timeout: READY_TIMEOUT },
  );
}

test("l'accueil ne propose que pylônes et antennes, avec des URL valides", async ({
  page,
}) => {
  const scenes = [
    ["Pylônes", "/prototype/pylones.html"],
    ["Antennes", "/prototype/antennes.html"],
  ];

  await page.goto("/");
  await expect(page.locator("h1")).toContainText("senseurs");
  await expect(page.locator("nav a")).toHaveText(["Pylônes", "Antennes"]);
  for (const [label, href] of scenes) {
    await expect(page.locator(`.carte a[href="${href}"]`)).toHaveText(label);
    expect((await page.request.get(href)).status()).toBe(200);
  }
  for (const href of [
    "/prototype/minimal.html",
    "/prototype/producteur-v-parallele.html",
    "/prototype/producteur-v-rendu.html",
  ]) {
    await expect(page.locator(`a[href="${href}"]`)).toHaveCount(0);
  }

  // Les deux scènes partagent la même navigation et le même guide d'affichage.
  for (const [, href] of scenes) {
    const html = await (await page.request.get(href)).text();
    expect(html).toContain('class="scene-header"');
    expect(html).toContain("Que regarder ?");
    expect(html).toContain(`href="${href}" aria-current="page"`);
    expect(html).toContain(">Accueil</a>");
  }
  await expect(page.locator('nav a[aria-current="page"]')).toHaveCount(0);

  // Les favoris historiques restent valides, requête incluse.
  for (const legacy of [
    "/pylones.html?tiles3d=0",
    "/antennes.html",
    "/minimal.html",
    "/producteur-v-parallele.html",
    "/producteur-v-rendu.html",
  ]) {
    const response = await page.request.get(legacy, { maxRedirects: 0 });
    expect(response.status()).toBe(301);
    expect(response.headers().location).toBe(
      legacy.replace(/^\//, "/prototype/"),
    );
  }
});

test(
  "le matériau antenne atténue en r² et viewOf() reste fonctionnel",
  async ({ page }) => {
    test.setTimeout(READY_TIMEOUT);
    await page.goto("/prototype/antennes.html");
    await waitForReady(page, "antenna");
    await waitForRenderedFrame(page);

    const result = await page.evaluate(() => {
      const prototype = window.openSensorAntennas;
      const uniforms = prototype.primitive.appearance.uniforms;
      return {
        constructorName: prototype.sensor.constructor.name,
        triangleCount: prototype.sensor.getMesh().indices.length / 3,
        r0: uniforms.u_r0,
        enabled: uniforms.u_attenuationEnabled,
        attenuationAtR0: prototype.attenuationAt(prototype.state.r0),
        attenuationAt2R0: prototype.attenuationAt(2 * prototype.state.r0),
        shaderHasInverseSquare:
          /1\.0\s*\/\s*\(1\.0\s*\+\s*ratio \* ratio\)/.test(
            prototype.shaderSources.fragment,
          ),
        query: prototype.query(),
        errors: prototype.errors,
      };
    });

    expect(result.constructorName).toBe("AntennaDetailedSensor");
    expect(result.triangleCount).toBeGreaterThan(0);
    expect(result.r0).toBe(10000.0);
    expect(result.enabled).toBe(1.0);
    expect(result.attenuationAtR0).toBeCloseTo(0.5, 6);
    expect(result.attenuationAt2R0).toBeCloseTo(0.2, 6);
    expect(result.shaderHasInverseSquare).toBe(true);
    expect(result.query.inVolume).toBe(true);
    expect(result.query.type).toBe("antenna");
    expect(result.errors).toEqual([]);
  },
  { timeout: READY_TIMEOUT },
);

test(
  "les réglages r0 et atténuation pilotent le matériau sans reconstruire V",
  async ({ page }) => {
    test.setTimeout(READY_TIMEOUT);
    await page.goto("/prototype/antennes.html");
    await waitForReady(page, "antenna");

    const before = await page.evaluate(() => ({
      meshVersion: window.openSensorAntennas.sensor.getMeshVersion(),
      enabled:
        window.openSensorAntennas.primitive.appearance.uniforms
          .u_attenuationEnabled,
    }));
    expect(before.enabled).toBe(1.0);

    await page.click("#btn-attenuation");
    await page.locator("#r0").evaluate((input) => {
      input.value = "20";
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });

    const after = await page.evaluate(() => {
      const prototype = window.openSensorAntennas;
      return {
        meshVersion: prototype.sensor.getMeshVersion(),
        enabled: prototype.primitive.appearance.uniforms.u_attenuationEnabled,
        r0: prototype.primitive.appearance.uniforms.u_r0,
        stateR0: prototype.state.r0,
        attenuationAtR0: prototype.attenuationAt(prototype.state.r0),
      };
    });

    expect(after.enabled).toBe(0.0);
    expect(after.r0).toBe(20000.0);
    expect(after.stateR0).toBe(20000.0);
    expect(after.attenuationAtR0).toBeCloseTo(0.5, 6);
    expect(after.meshVersion).toBe(before.meshVersion);
    await expect(page.locator("#btn-attenuation")).toContainText("OFF");
  },
  { timeout: READY_TIMEOUT },
);

test(
  "l'occulteur du manager s'applique au maillage et à viewOf() pour antenna et omni",
  async ({ page }) => {
    test.setTimeout(READY_TIMEOUT);
    await page.goto("/prototype/antennes.html");
    await waitForReady(page, "antenna");

    const avant = await page.evaluate(() => ({
      entities: window.openSensorAntennas.manager.version.entities,
      query: window.openSensorAntennas.query(),
    }));
    expect(avant.query.occluded).toBe(false);

    await page.click("#btn-occluder");
    await expect(page.locator("#status")).toContainText("occulteur ON");

    const pendant = await page.evaluate(() => {
      const prototype = window.openSensorAntennas;
      return {
        entities: prototype.manager.version.entities,
        query: prototype.query(),
        errors: prototype.errors,
      };
    });
    // Le prototype reconstruit le senseur : sa version de maillage repart à 0.
    // La version du registre, elle, prouve l'invalidation par l'occulteur.
    expect(pendant.entities).toBe(avant.entities + 1);
    expect(pendant.query.occluded).toBe(true);
    expect(pendant.query.occludedBy.kind).toBe("entity");
    expect(pendant.query.occludedBy.id).toBe("antennes-wall");

    await page.click('input[name="antenna-type"][value="omni"]');
    await waitForReady(page, "omni");
    await expect(page.locator("#status")).toContainText("occulteur ON");
    const omni = await page.evaluate(() => window.openSensorAntennas.query());
    expect(omni.type).toBe("omni");
    expect(omni.occluded).toBe(true);
    expect(omni.occludedBy.id).toBe("antennes-wall");

    await page.click("#btn-occluder");
    await expect(page.locator("#status")).toContainText("occulteur OFF");
    const apres = await page.evaluate(() => window.openSensorAntennas.query());
    expect(apres.occluded).toBe(false);
    expect(apres.occludedBy).toBeNull();
    expect(pendant.errors).toEqual([]);
  },
  { timeout: READY_TIMEOUT },
);

test(
  "le type omni reste explicite et conserve viewOf()",
  async ({ page }) => {
    test.setTimeout(READY_TIMEOUT);
    await page.goto("/prototype/antennes.html");
    await waitForReady(page, "antenna");
    await page.click('input[name="antenna-type"][value="omni"]');
    await waitForReady(page, "omni");
    await waitForRenderedFrame(page);

    const result = await page.evaluate(() => {
      const prototype = window.openSensorAntennas;
      return {
        constructorName: prototype.sensor.constructor.name,
        query: prototype.query(),
        errors: prototype.errors,
      };
    });

    expect(result.constructorName).toBe("OmniDetailedSensor");
    expect(result.query.type).toBe("omni");
    expect(result.query.inVolume).toBe(true);
    expect(result.errors).toEqual([]);
  },
  { timeout: READY_TIMEOUT },
);

test(
  "la légende, les repères et le statut viewOf() s'adaptent à antenna et omni",
  async ({ page }) => {
    test.setTimeout(READY_TIMEOUT);
    await page.goto("/prototype/antennes.html");
    await waitForReady(page, "antenna");
    await waitForRenderedFrame(page);

    await expect(page.locator("#scene-legend")).toBeVisible();
    await expect(page.locator("#guide-antenna")).toBeVisible();
    await expect(page.locator("#guide-omni")).toBeHidden();
    await expect(page.locator("#legend-side")).toBeVisible();
    await expect(page.locator("#legend-back")).toBeVisible();
    await expect(page.locator("#legend-omni")).toBeHidden();
    await expect(page.locator("#guide-count")).toContainText("3 repères");
    await expect(page.locator("#status")).toContainText("viewOf(cible r0)");
    await expect(page.locator("#status")).toContainText("occludedBy aucun");
    await expect(page.locator("#btn-attenuation")).toContainText("Fondu r²");
    await expect(page.locator("#btn-occluder")).toContainText("Mur occulteur");
    await expect(page.locator("#btn-query")).toContainText("viewOf()");

    const antenna = await page.evaluate(() => {
      const prototype = window.openSensorAntennas;
      const mur = prototype.markerEntities.find(
        (entity) => entity.id === "antennes-wall-label",
      );
      const show = mur.label.show;
      return {
        ids: prototype.markerEntities.map((entity) => entity.id),
        murVisible:
          typeof show.getValue === "function" ? show.getValue() : show,
        errors: prototype.errors,
      };
    });
    expect(antenna.ids).toContain("antennes-lobe-main");
    expect(antenna.ids).toContain("antennes-lobe-side-pos-1");
    expect(antenna.ids).toContain("antennes-lobe-side-neg-1");
    expect(antenna.ids).toContain("antennes-lobe-back");
    expect(antenna.ids).toContain("antennes-wall-label");
    expect(antenna.murVisible).toBe(false);

    await page.click("#btn-occluder");
    await expect(page.locator("#status")).toContainText("occulteur ON");
    await expect(page.locator("#status")).toContainText(
      "occludedBy entity/antennes-wall",
    );
    const murActif = await page.evaluate(() => {
      const mur = window.openSensorAntennas.markerEntities.find(
        (entity) => entity.id === "antennes-wall-label",
      );
      return mur.label.show.getValue();
    });
    expect(murActif).toBe(true);

    await page.click('input[name="antenna-type"][value="omni"]');
    await waitForReady(page, "omni");
    await expect(page.locator("#guide-omni")).toBeVisible();
    await expect(page.locator("#guide-antenna")).toBeHidden();
    await expect(page.locator("#legend-omni")).toBeVisible();
    await expect(page.locator("#legend-side")).toBeHidden();
    await expect(page.locator("#legend-back")).toBeHidden();
    await expect(page.locator("#status")).toContainText("Prêt — omni");

    const omni = await page.evaluate(() => {
      const prototype = window.openSensorAntennas;
      return {
        ids: prototype.markerEntities.map((entity) => entity.id),
        errors: prototype.errors,
      };
    });
    expect(omni.ids).toContain("antennes-omni-0");
    expect(omni.ids.some((id) => id.startsWith("antennes-lobe-"))).toBe(false);
    expect(omni.errors).toEqual([]);
  },
  { timeout: READY_TIMEOUT },
);

test(
  "le bouton de retour restaure exactement la vue de départ",
  async ({ page }) => {
    test.setTimeout(READY_TIMEOUT);
    await page.goto("/prototype/antennes.html");
    await waitForReady(page, "antenna");

    const lireCamera = () =>
      page.evaluate(() => {
        const { viewer } = window.openSensorAntennas;
        const position = viewer.camera.positionWC;
        const direction = viewer.camera.directionWC;
        return {
          position: [position.x, position.y, position.z],
          direction: [direction.x, direction.y, direction.z],
        };
      });

    const depart = await lireCamera();
    await page.click("#btn-view-target");
    await waitForRenderedFrame(page);
    const zoom = await lireCamera();
    const deplacement = Math.max(
      ...zoom.position.map((value, index) =>
        Math.abs(value - depart.position[index]),
      ),
    );
    expect(deplacement).toBeGreaterThan(1000);

    await page.click("#btn-view-reset");
    await waitForRenderedFrame(page);
    const retour = await lireCamera();
    const ecartPosition = Math.max(
      ...retour.position.map((value, index) =>
        Math.abs(value - depart.position[index]),
      ),
    );
    const ecartDirection = Math.max(
      ...retour.direction.map((value, index) =>
        Math.abs(value - depart.direction[index]),
      ),
    );
    expect(ecartPosition).toBeLessThan(0.01);
    expect(ecartDirection).toBeLessThan(1e-6);
    expect(await page.evaluate(() => window.openSensorAntennas.errors)).toEqual(
      [],
    );
  },
  { timeout: READY_TIMEOUT },
);
