/**
 * Web Worker entry point for offloading 3D Tiles (`b3dm` / `glb` / `cmpt`)
 * parsing and meshopt/Draco decompression off the main UI thread.
 *
 * @module gpu/Tiles3dParserWorker
 */

import { parseB3dmTrianglesAsync } from "./Tiles3dParser.js";

globalThis.onmessage = async (event) => {
  const { id, buffer, options } = event.data || {};
  try {
    const parsed = await parseB3dmTrianglesAsync(buffer, options);
    const transfer = parsed.triangles?.buffer ? [parsed.triangles.buffer] : [];
    globalThis.postMessage({ id, ok: true, result: parsed }, transfer);
  } catch (err) {
    globalThis.postMessage({
      id,
      ok: false,
      error: err?.message || String(err),
    });
  }
};
