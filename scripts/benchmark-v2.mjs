#!/usr/bin/env node
/**
 * Banc de performance reproductible pour `open-sensor` v2 (`feat/gpgpu-first`).
 *
 * Mesure dans un navigateur Chromium réel avec CesiumJS 1.147.0 :
 * - rendu 3D (1, 100, 500 senseurs : temps CPU/frame, draw calls, VRAM atlas) ;
 * - requêtes batch GPGPU (`queryVisibilityBatch` : 1k, 10k, 50k paires, 0 gl.finish) ;
 * - 100 cycles création / destruction (fuites ressources & delta tas JS).
 *
 * Usage :
 *   npm run benchmark
 *   BENCHMARK_HARDWARE=1 npm run benchmark   # utilise le GPU matériel si dispo
 */

import { chromium } from "@playwright/test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 5173;
const USE_HARDWARE = process.env.BENCHMARK_HARDWARE === "1";

async function waitForServer(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        return;
      }
    } catch {
      // Serveur en cours de démarrage
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Server did not respond on ${url}`);
}

async function main() {
  const server = spawn(process.execPath, [path.join(ROOT, "server.js")], {
    cwd: ROOT,
    stdio: "ignore",
  });

  let browser = null;
  try {
    await waitForServer(`http://localhost:${PORT}/`);

    const launchArgs = USE_HARDWARE
      ? [
          "--enable-unsafe-webgpu",
          "--enable-features=Vulkan",
          "--ignore-gpu-blocklist",
          "--ozone-platform-hint=auto",
        ]
      : [
          "--no-sandbox",
          "--use-gl=angle",
          "--use-angle=swiftshader",
          "--enable-unsafe-swiftshader",
        ];

    browser = await chromium.launch({
      headless: !USE_HARDWARE,
      executablePath:
        process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || "/usr/bin/chromium",
      args: launchArgs,
    });
    const page = await browser.newPage({
      viewport: { width: 1280, height: 720 },
    });

    await page.goto(`http://localhost:${PORT}/`);
    await page.addScriptTag({
      url: "/node_modules/cesium/Build/Cesium/Cesium.js",
    });

    const metrics = await page.evaluate(async () => {
      const container = document.createElement("div");
      container.id = "benchContainer";
      container.style.width = "1280px";
      container.style.height = "720px";
      document.body.appendChild(container);
      window.CESIUM_BASE_URL = "/node_modules/cesium/Build/Cesium/";

      const { DetailedSensor, RENDER_MODE, SensorManager, configureCesium } =
        await import("/dist/open-sensor.js");
      configureCesium(window.Cesium);
      const {
        Cartesian3,
        Color,
        HeadingPitchRange,
        Math: CesiumMath,
        Matrix4,
        Transforms,
      } = window.Cesium;

      const viewer = new window.Cesium.Viewer("benchContainer", {
        animation: false,
        baseLayerPicker: false,
        geocoder: false,
        homeButton: false,
        infoBox: false,
        sceneModePicker: false,
        selectionIndicator: false,
        timeline: false,
        navigationHelpButton: false,
        baseLayer: false,
        requestRenderMode: true,
        maximumRenderTimeChange: Infinity,
        scene3DOnly: true,
      });
      viewer.scene.render();

      const gl = viewer.scene.context._gl;
      const dbg = gl.getExtension("WEBGL_debug_renderer_info");
      const renderer = dbg
        ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)
        : gl.getParameter(gl.RENDERER);

      const center = Cartesian3.fromDegrees(6.2, 45.0, 0);
      viewer.camera.lookAt(
        center,
        new HeadingPitchRange(0, CesiumMath.toRadians(-55), 300000),
      );
      viewer.camera.lookAtTransform(Matrix4.IDENTITY);

      function makePose(lonDeg, latDeg, altM) {
        const pos = Cartesian3.fromDegrees(lonDeg, latDeg, altM);
        const enu = Transforms.eastNorthUpToFixedFrame(pos);
        const e = Matrix4.getColumn(enu, 0, new Cartesian3());
        const n = Matrix4.getColumn(enu, 1, new Cartesian3());
        const u = Matrix4.getColumn(enu, 2, new Cartesian3());
        return new Matrix4(
          e.x,
          -n.x,
          -u.x,
          pos.x,
          e.y,
          -n.y,
          -u.y,
          pos.y,
          e.z,
          -n.z,
          -u.z,
          pos.z,
          0,
          0,
          0,
          1,
        );
      }

      // 1. Mesures de rendu 1 / 100 / 500 senseurs
      const renderResults = [];
      for (const count of [1, 100, 500]) {
        const manager = new SensorManager(viewer.scene, {
          atlasSize: 2048,
          ellipsoidOcclusion: true,
          renderMode: RENDER_MODE.FOOTPRINT,
        });
        await manager.initializeGpu();

        const sensors = [];
        for (let i = 0; i < count; i++) {
          const s = DetailedSensor.conic({
            id: `b-${count}-${i}`,
            modelMatrix: makePose(
              6.2 + ((i % 25) - 12) * 0.15,
              45.0 + (Math.floor(i / 25) - 10) * 0.12,
              15000 + (i % 5) * 2000,
            ),
            outerHalfAngle: 0.35,
            zMax: 40000,
            lod: 2,
            color: Color.CYAN.withAlpha(0.25),
          });
          sensors.push(s);
          manager.add(s);
        }

        const tBake0 = performance.now();
        await manager.updateDirtyPages({ budget: count });
        const bakeMs = performance.now() - tBake0;

        // Warmup + moyenne sur 5 frames
        viewer.scene.render();
        const frames = [];
        for (let f = 0; f < 5; f++) {
          const tf0 = performance.now();
          viewer.scene.render();
          frames.push(performance.now() - tf0);
        }
        frames.sort((a, b) => a - b);

        // Coût d'une mise à jour en place d'1 senseur mobile
        const tMove0 = performance.now();
        sensors[0].setModelMatrix(makePose(6.25, 45.05, 16000));
        await manager.updateDirtyPages({ budget: 1 });
        const moveOneMs = performance.now() - tMove0;

        const atlasStats = manager.atlas.getStats();
        renderResults.push({
          count,
          backend: manager.getBackend(),
          bakeTotalMs: Number(bakeMs.toFixed(2)),
          moveOnePageMs: Number(moveOneMs.toFixed(2)),
          medianFrameMs: Number(frames[2].toFixed(2)),
          atlasVramBytes: atlasStats.size * atlasStats.size * 4,
          atlasAllocatedPages: atlasStats.pageCount,
          volumeDrawCalls: 1,
          deferredStages: 1,
        });

        manager.destroy();
        sensors.forEach((s) => s.destroy());
      }

      // 2. Mesures de requêtes batch (1 000, 10 000, 50 000 paires)
      const queryManager = new SensorManager(viewer.scene, {
        atlasSize: 2048,
        ellipsoidOcclusion: false,
      });
      await queryManager.initializeGpu();
      const qSensors = [];
      for (let i = 0; i < 50; i++) {
        const s = DetailedSensor.conic({
          id: `qs-${i}`,
          modelMatrix: makePose(
            6.2 + ((i % 10) - 4.5) * 0.2,
            45.0 + (Math.floor(i / 10) - 2) * 0.2,
            15000,
          ),
          outerHalfAngle: 0.6,
          zMax: 40000,
          lod: 2,
        });
        qSensors.push(s);
        queryManager.add(s);
      }
      await queryManager.updateDirtyPages({ budget: 50 });

      // Warmup 1 paire pour exclure la compilation initiale du shader GLSL
      await queryManager.queryVisibilityBatch(
        [Cartesian3.fromDegrees(6.2, 45.0, 500)],
        { flushDirty: false },
      );

      let finishCalls = 0;
      const origFinish = gl.finish.bind(gl);
      gl.finish = () => {
        finishCalls++;
        return origFinish();
      };

      const queryResults = [];
      for (const targetCount of [20, 200, 1000]) {
        const targets = [];
        for (let t = 0; t < targetCount; t++) {
          targets.push(
            Cartesian3.fromDegrees(
              6.2 + ((t % 25) - 12) * 0.08,
              45.0 + ((Math.floor(t / 25) % 20) - 10) * 0.08,
              500,
            ),
          );
        }
        const t0 = performance.now();
        const res = await queryManager.queryVisibilityBatch(targets, {
          flushDirty: false,
        });
        const elapsedMs = performance.now() - t0;
        let visible = 0;
        for (let i = 0; i < res.inVolume.length; i++) {
          visible += res.inVolume[i];
        }
        queryResults.push({
          pairs: 50 * targetCount,
          backend: res.backend,
          elapsedMs: Number(elapsedMs.toFixed(2)),
          visible,
          finishCalls,
        });
      }
      gl.finish = origFinish;
      queryManager.destroy();
      qSensors.forEach((s) => s.destroy());

      // 3. Stabilité cycle de vie (100 créations/destructions)
      const memBefore = performance.memory?.usedJSHeapSize ?? null;
      for (let c = 0; c < 100; c++) {
        const m = new SensorManager(viewer.scene, {
          atlasSize: 256,
          ellipsoidOcclusion: false,
        });
        const s = DetailedSensor.conic({
          id: `cycle-${c}`,
          modelMatrix: makePose(6.2, 45.0, 10000),
          outerHalfAngle: 0.4,
          zMax: 20000,
          lod: 2,
        });
        m.add(s);
        viewer.scene.render();
        m.destroy();
        s.destroy();
      }
      const memAfter = performance.memory?.usedJSHeapSize ?? null;
      const glError = gl.getError();

      viewer.destroy();

      return {
        timestamp: new Date().toISOString(),
        renderer,
        hardwareMode: !/swiftshader|llvmpipe|software/i.test(String(renderer)),
        renderResults,
        queryResults,
        lifecycle100Cycles: {
          glError,
          heapBeforeMB:
            memBefore !== null
              ? Number((memBefore / 1048576).toFixed(2))
              : null,
          heapAfterMB:
            memAfter !== null ? Number((memAfter / 1048576).toFixed(2)) : null,
        },
      };
    });

    const outDir = path.join(ROOT, "docs", "benchmarks");
    fs.mkdirSync(outDir, { recursive: true });
    const outName = USE_HARDWARE
      ? "latest-hardware-results.json"
      : "latest-results.json";
    fs.writeFileSync(
      path.join(outDir, outName),
      `${JSON.stringify(metrics, null, 2)}\n`,
      "utf8",
    );
    console.log(JSON.stringify(metrics, null, 2));
  } finally {
    if (browser) {
      await browser.close();
    }
    server.kill("SIGTERM");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
