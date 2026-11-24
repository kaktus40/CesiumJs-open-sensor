// Page de démonstration réutilisable du producteur de V. Elle pilote le code de
// production sans ajouter d'option publique : le détection interne choisit le
// backend, le noyau GPU calcule V, le maillage est publié au CPU, puis Cesium
// dessine les volumes. `window.openProducteurVRendu` permet de relancer la scène
// et de lire l'état pour une capture automatisée.

import { DetailedSensor } from "/src/core/DetailedSensor.js";
import { DetailedSensorVolume } from "/src/DetailedSensorVolume.js";
import { SensorManager } from "/src/core/SensorManager.js";

const {
  Cartesian3,
  Color,
  HeadingPitchRange,
  Math: CesiumMath,
  Matrix4,
  Viewer,
} = window.Cesium;

const SENSEURS = 9;
const LOD = 0;
const FRAMES_MAX = 24;
const FRAMES_FINALES = 4;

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

function afficherEtat(resultat) {
  const versPubliees = resultat.versions.filter(
    (version) => version >= 0,
  ).length;
  etatElement.textContent =
    `${resultat.backendInstance} · ${versPubliees}/${resultat.versions.length} maillages · ` +
    `${resultat.replis} repli(s) · ${resultat.frames} frame(s)`;
}

async function rendre() {
  detruireScene();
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

  manager = new SensorManager();
  manager.addOccluder(occulteur);
  manager.setCamera(viewer.camera);
  const capteurs = [];
  const couleurs = [Color.CYAN.withAlpha(0.35), Color.ORANGE.withAlpha(0.35)];
  for (let index = 0; index < SENSEURS; index++) {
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
      lod: LOD,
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
  for (; frames < FRAMES_MAX; frames++) {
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
  for (let image = 0; image < FRAMES_FINALES; image++) {
    await new Promise((resoudre) => requestAnimationFrame(resoudre));
    viewer.render();
  }

  const resultat = {
    backendDetecte: manager._computeBackend.niveau,
    backendInstance: manager._computeInstance
      ? manager._computeInstance.niveau
      : "cpu",
    deviceWebgpu: Boolean(manager._computeBackend.webgpu?.device),
    versions: capteurs.map((capteur) => capteur.getMeshVersion()),
    triangleCount: capteurs[0].getMesh().triangleCount,
    replis: capteurs.reduce(
      (total, capteur) => total + capteur._gpuFallbacks,
      0,
    ),
    frames,
    canvas: `${viewer.scene.canvas.width}x${viewer.scene.canvas.height}`,
    cameraHeight: viewer.camera.positionCartographic.height,
  };
  afficherEtat(resultat);
  return resultat;
}

function lancer() {
  promesse = rendre().catch((erreur) => {
    etatElement.textContent = `Échec du rendu : ${String(erreur)}`;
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

window.openProducteurVRendu = {
  get promesse() {
    return promesse;
  },
  get etat() {
    return resolution;
  },
  relancer: lancer,
  viewer,
};

etatElement.textContent = "Rendu en cours…";
lancer();
