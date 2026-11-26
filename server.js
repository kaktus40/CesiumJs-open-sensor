import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PORT = 5173;
const ROOT = path.dirname(fileURLToPath(import.meta.url));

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
  console.log(`Pylônes : http://localhost:${PORT}/prototype/pylones.html`);
  console.log(`Antennes : http://localhost:${PORT}/prototype/antennes.html`);
  console.log(
    `Stress-500 : http://localhost:${PORT}/prototype/stress-500.html`,
  );
});
