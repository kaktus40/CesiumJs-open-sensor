import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { chromium } from "@playwright/test";
import * as prettier from "prettier";

// Premier rendu visuel du producteur de V avec le backend de production. Le
// script pilote le prototype existant, sans option publique ni modification du
// visualiseur : la détection interne choisit WebGPU, le noyau WGSL calcule V,
// le maillage est publié au CPU puis Cesium dessine le volume. La capture est
// un artefact de démonstration, pas une mesure décisionnelle.

const IMAGE_PATH =
  process.env.OPEN_SENSOR_PRODUCTEUR_V_RENDU ||
  "docs/performance/rendus/producteur-v-premier-rendu.png";
const MANIFESTE_PATH = IMAGE_PATH.replace(/\.png$/, ".json");
const PORT = Number.parseInt(
  process.env.OPEN_SENSOR_PRODUCTEUR_V_PORT || "5247",
  10,
);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const CHROME = "/usr/bin/google-chrome-stable";
const ARGUMENTS = [
  "--ozone-platform=x11",
  "--enable-unsafe-webgpu",
  "--enable-features=Vulkan",
  "--no-sandbox",
];
const SENSEURS = 9;
const LOD = 0;
const FRAMES_MAX = 24;

function attendreServeur(url, timeoutMs) {
  const limite = Date.now() + timeoutMs;
  return new Promise((resoudre, rejeter) => {
    const tentative = async () => {
      try {
        const reponse = await fetch(url);
        if (reponse.ok) {
          resoudre();
          return;
        }
      } catch {
        // Le serveur n'est pas encore prêt.
      }
      if (Date.now() >= limite) {
        rejeter(
          new Error(`Serveur indisponible après ${timeoutMs} ms : ${url}`),
        );
        return;
      }
      setTimeout(tentative, 150);
    };
    tentative();
  });
}

async function rendre() {
  const serveur = spawn(
    process.execPath,
    [
      "node_modules/vite/bin/vite.js",
      "--config",
      "scripts/producteur-v-vite.config.mjs",
      "--port",
      String(PORT),
      "--host",
      "127.0.0.1",
    ],
    { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
  );
  let navigateur;
  try {
    await attendreServeur(BASE_URL, 30000);
    navigateur = await chromium.launch({
      executablePath: CHROME,
      headless: false,
      args: ARGUMENTS,
    });
    const page = await navigateur.newPage({
      viewport: { width: 1600, height: 900 },
    });
    const erreurs = [];
    page.on("pageerror", (erreur) => erreurs.push(String(erreur)));
    page.on("console", (message) => {
      if (message.type() === "error") {
        erreurs.push(message.text());
      }
    });
    await page.goto(`${BASE_URL}/prototype/index.html?tiles3d=0`);
    await page.waitForFunction(
      () => window.openSensorPrototype && window.Cesium,
      null,
      { timeout: 60000 },
    );

    const metadonnees = await page.evaluate(
      async ({ senseurs, lod, framesMax }) => {
        const {
          Cartesian3,
          Color,
          HeadingPitchRange,
          Math: CesiumMath,
          Matrix4,
        } = window.Cesium;
        const { DetailedSensor } = await import("/src/core/DetailedSensor.js");
        const { DetailedSensorVolume } =
          await import("/src/DetailedSensorVolume.js");
        const { SensorManager } = await import("/src/core/SensorManager.js");

        const viewer = window.openSensorPrototype.viewer;
        viewer.useDefaultRenderLoop = false;
        viewer.scene.requestRenderMode = false;
        while (viewer.scene.primitives.length > 0) {
          viewer.scene.primitives.remove(viewer.scene.primitives.get(0));
        }
        viewer.entities.removeAll();

        const origine = Cartesian3.fromDegrees(-75.0, 40.0, 12000.0);
        viewer.camera.lookAt(
          origine,
          new HeadingPitchRange(
            CesiumMath.toRadians(25.0),
            CesiumMath.toRadians(-25.0),
            200000.0,
          ),
        );

        const occulteur = viewer.entities.add({
          id: "producteur-v-rendu-occluder",
          position: Cartesian3.fromDegrees(-75.0, 40.0, 9000.0),
          ellipsoid: {
            radii: new Cartesian3(5000.0, 5000.0, 5000.0),
            material: Color.RED.withAlpha(0.8),
          },
        });

        const manager = new SensorManager();
        manager.addOccluder(occulteur);
        manager.setCamera(viewer.camera);
        const capteurs = [];
        const volumes = [];
        const couleurs = [
          Color.CYAN.withAlpha(0.35),
          Color.ORANGE.withAlpha(0.35),
        ];
        for (let index = 0; index < senseurs; index++) {
          const colonne = index % 3;
          const ligne = Math.floor(index / 3);
          const position = Cartesian3.add(
            origine,
            new Cartesian3((colonne - 1) * 11000.0, (1 - ligne) * 11000.0, 0.0),
            new Cartesian3(),
          );
          const capteur = DetailedSensor.conic({
            id: `producteur-v-rendu-${index}`,
            zMin: 0.0,
            zMax: 30000.0,
            maximumRadius: 30000.0,
            modelMatrix: Matrix4.fromTranslation(position),
            outerHalfAngle: 0.3,
            lod,
            color: couleurs[index % couleurs.length],
            showIntersection: true,
            intersectionColor: Color.YELLOW,
            intersectionWidth: 2.0,
          });
          capteur.setOcclusionOptions({
            ellipsoid: true,
            terrain: false,
            tiles3D: false,
          });
          manager.addSensor(capteur);
          capteurs.push(capteur);
          volumes.push(
            new DetailedSensorVolume({ sensor: capteur, scene: viewer.scene }),
          );
        }

        await manager._computeBackendReady;
        let frames = 0;
        for (; frames < framesMax; frames++) {
          await new Promise((resoudre) => requestAnimationFrame(resoudre));
          manager.update(Infinity);
          for (const volume of volumes) {
            volume.sync();
          }
          viewer.render();
          if (
            capteurs.every((capteur) => capteur.getMeshVersion() >= 0) &&
            volumes.every((volume) => Boolean(volume._primitive))
          ) {
            frames++;
            break;
          }
        }
        for (let image = 0; image < 4; image++) {
          await new Promise((resoudre) => requestAnimationFrame(resoudre));
          viewer.render();
        }

        const resultat = {
          backendDetecte: manager._computeBackend.niveau,
          backendInstance: manager._computeInstance
            ? manager._computeInstance.niveau
            : "cpu",
          deviceWebgpu: Boolean(manager._computeBackend.webgpu?.device),
          levels: capteurs.map((capteur) => capteur.getMeshVersion()),
          triangleCount: capteurs[0].getMesh().triangleCount,
          replis: capteurs.reduce(
            (total, capteur) => total + capteur._gpuFallbacks,
            0,
          ),
          frames,
          canvas: `${viewer.scene.canvas.width}x${viewer.scene.canvas.height}`,
          cameraHeight: viewer.camera.positionCartographic.height,
        };
        return resultat;
      },
      { senseurs: SENSEURS, lod: LOD, framesMax: FRAMES_MAX },
    );

    const image = join(process.cwd(), IMAGE_PATH);
    mkdirSync(dirname(image), { recursive: true });
    await page.locator("#cesiumContainer canvas").screenshot({ path: image });
    return { metadonnees, erreurs };
  } finally {
    if (navigateur) {
      await navigateur.close();
    }
    serveur.kill("SIGTERM");
  }
}

const { metadonnees, erreurs } = await rendre();
const manifeste = {
  phase: "Premier rendu — producteur de V avec backend de production",
  decisionnel: false,
  image: IMAGE_PATH,
  navigateur: "Chrome",
  arguments: ARGUMENTS,
  environnement: metadonnees,
  erreurs: erreurs.filter((texte) => !texte.includes("404")),
  conclusion:
    "Démonstration visuelle du calcul WebGPU de V et de la publication CPU avant upload Cesium. Aucun gain intégré n'est publié et le banc d'évaluation sera précisé ultérieurement.",
};
const chemin = join(process.cwd(), MANIFESTE_PATH);
mkdirSync(dirname(chemin), { recursive: true });
const contenu = await prettier.format(
  `${JSON.stringify(manifeste, null, 2)}\n`,
  {
    parser: "json",
  },
);
writeFileSync(chemin, contenu, "utf8");
console.log(
  `Rendu : ${IMAGE_PATH} | backend ${metadonnees.backendInstance} | versions ${metadonnees.levels.join(",")} | replis ${metadonnees.replis}`,
);
console.log(`Manifeste : ${MANIFESTE_PATH}`);
