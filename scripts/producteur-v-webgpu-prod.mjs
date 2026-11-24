import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { firefox } from "@playwright/test";
import * as prettier from "prettier";

// Mesure exploratoire du backend WebGPU de production (ADR-0021), sur le
// navigateur Firefox où WebGPU est disponible. Le rapport est strictement
// measure-only : `decisionnel: false`, aucun gain intégré publié avant la
// Phase 5. Le producteur calcule V avec le noyau WGSL, publie le maillage au
// CPU, puis le volume construit son primitive et Cesium rend effectivement la
// scène. Aucun buffer n'est partagé avec `scene.context`.

const PROTOCOLE_PATH =
  "docs/performance/protocole-producteur-v-measure-only.md";
const CONFIG_PATH = "docs/performance/runs/producteur-v-config-webgpu.json";
const RAPPORT_PATH =
  process.env.OPEN_SENSOR_PRODUCTEUR_V_WEBGPU ||
  "docs/performance/runs/producteur-v-webgpu-production.json";
const PORT = Number.parseInt(
  process.env.OPEN_SENSOR_PRODUCTEUR_V_PORT || "5244",
  10,
);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const SENSOR_COUNTS = [1, 100, 400, 500];
const LODS = [2, 1, 0];
const EXECUTIONS = 3;
const FRAMES = 24;
const RENDER_FRAMES = 6;
const METRIQUES = [
  "soumissionMs",
  "publicationMs",
  "readbackMs",
  "empreinteMs",
  "uploadMs",
  "cpuParImageMs",
  "fpsMoyen",
  "fpsMinimum",
];
const LOGICIEL = /swiftshader|llvmpipe|softpipe|lavapipe|software/i;
const PREFERENCES = {
  "dom.webgpu.enabled": true,
  "gfx.webrender.all": true,
};

function sha256(texte) {
  return createHash("sha256").update(texte, "utf8").digest("hex");
}

function waitForServer(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = async () => {
      try {
        const response = await fetch(url);
        if (response.ok) {
          resolve();
          return;
        }
      } catch {
        // Le serveur n'est pas encore prêt.
      }
      if (Date.now() >= deadline) {
        reject(
          new Error(`Serveur indisponible après ${timeoutMs} ms : ${url}`),
        );
        return;
      }
      setTimeout(attempt, 150);
    };
    attempt();
  });
}

function synthetiser(valeurs) {
  const triees = [...valeurs].sort((a, b) => a - b);
  return {
    executions: triees.length,
    min: triees[0],
    mediane: triees[Math.floor(triees.length / 2)],
    max: triees[triees.length - 1],
  };
}

async function mesurer() {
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
    await waitForServer(BASE_URL, 30000);
    navigateur = await firefox.launch({
      headless: false,
      firefoxUserPrefs: PREFERENCES,
    });
    const page = await navigateur.newPage({
      viewport: { width: 1920, height: 1080 },
    });
    await page.goto(`${BASE_URL}/prototype/pylones.html?tiles3d=0`);
    await page.waitForFunction(
      () => window.openSensorPrototype && window.Cesium,
      null,
      { timeout: 60000 },
    );

    return await page.evaluate(
      async ({ sensorCounts, lods, executions, frames, renderFrames }) => {
        const { Cartesian3, Color, Math: CesiumMath, Matrix4 } = window.Cesium;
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

        const canvas = viewer.scene.canvas;
        const gl = document.createElement("canvas").getContext("webgl2");
        const debug = gl && gl.getExtension("WEBGL_debug_renderer_info");
        const timer = gl && gl.getExtension("EXT_disjoint_timer_query_webgl2");
        let adaptateurWebgpu = null;
        if (navigator.gpu) {
          const adaptateur = await navigator.gpu.requestAdapter();
          adaptateurWebgpu = adaptateur
            ? {
                vendor: adaptateur.info?.vendor ?? null,
                architecture: adaptateur.info?.architecture ?? null,
              }
            : null;
        }
        const environnement = {
          userAgent: navigator.userAgent,
          navigateur: "firefox",
          renderer: gl
            ? gl.getParameter(
                debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER,
              )
            : null,
          webgl2: Boolean(gl),
          timer: Boolean(timer),
          canvas: `${canvas.width}x${canvas.height}`,
          cesiumVersion: window.Cesium.VERSION || null,
          versionWebgpu: Boolean(navigator.gpu),
          adaptateurWebgpu,
          deviceWebgpu: false,
        };

        const origine = Cartesian3.fromDegrees(-75.0, 40.0, 12000.0);
        const up = Cartesian3.normalize(origine, new Cartesian3());
        const eye = Cartesian3.add(
          origine,
          Cartesian3.multiplyByScalar(up, 300000.0, new Cartesian3()),
          new Cartesian3(),
        );
        viewer.camera.setView({
          destination: eye,
          orientation: {
            heading: 0.0,
            pitch: -CesiumMath.PI_OVER_TWO,
            roll: 0.0,
          },
        });
        const occulteur = viewer.entities.add({
          id: "producteur-v-webgpu-occluder",
          position: Cartesian3.fromDegrees(-75.0, 40.0, 8000.0),
          ellipsoid: {
            radii: new Cartesian3(4000.0, 4000.0, 4000.0),
            material: Color.RED,
          },
        });

        const resultatsParExecution = [];
        for (let execution = 0; execution < executions; execution++) {
          const enregistrements = [];
          for (const lod of lods) {
            for (const count of sensorCounts) {
              const manager = new SensorManager();
              manager.addOccluder(occulteur);
              const sensors = [];
              const volumes = [];
              for (let i = 0; i < count; i++) {
                const position = Cartesian3.add(
                  origine,
                  new Cartesian3(
                    (i % 20) * 12.0,
                    Math.floor(i / 20) * 12.0,
                    0.0,
                  ),
                  new Cartesian3(),
                );
                const sensor = DetailedSensor.conic({
                  id: `producteur-v-webgpu-${lod}-${i}`,
                  zMin: 0.0,
                  zMax: 90000.0,
                  maximumRadius: 90000.0,
                  modelMatrix: Matrix4.fromTranslation(position),
                  outerHalfAngle: 0.32,
                  lod,
                });
                sensor.setOcclusionOptions({
                  ellipsoid: true,
                  terrain: false,
                  tiles3D: false,
                });
                manager.addSensor(sensor);
                sensors.push(sensor);
                volumes.push(
                  new DetailedSensorVolume({ sensor, scene: viewer.scene }),
                );
              }
              await manager._computeBackendReady;
              environnement.deviceWebgpu = Boolean(
                manager._computeBackend.webgpu?.device,
              );
              const instance = manager._computeInstance;
              const soumissions = [];
              const lectures = [];
              if (instance) {
                const soumettre = instance.submit.bind(instance);
                const lire = instance.read.bind(instance);
                instance.submit = (snapshot) => {
                  const debut = performance.now();
                  const jeton = soumettre(snapshot);
                  soumissions.push(performance.now() - debut);
                  return jeton;
                };
                instance.read = (jeton) => {
                  const debut = performance.now();
                  const valeur = lire(jeton);
                  if (valeur) {
                    lectures.push(performance.now() - debut);
                  }
                  return valeur;
                };
              }

              const verifications = [];
              for (const sensor of sensors) {
                const oracle = sensor._oracleGpuConforme.bind(sensor);
                sensor._oracleGpuConforme = (snapshot, distances) => {
                  const debut = performance.now();
                  const valeur = oracle(snapshot, distances);
                  verifications.push(performance.now() - debut);
                  return valeur;
                };
              }

              const updates = [];
              for (let frame = 0; frame < frames; frame++) {
                await new Promise((resolve) => requestAnimationFrame(resolve));
                updates.push(manager.update(Infinity));
              }
              void updates;
              const soumissionMs = soumissions.length
                ? soumissions.reduce((a, b) => a + b, 0.0) / soumissions.length
                : 0;

              const debutPublication = performance.now();
              for (const volume of volumes) {
                volume.sync();
              }
              const publicationMs = performance.now() - debutPublication;
              const readbackMs = lectures.length
                ? lectures.reduce((a, b) => a + b, 0.0) / lectures.length
                : 0;
              const empreinteMs = verifications.length
                ? verifications.reduce((a, b) => a + b, 0.0) /
                  verifications.length
                : 0;

              const cpuFrame = [];
              const instants = [];
              for (let frame = 0; frame < renderFrames; frame++) {
                await new Promise((resolve) => requestAnimationFrame(resolve));
                const debutRendu = performance.now();
                viewer.render();
                cpuFrame.push(performance.now() - debutRendu);
                instants.push(performance.now());
              }
              const fps = [];
              for (let frame = 1; frame < instants.length; frame++) {
                fps.push(1000.0 / (instants[frame] - instants[frame - 1]));
              }
              const trieCpu = [...cpuFrame].sort((a, b) => a - b);
              const mesh = sensors.length ? sensors[0].getMesh() : null;
              const replis = sensors.reduce(
                (total, capteur) => total + capteur._gpuFallbacks,
                0,
              );

              enregistrements.push({
                lod,
                sensorCount: count,
                soumissionMs,
                publicationMs,
                readbackMs,
                empreinteMs,
                uploadMs: 0,
                cpuParImageMs: trieCpu[Math.floor(trieCpu.length / 2)],
                fpsMoyen:
                  fps.reduce((sum, value) => sum + value, 0.0) / fps.length,
                fpsMinimum: Math.min(...fps),
                senseursRecalcules: mesh && mesh.triangleCount > 0 ? count : 0,
                tauxRepliCpu: sensors.length ? replis / sensors.length : 0,
                rendu: {
                  frames: renderFrames,
                  renderQuality: volumes.length
                    ? volumes[0].renderQuality
                    : "HIGH",
                  canvas: environnement.canvas,
                  boucle: "requestAnimationFrame + viewer.render() explicite",
                },
                semantique: {
                  backendDetecte: manager._computeBackend.niveau,
                  backendInstance: instance ? instance.niveau : "cpu",
                  deviceWebgpu: Boolean(manager._computeBackend.webgpu?.device),
                  meshVersion: sensors.length
                    ? sensors[0].getMeshVersion()
                    : -1,
                  vertexCount: mesh ? mesh.vertexCount : 0,
                  triangleCount: mesh ? mesh.triangleCount : 0,
                },
              });

              for (const volume of volumes) {
                volume.destroy();
              }
              for (const sensor of sensors) {
                sensor.destroy();
              }
              manager.destroy();
            }
          }
          resultatsParExecution.push(enregistrements);
        }
        viewer.entities.remove(occulteur);
        return { environnement, resultatsParExecution };
      },
      {
        sensorCounts: SENSOR_COUNTS,
        lods: LODS,
        executions: EXECUTIONS,
        frames: FRAMES,
        renderFrames: RENDER_FRAMES,
      },
    );
  } finally {
    if (navigateur) {
      await navigateur.close();
    }
    serveur.kill("SIGTERM");
  }
}

const mesure = await mesurer();
const environnement = mesure.environnement;
const empreintes = mesure.resultatsParExecution.map((enregistrements) =>
  sha256(
    JSON.stringify(
      enregistrements.map((enregistrement) => ({
        lod: enregistrement.lod,
        senseursRecalcules: enregistrement.senseursRecalcules,
        semantique: enregistrement.semantique,
        rendu: enregistrement.rendu,
      })),
    ),
  ),
);
const stable = empreintes.every((valeur) => valeur === empreintes[0]);
const logiciel = LOGICIEL.test(environnement.renderer || "");
const phase0 = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
const bancQualifie =
  phase0.environnement.webgl2 &&
  phase0.environnement.timerDisjoint &&
  phase0.environnement.webgpu &&
  phase0.environnement.niveauDetecte === "webgpu" &&
  !LOGICIEL.test(phase0.environnement.rendererWebgl || "");
const resultats = [];
for (const lod of LODS) {
  for (const count of SENSOR_COUNTS) {
    const scenario = mesure.resultatsParExecution.map((enregistrements) =>
      enregistrements.find(
        (enregistrement) =>
          enregistrement.lod === lod && enregistrement.sensorCount === count,
      ),
    );
    const postes = Object.fromEntries(
      METRIQUES.map((metrique) => [
        metrique,
        synthetiser(scenario.map((enregistrement) => enregistrement[metrique])),
      ]),
    );
    resultats.push({
      lod,
      senseurs: count,
      postes,
      senseursRecalcules: scenario.map(
        (enregistrement) => enregistrement.senseursRecalcules,
      ),
      tauxRepliCpu: scenario.map(
        (enregistrement) => enregistrement.tauxRepliCpu,
      ),
      semantique: scenario[0].semantique,
      rendu: scenario[0].rendu,
    });
  }
}

const recevable =
  bancQualifie &&
  environnement.versionWebgpu &&
  environnement.deviceWebgpu &&
  environnement.webgl2 &&
  environnement.canvas === "1920x1080" &&
  !logiciel &&
  stable &&
  resultats.every(
    (resultat) => resultat.semantique.backendInstance === "webgpu",
  );

const rapport = {
  phase: "4 — WebGPU de production, mesure exploratoire",
  decisionnel: false,
  source: "scripts/producteur-v-webgpu-prod.mjs",
  decision: {
    adr: "ADR-0021",
    chemin: "docs/decisions/ADR-0021-backend-calcul-producteur-v.md",
  },
  phase0: {
    chemin: CONFIG_PATH,
    sha256: sha256(readFileSync(CONFIG_PATH, "utf8")),
    niveauDetecte: phase0.environnement.niveauDetecte,
    rendererWebgl: phase0.environnement.rendererWebgl,
  },
  protocole: {
    chemin: PROTOCOLE_PATH,
    sha256: sha256(readFileSync(PROTOCOLE_PATH, "utf8")),
  },
  banc: {
    navigateur: environnement.navigateur,
    preferences: PREFERENCES,
    environnement,
    palette: SENSOR_COUNTS,
    lods: LODS,
    executions: EXECUTIONS,
    framesParScenario: FRAMES,
    framesRenduesParScenario: RENDER_FRAMES,
    postes: {
      soumissionMs:
        "moyenne des temps de SensorManager.update(Infinity) sur les frames du scénario.",
      publicationMs:
        "DetailedSensorVolume.sync() : échange de version et construction du primitive.",
      readbackMs:
        "moyenne du coût CPU des lectures WebGPU après mapAsync terminé ; l'attente asynchrone n'est pas incluse dans ce poste.",
      empreinteMs:
        "moyenne du contrôle d'oracle CPU sur les snapshots GPU publiés ; 0 si aucun snapshot n'a été lu.",
      uploadMs:
        "0 : aucun upload GPU séparé ; la construction du primitive est incluse dans publicationMs.",
      cpuParImageMs:
        "médiane du temps CPU de viewer.render() sur les frames rendues.",
      fpsMoyen: "moyenne des intervalles requestAnimationFrame.",
      fpsMinimum: "plus faible FPS observé sur les frames rendues.",
      senseursRecalcules: "maillages publiés par SensorManager.update().",
      tauxRepliCpu: "part des senseurs ayant subi un repli CPU.",
    },
  },
  determinisme: { empreintes, stable },
  recevabilite: {
    bancWebgpuQualifie: bancQualifie,
    rendererMateriel: !logiciel,
    versionWebgpu: environnement.versionWebgpu,
    deviceWebgpu: environnement.deviceWebgpu,
    backendWebgpu:
      resultats[0].semantique.backendInstance === "webgpu" &&
      resultats[0].semantique.deviceWebgpu === true,
    webgl2: environnement.webgl2,
    canvas: environnement.canvas,
    renderQuality:
      resultats[0].rendu.renderQuality === "HIGH" ? "HIGH" : "autre",
    troisExecutions: EXECUTIONS === 3,
    stable,
    verdict: recevable ? "recevable" : "rejete",
  },
  resultats,
  gainIntegre: null,
  etatGain: "en_attente_de_la_phase_5",
  conclusion:
    "Mesure exploratoire du backend WebGPU de production sur Firefox. La publication CPU reste obligatoire avant upload Cesium ; aucun gain intégré n'est publié avant la Phase 5.",
};

const chemin = join(process.cwd(), RAPPORT_PATH);
mkdirSync(dirname(chemin), { recursive: true });
const contenu = await prettier.format(`${JSON.stringify(rapport, null, 2)}\n`, {
  parser: "json",
});
writeFileSync(chemin, contenu, "utf8");
console.log(
  `WebGPU production Firefox : ${rapport.recevabilite.verdict} | stable ${stable} | renderer ${environnement.renderer} | device ${environnement.deviceWebgpu}`,
);
for (const resultat of resultats.filter(
  (entree) => entree.lod === 0 && entree.senseurs === 500,
)) {
  console.log(
    `LOD 0 / 500 senseurs : soumission ${resultat.postes.soumissionMs.mediane.toFixed(2)} ms, ` +
      `publication ${resultat.postes.publicationMs.mediane.toFixed(2)} ms, ` +
      `readback ${resultat.postes.readbackMs.mediane.toFixed(2)} ms`,
  );
}
console.log(`Rapport : ${RAPPORT_PATH}`);
