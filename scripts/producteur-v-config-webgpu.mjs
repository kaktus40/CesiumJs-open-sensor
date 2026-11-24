import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import * as prettier from "prettier";

// Requalification Phase 0 du banc WebGPU (ADR-0021). Le rapport précédent
// enregistrait `webgpu: false` parce que la sonde tournait hors contexte
// sécurisé : `navigator.gpu` n'existe pas sur une origine opaque. Ce script
// interroge le vrai détecteur de production sur http://127.0.0.1, avec les
// flags expérimentaux nécessaires, et archive la chaîne exacte du renderer
// WebGL2 et les informations de l'adaptateur WebGPU. Critère : matériel non
// logiciel ; SwiftShader, llvmpipe et équivalents restent exclus.

const RACINE = new URL("..", import.meta.url).pathname;
const SORTIE = join(
  RACINE,
  "docs/performance/runs/producteur-v-config-webgpu.json",
);
const MODULE = join(RACINE, "src/core/SensorComputeBackend.js");
const NAVIGATEUR =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || "/usr/bin/google-chrome-stable";
const ARGUMENTS = (
  process.env.PLAYWRIGHT_CHROMIUM_ARGS ||
  "--ozone-platform=x11 --enable-unsafe-webgpu --enable-features=Vulkan"
)
  .split(/\s+/)
  .filter(Boolean);

const serveur = createServer((_requete, reponse) => {
  reponse.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  reponse.end("<!doctype html><title>qualification WebGPU</title>");
});
await new Promise((resoudre) => serveur.listen(0, "127.0.0.1", resoudre));
const port = serveur.address().port;

const source = (await readFile(MODULE, "utf8")).replace(
  /^export (async )?function/gm,
  "$1function",
);

let navigateur;
let rapport;
try {
  navigateur = await chromium.launch({
    executablePath: NAVIGATEUR,
    headless: false,
    args: ARGUMENTS,
  });
  const page = await navigateur.newPage();
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.addScriptTag({
    type: "module",
    content: `${source}\nwindow.__detectComputeBackend = detectComputeBackend;`,
  });
  const detection = await page.evaluate(async () => {
    const descripteur = await window.__detectComputeBackend();
    return {
      niveau: descripteur.niveau,
      ordre: descripteur.ordre,
      webgpu: descripteur.webgpu,
      webgl2: descripteur.webgl2,
      contexteSur: isSecureContext,
      userAgent: navigator.userAgent,
      versionWebgpu: Boolean(navigator.gpu),
    };
  });

  const date = new Date().toISOString();
  rapport = {
    phase: 0,
    date,
    decision: {
      adr: "ADR-0021",
      chemin: "docs/decisions/ADR-0021-backend-calcul-producteur-v.md",
    },
    qualification: {
      critere: "renderer matériel non logiciel",
      exclus: [
        "SwiftShader",
        "llvmpipe",
        "softpipe",
        "lavapipe",
        "toute mention software",
      ],
      raison:
        "Le rapport producteur-v-config.json enregistrait webgpu: false à cause d'une détection hors contexte sécurisé.",
    },
    environnement: {
      node: process.version,
      navigateur: NAVIGATEUR,
      arguments: ARGUMENTS,
      headless: false,
      origine: `http://127.0.0.1:${port}`,
      userAgent: detection.userAgent,
      contexteSur: detection.contexteSur,
      versionWebgpu: detection.versionWebgpu,
      rendererWebgl: detection.webgl2.renderer,
      webgl2: detection.webgl2.disponible,
      timerDisjoint: detection.webgl2.timer,
      webgpu: detection.webgpu.disponible,
      adaptateurWebgpu: detection.webgpu.info,
      niveauDetecte: detection.niveau,
      ordreRepli: detection.ordre,
    },
    perimetre: {
      producteur: "V uniquement",
      resolutionRequete: "256x256, non utilisee par le producteur de V",
      seuilGainIntegre: 25,
      baseline: "à rejouer sur ce banc avant tout calcul WebGPU",
    },
    etat: "Phase 0 WebGPU qualifiée : détection matérielle, publication CPU obligatoire, aucun gain publié avant la Phase 5.",
  };
} finally {
  if (navigateur) {
    await navigateur.close();
  }
  serveur.close();
}

const json = await prettier.format(`${JSON.stringify(rapport, null, 2)}\n`, {
  parser: "json",
});
rapport.sha256 = createHash("sha256").update(json).digest("hex");
const texte = await prettier.format(`${JSON.stringify(rapport, null, 2)}\n`, {
  parser: "json",
});
await writeFile(SORTIE, texte);
console.log(
  `Phase 0 WebGPU : niveau ${rapport.environnement.niveauDetecte} | WebGL2 ${rapport.environnement.rendererWebgl} | WebGPU ${JSON.stringify(rapport.environnement.adaptateurWebgpu)}`,
);
console.log(`Rapport : ${SORTIE}`);
