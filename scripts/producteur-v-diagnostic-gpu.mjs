import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { chromium } from "@playwright/test";
import * as prettier from "prettier";

// Diagnostic technique distinct du banc décisionnel du producteur de V. Il
// n'ouvre aucun navigateur, ne lit aucune mesure et n'écrit aucun rapport par
// défaut. Une exécution exige `--executer`, la variable
// OPEN_SENSOR_PRODUCTEUR_V_DIAGNOSTIC_GPU=1 et un accord explicite hors dépôt.
// Ce script ne contient aucune fonction de gain, aucun seuil de performance et
// aucune lecture des champs `gains` / `gainIntegre` des rapports archivés. Il ne
// modifie aucun fichier de `src/`.

const PORT = Number.parseInt(
  process.env.OPEN_SENSOR_PRODUCTEUR_V_DIAGNOSTIC_GPU_PORT || "5252",
  10,
);
const BASE_URL = `http://127.0.0.1:${PORT}`;

const CHEMINS = Object.freeze({
  cadrage: "docs/performance/diagnostic-non-determinisme-gpu-producteur-v.md",
  config: "docs/performance/runs/producteur-v-config-webgpu.json",
  rapportsBanc: Object.freeze([
    "docs/performance/runs/producteur-v-banc-decisionnel-0.json",
    "docs/performance/runs/producteur-v-banc-decisionnel-1.json",
    "docs/performance/runs/producteur-v-banc-decisionnel-2.json",
    "docs/performance/runs/producteur-v-banc-decisionnel-verdict.json",
  ]),
  rapport:
    "docs/performance/runs/producteur-v-diagnostic-non-determinisme-gpu.json",
});

const NIVEAUX = Object.freeze([0, 1, 2]);
const JEUX = Object.freeze([
  "synthetique",
  "carte_reelle_echantillonnee",
  "tiles3d_fixture",
]);
const LODS = Object.freeze([0, 1, 2]);
const PALIERS = Object.freeze([1, 100]);
const EXECUTIONS = 3;
const FRAMES_GPU = 24;
const FRAMES_RENDU = 2;
const LOGICIEL = /swiftshader|llvmpipe|softpipe|lavapipe|software/i;

const MARQUEURS_ACCORD = Object.freeze([
  "accord explicite",
  "diagnostic technique distinct de la non-déterminisme GPU du producteur de V",
  "producteur-v-backend",
  "harnais uniquement, aucun src/ modifié, aucun gain lu ni publié",
  "sans push ni merge",
  "aucune réouverture d'ADR",
]);

const MODELE_ACCORD = `accord explicite : diagnostic technique distinct de la non-déterminisme GPU du producteur de V
périmètre : harnais uniquement, aucun src/ modifié, aucun gain lu ni publié
branche et worktree isolés : producteur-v-backend
sans push ni merge
aucune réouverture d'ADR : G4, G5, G6, ADR-0014 et ADR-0018 inchangées
cinq hypothèses et critères opérationnels figés avant toute mesure`;

function sha256(texte) {
  return createHash("sha256").update(texte, "utf8").digest("hex");
}

function lireJson(chemin) {
  return JSON.parse(readFileSync(chemin, "utf8"));
}

async function ecrireRapport(chemin, rapport) {
  const cible = join(process.cwd(), chemin);
  mkdirSync(dirname(cible), { recursive: true });
  const contenu = await prettier.format(
    `${JSON.stringify(rapport, null, 2)}\n`,
    {
      parser: "json",
    },
  );
  writeFileSync(cible, contenu, "utf8");
}

/** Porte 1 : accord distinct, explicite et hors dépôt. */
function verifierAccord() {
  const chemin =
    process.env.OPEN_SENSOR_PRODUCTEUR_V_DIAGNOSTIC_GPU_ACCORD || undefined;
  const raison = [];
  if (process.env.OPEN_SENSOR_PRODUCTEUR_V_DIAGNOSTIC_GPU !== "1") {
    raison.push(
      "variable OPEN_SENSOR_PRODUCTEUR_V_DIAGNOSTIC_GPU absente ou différente de 1",
    );
  }
  if (!chemin || !existsSync(chemin)) {
    raison.push(
      "fichier d'accord absent (OPEN_SENSOR_PRODUCTEUR_V_DIAGNOSTIC_GPU_ACCORD)",
    );
  }
  if (chemin && existsSync(chemin)) {
    const cible = resolve(chemin);
    const racine = resolve(process.cwd());
    if (cible === racine || cible.startsWith(`${racine}${sep}`)) {
      raison.push(`fichier d'accord dans le dépôt : ${chemin}`);
    }
    const contenu = readFileSync(chemin, "utf8");
    for (const marqueur of MARQUEURS_ACCORD) {
      if (!contenu.includes(marqueur)) {
        raison.push(`marqueur d'accord manquant : ${marqueur}`);
      }
    }
  }
  try {
    const branche = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8",
      cwd: process.cwd(),
    }).trim();
    if (branche !== "producteur-v-backend") {
      raison.push(`branche locale inattendue : ${branche}`);
    }
  } catch (erreur) {
    raison.push(`branche locale illisible : ${String(erreur)}`);
  }
  return {
    ok: raison.length === 0,
    chemin: chemin || null,
    marqueurs: MARQUEURS_ACCORD,
    raison,
  };
}

/** Porte 2 : cadrage du diagnostic archivé tel quel. */
function verifierCadrage() {
  const texte = readFileSync(CHEMINS.cadrage, "utf8");
  const compact = texte.replace(/\s+/g, " ").toLowerCase();
  const marqueurs = [
    "harnais uniquement",
    "aucune lecture de gain",
    "aucun `src/`",
    "critères opérationnels figés avant mesure",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "contrôle de non-régression",
  ];
  const manquants = marqueurs.filter((marqueur) => !compact.includes(marqueur));
  return {
    ok: manquants.length === 0,
    chemin: CHEMINS.cadrage,
    sha256: sha256(texte),
    raison: manquants.map(
      (marqueur) => `marqueur de cadrage absent : ${marqueur}`,
    ),
  };
}

/** Porte 3 : banc matériel de la Phase 0, identique à celui du banc clos. */
function verifierBanc() {
  const configuration = lireJson(CHEMINS.config);
  const environnement = configuration.environnement || {};
  const controle = [];
  if (configuration.phase !== 0) {
    controle.push("phase de qualification différente de 0");
  }
  if (!environnement.webgl2) {
    controle.push("WebGL 2 absent");
  }
  if (!environnement.timerDisjoint) {
    controle.push("timer EXT_disjoint_timer_query_webgl2 absent");
  }
  if (!environnement.webgpu) {
    controle.push("WebGPU absent");
  }
  if (environnement.niveauDetecte !== "webgpu") {
    controle.push("niveau détecté différent de webgpu");
  }
  if (LOGICIEL.test(environnement.rendererWebgl || "")) {
    controle.push("renderer WebGL2 logiciel");
  }
  if (environnement.adaptateurWebgpu?.vendor !== "nvidia") {
    controle.push("adaptateur WebGPU non NVIDIA");
  }
  if (environnement.adaptateurWebgpu?.architecture !== "blackwell") {
    controle.push("architecture WebGPU différente de blackwell");
  }
  if (
    JSON.stringify(environnement.ordreRepli) !==
    JSON.stringify(["webgpu", "webgl2", "cpu"])
  ) {
    controle.push("ordre de repli différent de WebGPU → WebGL2 → CPU");
  }
  return {
    ok: controle.length === 0,
    chemin: CHEMINS.config,
    navigateur: environnement.navigateur || null,
    arguments: environnement.arguments || [],
    raison: controle,
  };
}

/** Porte 4 : rapports archivés intacts. Leur contenu n'est pas interprété. */
function verifierArchives() {
  const entrees = CHEMINS.rapportsBanc.map((chemin) => {
    const empreinte = sha256(readFileSync(chemin, "utf8"));
    let reference = null;
    try {
      reference = createHash("sha256")
        .update(
          execFileSync("git", ["show", `HEAD:${chemin}`], {
            encoding: "utf8",
            cwd: process.cwd(),
          }),
          "utf8",
        )
        .digest("hex");
    } catch {
      reference = null;
    }
    return {
      chemin,
      sha256: empreinte,
      reference,
      ok: empreinte === reference,
    };
  });
  return {
    ok: entrees.every((entree) => entree.ok),
    entrees,
    raison: entrees
      .filter((entree) => !entree.ok)
      .map((entree) => `rapport archivé modifié : ${entree.chemin}`),
  };
}

function portesReunies(portes) {
  return Object.values(portes).every((porte) => porte.ok);
}

function afficherPortes(portes) {
  for (const [nom, porte] of Object.entries(portes)) {
    console.log(`porte ${nom} : ${porte.ok ? "OK" : "BLOQUÉ"}`);
    for (const raison of porte.raison) {
      console.log(`  - ${raison}`);
    }
  }
}

function attendreServeur(url, timeoutMs) {
  const echeance = Date.now() + timeoutMs;
  return new Promise((resoudre, rejeter) => {
    const tentative = async () => {
      try {
        const reponse = await fetch(url);
        if (reponse.ok) {
          resoudre();
          return;
        }
      } catch {
        // Le serveur Vite n'est pas encore prêt.
      }
      if (Date.now() > echeance) {
        rejeter(new Error(`serveur indisponible : ${url}`));
        return;
      }
      setTimeout(tentative, 150);
    };
    tentative();
  });
}

/**
 * Campagne de diagnostic exécutée dans le navigateur. Playwright sérialise
 * cette fonction : aucun symbole du module Node n'est référencé. Les seules
 * valeurs relevées sont des états internes de diagnostic ; aucune durée, aucune
 * date et aucun gain n'entrent dans les empreintes.
 */
async function diagnosticNavigateur(parametres) {
  const { niveaux, jeux, lods, paliers, executions, framesGpu, framesRendu } =
    parametres;
  const {
    Cartesian3,
    Color,
    Math: CesiumMath,
    Matrix3,
    Matrix4,
  } = window.Cesium;
  const { DetailedSensor } = await import("/src/core/DetailedSensor.js");
  const { DetailedSensorVolume } = await import("/src/DetailedSensorVolume.js");
  const { SensorManager } = await import("/src/core/SensorManager.js");
  const { detectComputeBackend, createCpuComputeBackend } =
    await import("/src/core/SensorComputeBackend.js");
  const { createTerrainHeightField } =
    await import("/src/core/TerrainHeightField.js");
  const { createTerrainSampler } =
    await import("/src/core/TerrainOcclusion.js");
  const { meshContentFingerprint } =
    await import("/src/core/SensorMeshFingerprint.js");

  const viewer = window.openSensorPrototype.viewer;
  viewer.useDefaultRenderLoop = false;
  viewer.scene.requestRenderMode = false;
  while (viewer.scene.primitives.length > 0) {
    viewer.scene.primitives.remove(viewer.scene.primitives.get(0));
  }
  viewer.entities.removeAll();

  const canvas = viewer.scene.canvas;
  const gl = canvas.getContext("webgl2");
  const debug = gl && gl.getExtension("WEBGL_debug_renderer_info");
  const timer = gl && gl.getExtension("EXT_disjoint_timer_query_webgl2");
  let adaptateurWebgpu = null;
  if (navigator.gpu) {
    const adaptateur = await navigator.gpu.requestAdapter({
      powerPreference: "high-performance",
    });
    adaptateurWebgpu = adaptateur
      ? {
          vendor: adaptateur.info?.vendor ?? null,
          architecture: adaptateur.info?.architecture ?? null,
        }
      : null;
  }
  const environnement = {
    userAgent: navigator.userAgent,
    renderer: gl
      ? gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER)
      : null,
    webgl2: Boolean(gl),
    timer: Boolean(timer),
    canvas: `${canvas.width}x${canvas.height}`,
    cesiumVersion: window.Cesium.VERSION || null,
    versionWebgpu: Boolean(navigator.gpu),
    adaptateurWebgpu,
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
    id: "producteur-v-diagnostic-gpu-occluder",
    position: Cartesian3.fromDegrees(-75.0, 40.0, 8000.0),
    ellipsoid: {
      radii: new Cartesian3(4000.0, 4000.0, 4000.0),
      material: Color.RED,
    },
  });

  function fnv(texte) {
    let empreinte = 0x811c9dc5;
    for (let i = 0; i < texte.length; i++) {
      empreinte = Math.imul(empreinte ^ texte.charCodeAt(i), 0x01000193) >>> 0;
    }
    return empreinte.toString(16).padStart(8, "0");
  }

  function hashTableau(tableau) {
    const octets = new Uint8Array(
      tableau.buffer,
      tableau.byteOffset,
      tableau.byteLength,
    );
    return fnv(String.fromCharCode(...octets.slice(0, 4096)));
  }

  async function empreinte(objet) {
    const octets = new TextEncoder().encode(JSON.stringify(objet));
    const digest = await crypto.subtle.digest("SHA-256", octets);
    return Array.from(new Uint8Array(digest))
      .map((octet) => octet.toString(16).padStart(2, "0"))
      .join("");
  }

  function fabriquerChampTerrain() {
    const centreLongitude = CesiumMath.toRadians(-75.0);
    const centreLatitude = CesiumMath.toRadians(40.0);
    const demiEtendue = 0.15;
    const largeur = 96;
    const hauteur = 96;
    const hauteurs = new Float64Array(largeur * hauteur);
    for (let j = 0; j < hauteur; j++) {
      const v = j / (hauteur - 1);
      for (let i = 0; i < largeur; i++) {
        const u = i / (largeur - 1);
        const crete = 0.5 + 0.15 * Math.sin(4.0 * Math.PI * u);
        const arrete = 600.0 * Math.exp(-Math.pow((v - crete) / 0.08, 2.0));
        const pic =
          900.0 *
          Math.exp(-(Math.pow(u - 0.7, 2.0) + Math.pow(v - 0.3, 2.0)) / 0.004);
        hauteurs[j * largeur + i] =
          (i * 7 + j * 11) % 97 === 0 ? NaN : 40.0 + arrete + pic;
      }
    }
    return createTerrainHeightField({
      rectangle: {
        west: centreLongitude - demiEtendue,
        east: centreLongitude + demiEtendue,
        south: centreLatitude - demiEtendue,
        north: centreLatitude + demiEtendue,
      },
      width: largeur,
      height: hauteur,
      heights: hauteurs,
    });
  }

  function fabriquerTuilesFixture(tileset) {
    const transformation = tileset.root.transform;
    const boite = tileset.root.boundingVolume.box;
    const translation = new Cartesian3(
      transformation[12],
      transformation[13],
      transformation[14],
    );
    const centreBoite = new Cartesian3(boite[0], boite[1], boite[2]);
    const demiAxes = [
      new Cartesian3(boite[3], boite[4], boite[5]),
      new Cartesian3(boite[6], boite[7], boite[8]),
      new Cartesian3(boite[9], boite[10], boite[11]),
    ];
    const divisions = [6, 3, 4];
    const tuiles = [];
    for (let i = 0; i < divisions[0]; i++) {
      for (let j = 0; j < divisions[1]; j++) {
        for (let k = 0; k < divisions[2]; k++) {
          const offsets = [
            ((i + 0.5) / divisions[0]) * 2.0 - 1.0,
            ((j + 0.5) / divisions[1]) * 2.0 - 1.0,
            ((k + 0.5) / divisions[2]) * 2.0 - 1.0,
          ];
          const centre = new Cartesian3(
            centreBoite.x,
            centreBoite.y,
            centreBoite.z,
          );
          const demi = new Cartesian3();
          for (let axe = 0; axe < 3; axe++) {
            const colonne = demiAxes[axe];
            const composante = axe === 0 ? "x" : axe === 1 ? "y" : "z";
            const grandeur = Math.abs(colonne[composante]) / divisions[axe];
            centre[composante] += colonne[composante] * offsets[axe];
            demi[composante] = grandeur > 0.0 ? grandeur : 1.0;
          }
          const centreMonde = Cartesian3.add(
            translation,
            centre,
            new Cartesian3(),
          );
          tuiles.push({
            boundingSphere: {
              center: centreMonde,
              radius: Math.hypot(demi.x, demi.y, demi.z),
            },
            orientedBoundingBox: {
              center: centreMonde,
              halfAxes: Matrix3.fromScale(demi, new Matrix3()),
            },
          });
        }
      }
    }
    return tuiles;
  }

  const descripteurReel = await detectComputeBackend();
  const reponseTuiles = await fetch("/terrain/3dtiles/tileset.json");
  const tileset = await reponseTuiles.json();
  const tuilesFixture = fabriquerTuilesFixture(tileset);
  const terrainSampler = createTerrainSampler(
    fabriquerChampTerrain(),
    origine,
    {
      azimuthCount: 64,
      maximumRadius: 900000,
      modelMatrix: Matrix4.fromTranslation(origine),
    },
  );

  function nouveauManager(niveau) {
    let manager;
    if (niveau === 0) {
      manager = new SensorManager({
        _computeDetection: async () => createCpuComputeBackend(),
      });
    } else if (niveau === 1) {
      const descripteur = {
        niveau: "webgl2",
        webgpu: {
          disponible: false,
          raison: "niveau 1 imposé par le harnais de diagnostic",
          info: null,
          adaptateur: null,
          device: null,
        },
        webgl2: {
          disponible: descripteurReel.webgl2.disponible,
          raison: descripteurReel.webgl2.raison,
          renderer: descripteurReel.webgl2.renderer,
          timer: descripteurReel.webgl2.timer,
        },
        ordre: ["webgpu", "webgl2", "cpu"],
      };
      manager = new SensorManager({
        _computeDetection: async () => descripteur,
      });
    } else {
      manager = new SensorManager();
    }
    manager.addOccluder(occulteur);
    return manager;
  }

  function configurerDrapeaux(manager, jeu) {
    if (jeu === "carte_reelle_echantillonnee") {
      manager.setTerrainOcclusion(true);
      return;
    }
    if (jeu === "tiles3d_fixture") {
      manager.setTiles3DOcclusion(true);
      for (const tuile of tuilesFixture) {
        manager.syncTiles3DVisibility(tuile, true);
      }
    }
  }

  function creerCapteurs(manager, jeu, lod, palier) {
    const capteurs = [];
    for (let i = 0; i < palier; i++) {
      const position = Cartesian3.add(
        origine,
        new Cartesian3((i % 20) * 12.0, Math.floor(i / 20) * 12.0, 0.0),
        new Cartesian3(),
      );
      const capteur = DetailedSensor.conic({
        id: `diagnostic-${jeu}-${lod}-${palier}-${i}`,
        zMin: 0.0,
        zMax: 90000.0,
        maximumRadius: 90000.0,
        modelMatrix: Matrix4.fromTranslation(position),
        outerHalfAngle: 0.32,
        lod,
      });
      capteur.setOcclusionOptions({
        ellipsoid: true,
        terrain: jeu === "carte_reelle_echantillonnee",
        tiles3D: jeu === "tiles3d_fixture",
      });
      if (jeu === "carte_reelle_echantillonnee") {
        capteur.setTerrainSampler(terrainSampler);
      }
      manager.addSensor(capteur);
      capteurs.push(capteur);
    }
    return capteurs;
  }

  function etatManager(manager, capteurs, phase) {
    const capteur = capteurs[0];
    const maillage = capteur?.getMesh?.();
    const snapshot = capteur?._computeSnapshotPublie?.();
    return {
      phase,
      backendDetecte: manager._computeBackend?.niveau ?? null,
      backendInstance: manager._computeInstance
        ? manager._computeInstance.niveau
        : (manager._computeNiveau ?? null),
      niveauManager: manager._computeNiveau ?? null,
      versionMaillage: capteur ? capteur.getMeshVersion() : -1,
      empreinteMaillage: maillage ? meshContentFingerprint(maillage) : null,
      snapshot: snapshot
        ? {
            present: true,
            distances: Boolean(snapshot.distances),
            stale: Boolean(snapshot.stale),
            inFlight: Boolean(snapshot.inFlight),
            niveau: snapshot.niveau ?? null,
            empreinteResultat: snapshot.empreinteResultat ?? null,
            hashDistances: snapshot.distances
              ? hashTableau(snapshot.distances)
              : null,
          }
        : {
            present: false,
            distances: false,
            stale: false,
            inFlight: false,
            niveau: null,
            empreinteResultat: null,
            hashDistances: null,
          },
      replis: capteurs.reduce(
        (total, element) => total + element._gpuFallbacks,
        0,
      ),
    };
  }

  async function mesurer({ niveau, jeu, lod, palier, execution }) {
    const manager = nouveauManager(niveau);
    configurerDrapeaux(manager, jeu);
    const capteurs = creerCapteurs(manager, jeu, lod, palier);
    const volumes = capteurs.map(
      (capteur) =>
        new DetailedSensorVolume({ sensor: capteur, scene: viewer.scene }),
    );
    const oracleConformes = [];
    const replisSignales = [];
    const instances = [];
    try {
      await manager._computeBackendReady;
      const repliInterne = manager._onComputeFailure.bind(manager);
      manager._onComputeFailure = function (instance) {
        replisSignales.push(instance ? instance.niveau : "inconnu");
        return repliInterne(instance);
      };
      for (const capteur of capteurs) {
        const oracleInterne = capteur._oracleGpuConforme.bind(capteur);
        capteur._oracleGpuConforme = (snapshot, distances) => {
          const conforme = oracleInterne(snapshot, distances);
          oracleConformes.push(conforme ? 1 : 0);
          return conforme;
        };
        const setBackend = capteur._setComputeBackend?.bind(capteur);
        if (setBackend) {
          capteur._setComputeBackend = (backend) => {
            instances.push(backend ? backend.niveau : "aucun");
            return setBackend(backend);
          };
        }
      }

      const etatAvant = etatManager(manager, capteurs, "avantFrames");
      for (let frame = 0; frame < framesGpu; frame++) {
        await new Promise((resoudre) => requestAnimationFrame(resoudre));
        manager.update(Infinity);
      }
      const etatApresFrames = etatManager(manager, capteurs, "apresFrames");
      for (const volume of volumes) {
        volume.sync();
      }
      const etatApresPublication = etatManager(
        manager,
        capteurs,
        "apresPublication",
      );
      for (let frame = 0; frame < framesRendu; frame++) {
        await new Promise((resoudre) => requestAnimationFrame(resoudre));
        viewer.render();
      }
      const etatApresRendu = etatManager(manager, capteurs, "apresRendu");
      const etats = [
        etatAvant,
        etatApresFrames,
        etatApresPublication,
        etatApresRendu,
      ];

      const noyauResultats = {
        jeu,
        lod,
        palier,
        oracleConformes,
        empreinteMaillage: etatApresRendu.empreinteMaillage,
        hashDistances: etatApresRendu.snapshot.hashDistances,
      };
      const noyauMetadonnees = {
        etats: etats.map((etat) => ({
          phase: etat.phase,
          backendDetecte: etat.backendDetecte,
          backendInstance: etat.backendInstance,
          niveauManager: etat.niveauManager,
          versionMaillage: etat.versionMaillage,
          snapshot: {
            present: etat.snapshot.present,
            distances: etat.snapshot.distances,
            stale: etat.snapshot.stale,
            inFlight: etat.snapshot.inFlight,
            niveau: etat.snapshot.niveau,
            empreinteResultat: etat.snapshot.empreinteResultat,
          },
          replis: etat.replis,
        })),
        instances,
        replisSignales,
      };

      return {
        jeu,
        lod,
        palier,
        execution,
        etats,
        oracleBrut: {
          echantillons: oracleConformes.length,
          desaccords: oracleConformes.filter((valeur) => valeur === 0).length,
          conformes: oracleConformes,
        },
        appelsRepli: replisSignales.length,
        instances,
        rendu: {
          frames: framesRendu,
          renderQuality: volumes.length ? volumes[0].renderQuality : "HIGH",
          canvas: environnement.canvas,
          requestRenderMode: viewer.scene.requestRenderMode,
        },
        empreinteResultats: await empreinte(noyauResultats),
        empreinteMetadonnees: await empreinte(noyauMetadonnees),
        empreinteComplete: await empreinte({
          ...noyauResultats,
          ...noyauMetadonnees,
        }),
      };
    } finally {
      for (const volume of volumes) {
        volume.destroy();
      }
      for (const capteur of capteurs) {
        capteur.destroy();
      }
      manager.destroy();
    }
  }

  const resultats = {};
  for (const niveau of niveaux) {
    const parExecution = [];
    for (let execution = 0; execution < executions; execution++) {
      const enregistrements = [];
      for (const jeu of jeux) {
        for (const lod of lods) {
          for (const palier of paliers) {
            enregistrements.push(
              await mesurer({ niveau, jeu, lod, palier, execution }),
            );
          }
        }
      }
      parExecution.push(enregistrements);
    }
    resultats[String(niveau)] = parExecution;
  }
  viewer.entities.remove(occulteur);
  return { environnement, resultats };
}

async function executerDiagnostic() {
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
  const configuration = lireJson(CHEMINS.config);
  const phase0 = configuration.environnement;
  let navigateur;
  try {
    await attendreServeur(BASE_URL, 30000);
    navigateur = await chromium.launch({
      executablePath: phase0.navigateur,
      headless: false,
      args: phase0.arguments,
    });
    const page = await navigateur.newPage({
      viewport: { width: 1920, height: 1080 },
    });
    page.setDefaultTimeout(900000);
    const erreurs = [];
    page.on("pageerror", (erreur) => erreurs.push(String(erreur)));
    await page.goto(`${BASE_URL}/prototype/pylones.html?tiles3d=0`);
    await page.waitForFunction(
      () => window.openSensorPrototype && window.Cesium,
      null,
      { timeout: 60000 },
    );
    const diagnostic = await page.evaluate(diagnosticNavigateur, {
      niveaux: NIVEAUX,
      jeux: JEUX,
      lods: LODS,
      paliers: PALIERS,
      executions: EXECUTIONS,
      framesGpu: FRAMES_GPU,
      framesRendu: FRAMES_RENDU,
    });
    diagnostic.erreurs = erreurs;
    return diagnostic;
  } finally {
    if (navigateur) {
      await navigateur.close();
    }
    serveur.kill("SIGTERM");
  }
}

function analyserNiveau(executions) {
  const globales = (cle) =>
    executions.map((enregistrements) =>
      sha256(
        JSON.stringify(
          enregistrements.map((entree) => ({
            jeu: entree.jeu,
            lod: entree.lod,
            palier: entree.palier,
            valeur: entree[cle],
          })),
        ),
      ),
    );
  const empreintes = {
    resultats: globales("empreinteResultats"),
    metadonnees: globales("empreinteMetadonnees"),
    complete: globales("empreinteComplete"),
  };
  const stable = (valeurs) =>
    valeurs.length === EXECUTIONS && new Set(valeurs).size === 1;

  const parCombinaison = [];
  for (const jeu of JEUX) {
    for (const lod of LODS) {
      for (const palier of PALIERS) {
        const passes = executions
          .map((enregistrements) =>
            enregistrements.find(
              (entree) =>
                entree.jeu === jeu &&
                entree.lod === lod &&
                entree.palier === palier,
            ),
          )
          .filter(Boolean);
        const versions = (phase) =>
          passes.map((entree) => {
            const etat = entree.etats.find(
              (element) => element.phase === phase,
            );
            return etat ? etat.versionMaillage : null;
          });
        parCombinaison.push({
          jeu,
          lod,
          palier,
          executions: passes.length,
          stableResultats: stable(
            passes.map((entree) => entree.empreinteResultats),
          ),
          stableMetadonnees: stable(
            passes.map((entree) => entree.empreinteMetadonnees),
          ),
          stableComplete: stable(
            passes.map((entree) => entree.empreinteComplete),
          ),
          backendDetecteParExecution: passes.map((entree) => [
            ...new Set(entree.etats.map((etat) => etat.backendDetecte)),
          ]),
          backendInstanceParExecution: passes.map((entree) => [
            ...new Set(entree.etats.map((etat) => etat.backendInstance)),
          ]),
          versionsAvantFrames: versions("avantFrames"),
          versionsApresPublication: versions("apresPublication"),
          appelsRepli: passes.map((entree) => entree.appelsRepli),
          oracleBrutEchantillons: passes.map(
            (entree) => entree.oracleBrut.echantillons,
          ),
          lecturesStales: passes.flatMap((entree) =>
            entree.etats
              .filter((etat) => etat.phase === "apresPublication")
              .map((etat) => etat.snapshot.stale || etat.snapshot.inFlight),
          ),
          renduActif: passes.every(
            (entree) =>
              entree.rendu.renderQuality === "HIGH" &&
              entree.rendu.frames === FRAMES_RENDU &&
              entree.rendu.requestRenderMode === false,
          ),
        });
      }
    }
  }
  return {
    empreintesGlobales: empreintes,
    stableGlobal: {
      resultats: stable(empreintes.resultats),
      metadonnees: stable(empreintes.metadonnees),
      complete: stable(empreintes.complete),
    },
    parCombinaison,
  };
}

function evaluerHypotheses(analyses) {
  const gpu = [1, 2];
  const combinaisonsGpu = gpu.flatMap(
    (niveau) => analyses[niveau].parCombinaison,
  );
  const executionGpu = (niveau) => analyses[niveau];

  const h1 = combinaisonsGpu.some((combinaison) => {
    const backends = [
      ...new Set([
        ...combinaison.backendDetecteParExecution.flat(),
        ...combinaison.backendInstanceParExecution.flat(),
      ]),
    ];
    return (
      backends.length > 1 &&
      combinaison.appelsRepli.some((valeur) => valeur > 0)
    );
  });
  const h2 = analyses[1].parCombinaison.some((combinaison) =>
    combinaison.versionsAvantFrames.some(
      (version, index) =>
        version === -1 && combinaison.versionsApresPublication[index] >= 0,
    ),
  );
  const h3 = gpu.some(
    (niveau) =>
      executionGpu(niveau).stableGlobal.resultats &&
      !executionGpu(niveau).stableGlobal.complete,
  );
  const h4 = gpu.some((niveau) =>
    analyses[niveau].parCombinaison.some((combinaison) =>
      combinaison.oracleBrutEchantillons.some((valeur) => valeur > 0),
    ),
  );
  const h5 = combinaisonsGpu.some((combinaison) =>
    combinaison.lecturesStales.some(Boolean),
  );

  const harnaisFiable =
    analyses[0].stableGlobal.resultats &&
    analyses[0].stableGlobal.metadonnees &&
    analyses[0].stableGlobal.complete &&
    analyses[0].parCombinaison.every((combinaison) => combinaison.renduActif);

  const etat = (confirmee) =>
    !harnaisFiable
      ? "non_tranche_harnais_non_fiable"
      : confirmee
        ? "confirmee"
        : "infirmee";
  return {
    H1: { etat: etat(Boolean(h1)), critere: "variation de backend avec repli" },
    H2: { etat: etat(h2), critere: "version -1 avant publication puis ≥ 0" },
    H3: {
      etat: etat(h3),
      critere: "résultats stables alors que l'empreinte complète ne l'est pas",
    },
    H4: { etat: etat(h4), critere: "échantillons oracle bruts > 0" },
    H5: {
      etat: etat(h5),
      critere: "snapshot stale ou inFlight après publication",
    },
    fiabiliteHarnais: {
      niveau0: harnaisFiable,
      empreintes: analyses[0].stableGlobal,
    },
  };
}

function assemblerRapport(diagnostic, portes) {
  const cadrageTexte = readFileSync(CHEMINS.cadrage, "utf8");
  const analyses = Object.fromEntries(
    NIVEAUX.map((niveau) => [
      niveau,
      analyserNiveau(diagnostic.resultats[String(niveau)]),
    ]),
  );
  const hypotheses = evaluerHypotheses(analyses);
  const confirmees = Object.entries(hypotheses)
    .filter(
      ([cle, valeur]) => cle.startsWith("H") && valeur.etat === "confirmee",
    )
    .map(([cle]) => cle);
  const infirmees = Object.entries(hypotheses)
    .filter(
      ([cle, valeur]) => cle.startsWith("H") && valeur.etat === "infirmee",
    )
    .map(([cle]) => cle);
  const configuration = lireJson(CHEMINS.config);

  return {
    phase: "Diagnostic distinct — non-déterminisme GPU du producteur de V",
    decisionnel: false,
    source: "scripts/producteur-v-diagnostic-gpu.mjs",
    cadrage: {
      chemin: CHEMINS.cadrage,
      sha256: sha256(cadrageTexte),
    },
    accord: {
      chemin: portes.accord.chemin,
      marqueurs: portes.accord.marqueurs,
    },
    portes,
    archivesBanc: portes.archives,
    configuration: {
      chemin: CHEMINS.config,
      sha256: sha256(readFileSync(CHEMINS.config, "utf8")),
      navigateur: configuration.environnement?.navigateur ?? null,
      arguments: configuration.environnement?.arguments ?? [],
    },
    environnement: diagnostic.environnement,
    protocoleDiagnostic: {
      niveaux: NIVEAUX,
      jeux: JEUX,
      lods: LODS,
      paliers: PALIERS,
      executions: EXECUTIONS,
      framesGpu: FRAMES_GPU,
      framesRendu: FRAMES_RENDU,
      empreintes:
        "SHA-256 séparée sur les résultats seuls, les métadonnées seules, puis les deux combinées",
      exclusions: [
        "gains",
        "coût propre",
        "seuil de performance",
        "durées",
        "dates",
        "champs gains / gainIntegre des rapports archivés",
      ],
      erreursNavigateur: diagnostic.erreurs,
    },
    analyses,
    hypotheses,
    conclusion: {
      hypothesesConfirmees: confirmees,
      hypothesesInfirmees: infirmees,
      harnaisFiable: hypotheses.fiabiliteHarnais.niveau0,
      texte: hypotheses.fiabiliteHarnais.niveau0
        ? `Diagnostic ${confirmees.length ? `confirmant ${confirmees.join(", ")}` : "sans confirmation"} et infirmant ${infirmees.length ? infirmees.join(", ") : "aucune hypothèse"}.`
        : "Harnais non fiable : le contrôle de non-régression du niveau 0 a échoué, aucune hypothèse n'est tranchée.",
      gain: "Aucun gain calculé ni publié par ce diagnostic.",
      adoption:
        "Aucune adoption. Le verdict du banc reste non_recevable et gainIntegre reste null.",
    },
    etatPortes: {
      G4: "KO, non rouverte",
      G5: "négative, non rouverte",
      G6: "non ouverte",
      ADR0014: "brouillon, non implémentée",
      ADR0018: "en attente",
      backendCalcul: "non adopté",
      README: "inchangé",
    },
  };
}

async function principal() {
  const portes = {
    accord: verifierAccord(),
    cadrage: verifierCadrage(),
    banc: verifierBanc(),
    archives: verifierArchives(),
  };
  afficherPortes(portes);
  if (!portes.accord.ok) {
    console.log("Modèle de fichier d'accord attendu, hors dépôt :");
    console.log(MODELE_ACCORD);
  }
  const executer = process.argv.includes("--executer");
  if (!executer || !portesReunies(portes)) {
    console.log(
      "Diagnostic en mode vérification : aucun navigateur lancé, aucune mesure " +
        "lue, aucun gain calculé, aucun rapport écrit.",
    );
    return;
  }
  console.log("Diagnostic autorisé : exécution du harnais distinct.");
  const diagnostic = await executerDiagnostic();
  const rapport = assemblerRapport(diagnostic, portes);
  await ecrireRapport(CHEMINS.rapport, rapport);
  console.log(`Rapport : ${CHEMINS.rapport}`);
  console.log(
    `Hypothèses confirmées : ${rapport.conclusion.hypothesesConfirmees.join(", ") || "aucune"}`,
  );
  console.log(
    `Hypothèses infirmées : ${rapport.conclusion.hypothesesInfirmees.join(", ") || "aucune"}`,
  );
  console.log(`Harnais fiable : ${rapport.conclusion.harnaisFiable}`);
}

await principal();
