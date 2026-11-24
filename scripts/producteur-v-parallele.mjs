import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { chromium } from "@playwright/test";
import * as prettier from "prettier";

// Capture automatisée du prototype measure-only de parallélisation des tests
// d'occlusion indépendants. Le script ouvre la page dédiée, attend sa promesse
// interne, puis enregistre l'image et le manifeste. Les temps relevés ne sont
// pas un banc décisionnel : le gain intégré reste en attente de la Phase 5.

const IMAGE_PATH =
  process.env.OPEN_SENSOR_PRODUCTEUR_V_PARALLELE ||
  "docs/performance/rendus/producteur-v-parallele.png";
const MANIFESTE_PATH = IMAGE_PATH.replace(/\.png$/, ".json");
const PORT = Number.parseInt(
  process.env.OPEN_SENSOR_PRODUCTEUR_V_PARALLELE_PORT || "5248",
  10,
);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const PAGE_PROTOTYPE = "/prototype/producteur-v-parallele.html";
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

async function mesurer() {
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
    await page.goto(`${BASE_URL}${PAGE_PROTOTYPE}`);
    await page.waitForFunction(
      () => Boolean(window.openProducteurVParallele),
      null,
      { timeout: 60000 },
    );
    const metadonnees = await page.evaluate(async () => {
      await window.openProducteurVParallele.promesse;
      return window.openProducteurVParallele.etat;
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

const { metadonnees, erreurs } = await mesurer();
const manifeste = {
  phase:
    "Prototype measure-only — parallélisation des tests d'occlusion indépendants",
  decisionnel: false,
  image: IMAGE_PATH,
  page: PAGE_PROTOTYPE,
  navigateur: "Chrome",
  arguments: ARGUMENTS,
  environnement: metadonnees,
  erreurs: erreurs.filter((texte) => !texte.includes("404")),
  conclusion:
    "Prototype non décisionnel : lots de rayons indépendants, synthèse déterministe et publication CPU stable. Aucun gain intégré n'est publié ; le banc d'évaluation et la Phase 5 restent en attente.",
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
  `Mesure : ${IMAGE_PATH} | backend ${metadonnees.backendInstance} | ` +
    `${metadonnees.lots} lots · ${metadonnees.rayons} rayons | ` +
    `écart ${metadonnees.comparaison.maxAbsSeqPar} m | ` +
    `version stable ${metadonnees.versionStable}`,
);
console.log(`Manifeste : ${MANIFESTE_PATH}`);
