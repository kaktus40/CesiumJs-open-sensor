// Prototype measure-only de parallélisation des tests d'occlusion indépendants.
// Il n'injecte rien dans `src/` : il réutilise le backend déjà possédé par le
// SensorManager (chaîne figée WebGPU → WebGL2 → CPU) et le snapshot normalisé
// du producteur. Deux chemins sont soumis au même backend : un lot complet
// (séquentiel) et plusieurs lots de rayons contigus (parallèle). La synthèse
// concatène les lots dans l'ordre figé « lot puis rayon », le noyau départageant
// les égalités par index de candidat croissant. Le résultat est comparé au
// chemin séquentiel et au CPU avec la tolérance figée, puis publié au maillage
// pour vérifier la stabilité de `getMeshVersion()`. Aucun gain intégré, aucun
// banc décisionnel, aucune option publique.

import { DetailedSensor } from "/src/core/DetailedSensor.js";
import { DetailedSensorVolume } from "/src/DetailedSensorVolume.js";
import { SensorManager } from "/src/core/SensorManager.js";
import { buildComputeSnapshot } from "/src/core/SensorComputeSnapshot.js";

const {
  Cartesian3,
  Color,
  HeadingPitchRange,
  Math: CesiumMath,
  Matrix4,
  Viewer,
} = window.Cesium;

const LOTS = 4;
const LOD = 0;
const FRAMES_ATTENTE_MAX = 96;
const TOLERANCE_ABSOLUE = 1e-3;
const TOLERANCE_RELATIVE = 1e-5;

const viewer = new Viewer("cesiumContainer", {
  animation: false,
  baseLayerPicker: false,
  geocoder: false,
  homeButton: false,
  infoBox: false,
  sceneModePicker: false,
  selectionIndicator: false,
  timeline: false,
  navigationHelpButton: false,
  baseLayer: false,
  requestRenderMode: false,
  skyBox: false,
  skyAtmosphere: false,
  fog: false,
  scene3DOnly: true,
});
viewer.scene.globe.baseColor = Color.fromCssColorString("#0b1118");
const etatElement = document.getElementById("etat");
const bouton = document.getElementById("btn-relancer");

let manager = null;
let volumes = [];
let promesse = Promise.resolve(null);
let resolution = null;

function detruireScene() {
  for (const volume of volumes) {
    volume.destroy();
  }
  volumes = [];
  manager?.destroy();
  manager = null;
  while (viewer.scene.primitives.length > 0) {
    viewer.scene.primitives.remove(viewer.scene.primitives.get(0));
  }
  viewer.entities.removeAll();
}

const arrondi = (valeur) => Math.round(valeur * 1000) / 1000;

/**
 * Découpe un snapshot en lots contigus de rayons. Chaque lot garde les mêmes
 * descripteurs et la même tolérance : seules les directions et `n` changent.
 * L'index de début est conservé pour documenter l'ordre de synthèse.
 */
function decouperEnLots(snapshot, nombreLots) {
  const lots = [];
  const taille = Math.ceil(snapshot.n / nombreLots);
  for (let debut = 0; debut < snapshot.n; debut += taille) {
    const fin = Math.min(snapshot.n, debut + taille);
    lots.push({
      ...snapshot,
      directions: snapshot.directions.slice(debut * 4, fin * 4),
      n: fin - debut,
      indexDebut: debut,
    });
  }
  return lots;
}

/** Synthèse déterministe : lot puis rayon dans l'ordre de la grille d'origine. */
function syntheser(resultats, n) {
  const brut = new Float64Array(n);
  let curseur = 0;
  for (const lot of resultats) {
    for (let i = 0; i < lot.length; i++) {
      brut[curseur++] = lot[i];
    }
  }
  return brut;
}

/** Convertit la sortie brute du noyau en distance extérieure publiée. */
function versOuter(brut, directions, n) {
  const outer = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const tMax = directions[i * 4 + 3];
    const distance = brut[i];
    outer[i] = distance > 0 ? Math.min(tMax, distance) : tMax;
  }
  return outer;
}

/** Référence CPU exhaustive sur la même grille et la même tolérance de tangence. */
function referenceCpu(sensor, snapshot) {
  const outer = new Float64Array(snapshot.n);
  const direction = new Cartesian3();
  for (let i = 0; i < snapshot.n; i++) {
    direction.x = snapshot.directions[i * 4];
    direction.y = snapshot.directions[i * 4 + 1];
    direction.z = snapshot.directions[i * 4 + 2];
    const tMax = snapshot.directions[i * 4 + 3];
    const hit = sensor._firstHit(direction, tMax);
    outer[i] = hit === null ? tMax : Math.min(tMax, hit);
  }
  return outer;
}

/**
 * Soumet un ou plusieurs lots au backend possédé par le manager, attend les
 * readbacks complets par frames, puis synthétise. Les temps sont des temps
 * muraux measure-only : ils n'alimentent aucun seuil ni décision.
 */
async function mesurerChemin(backend, snapshot, nombreLots) {
  const lots = decouperEnLots(snapshot, nombreLots);
  const jetons = [];
  const soumissions = [];
  const lectures = new Array(lots.length).fill(0);
  const debut = performance.now();
  for (const lot of lots) {
    const avant = performance.now();
    jetons.push(backend.submit(lot));
    soumissions.push(performance.now() - avant);
  }
  const soumissionMs = soumissions.reduce((total, valeur) => total + valeur, 0);

  const resultats = new Array(jetons.length).fill(null);
  let frames = 0;
  while (
    resultats.some((valeur) => valeur === null) &&
    frames < FRAMES_ATTENTE_MAX
  ) {
    await new Promise((resoudre) => requestAnimationFrame(resoudre));
    frames++;
    for (let i = 0; i < jetons.length; i++) {
      if (resultats[i] !== null) {
        continue;
      }
      const avant = performance.now();
      const valeur = backend.read(jetons[i]);
      lectures[i] += performance.now() - avant;
      if (valeur) {
        resultats[i] = valeur;
      }
    }
  }
  const attenteMs = performance.now() - debut;
  const rapport = {
    lots: lots.length,
    rayonsParLot: lots.map((lot) => lot.n),
    frames,
    soumissionMs: arrondi(soumissionMs),
    readbackMs: arrondi(lectures.reduce((total, valeur) => total + valeur, 0)),
    attenteMs: arrondi(attenteMs),
    soumissionParLot: soumissions.map(arrondi),
    readbackParLot: lectures.map(arrondi),
  };
  if (resultats.some((valeur) => valeur === null)) {
    for (const jeton of jetons) {
      backend.cancel?.(jeton);
    }
    return { ...rapport, ok: false };
  }
  return { ...rapport, ok: true, brut: syntheser(resultats, snapshot.n) };
}

function mesurerPublication(sensor, grid, outer) {
  const debut = performance.now();
  sensor._publierMaillage(grid, outer);
  return {
    version: sensor.getMeshVersion(),
    ms: arrondi(performance.now() - debut),
  };
}

function rapportChemin(chemin) {
  if (!chemin) {
    return null;
  }
  const { brut, ...reste } = chemin;
  return reste;
}

function afficherEtat(resultat) {
  const comparaison = resultat.comparaison;
  etatElement.textContent =
    `${resultat.backendInstance} · ${resultat.lots} lots · ` +
    `${resultat.rayons} rayons · écart max ${comparaison.maxAbsSeqPar.toFixed(3)} m · ` +
    `hors tolérance CPU ${comparaison.horsToleranceCpuPar} · ` +
    `version stable ${resultat.versionStable ? "oui" : "non"}`;
}

async function rendre() {
  detruireScene();
  const origine = Cartesian3.fromDegrees(-75.0, 40.0, 12000.0);
  viewer.camera.lookAt(
    origine,
    new HeadingPitchRange(
      CesiumMath.toRadians(25.0),
      CesiumMath.toRadians(-25.0),
      160000.0,
    ),
  );

  const ellipsoide = viewer.entities.add({
    id: "producteur-v-parallele-ellipsoide",
    position: Cartesian3.fromDegrees(-75.0, 40.0, 9000.0),
    ellipsoid: {
      radii: new Cartesian3(5000.0, 5000.0, 5000.0),
      material: Color.RED,
    },
  });
  const boite = viewer.entities.add({
    id: "producteur-v-parallele-boite",
    position: Cartesian3.fromDegrees(-75.02, 40.0, 9500.0),
    box: {
      dimensions: new Cartesian3(4000.0, 4000.0, 4000.0),
      material: Color.BLUE,
    },
  });

  manager = new SensorManager();
  manager.addOccluder(ellipsoide);
  manager.addOccluder(boite);
  manager.setCamera(viewer.camera);
  await manager._computeBackendReady;
  const backend = manager._computeInstance;

  const capteur = DetailedSensor.conic({
    id: "producteur-v-parallele-senseur",
    zMin: 0.0,
    zMax: 30000.0,
    maximumRadius: 30000.0,
    modelMatrix: Matrix4.fromTranslation(origine),
    outerHalfAngle: 0.3,
    lod: LOD,
    color: Color.CYAN.withAlpha(0.35),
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
  const volume = new DetailedSensorVolume({
    sensor: capteur,
    scene: viewer.scene,
  });
  volumes.push(volume);

  const scan = capteur._ensureScan();
  const snapshot = buildComputeSnapshot(capteur, scan, scan.grid);
  const cpu = referenceCpu(capteur, snapshot);
  const typesKernel = [
    ...new Set(scan.candidates.map((c) => c.descriptor.kind)),
  ];

  let sequentiel = null;
  let parallele = null;
  if (snapshot.eligible && backend) {
    sequentiel = await mesurerChemin(backend, snapshot, 1);
    parallele = await mesurerChemin(backend, snapshot, LOTS);
  }
  const outerSeq = sequentiel?.ok
    ? versOuter(sequentiel.brut, snapshot.directions, snapshot.n)
    : cpu;
  const outerPar = parallele?.ok
    ? versOuter(parallele.brut, snapshot.directions, snapshot.n)
    : cpu;

  const comparaison = {
    maxAbsSeqPar: 0,
    desaccordHitNull: 0,
    horsToleranceCpuSeq: 0,
    horsToleranceCpuPar: 0,
  };
  for (let i = 0; i < snapshot.n; i++) {
    const tMax = snapshot.directions[i * 4 + 3];
    comparaison.maxAbsSeqPar = Math.max(
      comparaison.maxAbsSeqPar,
      Math.abs(outerSeq[i] - outerPar[i]),
    );
    const hitSeq = outerSeq[i] < tMax - 1e-9;
    const hitPar = outerPar[i] < tMax - 1e-9;
    if (hitSeq !== hitPar) {
      comparaison.desaccordHitNull++;
    }
    const tolerance = Math.max(
      TOLERANCE_ABSOLUE,
      TOLERANCE_RELATIVE * Math.abs(cpu[i]),
    );
    if (Math.abs(outerSeq[i] - cpu[i]) > tolerance) {
      comparaison.horsToleranceCpuSeq++;
    }
    if (Math.abs(outerPar[i] - cpu[i]) > tolerance) {
      comparaison.horsToleranceCpuPar++;
    }
  }
  comparaison.maxAbsSeqPar = arrondi(comparaison.maxAbsSeqPar);

  const publicationSeq = mesurerPublication(capteur, scan.grid, outerSeq);
  const publicationPar = mesurerPublication(capteur, scan.grid, outerPar);
  // Réduire une distance garantit une empreinte différente : l'augmenter
  // au-delà de tMax serait écrasé par le `Math.min(tMax, hit)` de la publication.
  const perturbe = outerPar.slice();
  perturbe[0] *= 0.5;
  const publicationPerturbe = mesurerPublication(capteur, scan.grid, perturbe);
  const publicationRetour = mesurerPublication(capteur, scan.grid, outerSeq);
  const publicationFinale = mesurerPublication(capteur, scan.grid, outerPar);
  const versionStable =
    publicationPar.version === publicationSeq.version &&
    publicationPerturbe.version !== publicationSeq.version &&
    publicationRetour.version === publicationSeq.version &&
    publicationFinale.version === publicationSeq.version;

  volume.sync();
  let frames = 0;
  for (; frames < 8; frames++) {
    await new Promise((resoudre) => requestAnimationFrame(resoudre));
    viewer.render();
  }

  const resultat = {
    backendDetecte: manager._computeBackend.niveau,
    backendInstance: backend ? backend.niveau : "cpu",
    deviceWebgpu: Boolean(manager._computeBackend.webgpu?.device),
    mesurable: Boolean(snapshot.eligible && backend),
    lots: LOTS,
    rayons: snapshot.n,
    candidats: snapshot.count,
    typesKernel,
    ordreSynthese:
      "lot puis rayon ; départage min(t) par index de candidat croissant",
    tolerance: {
      absolue: TOLERANCE_ABSOLUE,
      relative: TOLERANCE_RELATIVE,
    },
    sequentiel: rapportChemin(sequentiel),
    parallele: rapportChemin(parallele),
    comparaison,
    versions: {
      sequentiel: publicationSeq,
      parallele: publicationPar,
      perturbe: publicationPerturbe,
      retour: publicationRetour,
      finale: publicationFinale,
    },
    versionStable,
    triangleCount: capteur.getMesh().triangleCount,
    replis: capteur._gpuFallbacks,
    frames,
    canvas: `${viewer.scene.canvas.width}x${viewer.scene.canvas.height}`,
    cameraHeight: viewer.camera.positionCartographic.height,
  };
  afficherEtat(resultat);
  return resultat;
}

function lancer() {
  promesse = rendre().catch((erreur) => {
    etatElement.textContent = `Échec de la mesure : ${String(erreur)}`;
    throw erreur;
  });
  resolution = promesse;
  return promesse;
}

bouton.addEventListener("click", function () {
  lancer();
});

window.addEventListener("beforeunload", function () {
  detruireScene();
});

window.openProducteurVParallele = {
  get promesse() {
    return promesse;
  },
  get etat() {
    return resolution;
  },
  relancer: lancer,
  viewer,
};

etatElement.textContent = "Mesure en cours…";
lancer();
