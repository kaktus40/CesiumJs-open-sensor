/**
 * Vérifie les deux chemins de résolution de Cesium dans des processus isolés :
 *
 * - `injected` : injection explicite via `configureCesium()`, sans global navigateur ;
 * - `fallback` : repli sur `window.Cesium`, pour l'usage script-tag historique.
 */

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createTestCesium } from "./cesium-test-double.mjs";

const self = fileURLToPath(import.meta.url);
const mode = process.argv[2];

function assertLibrary(library) {
  if (typeof library.configureCesium !== "function") {
    throw new Error("configureCesium absent de l'import");
  }
  if (typeof library.getCesium !== "function") {
    throw new Error("getCesium absent de l'import");
  }
  if (typeof library.resetCesium !== "function") {
    throw new Error("resetCesium absent de l'import");
  }

  const cesium = library.getCesium();
  if (
    !cesium ||
    typeof cesium.Cartesian3 !== "function" ||
    typeof cesium.Matrix4 !== "function"
  ) {
    throw new Error("Cartesian3 ou Matrix4 absent de l'injection Cesium");
  }
  const sensor = library.DetailedSensor.conic({
    outerHalfAngle: 0.3,
    zMax: 1000.0,
  });
  if (!(sensor.bounds.radius > 0)) {
    throw new Error("BDV invalide sur DetailedSensor.conic");
  }
  sensor.destroy();
}

if (mode === "injected") {
  if ("window" in globalThis) {
    throw new Error("Le mode injected ne doit pas définir window");
  }
  const { configureCesium } = await import("../src/cesium.js");
  configureCesium(createTestCesium());
  assertLibrary(await import("../src/index.js"));
  process.stdout.write(
    "OK import sans global navigateur (injection explicite)\n",
  );
} else if (mode === "fallback") {
  globalThis.window = { Cesium: createTestCesium() };
  assertLibrary(await import("../src/index.js"));
  process.stdout.write("OK import avec repli window.Cesium\n");
} else {
  execFileSync(process.execPath, [self, "injected"], { stdio: "inherit" });
  execFileSync(process.execPath, [self, "fallback"], { stdio: "inherit" });
}
