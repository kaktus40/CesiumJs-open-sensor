// Cache interne du producteur de V, possédé par le SensorManager. Il conserve
// un snapshot complet par couple (senseur, LOD), avec un snapshot publié et un
// snapshot en cours de construction. Aucune API publique n'est exposée : le
// cache est injecté dans les senseurs par le manager. La taille est bornée par
// les senseurs attachés et les LOD effectivement utilisés ; il n'y a ni pool
// partagé, ni TTL, ni éviction LRU.

import { getCesium } from "../cesium.js";

const { defined = getCesium().defined } = getCesium();

/** Clé immuable d'une entrée, comparée sans dépendre de l'ordre des versions. */
function versionsKey(versions) {
  const source = versions || {};
  const noms = ["entities", "terrain", "tiles3D", "ellipsoid"];
  const morceaux = noms.map(
    (nom) =>
      `${nom}:${Object.prototype.hasOwnProperty.call(source, nom) ? source[nom] : "-"}`,
  );
  for (const nom of Object.keys(source).sort()) {
    if (!noms.includes(nom)) {
      morceaux.push(`${nom}:${source[nom]}`);
    }
  }
  return morceaux.join("|");
}

/** Construit la clé complète d'un snapshot, hors contenu binaire. */
export function snapshotCacheKey(senseur, snapshot, niveau, versions) {
  const id = senseur?.id ?? "?";
  const lod = senseur?._lod ?? 0;
  return [
    String(id),
    String(lod),
    versionsKey(versions || senseur?._versions),
    snapshot?.fingerprint ?? "",
    String(snapshot?.version ?? ""),
    String(niveau ?? ""),
  ].join("#");
}

/**
 * Crée un cache de snapshots pour un manager. Les méthodes sont internes et
 * retournent des snapshots immuables du point de vue du producteur : le tableau
 * de distances publié n'est plus modifié après l'échange atomique.
 *
 * @returns {object} Cache `{ begin, publish, get, invalidate, clear }`.
 */
export function createComputeSnapshotCache() {
  const entrees = new Map();

  function cleEntree(senseur, lod) {
    return `${String(senseur?.id ?? "?")}#${String(lod ?? senseur?._lod ?? 0)}`;
  }

  function obtenirEntree(senseur, lod, creer) {
    const cle = cleEntree(senseur, lod);
    let entree = entrees.get(cle);
    if (!entree && creer) {
      entree = { published: undefined, pending: undefined, niveau: undefined };
      entrees.set(cle, entree);
    }
    return entree;
  }

  function begin(senseur, lod, snapshot, niveau, versions) {
    const entree = obtenirEntree(senseur, lod, true);
    const attente = {
      snapshot,
      key: snapshotCacheKey(senseur, snapshot, niveau, versions),
      niveau,
      versions: versionsKey(versions || senseur?._versions),
    };
    entree.pending = attente;
    entree.niveau = niveau;
    return attente;
  }

  function publish(senseur, lod, attente, distances, empreinteResultat) {
    const entree = obtenirEntree(senseur, lod, true);
    if (!attente || entree.pending !== attente) {
      return undefined;
    }
    const snapshot = {
      ...attente.snapshot,
      distances: Float64Array.from(distances),
      key: attente.key,
      niveau: attente.niveau,
      versions: attente.versions,
      stale: false,
      inFlight: false,
      // Empreinte calculée une seule fois à la publication par le producteur,
      // sur les tableaux CPU du maillage. Le cache ne la recalcule pas.
      empreinteResultat: empreinteResultat,
    };
    // Échange atomique : le snapshot publié n'est remplacé qu'une fois complet.
    entree.published = snapshot;
    entree.pending = undefined;
    return snapshot;
  }

  function get(senseur, lod) {
    const entree = obtenirEntree(senseur, lod, false);
    if (!entree) {
      return undefined;
    }
    if (entree.pending) {
      return entree.published
        ? { ...entree.published, stale: true, inFlight: true }
        : { stale: true, inFlight: true };
    }
    return entree.published;
  }

  function invalidate(senseur, lod) {
    const cle = cleEntree(senseur, lod);
    const entree = entrees.get(cle);
    if (!entree) {
      return false;
    }
    entrees.delete(cle);
    return true;
  }

  function clear(senseur, lod) {
    if (!senseur && !defined(lod)) {
      entrees.clear();
      return 0;
    }
    const cle = cleEntree(senseur, lod);
    return entrees.delete(cle) ? 1 : 0;
  }

  function size() {
    return entrees.size;
  }

  return { begin, publish, get, invalidate, clear, size };
}
