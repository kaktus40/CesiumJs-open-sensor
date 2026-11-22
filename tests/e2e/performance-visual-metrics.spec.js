import { expect, test } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Mesure l'écart visuel entre le rendu HIGH et une réduction globale de
 * résolution, conformément à l'ADR-0012. Les captures sont prises dans la vue
 * par défaut du prototype, avec les bâtiments 3D du fixture local.
 *
 * Le calcul des trois critères est fait dans le navigateur à partir du canvas
 * WebGL, sans ajouter de dépendance : PSNR global, SSIM global simplifié et
 * proportion de pixels dont un canal diffère de plus de 10 sur 255. Chaque
 * capture attend la fin du chargement des tuiles du globe pour ne mesurer que
 * le flou de résolution. Aucune assertion ne porte sur le timing ni sur le
 * contenu de la première frame.
 */
test(
  "captures comparatives HIGH / réduction de résolution (ADR-0012)",
  { timeout: 300000 },
  async ({ page }) => {
    test.setTimeout(300000);
    const tiles3d = process.env.OPEN_SENSOR_VISUAL_TILES3D !== "0";
    await page.goto(
      tiles3d ? "/prototype/index.html" : "/prototype/index.html?tiles3d=0",
    );
    await expect(page.locator("#status")).toContainText("pylônes", {
      timeout: 60000,
    });

    const captures = await page.evaluate(async () => {
      const api = window.openSensorPrototype;
      const viewer = api.viewer;
      viewer.useDefaultRenderLoop = false;
      viewer.scene.requestRenderMode = false;

      if (api.tiles3dReady && typeof api.tiles3dReady.then === "function") {
        await api.tiles3dReady;
      }
      for (let i = 0; i < 3; i++) {
        await new Promise((resolve) => window.requestAnimationFrame(resolve));
      }

      const canvas = viewer.scene.canvas;
      const width = 1920;
      const height = 1080;
      const target = document.createElement("canvas");
      target.width = width;
      target.height = height;
      const context = target.getContext("2d", { willReadFrequently: true });
      const initialScale = viewer.resolutionScale;

      async function capture(scale) {
        viewer.resolutionScale = scale;
        if (typeof viewer.resize === "function") {
          viewer.resize();
        }
        // Le terrain continue de charger après le redimensionnement. Sans cette
        // attente, les captures successives comparent des états de scène
        // différents : le bruit de fond atteint 7 % à résolution constante.
        const deadline = Date.now() + 10000;
        while (
          viewer.scene.globe &&
          !viewer.scene.globe.tilesLoaded &&
          Date.now() < deadline
        ) {
          viewer.render();
          await new Promise((resolve) => window.requestAnimationFrame(resolve));
        }
        viewer.render();
        const dataUrl = canvas.toDataURL("image/png");
        const image = new window.Image();
        image.src = dataUrl;
        await image.decode();
        context.clearRect(0, 0, width, height);
        context.drawImage(image, 0, 0, width, height);
        return {
          scale: scale,
          canvas: canvas.width + "x" + canvas.height,
          dataUrl: dataUrl,
          pixels: context.getImageData(0, 0, width, height),
        };
      }

      function compare(reference, candidate) {
        const a = reference.data;
        const b = candidate.data;
        const count = a.length / 4;
        let squareError = 0;
        let changed = 0;
        let sumA = 0;
        let sumB = 0;
        let sumA2 = 0;
        let sumB2 = 0;
        let sumAB = 0;

        for (let i = 0; i < a.length; i += 4) {
          const dr = a[i] - b[i];
          const dg = a[i + 1] - b[i + 1];
          const db = a[i + 2] - b[i + 2];
          squareError += dr * dr + dg * dg + db * db;
          if (Math.abs(dr) > 10 || Math.abs(dg) > 10 || Math.abs(db) > 10) {
            changed++;
          }
          const lumA = 0.299 * a[i] + 0.587 * a[i + 1] + 0.114 * a[i + 2];
          const lumB = 0.299 * b[i] + 0.587 * b[i + 1] + 0.114 * b[i + 2];
          sumA += lumA;
          sumB += lumB;
          sumA2 += lumA * lumA;
          sumB2 += lumB * lumB;
          sumAB += lumA * lumB;
        }

        const mse = squareError / (count * 3);
        const psnr = mse === 0 ? 99 : 10 * Math.log10((255 * 255) / mse);
        const meanA = sumA / count;
        const meanB = sumB / count;
        const varianceA = Math.max(0, sumA2 / count - meanA * meanA);
        const varianceB = Math.max(0, sumB2 / count - meanB * meanB);
        const covariance = sumAB / count - meanA * meanB;
        const c1 = 0.01 * 255 * (0.01 * 255);
        const c2 = 0.03 * 255 * (0.03 * 255);
        const ssim =
          ((2 * meanA * meanB + c1) * (2 * covariance + c2)) /
          ((meanA * meanA + meanB * meanB + c1) * (varianceA + varianceB + c2));

        return {
          psnrDb: psnr,
          ssim: ssim,
          changedPixelPercent: (changed / count) * 100,
        };
      }

      const reference = await capture(1.0);
      const results = [
        {
          scale: 1.0,
          canvas: reference.canvas,
          dataUrl: reference.dataUrl,
          metrics: {
            psnrDb: 99,
            ssim: 1,
            changedPixelPercent: 0,
          },
        },
      ];
      for (const scale of [0.5, 0.25]) {
        const candidate = await capture(scale);
        results.push({
          scale: scale,
          canvas: candidate.canvas,
          dataUrl: candidate.dataUrl,
          metrics: compare(reference.pixels, candidate.pixels),
        });
      }

      viewer.resolutionScale = initialScale;
      if (typeof viewer.resize === "function") {
        viewer.resize();
      }
      viewer.render();
      return results;
    });

    const suffix = tiles3d ? "" : "-no-tiles";
    const outputDir =
      process.env.OPEN_SENSOR_VISUAL_DIR || ".tmp/visual/performance" + suffix;
    mkdirSync(outputDir, { recursive: true });
    for (const capture of captures) {
      const imageSuffix = String(capture.scale).replace(".", "-");
      writeFileSync(
        outputDir + "/performance-scale-" + imageSuffix + ".png",
        Buffer.from(capture.dataUrl.split(",")[1], "base64"),
      );
    }

    const reportPath =
      process.env.OPEN_SENSOR_VISUAL_METRICS_REPORT ||
      "docs/performance/runs/visual-metrics" + suffix + ".json";
    mkdirSync(dirname(reportPath), { recursive: true });
    writeFileSync(
      reportPath,
      JSON.stringify(
        {
          recordedAt: new Date().toISOString(),
          source: "tests/e2e/performance-visual-metrics.spec.js",
          criterion:
            "Comparaison HIGH / resolutionScale réduite en 1920x1080, fixture 3D Tiles " +
            (tiles3d ? "actif" : "désactivé") +
            ".",
          scales: captures.map(function (capture) {
            return {
              scale: capture.scale,
              canvas: capture.canvas,
              metrics: capture.metrics,
            };
          }),
        },
        null,
        2,
      ) + "\n",
    );

    for (const capture of captures) {
      console.log(
        "Échelle " +
          capture.scale +
          " (" +
          capture.canvas +
          ") — PSNR " +
          capture.metrics.psnrDb.toFixed(2) +
          " dB, SSIM " +
          capture.metrics.ssim.toFixed(4) +
          ", pixels éloignés " +
          capture.metrics.changedPixelPercent.toFixed(2) +
          " %",
      );
    }

    expect(captures.length).toBe(3);
    for (const capture of captures) {
      expect(Number.isFinite(capture.metrics.psnrDb)).toBe(true);
      expect(Number.isFinite(capture.metrics.ssim)).toBe(true);
      expect(Number.isFinite(capture.metrics.changedPixelPercent)).toBe(true);
    }
  },
);
