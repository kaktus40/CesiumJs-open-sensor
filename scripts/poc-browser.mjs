import process from "node:process";
import { chromium } from "@playwright/test";

// Configuration partagée des bancs POC. Le mode par défaut reste SwiftShader
// pour la reproductibilité des rapports archivés. Le mode matériel ouvre un
// Chromium headful et sélectionne la NVIDIA sur les machines hybrides.

const SOFTWARE_ARGUMENTS = ["--use-gl=angle", "--use-angle=swiftshader"];
const HARDWARE_ARGUMENTS = ["--ozone-platform=x11"];
const NVIDIA_ENVIRONMENT = {
  __NV_PRIME_RENDER_OFFLOAD: "1",
  __GLX_VENDOR_LIBRARY_NAME: "nvidia",
};

/**
 * @returns {"software"|"hardware"} Mode sélectionné par l'environnement.
 */
export function browserMode() {
  return process.env.OPEN_SENSOR_POC_GPU === "hardware"
    ? "hardware"
    : "software";
}

/**
 * @returns {string} Binaire Chromium utilisé par les bancs.
 */
export function browserExecutable() {
  return (
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || chromium.executablePath()
  );
}

/**
 * @returns {string[]} Arguments de lancement pour le mode courant.
 */
export function browserArguments() {
  if (browserMode() === "software") {
    return SOFTWARE_ARGUMENTS;
  }
  if (process.env.PLAYWRIGHT_CHROMIUM_ARGS) {
    return process.env.PLAYWRIGHT_CHROMIUM_ARGS.split(/\s+/).filter(Boolean);
  }
  return HARDWARE_ARGUMENTS;
}

/**
 * Construit les options de lancement. Le mode matériel conserve les variables
 * d'environnement de la session et ajoute l'offload NVIDIA, sauf désactivation
 * explicite avec `OPEN_SENSOR_POC_HARDWARE_ENV=0`.
 *
 * @returns {object} Options pour `chromium.launch`.
 */
export function browserLaunchOptions() {
  const executablePath = browserExecutable();
  if (browserMode() === "software") {
    return {
      headless: true,
      executablePath,
      args: browserArguments(),
    };
  }
  const selection =
    process.env.OPEN_SENSOR_POC_HARDWARE_ENV === "0" ? {} : NVIDIA_ENVIRONMENT;
  return {
    headless: false,
    executablePath,
    args: browserArguments(),
    env: { ...process.env, ...selection },
  };
}

/**
 * @returns {Promise<object>} Navigateur lancé dans le mode courant.
 */
export async function launchPocBrowser() {
  return chromium.launch(browserLaunchOptions());
}
