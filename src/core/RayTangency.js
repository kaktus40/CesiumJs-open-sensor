import { getCesium } from "../cesium.js";

import { segmentOccluder } from "./RayShapes.js";

const Cesium = getCesium();
const { Cartesian3 = Cesium.Cartesian3 } = Cesium;

const scratchDirection = new Cartesian3();
const scratchPerpendicular = new Cartesian3();
const scratchShifted = new Cartesian3();
const scratchAxis = new Cartesian3();

/**
 * Choix d'un axe de référence peu aligné avec la direction du rayon, pour
 * construire un vecteur perpendiculaire sans dégénérescence.
 * @private
 */
function perpendicular(direction, result) {
  const ax = Math.abs(direction.x);
  const ay = Math.abs(direction.y);
  const az = Math.abs(direction.z);
  if (ax <= ay && ax <= az) {
    Cartesian3.clone(Cartesian3.UNIT_X, scratchAxis);
  } else if (ay <= az) {
    Cartesian3.clone(Cartesian3.UNIT_Y, scratchAxis);
  } else {
    Cartesian3.clone(Cartesian3.UNIT_Z, scratchAxis);
  }
  Cartesian3.cross(direction, scratchAxis, result);
  return Cartesian3.normalize(result, result);
}

/**
 * Intersection segment/occulteur qui rejette les contacts tangents.
 *
 * Le test repose sur une perturbation latérale du segment : un rayon
 * strictement sécant traverse l'occulteur des deux côtés de son point
 * d'entrée, alors qu'un rayon tangent ne le touche que d'un seul côté. Si
 * l'une des deux directions perturbées manque l'occulteur, le contact est
 * considéré rasant et **non bloquant** (spec § 5.2). L'approche est
 * indépendante du type de forme et n'exige pas de modifier les tests
 * analytiques existants.
 *
 * @param {Cartesian3} origin Origine du segment.
 * @param {Cartesian3} target Extrémité du segment.
 * @param {object} descriptor Descripteur d'occulteur.
 * @param {number} [tangencyEpsilon] Décalage relatif au rayon de la sphère
 *   englobante (défaut : 0, aucun filtrage).
 * @returns {{hit: boolean, t: number|null}}
 */
export function segmentOccluderExcludingTangent(
  origin,
  target,
  descriptor,
  tangencyEpsilon,
) {
  const result = segmentOccluder(origin, target, descriptor);
  if (!result.hit || !(tangencyEpsilon > 0.0)) {
    return result;
  }

  const sphereRadius =
    descriptor && descriptor.boundingSphere
      ? descriptor.boundingSphere.radius
      : 0.0;
  const epsilon = tangencyEpsilon * (sphereRadius > 0.0 ? sphereRadius : 1.0);

  Cartesian3.subtract(target, origin, scratchDirection);
  if (Cartesian3.magnitude(scratchDirection) <= 0.0) {
    return result;
  }
  Cartesian3.normalize(scratchDirection, scratchDirection);
  perpendicular(scratchDirection, scratchPerpendicular);
  Cartesian3.multiplyByScalar(
    scratchPerpendicular,
    epsilon,
    scratchPerpendicular,
  );

  Cartesian3.add(target, scratchPerpendicular, scratchShifted);
  const positive = segmentOccluder(origin, scratchShifted, descriptor);
  if (!positive.hit) {
    return { hit: false, t: null };
  }

  Cartesian3.subtract(target, scratchPerpendicular, scratchShifted);
  const negative = segmentOccluder(origin, scratchShifted, descriptor);
  if (!negative.hit) {
    return { hit: false, t: null };
  }

  return result;
}
