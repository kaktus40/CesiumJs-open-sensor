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

test("l'index récapitule les prototypes", async ({ page }) => {
  await page.goto("/prototype/index.html");
  await expect(page.locator("h1")).toHaveText("Prototypes open-sensor");
  for (const href of [
    "pylones.html",
    "antennes.html",
    "minimal.html",
    "producteur-v-parallele.html",
    "producteur-v-rendu.html",
  ]) {
    await expect(page.locator(`a[href="${href}"]`)).toHaveCount(1);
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
