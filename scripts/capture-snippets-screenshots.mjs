#!/usr/bin/env node
/**
 * Capture automatiquement les impressions d'écran WebGL2/CesiumJS réelles
 * utilisées par `snippets.html` (stockées dans `docs/screenshots/`).
 *
 * Démarre le serveur local (`server.js`) sur le port 5173 si aucun n'écoute
 * déjà, puis pilote Chromium (Playwright + SwiftShader WebGL2) pour capturer
 * 6 vues représentatives de l'API V2.
 */

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(ROOT, "docs", "screenshots");
const BASE_URL = "http://127.0.0.1:5173";
const VIEWPORT = { width: 1280, height: 720 };

function checkServer() {
  return new Promise((resolve) => {
    const req = http.get(`${BASE_URL}/`, (res) => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 500);
    });
    req.on("error", () => resolve(false));
    req.setTimeout(1000, () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function ensureServer() {
  if (await checkServer()) {
    return { child: null };
  }
  const child = spawn(process.execPath, [path.join(ROOT, "server.js")], {
    cwd: ROOT,
    stdio: "ignore",
  });
  for (let i = 0; i < 40; i++) {
    if (await checkServer()) {
      return { child };
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  child.kill();
  throw new Error("Impossible de démarrer server.js sur 127.0.0.1:5173");
}

async function settleFrames(page, frames = 12, extraMs = 600) {
  await page.evaluate(
    (n) =>
      new Promise((resolve) => {
        const viewer = window.__openSensorPrototype?.viewer;
        let count = 0;
        function step() {
          if (viewer && viewer.scene && !viewer.isDestroyed()) {
            viewer.scene.requestRender();
          }
          count += 1;
          if (count >= n) {
            resolve();
          } else {
            requestAnimationFrame(step);
          }
        }
        requestAnimationFrame(step);
      }),
    frames,
  );
  if (extraMs > 0) {
    await page.waitForTimeout(extraMs);
  }
}

async function main() {
  const only = process.argv[2] || "";
  const want = (name) => !only || name.includes(only);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const { child } = await ensureServer();
  const browser = await chromium.launch({
    headless: true,
    executablePath:
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || "/usr/bin/chromium",
    args: ["--use-gl=angle", "--use-angle=swiftshader"],
  });

  try {
    const context = await browser.newContext({
      viewport: VIEWPORT,
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();

    if (want("pylones") || want("shadow")) {
      await page.goto(`${BASE_URL}/prototype/pylones.html?count=40`, {
        waitUntil: "domcontentloaded",
      });
      await page.waitForFunction(() => Boolean(window.__openSensorPrototype), {
        timeout: 30000,
      });

      if (want("pylones")) {
        // 1. Pylônes — Empreinte + liseré + requête batch GPU
        console.log("Capture 1/7 : pylones-footprint.png");
        await settleFrames(page, 20, 1800);
        await page.click("#btn-query");
        await settleFrames(page, 12, 800);
        await page.screenshot({
          path: path.join(OUT_DIR, "pylones-footprint.png"),
          type: "png",
        });

        // 2. Pylônes — Heatmap N-couverture sur le relief alpin (enveloppes 3D
        //    masquées pour laisser la rampe de chaleur N-couverture parfaitement lisible)
        console.log("Capture 2/7 : pylones-heatmap.png");
        await page.evaluate(() => {
          window.__openSensorPrototype.manager.showVolumes = false;
        });
        await page.selectOption("#render-mode", "heatmap");
        await settleFrames(page, 18, 1200);
        await page.screenshot({
          path: path.join(OUT_DIR, "pylones-heatmap.png"),
          type: "png",
        });

        // 3. Pylônes — Viewshed (vert vu / rouge occulté) par relief, 3D Tiles & mur
        console.log("Capture 3/7 : pylones-occlusion.png");
        await page.selectOption("#render-mode", "viewshed");
        await settleFrames(page, 18, 1200);
        await page.screenshot({
          path: path.join(OUT_DIR, "pylones-occlusion.png"),
          type: "png",
        });
      }

      if (want("shadow")) {
        // 7. Pylônes — Analyse de zones d'ombre sur un polygone plaqué au sol (+50 m AGL)
        console.log("Capture 7/7 : pylones-shadow-zones.png");
        await settleFrames(page, 18, 1400);
        await page.evaluate(() => {
          window.__openSensorPrototype.manager.showVolumes = false;
          window.__openSensorPrototype.manager.showFootprints = false;
        });
        await page.click("#btn-shadow-zones");
        await page.waitForFunction(
          () => {
            const el = document.getElementById("query-results");
            return (
              el && el.textContent && el.textContent.includes("Zones d'ombre")
            );
          },
          { timeout: 30000 },
        );
        await settleFrames(page, 16, 1000);
        await page.screenshot({
          path: path.join(OUT_DIR, "pylones-shadow-zones.png"),
          type: "png",
        });
      }
    }

    if (want("antennes") || want("omni")) {
      await page.goto(`${BASE_URL}/prototype/antennes.html`, {
        waitUntil: "domcontentloaded",
      });
      await page.waitForFunction(() => Boolean(window.__openSensorPrototype), {
        timeout: 30000,
      });

      if (want("antennes")) {
        // 4. Antennes — Multi-lobes + atténuation native r² + await viewOf()
        console.log("Capture 4/6 : antennes-attenuation.png");
        await settleFrames(page, 18, 1400);
        await page.click("#btn-query");
        await settleFrames(page, 12, 800);
        await page.screenshot({
          path: path.join(OUT_DIR, "antennes-attenuation.png"),
          type: "png",
        });
      }

      if (want("omni")) {
        // 5. Antennes — Émetteur omnidirectionnel 360° (projection octaédrique)
        console.log("Capture 5/6 : antennes-omni.png");
        await page.click('input[name="antenna-type"][value="omni"]');
        await page.click("#btn-attenuation"); // OFF pour visualiser la coupole 360° nette
        // Incline légèrement l'axe et recule la caméra (200 km) pour cadrer
        // toute l'enveloppe 360° octaédrique (rayon ~63 km) et son empreinte sol.
        await page.fill("#tilt", "65");
        await page.dispatchEvent("#tilt", "input");
        await page.evaluate(() => {
          const { viewer } = window.__openSensorPrototype;
          const Cesium = window.Cesium;
          const origin = Cesium.Cartesian3.fromDegrees(5.72, 45.19, 250.0);
          viewer.camera.lookAt(
            origin,
            new Cesium.HeadingPitchRange(
              Cesium.Math.toRadians(20),
              Cesium.Math.toRadians(-35),
              200000,
            ),
          );
          viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
          viewer.scene.requestRender();
        });
        await settleFrames(page, 16, 1000);
        await page.click("#btn-query");
        await settleFrames(page, 10, 600);
        await page.screenshot({
          path: path.join(OUT_DIR, "antennes-omni.png"),
          type: "png",
        });
      }
    }

    if (want("stress")) {
      // 6. Stress-500 — 500 senseurs actifs + batch 50 000 paires WebGL2
      console.log("Capture 6/6 : stress-500-czml.png");
      await page.goto(`${BASE_URL}/prototype/stress-500.html`, {
        waitUntil: "domcontentloaded",
      });
      await page.waitForFunction(() => Boolean(window.__openSensorPrototype), {
        timeout: 30000,
      });
      await page.waitForFunction(
        () => {
          const el = document.getElementById("sensor-count");
          return el && parseInt(el.textContent || "0", 10) >= 500;
        },
        { timeout: 30000 },
      );
      await settleFrames(page, 18, 1400);
      await page.click("#btn-batch-50k");
      await page.waitForFunction(
        () => {
          const el = document.getElementById("batch-time");
          return el && el.textContent && el.textContent.trim() !== "—";
        },
        { timeout: 30000 },
      );
      await settleFrames(page, 12, 800);
      await page.screenshot({
        path: path.join(OUT_DIR, "stress-500-czml.png"),
        type: "png",
      });
    }

    console.log("Captures générées dans docs/screenshots/");
  } finally {
    await browser.close();
    if (child) {
      child.kill();
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
