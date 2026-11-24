import process from "node:process";
import { chromium } from "@playwright/test";

// Inventaire du GPU réellement utilisé par Chromium pour WebGL2. Ce script ne
// mesure aucune performance : il identifie le renderer, le vendeur et la
// disponibilité du timer GPU pour chaque configuration de lancement.

const bundled = chromium.executablePath();
const nvidiaEnv = {
  __NV_PRIME_RENDER_OFFLOAD: "1",
  __GLX_VENDOR_LIBRARY_NAME: "nvidia",
};

const configurations = [
  {
    label: "bundled-headless-defaut",
    headless: true,
    executablePath: bundled,
    args: [],
  },
  {
    label: "bundled-headful-defaut",
    headless: false,
    executablePath: bundled,
    args: [],
  },
  {
    label: "bundled-headful-x11",
    headless: false,
    executablePath: bundled,
    args: ["--ozone-platform=x11"],
  },
  {
    label: "bundled-headful-nvidia",
    headless: false,
    executablePath: bundled,
    args: ["--ozone-platform=x11"],
    env: nvidiaEnv,
  },
  {
    label: "systeme-headful-nvidia",
    headless: false,
    executablePath: "/usr/bin/chromium",
    args: ["--ozone-platform=x11"],
    env: nvidiaEnv,
  },
];

async function detect(configuration) {
  let browser;
  try {
    browser = await chromium.launch({
      headless: configuration.headless,
      executablePath: configuration.executablePath,
      args: configuration.args,
      env: { ...process.env, ...(configuration.env || {}) },
      timeout: 45000,
    });
    const page = await browser.newPage();
    await page.setContent("<canvas id='gpu' width='8' height='8'></canvas>");
    const result = await page.evaluate(() => {
      const canvas = document.getElementById("gpu");
      const gl = canvas.getContext("webgl2");
      if (!gl) {
        return { webgl2: false };
      }
      const debug = gl.getExtension("WEBGL_debug_renderer_info");
      const timer = gl.getExtension("EXT_disjoint_timer_query_webgl2");
      return {
        webgl2: true,
        version: gl.getParameter(gl.VERSION),
        renderer: debug
          ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL)
          : gl.getParameter(gl.RENDERER),
        vendor: debug
          ? gl.getParameter(debug.UNMASKED_VENDOR_WEBGL)
          : gl.getParameter(gl.VENDOR),
        timer: Boolean(timer),
      };
    });
    return { label: configuration.label, ...result };
  } catch (error) {
    return {
      label: configuration.label,
      error: String(error && error.message ? error.message : error),
    };
  } finally {
    if (browser) {
      await browser.close();
    }
  }
}

const results = [];
for (const configuration of configurations) {
  results.push(await detect(configuration));
}
console.log(JSON.stringify(results, null, 2));
