import http from "http";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const port = 5173;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname);

const mimeTypes = {
  ".html": "text/html",
  ".js": "application/javascript",
  ".mjs": "application/javascript",
  ".cjs": "application/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".woff": "application/font-woff",
  ".woff2": "application/font-woff2",
  ".ttf": "application/font-ttf",
  ".eot": "application/vnd.ms-fontobject",
  ".otf": "application/font-otf",
  ".webp": "image/webp",
  ".czml": "application/vnd.cesium+json",
  ".wasm": "application/wasm",
  ".bin": "application/octet-stream",
};

const server = http.createServer((req, res) => {
  let urlPath = req.url === "/" ? "/prototype/index.html" : req.url;
  // `/prototype` pointe sur l'index récapitulatif ; la scène pylônes historique
  // est servie sous `/prototype/pylones.html`.
  if (urlPath === "/prototype" || urlPath === "/prototype/") {
    res.writeHead(301, { Location: "/prototype/index.html" });
    res.end();
    return;
  }
  // Strip query string.
  const queryIndex = urlPath.indexOf("?");
  if (queryIndex !== -1) {
    urlPath = urlPath.slice(0, queryIndex);
  }
  let filePath = path.join(projectRoot, "." + urlPath);
  // Security: ensure the resolved path stays inside the project root.
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(projectRoot)) {
    res.writeHead(403, { "Content-Type": "text/plain" });
    res.end("403 Forbidden");
    return;
  }
  const ext = path.extname(resolved);
  const contentType = mimeTypes[ext] || "application/octet-stream";

  fs.readFile(resolved, (error, content) => {
    if (error) {
      if (error.code === "ENOENT") {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("404 Not Found: " + urlPath);
      } else {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("Server error: " + error.code);
      }
    } else {
      res.writeHead(200, {
        "Content-Type": contentType,
        "Cache-Control": "no-cache",
      });
      res.end(content);
    }
  });
});

server.listen(port, () => {
  console.log(`Prototype server running at http://localhost:${port}/`);
  console.log(
    `Open http://localhost:${port}/prototype/index.html (index) ` +
      `or /prototype/pylones.html (scène pylônes)`,
  );
});

server.on("error", (e) => {
  if (e.code === "EADDRINUSE") {
    console.log(`Port ${port} already in use. Server already running.`);
  } else {
    console.error(e);
  }
});
