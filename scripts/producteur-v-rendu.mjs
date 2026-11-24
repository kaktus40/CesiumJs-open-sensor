import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { chromium } from "@playwright/test";
import * as prettier from "prettier";

// Capture automatisée de la page de démonstration du producteur de V. Le script
// n'injecte aucune scène : il ouvre `prototype/producteur-v-rendu.html`, attend
// que sa promesse interne se résolve, puis enregistre l'état et l'image. La
// capture est un artefact de démonstration, pas une mesure décisionnelle.

const IMAGE_PATH =
  process.env.OPEN_SENSOR_PRODUCTEUR_V_RENDU ||
  "docs/performance/rendus/producteur-v-premier-rendu.png";
const MANIFESTE_PATH = IMAGE_PATH.replace(/\.png$/, ".json");
const PORT = Number.parseInt(
  process.env.OPEN_SENSOR_PRODUCTEUR_V_PORT || "5247",
  10,
);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const PAGE_DEMONSTRATION = "/prototype/producteur-v-rendu.html";
const CHROME = "/usr/bin/google-chrome-stable";
const ARGUMENTS = [
  "--ozone-platform=x11",
  "--enable-unsafe-webgpu",
  "--enable-features=Vulkan",
  "--no-sandbox",
];

function attendreServeur(url, timeoutMs) {
  const limite = Date.now() + timeoutMs;
  return new Promise((resoudre, rejeter) => {
    const tentative = async () => {
      try {
        const reponse = await fetch(url);
        if (reponse.ok) {
          resoudre();
          return;
        }
      } catch {
        // Le serveur n'est pas encore prêt.
      }
      if (Date.now() >= limite) {
        rejeter(
          new Error(`Serveur indisponible après ${timeoutMs} ms : ${url}`),
        );
        return;
      }
      setTimeout(tentative, 150);
    };
    tentative();
  });
}

async function rendre() {
  const serveur = spawn(
    process.execPath,
    [
      "node_modules/vite/bin/vite.js",
      "--config",
      "scripts/producteur-v-vite.config.mjs",
      "--port",
      String(PORT),
      "--host",
      "127.0.0.1",
    ],
    { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
  );
  let navigateur;
  try {
    await attendreServeur(BASE_URL, 30000);
    navigateur = await chromium.launch({
      executablePath: CHROME,
      headless: false,
      args: ARGUMENTS,
    });
    const page = await navigateur.newPage({
      viewport: { width: 1600, height: 900 },
    });
    const erreurs = [];
    page.on("pageerror", (erreur) => erreurs.push(String(erreur)));
    page.on("console", (message) => {
      if (message.type() === "error") {
        erreurs.push(message.text());
      }
    });
    await page.goto(`${BASE_URL}${PAGE_DEMONSTRATION}`);
    await page.waitForFunction(
      () => Boolean(window.openProducteurVRendu),
      null,
      { timeout: 60000 },
    );
    const metadonnees = await page.evaluate(async () => {
      await window.openProducteurVRendu.promesse;
      return window.openProducteurVRendu.etat;
    });

    const image = join(process.cwd(), IMAGE_PATH);
    mkdirSync(dirname(image), { recursive: true });
    await page.locator("#cesiumContainer canvas").screenshot({ path: image });
    return { metadonnees, erreurs };
  } finally {
    if (navigateur) {
      await navigateur.close();
    }
    serveur.kill("SIGTERM");
  }
}

const { metadonnees, erreurs } = await rendre();
const manifeste = {
  phase: "Premier rendu — producteur de V avec backend de production",
  decisionnel: false,
  image: IMAGE_PATH,
  page: PAGE_DEMONSTRATION,
  navigateur: "Chrome",
  arguments: ARGUMENTS,
  environnement: metadonnees,
  erreurs: erreurs.filter((texte) => !texte.includes("404")),
  conclusion:
    "Démonstration visuelle du calcul WebGPU de V et de la publication CPU avant upload Cesium. Aucun gain intégré n'est publié et le banc d'évaluation sera précisé ultérieurement.",
};
const chemin = join(process.cwd(), MANIFESTE_PATH);
mkdirSync(dirname(chemin), { recursive: true });
const contenu = await prettier.format(
  `${JSON.stringify(manifeste, null, 2)}\n`,
  {
    parser: "json",
  },
);
writeFileSync(chemin, contenu, "utf8");
console.log(
  `Rendu : ${IMAGE_PATH} | backend ${metadonnees.backendInstance} | versions ${metadonnees.versions.join(",")} | replis ${metadonnees.replis}`,
);
console.log(`Manifeste : ${MANIFESTE_PATH}`);
