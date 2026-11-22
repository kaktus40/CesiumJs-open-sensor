/**
 * Point d'injection unique de CesiumJS dans la bibliothèque.
 *
 * Les modules de `open-sensor` n'accèdent jamais directement à un global :
 * ils passent par {@link getCesium}. Deux chemins sont possibles :
 *
 * 1. Injection explicite via {@link configureCesium}, avant l'import des
 *    modules. C'est le chemin recommandé avec un bundler et le seul disponible
 *    hors navigateur (tests Node, scripts).
 * 2. Repli sur `window.Cesium`, pour préserver l'usage historique avec une
 *    balise `<script>` : le global est alors résolu une fois, lors de la
 *    première évaluation de {@link getCesium}.
 *
 * Le repli est volontairement limité à `window.Cesium`. `window.CESIUM_BASE_URL`
 * concerne les ressources statiques de Cesium et reste à la charge de la page
 * hôte.
 *
 * @module cesium
 */

let cesiumInstance = null;

/**
 * Injecte explicitement l'objet Cesium utilisé par la bibliothèque.
 *
 * Doit être appelé **avant** l'import des modules qui en dépendent : ceux-ci
 * résolvent `getCesium()` au moment de leur évaluation. Un appel ultérieur ne
 * remplacera pas les références déjà capturées.
 *
 * @param {object} cesium L'espace de noms Cesium (par exemple
 *   `import * as Cesium from "cesium"` ou le global `window.Cesium`).
 */
export function configureCesium(cesium) {
  cesiumInstance = cesium;
}

/**
 * Retourne l'objet Cesium courant.
 *
 * @returns {object} L'objet injecté, sinon `window.Cesium` si le global existe,
 *   sinon un objet vide. Un objet vide permet l'évaluation des modules hors
 *   navigateur sans injection ; les fonctionnalités qui appellent Cesium
 *   échouent alors seulement à l'usage.
 */
export function getCesium() {
  if (cesiumInstance !== null) {
    return cesiumInstance;
  }
  if (typeof globalThis !== "undefined" && globalThis.window?.Cesium) {
    return globalThis.window.Cesium;
  }
  return {};
}

/**
 * Efface l'injection courante. Réservé aux tests : les modules déjà évalués
 * conservent la référence qu'ils ont capturée.
 */
export function resetCesium() {
  cesiumInstance = null;
}
