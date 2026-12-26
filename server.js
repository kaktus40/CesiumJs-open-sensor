import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildJsdoc } from "./scripts/build-jsdoc.mjs";

const PORT = Number(process.env.PORT) || 5173;
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const JSDOC_DIR = path.join(ROOT, "dist", "docs");

function assurerJsdocGeneree() {
  if (!fs.existsSync(path.join(JSDOC_DIR, "index.html"))) {
    buildJsdoc({ silent: true });
  }
}

const MIME = {
  ".html": "text/html",
  ".js": "application/javascript",
  ".mjs": "application/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".czml": "application/vnd.cesium+json",
  ".png": "image/png",
  ".jpg": "image/jpg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".woff": "application/font-woff",
  ".woff2": "application/font-woff2",
  ".ttf": "application/font-ttf",
  ".otf": "application/font-otf",
  ".wasm": "application/wasm",
  ".pdf": "application/pdf",
  ".bin": "application/octet-stream",
};

// Anciennes URL racines : un favori historique doit encore atteindre sa scène.
const ANCIENNES_PAGES = new Set([
  "/pylones.html",
  "/antennes.html",
  "/stress-500.html",
]);

function rediriger(res, destination) {
  res.writeHead(301, { Location: destination });
  res.end();
}

const serveur = http.createServer((req, res) => {
  let pathname;
  let search;
  try {
    const url = new URL(
      req.url,
      `http://${req.headers.host || `localhost:${PORT}`}`,
    );
    pathname = url.pathname;
    search = url.search;
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("400 Bad Request");
    return;
  }

  if (ANCIENNES_PAGES.has(pathname)) {
    rediriger(res, `/prototype${pathname}${search}`);
    return;
  }
  if (pathname === "/prototype" || pathname === "/prototype/") {
    rediriger(res, `/prototype/index.html${search}`);
    return;
  }

  if (pathname === "/api" || pathname === "/api.html") {
    rediriger(res, `/api/${search}`);
    return;
  }

  // `/api/*` sert la documentation JSDoc générée dans `dist/docs/` (générée à
  // la demande si `npm run docs` n'a pas encore été lancé).
  if (pathname.startsWith("/api/")) {
    try {
      assurerJsdocGeneree();
    } catch (err) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`Erreur génération JSDoc : ${err.message}`);
      return;
    }
    const sousChemin =
      pathname === "/api/" ? "index.html" : pathname.slice("/api/".length);
    const cheminDoc = path.resolve(JSDOC_DIR, sousChemin);
    const relatifDoc = path.relative(JSDOC_DIR, cheminDoc);
    if (relatifDoc.startsWith("..") || path.isAbsolute(relatifDoc)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("403 Forbidden");
      return;
    }
    fs.readFile(cheminDoc, (erreur, contenu) => {
      if (erreur) {
        res.writeHead(erreur.code === "ENOENT" ? 404 : 500, {
          "Content-Type": "text/plain; charset=utf-8",
        });
        res.end(
          erreur.code === "ENOENT"
            ? `404 Not Found : ${pathname}`
            : `Erreur serveur : ${erreur.code}`,
        );
        return;
      }
      res.writeHead(200, {
        "Content-Type":
          MIME[path.extname(cheminDoc)] || "application/octet-stream",
        "Cache-Control": "no-store",
      });
      res.end(contenu);
    });
    return;
  }

  // `/` et `/index.html` servent l'accueil ; tout le reste est un fichier du
  // dépôt, les scènes restant sous `/prototype/`.
  const chemin = path.resolve(
    ROOT,
    `.${pathname === "/" ? "/index.html" : pathname}`,
  );
  const relatif = path.relative(ROOT, chemin);
  if (relatif.startsWith("..") || path.isAbsolute(relatif)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("403 Forbidden");
    return;
  }

  fs.readFile(chemin, (erreur, contenu) => {
    if (erreur) {
      res.writeHead(erreur.code === "ENOENT" ? 404 : 500, {
        "Content-Type": "text/plain; charset=utf-8",
      });
      res.end(
        erreur.code === "ENOENT"
          ? `404 Not Found : ${pathname}`
          : `Erreur serveur : ${erreur.code}`,
      );
      return;
    }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(chemin)] || "application/octet-stream",
      "Cache-Control": "no-store",
    });
    res.end(contenu);
  });
});

serveur.on("error", (erreur) => {
  if (erreur.code === "EADDRINUSE") {
    console.error(
      `Port ${PORT} déjà occupé. Arrête l'ancien serveur avant de relancer ` +
        "`npm run start:prototype`.",
    );
  } else {
    console.error(erreur);
  }
  process.exit(1);
});

serveur.listen(PORT, () => {
  console.log(`Accueil : http://localhost:${PORT}/`);
  console.log(`Snippets : http://localhost:${PORT}/snippets.html`);
  console.log(`API (JSDoc) : http://localhost:${PORT}/api/`);
  console.log(`Pylônes : http://localhost:${PORT}/prototype/pylones.html`);
  console.log(`Antennes : http://localhost:${PORT}/prototype/antennes.html`);
  console.log(
    `Stress-500 : http://localhost:${PORT}/prototype/stress-500.html`,
  );
});
