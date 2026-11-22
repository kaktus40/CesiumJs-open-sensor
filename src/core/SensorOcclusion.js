import { getCesium } from "../cesium.js";

const Cesium = getCesium();
const Cartesian3 = Cesium.Cartesian3 || function () {};

const tmpCartesian = new Cartesian3();
const tmpCartesianB = new Cartesian3();
const tmpCartesianC = new Cartesian3();

/**
 * Évalue l'occlusion ellipsoidique sur le segment entre l'origine du senseur
 * et une cible.
 *
 * Le test est effectué dans l'espace mis à l'échelle où l'ellipsoïde devient
 * une sphère unité centrée à l'origine. Il reproduit côté CPU la logique du
 * shader de `DetailedSensorVolume`, pour que `DetailedSensor.viewOf()` décide
 * de la visibilité sans passe GPU.
 *
 * LIMITES :
 *   - L'origine est supposée à l'extérieur de l'ellipsoïde (cas typique :
 *     senseur en altitude). Un senseur à l'intérieur n'est pas détecté ; le
 *     shader a la même limitation, il ne teste que le point cible.
 *   - Un rayon tangent (discriminant nul) n'est pas considéré comme une
 *     intersection : `t` tombe hors de l'intervalle (0.00001, 0.99999).
 *   - Seul l'ellipsoïde de référence (WGS84 par défaut) est testé, pas le
 *     terrain, les modèles 3D Tiles ni les autres senseurs.
 *   - Le shader utilise des flottants 32 bits, le CPU des flottants 64 bits :
 *     les résultats doivent rester cohérents malgré cette différence.
 *
 * @param {Cartesian3} originWC Origine du senseur en coordonnées monde.
 * @param {Cartesian3} pointWC Cible en coordonnées monde.
 * @param {Cartesian3} inverseRadii Inverses des rayons de l'ellipsoïde.
 * @param {boolean} enabled Active ou non l'occlusion ellipsoidique.
 * @returns {{occluded: boolean, t: number|null}} `occluded` indique si le
 *   segment traverse l'ellipsoïde avant d'atteindre `pointWC` ; `t` est le
 *   paramètre du premier impact (0 = origine, 1 = cible).
 */
export function ellipsoidOcclusion(originWC, pointWC, inverseRadii, enabled) {
  if (!enabled) {
    return { occluded: false, t: null };
  }

  const originScaled = Cartesian3.multiplyComponents(
    inverseRadii,
    originWC,
    tmpCartesian,
  );
  const pointScaled = Cartesian3.multiplyComponents(
    inverseRadii,
    pointWC,
    tmpCartesianB,
  );
  const ray = Cartesian3.subtract(pointScaled, originScaled, tmpCartesianC);

  const a = Cartesian3.dot(ray, ray);
  const b = 2.0 * Cartesian3.dot(originScaled, ray);
  const c = Cartesian3.dot(originScaled, originScaled) - 1.0;

  const discriminant = b * b - 4.0 * a * c;

  // Point à l'intérieur de l'ellipsoïde.
  if (Cartesian3.dot(pointScaled, pointScaled) < 1.0) {
    return { occluded: true, t: 1.0 };
  }

  if (discriminant >= 0.0 && a > 0.0) {
    const sqrtDisc = Math.sqrt(discriminant);
    const t = (-b - sqrtDisc) / (2.0 * a);
    // Le segment entre dans l'ellipsoïde strictement avant la cible.
    if (t > 0.00001 && t < 0.99999) {
      return { occluded: true, t };
    }
  }

  return { occluded: false, t: null };
}
