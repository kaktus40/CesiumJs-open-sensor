import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { chromium } from "@playwright/test";
import {
  CHEMINS,
  EXECUTIONS,
  FRAMES_GPU,
  FRAMES_RENDU,
  JEUX,
  LODS,
  LOGICIEL,
  MODELE_ACCORD,
  NIVEAUX,
  NOMS_NIVEAU,
  PALIERS,
  POSTES,
  POSTES_COUT_PROPRE,
  SEUIL_GAIN,
  TOLERANCE,
  calculerGains,
  coutPropre,
  determinerVerdict,
  ecrireRapport,
  lireJson,
  portesReunies,
  sha256,
  synthetiser,
  verifierPortes,
} from "./producteur-v-banc-decisionnel-lib.mjs";

// Harnais du banc décisionnel du producteur de V. Par défaut il vérifie les
// cinq portes sans ouvrir de navigateur, sans lire de mesure et sans écrire de
// rapport. La campagne n'est lancée que si `--executer` est fourni ET si un
// accord séparé, explicite et hors dépôt est présent (voir MODELE_ACCORD). Aucun
// seuil, tolérance, palier, LOD ou poste n'est modifiable ici : les valeurs
// viennent de la bibliothèque figée par le cadrage.

const PORT = Number.parseInt(
  process.env.OPEN_SENSOR_PRODUCTEUR_V_BANC_PORT || "5251",
  10,
);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const configuration = lireJson(CHEMINS.config);
const phase0 = configuration.environnement;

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
 * Campagne exécutée dans le navigateur. Cette fonction est sérialisée par
 * Playwright : elle ne référence aucune variable du module Node, tout arrive
 * par `parametres`. Les niveaux sont imposés par injection interne au manager,
 * jamais par une option publique du producteur.
 */
async function campagneNavigateur(parametres) {
  const {
    niveaux,
    jeux,
    lods,
    paliers,
    executions,
    framesGpu,
    framesRendu,
    tolerance,
  } = parametres;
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
  const { buildComputeSnapshot } =
    await import("/src/core/SensorComputeSnapshot.js");
  const { meshContentFingerprint } =
    await import("/src/core/SensorMeshFingerprint.js");
  const { createTerrainHeightField } =
    await import("/src/core/TerrainHeightField.js");
  const { createTerrainSampler } =
    await import("/src/core/TerrainOcclusion.js");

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
    id: "producteur-v-banc-decisionnel-occluder",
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
  const definitionsJeux = {
    synthetique: {
      description: "un ellipsoïde interposé, aucun sampler terrain ni 3D Tiles",
      occulteur: "ellipsoïde 4 km à 8 km",
    },
    carte_reelle_echantillonnee: {
      description:
        "champ de hauteurs échantillonné 96 × 96 du banc CPU, avec horizon map",
      largeur: 96,
      hauteur: 96,
      azimuths: 64,
    },
    tiles3d_fixture: {
      description:
        "72 proxies dérivés de la boîte racine du fixture 3D Tiles local",
      divisions: [6, 3, 4],
    },
  };
  const empreintesJeux = Object.fromEntries(
    jeux.map((jeu) => [jeu, fnv(JSON.stringify(definitionsJeux[jeu]))]),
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
          raison: "niveau 1 imposé par le harnais",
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
      // Niveau 2 : détection interne de production, sans option publique.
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
        id: `banc-${jeu}-${lod}-${palier}-${i}`,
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

  function referenceCpu(capteur, snapshot) {
    const outer = new Float64Array(snapshot.n);
    const direction = new Cartesian3();
    for (let i = 0; i < snapshot.n; i++) {
      direction.x = snapshot.directions[i * 4];
      direction.y = snapshot.directions[i * 4 + 1];
      direction.z = snapshot.directions[i * 4 + 2];
      const tMax = snapshot.directions[i * 4 + 3];
      const hit = capteur._firstHit(direction, tMax);
      outer[i] = hit === null ? tMax : Math.min(tMax, hit);
    }
    return outer;
  }

  function verifierGeometrie(capteur, maillage) {
    let desaccords = 0;
    let desaccordsClassification = 0;
    let maximum = 0;
    const positions = maillage?.positions;
    if (!positions) {
      return {
        desaccords: 1,
        desaccordsClassification: 1,
        maximum: 0,
        verifications: 0,
      };
    }
    let verifications = 0;
    for (let i = 0; i + 2 < positions.length; i += 3 * 37) {
      const point = new Cartesian3(
        positions[i],
        positions[i + 1],
        positions[i + 2],
      );
      const delta = Cartesian3.subtract(
        point,
        capteur.origin,
        new Cartesian3(),
      );
      const distance = Cartesian3.magnitude(delta);
      if (!(distance > 0.0)) {
        continue;
      }
      const direction = Cartesian3.normalize(delta, new Cartesian3());
      if (!(direction.z > 0.0)) {
        continue;
      }
      const tMax = capteur.zMax / direction.z;
      const hit = capteur._firstHit(direction, tMax);
      const attendu = hit === null ? tMax : Math.min(tMax, hit);
      const ecart = Math.abs(distance - attendu);
      const seuil = Math.max(
        tolerance.absolue,
        tolerance.relative * Math.abs(attendu),
      );
      verifications++;
      maximum = Math.max(maximum, ecart);
      if (ecart > seuil) {
        desaccords++;
      }
      // Un maillage qui s'arrête nettement avant tMax alors que l'oracle CPU
      // ne voit aucun occulteur est un désaccord de classification, pas une
      // simple tolérance de distance.
      if (hit === null && distance < tMax - seuil) {
        desaccordsClassification++;
      }
    }
    return {
      desaccords,
      desaccordsClassification,
      maximum,
      verifications,
    };
  }

  // Étape 2 du cadrage : oracle CPU joué avant tout calcul GPU, sur les trois
  // jeux et les trois LOD, avec trois exécutions déterministes.
  const oracle = [];
  for (const jeu of jeux) {
    for (const lod of lods) {
      const passes = [];
      for (let execution = 0; execution < executions; execution++) {
        const manager = nouveauManager(0);
        configurerDrapeaux(manager, jeu);
        const capteurs = creerCapteurs(manager, jeu, lod, 1);
        await manager._computeBackendReady;
        const capteur = capteurs[0];
        capteur._beginScan();
        const snapshot = buildComputeSnapshot(
          capteur,
          capteur._scan,
          capteur._scan.grid,
        );
        const cpu = referenceCpu(capteur, snapshot);
        // La référence CPU est publiée dans le scan avant assemblage : sans
        // cette écriture, `_finalizeMesh()` construirait un maillage à distances
        // nulles et l'oracle géométrique serait faux par construction.
        for (let i = 0; i < cpu.length; i++) {
          capteur._scan.outerDistances[i] = cpu[i];
        }
        capteur._finalizeMesh();
        const maillage = capteur.getMesh();
        const geometrie = verifierGeometrie(capteur, maillage);
        passes.push({
          directions: snapshot.n,
          referenceHash: hashTableau(cpu),
          empreinteMaillage: meshContentFingerprint(maillage),
          versionMaillage: capteur.getMeshVersion(),
          hits: cpu.filter(
            (distance, index) =>
              distance < snapshot.directions[index * 4 + 3] - 1e-9,
          ).length,
          desaccordsGeometrie: geometrie.desaccords,
          desaccordsClassification: geometrie.desaccordsClassification,
          ecartMaximum: geometrie.maximum,
          verificationsGeometrie: geometrie.verifications,
        });
        for (const element of capteurs) {
          element.destroy();
        }
        manager.destroy();
      }
      const stable = passes.every(
        (passage) =>
          passage.referenceHash === passes[0].referenceHash &&
          passage.empreinteMaillage === passes[0].empreinteMaillage &&
          passage.versionMaillage === passes[0].versionMaillage &&
          passage.directions === passes[0].directions &&
          passage.hits === passes[0].hits,
      );
      const sansDesaccord = passes.every(
        (passage) =>
          passage.desaccordsGeometrie === 0 &&
          passage.desaccordsClassification === 0,
      );
      oracle.push({
        jeu,
        lod,
        passes,
        stable,
        verdict: stable && sansDesaccord ? "recevable" : "rejete",
      });
    }
  }

  async function mesurerScenario({ niveau, jeu, lod, palier, execution }) {
    const manager = nouveauManager(niveau);
    configurerDrapeaux(manager, jeu);
    const capteurs = creerCapteurs(manager, jeu, lod, palier);
    const volumes = capteurs.map(
      (capteur) =>
        new DetailedSensorVolume({ sensor: capteur, scene: viewer.scene }),
    );
    try {
      await manager._computeBackendReady;
      const instance = manager._computeInstance;
      const soumissions = [];
      const lectures = [];
      const verifications = [];
      const constructions = [];
      if (instance && typeof instance.submit === "function") {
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
      for (const capteur of capteurs) {
        const oracleInterne = capteur._oracleGpuConforme.bind(capteur);
        capteur._oracleGpuConforme = (snapshot, distances) => {
          const debut = performance.now();
          const conforme = oracleInterne(snapshot, distances);
          verifications.push({
            conforme,
            ms: performance.now() - debut,
          });
          return conforme;
        };
        const construire = capteur._construireMaillage.bind(capteur);
        capteur._construireMaillage = (grille, distances) => {
          const debut = performance.now();
          const resultat = construire(grille, distances);
          constructions.push(performance.now() - debut);
          return resultat;
        };
      }

      const recalculs = [];
      for (let frame = 0; frame < framesGpu; frame++) {
        await new Promise((resoudre) => requestAnimationFrame(resoudre));
        recalculs.push(manager.update(Infinity));
      }
      const debutPublication = performance.now();
      for (const volume of volumes) {
        volume.sync();
      }
      const publicationMs = performance.now() - debutPublication;

      const cpuFrame = [];
      const instants = [];
      for (let frame = 0; frame < framesRendu; frame++) {
        await new Promise((resoudre) => requestAnimationFrame(resoudre));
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
      const maillage = capteurs.length ? capteurs[0].getMesh() : null;
      const replis = capteurs.reduce(
        (total, capteur) => total + capteur._gpuFallbacks,
        0,
      );
      const moyenne = (valeurs) =>
        valeurs.length
          ? valeurs.reduce((total, valeur) => total + valeur, 0.0) /
            valeurs.length
          : 0;
      return {
        jeu,
        lod,
        palier,
        execution,
        soumissionMs: moyenne(soumissions),
        readbackMs: moyenne(lectures),
        empreinteMs: moyenne(constructions),
        publicationMs,
        uploadMs: 0,
        cpuParImageMs: trieCpu[Math.floor(trieCpu.length / 2)],
        fpsMoyen: fps.length ? moyenne(fps) : 0,
        fpsMinimum: fps.length ? Math.min(...fps) : 0,
        senseursRecalcules: recalculs.reduce(
          (total, valeur) => total + valeur,
          0,
        ),
        tauxRepliCpu: capteurs.length ? replis / capteurs.length : 0,
        oracle: {
          echantillons: verifications.length,
          desaccords: verifications.filter((entree) => !entree.conforme).length,
          ms: moyenne(verifications.map((entree) => entree.ms)),
        },
        rendu: {
          frames: framesRendu,
          renderQuality: volumes.length ? volumes[0].renderQuality : "HIGH",
          canvas: environnement.canvas,
          requestRenderMode: viewer.scene.requestRenderMode,
          boucle: "requestAnimationFrame + viewer.render() explicite",
        },
        semantique: {
          backendDetecte: manager._computeBackend.niveau,
          backendInstance: instance ? instance.niveau : "cpu",
          meshVersion: capteurs.length ? capteurs[0].getMeshVersion() : -1,
          meshEmpreinte: maillage ? meshContentFingerprint(maillage) : "",
          vertexCount: maillage ? maillage.vertexCount : 0,
          triangleCount: maillage ? maillage.triangleCount : 0,
        },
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
              await mesurerScenario({ niveau, jeu, lod, palier, execution }),
            );
          }
        }
      }
      parExecution.push(enregistrements);
    }
    resultats[String(niveau)] = parExecution;
  }
  viewer.entities.remove(occulteur);
  return {
    environnement,
    oracle,
    empreintesJeux,
    definitionsJeux,
    niveaux: resultats,
  };
}

async function executerCampagne() {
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
      executablePath: phase0.navigateur,
      headless: false,
      args: phase0.arguments,
    });
    const page = await navigateur.newPage({
      viewport: { width: 1920, height: 1080 },
    });
    const erreurs = [];
    page.on("pageerror", (erreur) => erreurs.push(String(erreur)));
    await page.goto(`${BASE_URL}/prototype/pylones.html?tiles3d=0`);
    await page.waitForFunction(
      () => window.openSensorPrototype && window.Cesium,
      null,
      { timeout: 60000 },
    );
    const campagne = await page.evaluate(campagneNavigateur, {
      niveaux: NIVEAUX,
      jeux: JEUX,
      lods: LODS,
      paliers: PALIERS,
      executions: EXECUTIONS,
      framesGpu: FRAMES_GPU,
      framesRendu: FRAMES_RENDU,
      tolerance: TOLERANCE,
    });
    campagne.erreurs = erreurs;
    return campagne;
  } finally {
    if (navigateur) {
      await navigateur.close();
    }
    serveur.kill("SIGTERM");
  }
}

function assemblerRapports(campagne, portes) {
  const protocole = {
    chemin: CHEMINS.protocole,
    sha256: sha256(readFileSync(CHEMINS.protocole, "utf8")),
  };
  const cadrage = {
    chemin: CHEMINS.cadrage,
    sha256: sha256(readFileSync(CHEMINS.cadrage, "utf8")),
  };
  const oracle = {
    chemin: CHEMINS.oracle,
    sha256: sha256(readFileSync(CHEMINS.oracle, "utf8")),
    parJeuLOD: campagne.oracle,
  };
  const oracleSansDesaccord = campagne.oracle.every(
    (entree) => entree.verdict === "recevable",
  );
  const environnement = campagne.environnement;
  const bancMateriel =
    !LOGICIEL.test(environnement.renderer || "") &&
    environnement.webgl2 &&
    environnement.timer &&
    environnement.canvas === "1920x1080";

  const scenariosParNiveau = {};
  const conditionsParNiveau = {};
  const determinismeParNiveau = {};
  for (const niveau of NIVEAUX) {
    const executions = campagne.niveaux[String(niveau)];
    const empreintes = executions.map((enregistrements) =>
      sha256(
        JSON.stringify(
          enregistrements.map((enregistrement) => ({
            jeu: enregistrement.jeu,
            lod: enregistrement.lod,
            palier: enregistrement.palier,
            semantique: enregistrement.semantique,
            // Seuls les résultats d'oracle entrent dans l'empreinte : `ms` est
            // un temps CPU variable et n'est pas un résultat déterministe.
            oracle: {
              echantillons: enregistrement.oracle.echantillons,
              desaccords: enregistrement.oracle.desaccords,
            },
            rendu: enregistrement.rendu,
          })),
        ),
      ),
    );
    const stable = empreintes.every((empreinte) => empreinte === empreintes[0]);
    const versionsStables = JEUX.every((jeu) =>
      LODS.every((lod) =>
        PALIERS.every((palier) => {
          const versions = executions
            .map((enregistrements) =>
              enregistrements.find(
                (entree) =>
                  entree.jeu === jeu &&
                  entree.lod === lod &&
                  entree.palier === palier,
              ),
            )
            .filter(Boolean)
            .map((entree) => entree.semantique.meshVersion);
          return versions.length === EXECUTIONS && new Set(versions).size === 1;
        }),
      ),
    );
    const conditions = executions.map((enregistrements) => ({
      oracle:
        oracleSansDesaccord &&
        enregistrements.every((entree) => entree.oracle.desaccords === 0),
      bancMateriel,
      canvas: enregistrements.every(
        (entree) => entree.rendu.canvas === "1920x1080",
      ),
      renduActif: enregistrements.every(
        (entree) =>
          entree.rendu.renderQuality === "HIGH" &&
          entree.rendu.frames === FRAMES_RENDU &&
          entree.rendu.requestRenderMode === false,
      ),
      troisExecutions: executions.length === EXECUTIONS,
      determinisme: stable,
      versionsStables,
      sansErreursNavigateur: campagne.erreurs.length === 0,
    }));
    conditionsParNiveau[niveau] = conditions;
    determinismeParNiveau[niveau] = { empreintes, stable, versionsStables };

    const scenarios = [];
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
          const recevables = passes.filter((_entree, index) =>
            Object.values(conditions[index]).every(Boolean),
          );
          const postes = Object.fromEntries(
            POSTES.map((poste) => [
              poste,
              synthetiser(recevables.map((entree) => entree[poste])),
            ]),
          );
          scenarios.push({
            jeu,
            lod,
            palier,
            executions: passes.length,
            executionsRecevables: recevables.length,
            postes,
            coutPropreMs: synthetiser(
              recevables.map((entree) => coutPropre(entree)),
            ),
            senseursRecalcules: passes.map(
              (entree) => entree.senseursRecalcules,
            ),
            tauxRepliCpu: synthetiser(
              recevables.map((entree) => entree.tauxRepliCpu),
            ),
            oracleEchantillons: synthetiser(
              recevables.map((entree) => entree.oracle.echantillons),
            ),
            oracleDesaccords: synthetiser(
              recevables.map((entree) => entree.oracle.desaccords),
            ),
            semantique: passes[0].semantique,
            rendu: passes[0].rendu,
          });
        }
      }
    }
    scenariosParNiveau[niveau] = scenarios;
  }

  const portesOk = portesReunies(portes);
  const executionsRecevables = NIVEAUX.every((niveau) =>
    conditionsParNiveau[niveau].every((condition) =>
      Object.values(condition).every(Boolean),
    ),
  );
  const gains = {
    1: calculerGains(scenariosParNiveau[0], scenariosParNiveau[1]),
    2: calculerGains(scenariosParNiveau[0], scenariosParNiveau[2]),
  };
  const gainIntegre = executionsRecevables ? gains[2].gainIntegre : null;
  const verdict = determinerVerdict({
    portesReunies: portesOk,
    oracleSansDesaccord,
    executionsRecevables,
    gainIntegre,
  });
  const publierGains = verdict !== "non_recevable";

  const rapports = {};
  for (const niveau of NIVEAUX) {
    rapports[niveau] = {
      phase: `Banc décisionnel — niveau ${niveau} (${NOMS_NIVEAU[niveau]})`,
      decisionnel: true,
      source: "scripts/producteur-v-banc-decisionnel.mjs",
      cadrage,
      protocole,
      configuration: {
        chemin: CHEMINS.config,
        sha256: sha256(readFileSync(CHEMINS.config, "utf8")),
        navigateur: phase0.navigateur,
        arguments: phase0.arguments,
        environnement,
      },
      accord: {
        chemin: portes.accord.chemin,
        marqueurs: portes.accord.marqueurs,
      },
      oracle: {
        ...oracle,
        niveau: NOMS_NIVEAU[niveau],
      },
      banc: {
        jeux: JEUX,
        empreintesJeux: campagne.empreintesJeux,
        definitionsJeux: campagne.definitionsJeux,
        lods: LODS,
        paliers: PALIERS,
        executions: EXECUTIONS,
        framesGpu: FRAMES_GPU,
        framesRendu: FRAMES_RENDU,
        erreurs: campagne.erreurs,
        postes: {
          soumissionMs: "moyenne des appels backend.submit() instrumentés.",
          readbackMs:
            "moyenne des backend.read() aboutis ; inclus dans le coût propre.",
          empreinteMs:
            "moyenne de _construireMaillage(), empreinte de contenu incluse.",
          publicationMs:
            "temps de DetailedSensorVolume.sync() : échange atomique et upload inclus.",
          uploadMs:
            "0 : l'upload est déjà contenu dans publicationMs, sans double comptage.",
          cpuParImageMs: "médiane du temps CPU de viewer.render().",
          fpsMoyen: "moyenne des intervalles requestAnimationFrame.",
          fpsMinimum: "plus faible FPS observé.",
          senseursRecalcules:
            "somme des retours de manager.update() par frame.",
          tauxRepliCpu: "nombre de replis internes divisé par les senseurs.",
        },
        postesCoutPropre: POSTES_COUT_PROPRE,
        coutPropreExclu: [
          "cpuParImageMs",
          "fpsMoyen",
          "fpsMinimum",
          "(rendu Cesium : poste commun)",
          "uploadMs (déjà contenu dans publicationMs)",
        ],
      },
      determinisme: determinismeParNiveau[niveau],
      recevabilite: {
        parExecution: conditionsParNiveau[niveau],
        verdict: conditionsParNiveau[niveau].every((condition) =>
          Object.values(condition).every(Boolean),
        )
          ? "recevable"
          : "non_recevable",
      },
      resultats: scenariosParNiveau[niveau],
      gainIntegre:
        niveau === 0 ? null : publierGains ? gains[niveau].gainIntegre : null,
      gainsParScenario:
        niveau === 0 || !publierGains ? null : gains[niveau].parScenario,
      verdict,
      etatGain: "en_attente_de_la_phase_5",
      conclusion:
        "Rapport produit par la campagne décisionnelle après accord explicite. Aucun verdict ne constitue une adoption ni une réouverture d'ADR.",
    };
  }

  rapports.verdict = {
    phase: "Banc décisionnel du producteur de V — verdict consolidé",
    decisionnel: true,
    source: "scripts/producteur-v-banc-decisionnel.mjs",
    cadrage,
    protocole,
    configuration: {
      chemin: CHEMINS.config,
      sha256: sha256(readFileSync(CHEMINS.config, "utf8")),
      environnement,
    },
    accord: {
      chemin: portes.accord.chemin,
      marqueurs: portes.accord.marqueurs,
    },
    portes,
    oracle: {
      ...oracle,
      sansDesaccord: oracleSansDesaccord,
    },
    recevabilite: {
      bancMateriel,
      parNiveau: Object.fromEntries(
        NIVEAUX.map((niveau) => [
          niveau,
          conditionsParNiveau[niveau].map((condition) =>
            Object.values(condition).every(Boolean) ? "recevable" : "rejete",
          ),
        ]),
      ),
      global: executionsRecevables ? "recevable" : "non_recevable",
    },
    determinationGain: {
      formule:
        "gain par scénario = (médiane_baseline - médiane_candidat) / médiane_baseline × 100 ; gain intégré = médiane des gains de scénarios ; aucune mesure retirée",
      baseline: "niveau 0",
      candidatRetenu: "niveau 2, chaîne de production WebGPU → WebGL2 → CPU",
      comparaisonDiagnostic: "niveau 1 (WebGL2 seul)",
      seuil: SEUIL_GAIN,
      rendu: "actif dans les deux bras, exclu comme poste commun",
    },
    gains: publierGains
      ? {
          niveau1: gains[1],
          niveau2: gains[2],
        }
      : null,
    gainIntegre,
    verdict,
    etatGain: "en_attente_de_la_phase_5",
    adoption:
      "Aucune adoption. Toute réouverture des ADR-0006, ADR-0008 ou ADR-0012 exige une décision formelle séparée.",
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
  return rapports;
}

function afficherPortes(portes) {
  for (const [nom, porte] of Object.entries(portes)) {
    const etat = porte.ok ? "OK" : "BLOQUÉ";
    console.log(`porte ${nom} : ${etat}`);
    for (const raison of porte.raison) {
      console.log(`  - ${raison}`);
    }
  }
}

async function principal() {
  const portes = verifierPortes({
    chemin: process.env.OPEN_SENSOR_PRODUCTEUR_V_BANC_DECISIONNEL_ACCORD,
    autorisation: process.env.OPEN_SENSOR_PRODUCTEUR_V_BANC_DECISIONNEL,
  });
  afficherPortes(portes);
  if (!portes.accord.ok) {
    console.log("Modèle de fichier d'accord attendu, hors dépôt :");
    console.log(MODELE_ACCORD);
  }
  const executer = process.argv.includes("--executer");
  if (!executer || !portesReunies(portes)) {
    console.log(
      "Harnais en mode vérification : aucune campagne lancée, aucune mesure lue, " +
        "aucun gain publié, aucun rapport écrit.",
    );
    return;
  }
  console.log("Campagne décisionnelle autorisée : exécution du banc complet.");
  const campagne = await executerCampagne();
  const rapports = assemblerRapports(campagne, portes);
  for (const niveau of NIVEAUX) {
    await ecrireRapport(CHEMINS.rapports[niveau], rapports[niveau]);
  }
  await ecrireRapport(CHEMINS.rapports.verdict, rapports.verdict);
  console.log(
    `Verdict : ${rapports.verdict.verdict} | gain intégré : ` +
      `${rapports.verdict.gainIntegre ?? "non calculé"} | ` +
      `${CHEMINS.rapports.verdict}`,
  );
}

await principal();
