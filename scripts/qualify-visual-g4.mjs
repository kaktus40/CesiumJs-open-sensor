import process from "node:process";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  browserArguments,
  browserExecutable,
  browserMode,
  launchPocBrowser,
} from "./poc-browser.mjs";

// G4 — nouvelle référence visuelle HIGH (ADR-0014/0015, lot 5).
//
// Le seuil a été arrêté avant toute lecture, le 23 novembre 2026, par reprise
// explicite de l'ADR-0012 : PSNR >= 30 dB, SSIM >= 0,95 et au plus 5 % de pixels
// dont un canal diffère de plus de 10 sur 255. Il comparait la référence CPU
// stabilisée à la candidate GPU stabilisée, après `globe.tilesLoaded`.
//
// Ce banc ouvre deux pages séparées dans le même navigateur matériel. Pour la
// référence CPU, il intercepte uniquement le module interne GpuComputeContext
// afin d'interdire le contexte WebGL2 du sampler 3D Tiles : aucun changement de
// production, aucune option publique, aucun impact sur le WebGL de Cesium.
// Aucune assertion ne porte sur le timing ni sur le contenu de la première
// frame ; la revue humaine reste obligatoire et n'est pas simulée.

const REPORT_PATH =
  process.env.OPEN_SENSOR_G4_REPORT ||
  "docs/performance/runs/g4-visual-qualification.json";
const IMAGE_DIR = process.env.OPEN_SENSOR_G4_DIR || "docs/performance/runs/g4";
const PORT = Number.parseInt(process.env.OPEN_SENSOR_G4_PORT || "5184", 10);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const VIEWPORT = { width: 1920, height: 1080 };
// Le mode sans 3D Tiles est un témoin de stabilité du banc, pas la campagne G4 :
// il permet de vérifier que l'écart mesuré vient bien du backend du snapshot.
const TILES3D = process.env.OPEN_SENSOR_G4_TILES3D !== "0";
// Aide à la revue humaine, explicitement non décisionnelle : peu de senseurs et
// volumes opaques/contrastés, sans aucun changement de production.
const REVIEW = process.env.OPEN_SENSOR_G4_REVIEW === "1";
const PYLONS = process.env.OPEN_SENSOR_G4_PYLONS || "12";
const OPAQUE = REVIEW && process.env.OPEN_SENSOR_G4_OPAQUE !== "0";
const THRESHOLD = {
  psnrDb: 30.0,
  ssim: 0.95,
  changedPixelPercent: 5.0,
};
const PATCH_NEEDLE = 'gl = canvas.getContext("webgl2", attributes);';
const PATCH_REPLACEMENT =
  "gl = null; // G4 : référence CPU forcée par le banc, hors production";
const COLOR_NEEDLE =
  "const color = Color.fromHsl(sector.colorHue, 0.8, 0.55, 0.12);";
const COLOR_REPLACEMENT = `const reviewPalette = [
  "#0072B2",
  "#E69F00",
  "#009E73",
  "#D55E00",
  "#CC79A7",
  "#56B4E9",
  "#F0E442",
  "#333333",
];
      const color = Color.fromCssColorString(
        reviewPalette[pylon.index % reviewPalette.length],
      ).withAlpha(0.92); // G4 : revue opaque et contrastée, banc uniquement`;

function sceneUrl() {
  const params = [];
  if (!TILES3D) {
    params.push("tiles3d=0");
  }
  if (REVIEW) {
    params.push(`pylons=${PYLONS}`);
  }
  const query = params.length > 0 ? `?${params.join("&")}` : "";
  return `${BASE_URL}/prototype/pylones.html${query}`;
}

function waitForServer(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = async () => {
      try {
        const response = await fetch(url);
        if (response.ok) {
          resolve();
          return;
        }
      } catch {
        // Le serveur n'est pas encore prêt.
      }
      if (Date.now() >= deadline) {
        reject(new Error(`Serveur indisponible : ${url}`));
        return;
      }
      setTimeout(attempt, 150);
    };
    attempt();
  });
}

async function openBackendPage(browser, backend) {
  const page = await browser.newPage({
    viewport: VIEWPORT,
    deviceScaleFactor: 1,
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  let referenceForced = false;
  let opaqueForced = false;

  if (OPAQUE) {
    await page.route("**/prototype/main.js*", async (route) => {
      const response = await route.fetch();
      const source = await response.text();
      if (!source.includes(COLOR_NEEDLE)) {
        throw new Error(
          "Palette introuvable dans prototype/main.js : revue G4 invalide.",
        );
      }
      await route.fulfill({
        response: response,
        body: source.replace(COLOR_NEEDLE, COLOR_REPLACEMENT),
      });
      opaqueForced = true;
    });
  }

  if (backend === "cpu") {
    await page.route("**/src/core/GpuComputeContext.js*", async (route) => {
      const response = await route.fetch();
      const source = await response.text();
      if (!source.includes(PATCH_NEEDLE)) {
        throw new Error(
          "Patch CPU introuvable dans GpuComputeContext.js : banc G4 invalide.",
        );
      }
      await route.fulfill({
        response: response,
        body: source.replace(PATCH_NEEDLE, PATCH_REPLACEMENT),
      });
      referenceForced = true;
    });
  }

  await page.goto(sceneUrl(), { waitUntil: "load" });
  await page.waitForFunction(
    () => {
      const status = document.querySelector("#status");
      return Boolean(status && status.textContent.includes("pylônes"));
    },
    undefined,
    { timeout: 90000 },
  );
  await page.waitForFunction(
    () => Boolean(window.openSensorPrototype?.detailedManager),
    undefined,
    { timeout: 90000 },
  );
  await page.waitForFunction(
    async () => {
      const api = window.openSensorPrototype;
      if (!api || !api.tiles3dReady) {
        return false;
      }
      await api.tiles3dReady;
      return true;
    },
    undefined,
    { timeout: 180000 },
  );
  await page.waitForFunction(
    (withTiles) => {
      const api = window.openSensorPrototype;
      return (
        api.viewer.scene.globe.tilesLoaded === true &&
        (!withTiles || api.tiles3DProxyCount > 0)
      );
    },
    TILES3D,
    { timeout: 180000 },
  );

  // La prototype anime sa caméra au chargement. Sans cette attente, les deux
  // pages seraient comparées à des points de vue différents, ce qui n'a rien à
  // voir avec le backend de rendu. Aucun délai fixe : on attend l'immobilité.
  await page.waitForFunction(
    () => {
      const camera = window.openSensorPrototype.viewer.camera;
      const current = [
        camera.positionWC.x,
        camera.positionWC.y,
        camera.positionWC.z,
      ];
      const previous = window.__g4Camera;
      window.__g4Camera = current;
      return (
        previous !== undefined &&
        current.every(
          (value, index) => Math.abs(value - previous[index]) < 1e-6,
        )
      );
    },
    undefined,
    { timeout: 180000 },
  );

  // Stabilisation sans délai fixe : deux évaluations successives doivent
  // observer la même version de maillage pour tous les senseurs.
  await page.waitForFunction(
    () => {
      const api = window.openSensorPrototype;
      const key = api.detailedVisualizer
        .getSensors()
        .map((sensor) => sensor.getMeshVersion())
        .join(",");
      if (window.__g4PreviousMeshKey === key) {
        return true;
      }
      window.__g4PreviousMeshKey = key;
      return false;
    },
    undefined,
    { timeout: 180000 },
  );

  const capture = await page.evaluate(async () => {
    const api = window.openSensorPrototype;
    const viewer = api.viewer;
    viewer.useDefaultRenderLoop = false;
    viewer.scene.requestRenderMode = false;

    const time = viewer.clock.currentTime;
    api.detailedManager.update(Number.POSITIVE_INFINITY, time);
    api.detailedVisualizer.update(time);
    viewer.render();
    await new Promise((resolve) => window.requestAnimationFrame(resolve));
    viewer.render();

    const canvas = viewer.scene.canvas;
    const gl = canvas.getContext("webgl2");
    const debug = gl && gl.getExtension("WEBGL_debug_renderer_info");
    return {
      dataUrl: canvas.toDataURL("image/png"),
      environment: {
        userAgent: navigator.userAgent,
        canvas: `${canvas.width}x${canvas.height}`,
        devicePixelRatio: window.devicePixelRatio,
        resolutionScale: viewer.resolutionScale,
        renderQuality: api.detailedVisualizer.renderQuality || null,
        webgl2: Boolean(gl),
        timer: Boolean(
          gl && gl.getExtension("EXT_disjoint_timer_query_webgl2"),
        ),
        renderer: gl
          ? gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER)
          : null,
        gpuStatus: api.detailedManager._getGpuStatus(),
        occlusionOptions: api.detailedManager.getOcclusionOptions(),
        tiles3DProxyCount: api.tiles3DProxyCount,
        sensorCount: api.detailedVisualizer.getSensors().length,
        meshKey: api.detailedVisualizer
          .getSensors()
          .map((sensor) => sensor.getMeshVersion())
          .join(","),
      },
    };
  });

  capture.errors = errors;
  capture.referenceForced = referenceForced;
  capture.opaqueForced = opaqueForced;
  await page.close();
  return capture;
}

async function compareInBrowser(page, referenceUrl, candidateUrl) {
  return page.evaluate(
    async ([referenceDataUrl, candidateDataUrl]) => {
      async function load(dataUrl) {
        const image = new window.Image();
        image.src = dataUrl;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const context = canvas.getContext("2d", { willReadFrequently: true });
        context.drawImage(image, 0, 0);
        return {
          width: canvas.width,
          height: canvas.height,
          pixels: context.getImageData(0, 0, canvas.width, canvas.height),
        };
      }

      const reference = await load(referenceDataUrl);
      const candidate = await load(candidateDataUrl);
      if (
        reference.width !== candidate.width ||
        reference.height !== candidate.height
      ) {
        throw new Error("Les captures CPU et GPU n'ont pas la même taille.");
      }
      const a = reference.pixels.data;
      const b = candidate.pixels.data;
      const count = a.length / 4;
      let squareError = 0;
      let changed = 0;
      let sumA = 0;
      let sumB = 0;
      let sumA2 = 0;
      let sumB2 = 0;
      let sumAB = 0;

      for (let index = 0; index < a.length; index += 4) {
        const dr = a[index] - b[index];
        const dg = a[index + 1] - b[index + 1];
        const db = a[index + 2] - b[index + 2];
        squareError += dr * dr + dg * dg + db * db;
        if (Math.abs(dr) > 10 || Math.abs(dg) > 10 || Math.abs(db) > 10) {
          changed += 1;
        }
        const lumA =
          0.299 * a[index] + 0.587 * a[index + 1] + 0.114 * a[index + 2];
        const lumB =
          0.299 * b[index] + 0.587 * b[index + 1] + 0.114 * b[index + 2];
        sumA += lumA;
        sumB += lumB;
        sumA2 += lumA * lumA;
        sumB2 += lumB * lumB;
        sumAB += lumA * lumB;
      }

      const mse = squareError / (count * 3);
      const psnrDb = mse === 0 ? 99 : 10 * Math.log10((255 * 255) / mse);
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
        width: reference.width,
        height: reference.height,
        pixels: count,
        psnrDb: psnrDb,
        ssim: ssim,
        changedPixelPercent: (changed / count) * 100,
      };
    },
    [referenceUrl, candidateUrl],
  );
}

async function writeReviewPage(metrics) {
  const check =
    metrics.psnrDb >= THRESHOLD.psnrDb &&
    metrics.ssim >= THRESHOLD.ssim &&
    metrics.changedPixelPercent <= THRESHOLD.changedPixelPercent
      ? "critères automatiques satisfaits"
      : "critères automatiques non satisfaits";
  const scope = REVIEW
    ? `<p><strong>Capture de revue complémentaire, non décisionnelle</strong> : ${PYLONS} senseurs, volumes opaques et palette contrastée, 3D Tiles actifs. Elle ne modifie ni le rapport officiel G4 ni son verdict. ${check} à titre indicatif.</p>`
    : TILES3D
      ? `<p>Comparaison CPU stabilisée (référence) et GPU stabilisé (candidat), 1920 × 1080, <strong>fixture 3D Tiles active</strong>, après chargement complet du globe et des tuiles. ${check}.</p>`
      : `<p><strong>Témoin de stabilité du banc, sans 3D Tiles</strong> : ce jeu d'images ne constitue pas la campagne G4 et ne décide pas de la porte. ${check} à titre indicatif.</p>`;
  const html = `<!doctype html>
<html lang="fr">
  <head>
    <meta charset="utf-8" />
    <title>G4 — revue visuelle HIGH</title>
    <style>
      body { font-family: sans-serif; margin: 2rem; color: #222; }
      .images { display: grid; grid-template-columns: 1fr 1fr; gap: 1rem; }
      img { width: 100%; border: 1px solid #ccc; }
      table { border-collapse: collapse; margin: 1rem 0; }
      th, td { border: 1px solid #ccc; padding: 0.4rem 0.8rem; text-align: left; }
    </style>
  </head>
  <body>
    <h1>G4 — revue visuelle de la référence <code>HIGH</code></h1>
    ${scope}
    <table>
      <tr><th>Métrique</th><th>Mesure</th><th>Seuil arrêté avant lecture</th></tr>
      <tr><td>PSNR</td><td>${metrics.psnrDb.toFixed(2)} dB</td><td>≥ 30 dB</td></tr>
      <tr><td>SSIM</td><td>${metrics.ssim.toFixed(4)}</td><td>≥ 0,95</td></tr>
      <tr><td>Pixels éloignés</td><td>${metrics.changedPixelPercent.toFixed(2)} %</td><td>≤ 5 %</td></tr>
    </table>
    <div class="images">
      <figure><figcaption>Référence CPU</figcaption><img src="reference-cpu.png" /></figure>
      <figure><figcaption>Candidat GPU</figcaption><img src="candidate-gpu.png" /></figure>
    </div>
    <h2>Revue humaine à renseigner</h2>
    <ul>
      <li>[ ] Aucune rupture de liseré ni de contour de volume.</li>
      <li>[ ] Aucun artefact d'horizon ou de masque de terrain.</li>
      <li>[ ] Aucune différence d'occlusion 3D Tiles visible.</li>
      <li>[ ] La scène avec 3D Tiles reste acceptable en rendu <code>HIGH</code>.</li>
    </ul>
  </body>
</html>
`;
  let output = html;
  try {
    const { format } = await import("prettier");
    output = await format(html, { parser: "html" });
  } catch {
    // Page lisible même sans Prettier.
  }
  writeFileSync(`${IMAGE_DIR}/review.html`, output, "utf8");
}

async function run() {
  if (browserMode() !== "hardware") {
    throw new Error(
      "La campagne G4 requiert OPEN_SENSOR_POC_GPU=hardware : aucun rendu logiciel.",
    );
  }

  const server = spawn(
    process.execPath,
    [
      "node_modules/vite/bin/vite.js",
      "--port",
      String(PORT),
      "--host",
      "127.0.0.1",
    ],
    { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
  );
  let serverOutput = "";
  server.stdout.on("data", (chunk) => {
    serverOutput += String(chunk);
  });
  server.stderr.on("data", (chunk) => {
    serverOutput += String(chunk);
  });

  let browser;
  try {
    await waitForServer(BASE_URL, 30000);
    browser = await launchPocBrowser();
    const reference = await openBackendPage(browser, "cpu");
    const candidate = await openBackendPage(browser, "gpu");
    const comparisonPage = await browser.newPage({
      viewport: VIEWPORT,
      deviceScaleFactor: 1,
    });
    const metrics = await compareInBrowser(
      comparisonPage,
      reference.dataUrl,
      candidate.dataUrl,
    );
    await comparisonPage.close();

    const software = /swiftshader|llvmpipe|software/i.test(
      candidate.environment.renderer || "",
    );
    const errors = [...reference.errors, ...candidate.errors];
    const automaticOk =
      metrics.psnrDb >= THRESHOLD.psnrDb &&
      metrics.ssim >= THRESHOLD.ssim &&
      metrics.changedPixelPercent <= THRESHOLD.changedPixelPercent;

    // La campagne officielle porte sur le backend du snapshot 3D Tiles : les
    // états `unavailable` / `available` et un proxy de tuiles y sont attendus.
    // Le témoin désactive les tuiles : les deux états doivent alors être `idle`.
    // La revue complémentaire garde les tuiles actives mais ne décide pas de la
    // porte G4 : elle change seulement la lisibilité (peu de senseurs, palette
    // opaque contrastée) dans le navigateur, sans modification de production.
    const withTiles = TILES3D;
    const review = REVIEW;
    const official = withTiles && !review;
    const expectedReferenceState = withTiles ? "unavailable" : "idle";
    const expectedCandidateState = withTiles ? "available" : "idle";
    const referenceStateConform =
      reference.environment.gpuStatus.state === expectedReferenceState;
    const candidateStateConform =
      candidate.environment.gpuStatus.state === expectedCandidateState;
    const tiles3DConform = withTiles
      ? reference.environment.tiles3DProxyCount > 0 &&
        candidate.environment.tiles3DProxyCount > 0 &&
        reference.environment.occlusionOptions.tiles3D === true &&
        candidate.environment.occlusionOptions.tiles3D === true
      : reference.environment.tiles3DProxyCount === 0 &&
        candidate.environment.tiles3DProxyCount === 0 &&
        reference.environment.occlusionOptions.tiles3D === false &&
        candidate.environment.occlusionOptions.tiles3D === false;
    const expectedSensorCount = review ? Number.parseInt(PYLONS, 10) : 100;
    const sensorCountConform = [reference, candidate].every(
      (capture) => capture.environment.sensorCount === expectedSensorCount,
    );
    const opacityConform =
      !OPAQUE ||
      (reference.opaqueForced === true && candidate.opaqueForced === true);
    const protocolOk =
      !software &&
      candidate.environment.webgl2 === true &&
      candidate.environment.timer === true &&
      reference.referenceForced === true &&
      referenceStateConform &&
      candidateStateConform &&
      tiles3DConform &&
      sensorCountConform &&
      opacityConform &&
      errors.length === 0;

    mkdirSync(IMAGE_DIR, { recursive: true });
    writeFileSync(
      `${IMAGE_DIR}/reference-cpu.png`,
      Buffer.from(reference.dataUrl.split(",")[1], "base64"),
    );
    writeFileSync(
      `${IMAGE_DIR}/candidate-gpu.png`,
      Buffer.from(candidate.dataUrl.split(",")[1], "base64"),
    );
    await writeReviewPage(metrics);

    const report = {
      recordedAt: new Date().toISOString(),
      phase: review
        ? `G4 — revue complémentaire — ${PYLONS} senseurs opaques`
        : official
          ? "G4 — campagne officielle — nouvelle référence visuelle HIGH"
          : "G4 — témoin de stabilité du banc — sans 3D Tiles",
      source: "scripts/qualify-visual-g4.mjs",
      scope: review
        ? "revue complémentaire non décisionnelle"
        : official
          ? "campagne officielle G4"
          : "témoin non décisionnel",
      criterion: review
        ? `Aide à la revue humaine : ${PYLONS} senseurs, volumes opaques et palette contrastée, 3D Tiles actifs, mêmes résolution et stabilisation que la campagne G4. Les seuils sont enregistrés à titre indicatif et ne décident pas de la porte G4.`
        : official
          ? "Comparaison CPU stabilisée / GPU stabilisé en 1920x1080, rendu Cesium actif, fixture 3D Tiles active, après tiles3dReady et globe.tilesLoaded. PSNR >= 30 dB, SSIM >= 0,95 et au plus 5 % de pixels dont un canal diffère de plus de 10 sur 255, les trois simultanément."
          : "Témoin de stabilité du banc : mêmes résolution, stabilisation et métriques que la campagne G4, mais fixture 3D Tiles désactivée. Les seuils sont enregistrés à titre indicatif et ne décident pas de la porte G4.",
      threshold: THRESHOLD,
      thresholdFrozenOn: "2026-11-23",
      environment: {
        node: process.version,
        browserExecutable: browserExecutable(),
        browserArguments: browserArguments(),
        renderer: candidate.environment.renderer,
        webgl2: candidate.environment.webgl2,
        timer: candidate.environment.timer,
        canvas: candidate.environment.canvas,
        devicePixelRatio: candidate.environment.devicePixelRatio,
        resolutionScale: candidate.environment.resolutionScale,
        renderQuality: candidate.environment.renderQuality,
      },
      protocol: {
        render: "Cesium actif, boucle pilotée explicitement",
        tiles: withTiles
          ? "fixture 3D Tiles locale active (un proxy attendu sur chaque page)"
          : "fixture 3D Tiles désactivée (?tiles3d=0), aucun proxy attendu",
        stabilization:
          "tiles3dReady, globe.tilesLoaded, immobilité de la caméra et deux observations consécutives de la même version de maillage",
        cpuReference:
          "module interne GpuComputeContext intercepté par le banc : aucun WebGL2 pour le sampler 3D Tiles",
        gpuCandidate: withTiles
          ? "chemin production avec contexte WebGL2 disponible et snapshot GPU actif"
          : "chemin production avec contexte WebGL2 disponible ; aucun snapshot GPU attendu sans tuiles",
        visualAid: review
          ? {
              pylons: Number.parseInt(PYLONS, 10),
              expectedSensors: expectedSensorCount,
              volumes: OPAQUE ? "opaques et contrastés" : "translucides",
              palette: "Okabe-Ito",
              productionChange: false,
              decision: "non décisionnel",
            }
          : null,
        expectedBackendStates: {
          reference: expectedReferenceState,
          candidate: expectedCandidateState,
        },
        images: [
          `${IMAGE_DIR}/reference-cpu.png`,
          `${IMAGE_DIR}/candidate-gpu.png`,
          `${IMAGE_DIR}/review.html`,
        ],
        timingAssertion: false,
        firstFrameAssertion: false,
      },
      captures: {
        reference: {
          backend: "cpu",
          environment: reference.environment,
          errors: reference.errors,
        },
        candidate: {
          backend: "gpu",
          environment: candidate.environment,
          errors: candidate.errors,
        },
      },
      metrics: metrics,
      checks: {
        hardwareRenderer: !software,
        webgl2: candidate.environment.webgl2 === true,
        timer: candidate.environment.timer === true,
        cpuReferenceForced: reference.referenceForced === true,
        referenceStateConform,
        gpuCandidateActive: withTiles ? candidateStateConform : false,
        candidateStateConform,
        tiles3DProxyCount: tiles3DConform,
        sensorCountConform,
        opaqueVolumesConform: opacityConform,
        noPageError: errors.length === 0,
        automaticThresholds: automaticOk,
      },
      verdict: {
        automatic: automaticOk ? "OK" : "KO",
        humanReview: "en attente",
        gateG4: official
          ? automaticOk
            ? "en attente de revue humaine"
            : "KO"
          : review
            ? "non applicable — revue complémentaire"
            : "non applicable — témoin sans 3D Tiles",
      },
    };

    let output = JSON.stringify(report, null, 2) + "\n";
    try {
      const { format } = await import("prettier");
      output = await format(output, { parser: "json" });
    } catch {
      // Rapport lisible même sans Prettier.
    }
    mkdirSync(dirname(REPORT_PATH), { recursive: true });
    writeFileSync(REPORT_PATH, output, "utf8");

    const f = (value) => value.toFixed(2).replace(".", ",");
    console.log(
      review
        ? `G4 — revue complémentaire — ${PYLONS} senseurs opaques\n`
        : official
          ? "G4 — campagne officielle — référence visuelle HIGH\n"
          : "G4 — témoin sans 3D Tiles — stabilité du banc\n",
    );
    console.log(
      `PSNR ${f(metrics.psnrDb)} dB | SSIM ${metrics.ssim.toFixed(4)} | pixels éloignés ${f(metrics.changedPixelPercent)} %`,
    );
    console.log(
      `États backend : référence ${reference.environment.gpuStatus.state} (attendu ${expectedReferenceState}) | candidat ${candidate.environment.gpuStatus.state} (attendu ${expectedCandidateState})`,
    );
    console.log(
      `3D Tiles : ${withTiles ? "actifs" : "désactivés"} | proxy ${reference.environment.tiles3DProxyCount} / ${candidate.environment.tiles3DProxyCount} | senseurs ${reference.environment.sensorCount} / ${candidate.environment.sensorCount}`,
    );
    console.log(
      `Seuils automatiques : ${automaticOk ? "OK" : "KO"} | porte G4 : ${report.verdict.gateG4}`,
    );
    console.log(`Rapport : ${REPORT_PATH}`);
    console.log(`Images : ${IMAGE_DIR}/review.html`);

    if (!protocolOk) {
      throw new Error(
        "Banc G4 invalide : renderer, backend, tuiles ou erreurs de page hors protocole.",
      );
    }
    if (!automaticOk) {
      if (official) {
        throw new Error("G4 échouée : seuils visuels non satisfaits.");
      }
      if (!withTiles && !review) {
        throw new Error(
          "Témoin G4 sans 3D Tiles instable : banc à investiguer.",
        );
      }
      // La revue complémentaire enregistre les métriques sans faire échouer le
      // banc : elle n'est pas une campagne de qualification.
    }
    return report;
  } finally {
    if (browser) {
      await browser.close();
    }
    server.kill("SIGTERM");
    if (serverOutput && process.env.OPEN_SENSOR_G4_DEBUG_SERVER) {
      process.stderr.write(serverOutput);
    }
  }
}

await run();
