#!/usr/bin/env node
/**
 * Génère un PDF A4 vectoriel pour chaque fichier Markdown du dossier `docs/`
 * (schémas Mermaid rendus en SVG via `mmdc` + formules LaTeX en MathML natif
 * via `pandoc` + impression Chromium via Playwright).
 *
 * Usage :
 *   npm run docs:pdf
 */

import { chromium } from "@playwright/test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOCS_DIR = path.join(ROOT, "docs");

function collectMarkdownFiles(dir, out = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectMarkdownFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      out.push(full);
    }
  }
  return out.sort();
}

function extractTitle(mdContent, fallbackName) {
  const match = mdContent.match(/^#\s+(.+)$/m);
  if (match) {
    return match[1].replace(/[`*_]/g, "").trim();
  }
  return fallbackName;
}

const PRINT_CSS = `
  @page {
    size: A4;
    margin: 16mm 14mm 18mm 14mm;
  }
  * { box-sizing: border-box; }
  body {
    font-family: "Noto Sans", "DejaVu Sans", system-ui, -apple-system, sans-serif;
    font-size: 9.6pt;
    line-height: 1.52;
    color: #18222f;
    max-width: none;
    margin: 0;
    padding: 0;
  }
  header#title-block-header {
    border-bottom: 2.5px solid #0f4c81;
    padding-bottom: 10px;
    margin-bottom: 18px;
  }
  header#title-block-header h1.title {
    font-size: 18pt;
    color: #0f4c81;
    margin: 0;
    line-height: 1.2;
  }
  nav#TOC {
    background: #f4f8fc;
    border: 1px solid #d2e2f2;
    border-left: 4px solid #0f4c81;
    border-radius: 5px;
    padding: 10px 14px;
    margin: 0 0 18px 0;
    font-size: 8.8pt;
  }
  nav#TOC::before {
    content: "Sommaire";
    display: block;
    font-weight: 700;
    color: #0f4c81;
    margin-bottom: 6px;
    font-size: 10pt;
  }
  nav#TOC ul { margin: 2px 0; padding-left: 18px; }
  nav#TOC a { color: #1a4d7a; text-decoration: none; }
  h1 { font-size: 15.5pt; color: #0f4c81; margin-top: 20px; page-break-after: avoid; }
  h2 {
    font-size: 12.8pt;
    color: #0f4c81;
    border-bottom: 1.5px solid #c9ddf0;
    padding-bottom: 4px;
    margin-top: 20px;
    page-break-after: avoid;
  }
  h3 { font-size: 10.8pt; color: #1c3d5a; margin-top: 15px; page-break-after: avoid; }
  h4 { font-size: 9.8pt; color: #2b547e; margin: 10px 0 4px 0; page-break-after: avoid; }
  p { margin: 6px 0; text-align: left; }
  ul, ol { margin: 6px 0 8px 0; padding-left: 20px; }
  li { margin: 2.5px 0; }
  hr { border: none; border-top: 1px solid #d7e2ec; margin: 16px 0; }
  code {
    font-family: "DejaVu Sans Mono", "JetBrains Mono", monospace;
    font-size: 8.3pt;
    background: #eef3f8;
    color: #15314b;
    padding: 1px 4px;
    border-radius: 3px;
  }
  pre {
    background: #f5f8fb;
    border: 1px solid #d6e2ee;
    border-left: 3.5px solid #2b6cb0;
    border-radius: 4px;
    padding: 8px 10px;
    overflow-x: hidden;
    white-space: pre-wrap;
    word-break: break-word;
    font-size: 7.9pt;
    line-height: 1.42;
    break-inside: avoid;
  }
  pre code { background: none; padding: 0; font-size: inherit; }
  table {
    width: 100%;
    border-collapse: collapse;
    margin: 10px 0 14px 0;
    font-size: 8.2pt;
    line-height: 1.38;
    table-layout: auto;
  }
  thead { display: table-header-group; }
  tr { break-inside: avoid; }
  th, td {
    border: 1px solid #c9d6e2;
    padding: 5px 7px;
    vertical-align: top;
    text-align: left;
  }
  th { background: #e9f2fa; color: #0f3b64; font-weight: 700; }
  tbody tr:nth-child(even) { background: #f9fbfd; }
  figure.mermaid-figure {
    margin: 12px 0 16px 0;
    padding: 10px;
    background: #ffffff;
    border: 1px solid #d4e0ec;
    border-radius: 6px;
    text-align: center;
    break-inside: avoid;
  }
  img.mermaid-svg {
    max-width: 100%;
    max-height: 225mm;
    height: auto;
    display: inline-block;
  }
  blockquote {
    margin: 10px 0;
    padding: 7px 12px;
    background: #f6f9fc;
    border-left: 4px solid #6b93b8;
    border-radius: 4px;
  }
  blockquote.callout-important {
    background: #fff8eb;
    border: 1px solid #f2c97d;
    border-left: 4px solid #d97706;
    break-inside: avoid;
  }
  blockquote.callout-important .callout-title {
    font-weight: 700;
    color: #9a4a00;
    margin: 0 0 4px 0;
  }
  math { font-size: 10.2pt; }
  math[display="block"] {
    display: block;
    margin: 10px auto;
    text-align: center;
  }
  a { color: #0f5da8; text-decoration: none; }
`;

async function main() {
  const mdFiles = collectMarkdownFiles(DOCS_DIR);
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "open-sensor-docs-pdf-"),
  );
  const pupCfg = path.join(tmpDir, "puppeteer.json");
  fs.writeFileSync(
    pupCfg,
    JSON.stringify({
      executablePath: "/usr/bin/chromium",
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    }),
  );

  const browser = await chromium.launch({
    executablePath: "/usr/bin/chromium",
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  try {
    const page = await browser.newPage();

    for (let f = 0; f < mdFiles.length; f++) {
      const mdPath = mdFiles[f];
      const rel = path.relative(ROOT, mdPath);
      const pdfPath = mdPath.replace(/\.md$/, ".pdf");
      let md = fs.readFileSync(mdPath, "utf8");
      const title = extractTitle(md, path.basename(mdPath, ".md"));
      const hasManyHeadings = (md.match(/^##\s+/gm) || []).length >= 3;

      let diagramCount = 0;
      md = md.replace(/```mermaid\r?\n([\s\S]*?)```/g, (_match, code) => {
        const idx = diagramCount++;
        const mmdFile = path.join(tmpDir, `doc-${f}-diag-${idx}.mmd`);
        const svgFile = path.join(tmpDir, `doc-${f}-diag-${idx}.svg`);
        fs.writeFileSync(mmdFile, `${code.trim()}\n`, "utf8");
        execFileSync(
          "mmdc",
          [
            "-i",
            mmdFile,
            "-o",
            svgFile,
            "-p",
            pupCfg,
            "-b",
            "white",
            "-t",
            "default",
          ],
          { stdio: "pipe" },
        );
        const svgRaw = fs.readFileSync(svgFile, "utf8");
        const b64 = Buffer.from(svgRaw, "utf8").toString("base64");
        return `\n<figure class="mermaid-figure"><img class="mermaid-svg" alt="Schéma ${idx + 1}" src="data:image/svg+xml;base64,${b64}" /></figure>\n`;
      });

      const processedMd = path.join(tmpDir, `doc-${f}.md`);
      fs.writeFileSync(processedMd, md, "utf8");

      const pandocArgs = [
        processedMd,
        "--from=gfm+tex_math_dollars+raw_html",
        "--to=html5",
        "--math-method=mathml",
        "--standalone",
        "--metadata",
        `title=${title}`,
      ];
      if (hasManyHeadings) {
        pandocArgs.push("--toc", "--toc-depth=3");
      }

      const rawHtml = execFileSync("pandoc", pandocArgs, {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      });

      const finalHtml = rawHtml
        .replace(
          /<blockquote>\s*<p>\[!IMPORTANT\]\s*/g,
          '<blockquote class="callout-important"><p class="callout-title">Point critique</p><p>',
        )
        .replace("</head>", `<style>${PRINT_CSS}</style></head>`);

      const htmlFile = path.join(tmpDir, `doc-${f}.html`);
      fs.writeFileSync(htmlFile, finalHtml, "utf8");

      await page.goto(`file://${htmlFile}`, { waitUntil: "networkidle" });
      await page.pdf({
        path: pdfPath,
        format: "A4",
        printBackground: true,
        displayHeaderFooter: true,
        headerTemplate: `<div style="font-size:7.5pt;color:#64748b;width:100%;padding:0 14mm;display:flex;justify-content:space-between;font-family:sans-serif;"><span>open-sensor v2 (GPGPU-First)</span><span>${rel}</span></div>`,
        footerTemplate:
          '<div style="font-size:7.5pt;color:#64748b;width:100%;padding:0 14mm;display:flex;justify-content:space-between;font-family:sans-serif;"><span>CesiumJS 1.147.0 · Scène 3D</span><span>Page <span class="pageNumber"></span> / <span class="totalPages"></span></span></div>',
        margin: { top: "18mm", bottom: "18mm", left: "14mm", right: "14mm" },
      });

      const kb = (fs.statSync(pdfPath).size / 1024).toFixed(1);
      console.log(
        `[OK] ${path.relative(ROOT, pdfPath)} (${kb} Ko${diagramCount ? `, ${diagramCount} SVG Mermaid` : ""})`,
      );
    }
  } finally {
    await browser.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
