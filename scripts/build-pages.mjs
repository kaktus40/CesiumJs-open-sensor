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

function rewriteRootRelativeLinks(html, prefix = "./") {
  return html
    .replaceAll('href="/index.css"', `href="${prefix}index.css"`)
    .replaceAll('href="/snippets.html"', `href="${prefix}snippets.html"`)
    .replaceAll('href="/api/"', `href="${prefix}api/"`)
    .replaceAll('href="/api/', `href="${prefix}api/`)
    .replaceAll('href="/docs/', `href="${prefix}docs/`)
    .replaceAll('src="/docs/', `src="${prefix}docs/`)
    .replaceAll('href="/prototype/', `href="${prefix}prototype/`)
    .replaceAll('href="/"', `href="${prefix}"`);
}

function rewritePrototypeAssets(content) {
  return rewriteRootRelativeLinks(content, "../")
    .replaceAll("/node_modules/cesium/Build/Cesium/", "../cesium/")
    .replaceAll(
      '"/terrain/3dtiles/tileset.json"',
      '"../terrain/3dtiles/tileset.json"',
    )
    .replaceAll(
      '"/terrain/alps_buildings/tileset.json"',
      '"../terrain/alps_buildings/tileset.json"',
    )
    .replaceAll('"/terrain"', '"../terrain"')
    .replaceAll(
      '"/Specs/fixtures/benchmark-500.czml"',
      '"../Specs/fixtures/benchmark-500.czml"',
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
          16+ sensor &amp; RF antenna factories (<code>conic</code>,
          <code>rectangular</code>, <code>elliptical</code>, <code>sar</code>,
          <code>torus</code>, <code>lidar</code>, <code>dome</code>,
          <code>scanningPair</code>, 5G beamforming, parabolic, omni, Yagi,
          bidirectional, cardioid, MSI/NSMA tables), GPU Mega-Atlas, exact
          occlusion (ellipsoid, Hi-Z terrain, 3D Tiles, glTF), shadow-zone
          analysis <code>analyzeShadowZones()</code>, volumetric calculation
          <code>computeVolume()</code>, and native TypeScript declarations.
        </p>
      </section>

      <section class="scenes" aria-labelledby="titre-demos">
        <h2 id="titre-demos">Interactive Live Demos (WebGL2)</h2>
        <div class="grille">
          <article class="carte">
            <p class="etiquette">All 17 Configurations</p>
            <h3><a href="./prototype/catalog.html">Static Sensor Catalog</a></h3>
            <p class="description">
              All 17 sensor types rendered simultaneously in 1 instanced
              DrawCommand, with Footprint / Viewshed / Heatmap toggle and
              per-sensor volume calculation.
            </p>
            <span class="ouvrir">Open Catalog →</span>
          </article>
          <article class="carte">
            <p class="etiquette">Terrain + 3D Tiles</p>
            <h3><a href="./prototype/pylones.html">Pylons &amp; Occlusion</a></h3>
            <p class="description">
              Alpine quantized-mesh terrain, 3D Tiles buildings, shadow zones,
              N-coverage heatmap, and GPU visibility queries.
            </p>
            <span class="ouvrir">Open Pylons →</span>
          </article>
          <article class="carte">
            <p class="etiquette">RF &amp; r² Attenuation</p>
            <h3><a href="./prototype/antennes.html">RF Antennas</a></h3>
            <p class="description">
              Sectoral, omni, 5G beamforming, parabolic, bidirectional, Yagi,
              and cardioid patterns with native r² attenuation.
            </p>
            <span class="ouvrir">Open Antennas →</span>
          </article>
          <article class="carte">
            <p class="etiquette">500 Sensors + CZML</p>
            <h3><a href="./prototype/stress-500.html">Stress-500 &amp; CZML</a></h3>
            <p class="description">
              500 real-time moving sensors, 50,000 async GPU queries, and
              <code>benchmark-500.czml</code> loading.
            </p>
            <span class="ouvrir">Open Stress-500 →</span>
          </article>
          <article class="carte">
            <p class="etiquette">Phase 2 · Alpine Terrain + IGN 3D Tiles</p>
            <h3><a href="./prototype/los.html">LOS + Viewshed (Alpine)</a></h3>
            <p class="description">
              <code>OpenViewshed</code> (PCF) +
              <code>LineOfSightAnalysis</code> (bicolour rays, elevation
              profile, GeoJSON export) on Alpine quantized-mesh terrain and 1,251
              IGN BD TOPO 3D Tiles buildings.
            </p>
            <span class="ouvrir">Open LOS Demo →</span>
          </article>
        </div>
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

  // Copy runtime sources, CesiumJS assets, fixtures, terrain tiles, and rewritten prototypes
  copyRecursive(path.join(ROOT, "src"), path.join(PAGES_DIR, "src"));
  copyRecursive(
    path.join(ROOT, "node_modules", "cesium", "Build", "Cesium"),
    path.join(PAGES_DIR, "cesium"),
  );
  copyRecursive(
    path.join(ROOT, "Specs", "fixtures"),
    path.join(PAGES_DIR, "Specs", "fixtures"),
  );
  copyRecursive(
    path.join(ROOT, "terrain"),
    path.join(PAGES_DIR, "terrain"),
    (p) => !path.basename(p).startsWith("alps_100km_wgs84.tif"),
  );

  const protoDest = path.join(PAGES_DIR, "prototype");
  fs.mkdirSync(protoDest, { recursive: true });
  for (const entry of fs.readdirSync(path.join(ROOT, "prototype"))) {
    const srcFile = path.join(ROOT, "prototype", entry);
    const dstFile = path.join(protoDest, entry);
    if (entry.endsWith(".html") || entry.endsWith(".js")) {
      const raw = fs.readFileSync(srcFile, "utf8");
      fs.writeFileSync(dstFile, rewritePrototypeAssets(raw), "utf8");
    } else {
      fs.copyFileSync(srcFile, dstFile);
    }
  }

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
