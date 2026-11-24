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

// Qualification G3 du backend GPU : la page navigateur compare le chemin GPU,
// le chemin CPU G3 témoin et l'oracle indépendant. Aucune mesure de temps,
// aucune assertion e2e : le rapport qualifie l'exactitude avant tout gain G5.

const REPORT_PATH =
  process.env.OPEN_SENSOR_QUERY_GPU_REPORT ||
  "docs/performance/runs/visibility-query-gpu-qualification.json";
const PORT = Number.parseInt(
  process.env.OPEN_SENSOR_QUERY_GPU_PORT || "5182",
  10,
);
const BASE_URL = `http://127.0.0.1:${PORT}`;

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

async function runBrowser() {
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
    const page = await browser.newPage({
      viewport: { width: 1280, height: 720 },
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    await page.goto(`${BASE_URL}/prototype/gpu-qualification.html`, {
      waitUntil: "load",
    });
    await page.waitForFunction(() => window.__gpuQualification, {
      timeout: 300000,
    });
    const result = await page.evaluate(() => ({
      qualification: window.__gpuQualification,
      environment: (() => {
        const gl = document.createElement("canvas").getContext("webgl2");
        const debug = gl && gl.getExtension("WEBGL_debug_renderer_info");
        return {
          userAgent: navigator.userAgent,
          webgl2: Boolean(gl),
          renderer: gl
            ? gl.getParameter(
                debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER,
              )
            : null,
          cesiumVersion: window.Cesium?.VERSION || null,
        };
      })(),
    }));
    result.errors = errors;
    return result;
  } finally {
    if (browser) {
      await browser.close();
    }
    server.kill("SIGTERM");
    if (serverOutput && process.env.OPEN_SENSOR_QUERY_DEBUG_SERVER) {
      process.stderr.write(serverOutput);
    }
  }
}

async function main() {
  if (browserMode() !== "hardware") {
    throw new Error(
      "La qualification GPU requiert OPEN_SENSOR_POC_GPU=hardware.",
    );
  }
  const run = await runBrowser();
  const software = /swiftshader|llvmpipe|software/i.test(
    run.environment.renderer || "",
  );
  if (software || !run.environment.webgl2) {
    throw new Error(
      `Renderer logiciel ou WebGL2 absent, qualification rejetée : ${run.environment.renderer}`,
    );
  }
  if (run.errors.length > 0) {
    throw new Error(
      `Erreurs de page pendant la qualification : ${run.errors.join(" | ")}`,
    );
  }
  const verdict = run.qualification.verdict;
  const accepted =
    verdict.backend === "OK" && verdict.oracle === "OK" && verdict.gpuExercised;
  const report = {
    recordedAt: run.qualification.recordedAt,
    phase: "G3 — exactitude du backend GPU de la requête",
    source: "scripts/qualify-query-gpu.mjs",
    criterion:
      "Zéro désaccord GPU/CPU et GPU/oracle sur les douze scénarios G3 : hit/null, occluded, distance max(1e-3 m, 1e-5 × distance), angles NED 1e-9, facette et beamDistance.",
    environment: {
      node: process.version,
      browserExecutable: browserExecutable(),
      browserArguments: browserArguments(),
      ...run.environment,
    },
    protocol: {
      productionRasterSize: 256,
      oracleRasterSize: 256,
      render: "aucun viewer : contexte WebGL2 de calcul dédié",
      timing: "aucune mesure",
      gpuMustBeExercised: true,
    },
    ...run.qualification,
    accepted: accepted,
  };

  let output = JSON.stringify(report, null, 2) + "\n";
  try {
    const { format } = await import("prettier");
    output = await format(output, { parser: "json" });
  } catch {
    // Rapport lisible même sans Prettier.
  }
  mkdirSync(dirname(REPORT_PATH), { recursive: true });
  writeFileSync(REPORT_PATH, output);

  console.log("Qualification G3 — backend GPU\n");
  console.log(
    `Scénarios : ${report.totals.scenarios} | GPU exercé : ${verdict.gpuExercised} | ` +
      `senseurs GPU : ${report.totals.gpuSensors}`,
  );
  console.log(
    `Écarts GPU/CPU : ${JSON.stringify(report.totals.backendIssues)} | ` +
      `écarts GPU/oracle : ${JSON.stringify(report.totals.oracleIssues)}`,
  );
  console.log(`Rapport : ${REPORT_PATH}`);
  if (!accepted) {
    throw new Error(
      "Qualification GPU échouée : le gain G5 ne peut pas être lu.",
    );
  }
  return report;
}

await main();
