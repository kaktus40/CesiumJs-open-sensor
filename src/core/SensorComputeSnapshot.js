import { getCesium } from "../cesium.js";

const Cesium = getCesium();
const { Matrix4 = Cesium.Matrix4, Cartesian3 = Cesium.Cartesian3 } = Cesium;

// Snapshot normalisé d'un senseur pour le calcul de V sur GPU. Les données
// sont converties dans le repère local du senseur, exactement comme le
// producteur CPU (`_firstHitInfo`) : même grille de directions, mêmes
// descripteurs locaux, même tolérance de tangence. Les types d'occulteurs non
// couverts par le noyau GLSL et les samplers terrain/3D Tiles restent au CPU :
// `eligible` vaut alors false et aucun calcul GPU n'est soumis.

const KIND_BOX = 1;
const KIND_ELLIPSOID = 2;
const LIGNES_PAR_DESCRIPTEUR = 6;

const scratchDirection = new Cartesian3();
const scratchRow = new Cartesian3();

/**
 * Empreinte déterministe d'un snapshot. Elle détecte toute variation d'entrée
 * pendant une fenêtre de calcul GPU et déclenche le repli CPU.
 *
 * @param {object} snapshot Snapshot normalisé.
 * @returns {string} Empreinte hexadécimale.
 */
export function snapshotFingerprint(snapshot) {
  let hash = 0x811c9dc5;
  const mélanger = (octet) => {
    hash ^= octet;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  };
  for (const tableau of [snapshot.directions, snapshot.descriptors]) {
    const octets = new Uint8Array(
      tableau.buffer,
      tableau.byteOffset,
      tableau.byteLength,
    );
    for (let i = 0; i < octets.length; i++) {
      mélanger(octets[i]);
    }
  }
  for (const nombre of [
    snapshot.count,
    snapshot.n,
    snapshot.tangencyEpsilon,
    snapshot.version,
  ]) {
    const vue = new DataView(new ArrayBuffer(8));
    vue.setFloat64(0, nombre, true);
    for (let i = 0; i < 8; i++) {
      mélanger(vue.getUint8(i));
    }
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * Construit le snapshot GPU d'un senseur à partir de son balayage CPU.
 *
 * @param {object} sensor Senseur détaillé.
 * @param {object} scan Balayage issu de `_ensureScan()`.
 * @param {object} grid Grille d'échantillonnage (`samplePattern`).
 * @returns {object} Snapshot normalisé.
 */
export function buildComputeSnapshot(sensor, scan, grid) {
  const clockCount = grid.clocks.length;
  const elevationCount = grid.elevations.length;
  const n = clockCount * elevationCount;
  const candidats = scan ? scan.candidates : [];
  const useTerrain =
    sensor._occlusionOptions.terrain &&
    typeof sensor._terrainSampler === "function";
  const useTiles3D =
    sensor._occlusionOptions.tiles3D &&
    typeof sensor._tiles3DSampler === "function";

  const eligible =
    !useTerrain &&
    !useTiles3D &&
    candidats.every((candidat) => {
      const descriptif = candidat.descriptor;
      return (
        descriptif &&
        (descriptif.kind === "box" || descriptif.kind === "ellipsoid") &&
        descriptif.inverseMatrix &&
        descriptif.boundingSphere &&
        Number.isFinite(descriptif.boundingSphere.radius)
      );
    });

  const directions = new Float32Array(n * 4);
  let curseur = 0;
  for (let row = 0; row < elevationCount; row++) {
    const elevation = grid.elevations[row];
    const sinElevation = Math.sin(elevation);
    const tMax = sensor.zMax / sinElevation;
    const cosElevation = Math.cos(elevation);
    for (let column = 0; column < clockCount; column++) {
      const clock = grid.clocks[column];
      scratchDirection.x = cosElevation * Math.cos(clock);
      scratchDirection.y = cosElevation * Math.sin(clock);
      scratchDirection.z = sinElevation;
      directions[curseur++] = scratchDirection.x;
      directions[curseur++] = scratchDirection.y;
      directions[curseur++] = scratchDirection.z;
      directions[curseur++] = tMax;
    }
  }

  const descriptors = new Float32Array(
    Math.max(1, candidats.length) * LIGNES_PAR_DESCRIPTEUR * 4,
  );
  candidats.forEach((candidat, index) => {
    const descriptif = candidat.descriptor;
    const base = index * LIGNES_PAR_DESCRIPTEUR * 4;
    const sphere = descriptif.boundingSphere;
    if (!sphere) {
      return;
    }
    descriptors[base] = descriptif.kind === "box" ? KIND_BOX : KIND_ELLIPSOID;
    descriptors[base + 1] = sphere.center.x;
    descriptors[base + 2] = sphere.center.y;
    descriptors[base + 3] = sphere.center.z;
    descriptors[base + 4] = Number.isFinite(sphere.radius) ? sphere.radius : 0;
    if (descriptif.kind === "box" && descriptif.minimum && descriptif.maximum) {
      descriptors[base + 5] = descriptif.minimum.x;
      descriptors[base + 6] = descriptif.minimum.y;
      descriptors[base + 7] = descriptif.minimum.z;
      descriptors[base + 8] = descriptif.maximum.x;
      descriptors[base + 9] = descriptif.maximum.y;
      descriptors[base + 10] = descriptif.maximum.z;
    } else if (descriptif.radii) {
      descriptors[base + 5] = descriptif.radii.x;
      descriptors[base + 6] = descriptif.radii.y;
      descriptors[base + 7] = descriptif.radii.z;
    }

    // L'inverse du descripteur mappe senseur-local → occulteur-local. Ses
    // trois premières lignes suffisent aux tests analytiques. Un descripteur
    // inéligible peut ne pas en disposer : le snapshot n'est alors jamais
    // soumis, mais sa construction reste tolérante.
    if (!descriptif.inverseMatrix) {
      return;
    }
    for (let ligne = 0; ligne < 3; ligne++) {
      Matrix4.getRow(descriptif.inverseMatrix, ligne, scratchRow);
      const decalage = base + (ligne + 3) * 4;
      descriptors[decalage] = scratchRow.x;
      descriptors[decalage + 1] = scratchRow.y;
      descriptors[decalage + 2] = scratchRow.z;
      descriptors[decalage + 3] = scratchRow.w;
    }
  });

  const snapshot = {
    eligible,
    directions,
    descriptors,
    n,
    count: candidats.length,
    tangencyEpsilon: sensor.tangencyEpsilon,
    grid,
    version: sensor._version,
  };
  snapshot.fingerprint = snapshotFingerprint(snapshot);
  return snapshot;
}
