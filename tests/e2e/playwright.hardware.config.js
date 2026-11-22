import { defineConfig } from "@playwright/test";
import baseConfig from "./playwright.config.js";

/**
 * Banc de référence P12.0 sur GPU matériel.
 *
 * La configuration automatique force Chromium headless + SwiftShader : elle
 * garantit des tests de rendu reproductibles, mais ne peut pas qualifier un
 * budget matériel. Ce fichier retire ces contraintes sans toucher à la suite
 * automatique.
 *
 * Le navigateur fourni par Playwright est utilisé par défaut. Pour utiliser un
 * Chrome système, définir `PLAYWRIGHT_CHROMIUM_EXECUTABLE`. Des arguments
 * supplémentaires peuvent être fournis via `PLAYWRIGHT_CHROMIUM_ARGS`
 * (séparés par des espaces) : c'est nécessaire sur les machines hybrides où
 * Chromium choisit par défaut le GPU intégré, par exemple
 * `PLAYWRIGHT_CHROMIUM_ARGS="--ozone-platform=x11"` avec les variables
 * `__NV_PRIME_RENDER_OFFLOAD=1` et `__GLX_VENDOR_LIBRARY_NAME=nvidia` pour
 * sélectionner la carte NVIDIA discrète.
 */
export default defineConfig({
  ...baseConfig,
  use: {
    ...baseConfig.use,
    headless: false,
    viewport: { width: 1920, height: 1080 },
    launchOptions: {
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
      args: process.env.PLAYWRIGHT_CHROMIUM_ARGS
        ? process.env.PLAYWRIGHT_CHROMIUM_ARGS.split(/\s+/).filter(Boolean)
        : [],
    },
  },
});
