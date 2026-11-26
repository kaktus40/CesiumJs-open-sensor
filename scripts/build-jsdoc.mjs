#!/usr/bin/env node
/**
 * Génère la documentation API HTML via JSDoc dans `dist/docs/` après nettoyage
 * complet du dossier cible (aucun résidu de versions antérieures).
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEST = path.join(ROOT, "dist", "docs");
const JSDOC_BIN = path.join(ROOT, "node_modules", ".bin", "jsdoc");

export function buildJsdoc({ silent = false } = {}) {
  fs.rmSync(DEST, { recursive: true, force: true });
  execFileSync(JSDOC_BIN, ["-c", path.join(ROOT, "jsdoc.json")], {
    cwd: ROOT,
    stdio: silent ? "pipe" : "inherit",
  });
  const indexFile = path.join(DEST, "index.html");
  if (!fs.existsSync(indexFile)) {
    throw new Error(`JSDoc n'a pas généré ${indexFile}`);
  }
  if (!silent) {
    console.log(`JSDoc générée dans ${path.relative(ROOT, DEST)}/`);
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  buildJsdoc();
}
