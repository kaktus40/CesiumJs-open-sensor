#!/usr/bin/env node
/**
 * Assemble le site statique de documentation destiné à GitHub Pages dans
 * `dist/pages/` :
 * - `index.html` (portail d'accueil documentation : Snippets, JSDoc, PDFs)
 * - `snippets.html` (chemins réécrits en relatif pour fonctionner sous `/<repo>/`)
 * - `api/` (JSDoc fraîchement générée via `buildJsdoc()`)
 * - `docs/screenshots/` (PNG) & `docs/` (PDF)
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildJsdoc } from "./build-jsdoc.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PAGES_DIR = path.join(ROOT, "dist", "pages");

function copyRecursive(src, dest, filter = () => true) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry), filter);
    }
  } else if (filter(src)) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function rewriteRootRelativeLinks(html) {
  return html
    .replaceAll('href="/index.css"', 'href="./index.css"')
    .replaceAll('href="/snippets.html"', 'href="./snippets.html"')
    .replaceAll('href="/api/"', 'href="./api/"')
    .replaceAll('href="/api/', 'href="./api/')
    .replaceAll('href="/docs/', 'href="./docs/')
    .replaceAll('src="/docs/', 'src="./docs/')
    .replaceAll('href="/"', 'href="./"')
    .replaceAll(
      'href="/prototype/pylones.html"',
      'href="https://github.com/kaktus40/CesiumJs-open-sensor#prototypes--pages-locales-npm-run-startprototype"',
    )
    .replaceAll(
      'href="/prototype/antennes.html"',
      'href="https://github.com/kaktus40/CesiumJs-open-sensor#prototypes--pages-locales-npm-run-startprototype"',
    )
    .replaceAll(
      'href="/prototype/stress-500.html"',
      'href="https://github.com/kaktus40/CesiumJs-open-sensor#prototypes--pages-locales-npm-run-startprototype"',
    );
}

function buildPagesIndexHtml() {
  return `<!doctype html>
<html lang="fr">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta
      name="description"
      content="Documentation en ligne de cesiumjs-open-sensor v2 (GPGPU-First) : JSDoc, snippets illustrés et guides PDF."
    />
    <title>cesiumjs-open-sensor — Documentation &amp; API</title>
    <link href="./index.css" rel="stylesheet" />
  </head>
  <body>
    <main class="accueil">
      <header class="en-tete">
        <div class="marque">
          <span aria-hidden="true">◈</span> cesiumjs-open-sensor
        </div>
        <nav aria-label="Documentation">
          <a href="./snippets.html">Snippets</a>
          <a href="./api/">API (JSDoc)</a>
          <a href="./docs/architecture-et-algorithmes.pdf">Architecture (PDF)</a>
          <a href="https://www.npmjs.com/package/cesiumjs-open-sensor">npm</a>
          <a href="https://github.com/kaktus40/CesiumJs-open-sensor">GitHub</a>
        </nav>
      </header>

      <section class="presentation">
        <p class="sur-titre">
          cesiumjs-open-sensor · GPGPU-First · CesiumJS 1.147 (scène 3D)
        </p>
        <h1>Le volume de ce que vos senseurs voient, calculé sur GPU.</h1>
        <p class="introduction">
          11 fabriques de senseurs et d’antennes RF (5G beamforming, paraboles
          FH, omni, Yagi, bi-directionnelles, cardioïdes, diagrammes MSI),
          Méga-Atlas GPU, occlusion exacte (ellipsoïde, relief Hi-Z, 3D Tiles,
          glTF), analyse de zones d’ombre <code>analyzeShadowZones()</code> et
          déclarations TypeScript natives.
        </p>
      </section>

      <section class="scenes" aria-labelledby="titre-doc">
        <h2 id="titre-doc">Documentation en ligne</h2>
        <div class="grille">
          <article class="carte">
            <p class="etiquette">Recettes &amp; Captures</p>
            <h3><a href="./snippets.html">Snippets illustrés</a></h3>
            <p class="description">
              7 extraits copiables (WebGL2, Heatmap, 3D Tiles, antennes r²,
              omni, CZML, zones d’ombre) accompagnés de captures WebGL2 réelles.
            </p>
            <span class="ouvrir">Voir les snippets →</span>
          </article>
          <article class="carte">
            <p class="etiquette">JSDoc générée</p>
            <h3><a href="./api/">Référence API (JSDoc)</a></h3>
            <p class="description">
              Tous les modules, classes <code>DetailedSensor</code>,
              <code>SensorManager</code>, kernels GPGPU et code source
              naviguable.
            </p>
            <span class="ouvrir">Ouvrir la JSDoc →</span>
          </article>
          <article class="carte">
            <p class="etiquette">Guide PDF A4</p>
            <h3>
              <a href="./docs/architecture-et-algorithmes.pdf"
                >Architecture &amp; Algorithmes</a
              >
            </h3>
            <p class="description">
              Guide pédagogique complet avec schémas Mermaid vectoriels,
              formules MathML, pseudo-code et sources scientifiques.
            </p>
            <span class="ouvrir">Télécharger le PDF →</span>
          </article>
          <article class="carte">
            <p class="etiquette">PDF API &amp; CZML</p>
            <h3>
              <a href="./docs/api/open-sensor-api.pdf">Référence API (PDF)</a>
            </h3>
            <p class="description">
              Synthèse imprimable de l’API publique, du schéma CZML V2 et des
              benchmarks v1 vs v2.
            </p>
            <span class="ouvrir">Ouvrir le PDF →</span>
          </article>
        </div>
        <p class="etat">
          Installation : <code>npm install cesiumjs-open-sensor cesium</code> ·
          Prototypes interactifs locaux : <code>npm run start:prototype</code>.
        </p>
      </section>

      <footer>
        <p>Apache-2.0 · GitHub Pages · cesiumjs-open-sensor</p>
      </footer>
    </main>
  </body>
</html>
`;
}

export function buildPages() {
  buildJsdoc({ silent: true });
  fs.rmSync(PAGES_DIR, { recursive: true, force: true });
  fs.mkdirSync(PAGES_DIR, { recursive: true });

  fs.writeFileSync(
    path.join(PAGES_DIR, "index.html"),
    buildPagesIndexHtml(),
    "utf8",
  );
  fs.copyFileSync(
    path.join(ROOT, "index.css"),
    path.join(PAGES_DIR, "index.css"),
  );

  const snippetsRaw = fs.readFileSync(path.join(ROOT, "snippets.html"), "utf8");
  fs.writeFileSync(
    path.join(PAGES_DIR, "snippets.html"),
    rewriteRootRelativeLinks(snippetsRaw),
    "utf8",
  );

  copyRecursive(path.join(ROOT, "dist", "docs"), path.join(PAGES_DIR, "api"));
  copyRecursive(
    path.join(ROOT, "docs", "screenshots"),
    path.join(PAGES_DIR, "docs", "screenshots"),
    (p) => p.endsWith(".png"),
  );
  copyRecursive(path.join(ROOT, "docs"), path.join(PAGES_DIR, "docs"), (p) =>
    p.endsWith(".pdf"),
  );

  // Empêche Jekyll de filtrer les fichiers commençant par `_`
  fs.writeFileSync(path.join(PAGES_DIR, ".nojekyll"), "", "utf8");
  console.log("Site GitHub Pages assemblé dans dist/pages/");
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  buildPages();
}
