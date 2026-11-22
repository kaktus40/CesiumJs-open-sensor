import { getCesium } from "../cesium.js";

const Cesium = getCesium();
const {
  Cartesian3 = Cesium.Cartesian3,
  Matrix4 = Cesium.Matrix4,
  defined = Cesium.defined,
} = Cesium;

const EPSILON = 1e-6;

const scratchOrigin = new Cartesian3();
const scratchTarget = new Cartesian3();

function hit(t) {
  return { hit: true, t: t };
}

function miss() {
  return { hit: false, t: null };
}

function toLocal(point, inverseMatrix, result) {
  return Matrix4.multiplyByPoint(inverseMatrix, point, result);
}

function isSegmentParameter(t) {
  return t > EPSILON && t < 1.0 - EPSILON;
}

/**
 * Distance paramétrique du segment origine→cible à la sphère englobante.
 *
 * @param {Cartesian3} origin Origine du segment.
 * @param {Cartesian3} target Extrémité du segment.
 * @param {Cartesian3} center Centre de la sphère.
 * @param {number} radius Rayon de la sphère (`Infinity` pour désactiver).
 * @returns {boolean} true si le segment approche la sphère d’au plus `radius`.
 */
export function segmentIntersectsSphere(origin, target, center, radius) {
  if (!Number.isFinite(radius)) {
    return true;
  }
  const dx = target.x - origin.x;
  const dy = target.y - origin.y;
  const dz = target.z - origin.z;
  const lengthSquared = dx * dx + dy * dy + dz * dz;

  let t = 0.0;
  if (lengthSquared > 0.0) {
    t =
      ((center.x - origin.x) * dx +
        (center.y - origin.y) * dy +
        (center.z - origin.z) * dz) /
      lengthSquared;
    t = Math.max(0.0, Math.min(1.0, t));
  }

  const cx = origin.x + dx * t - center.x;
  const cy = origin.y + dy * t - center.y;
  const cz = origin.z + dz * t - center.z;
  return cx * cx + cy * cy + cz * cz <= radius * radius;
}

/**
 * Intersection segment/boîte orientée.
 *
 * La boîte est décrite dans son repère local : `inverseMatrix` transforme le
 * monde vers ce repère, `minimum` et `maximum` sont les coins local.
 *
 * @param {Cartesian3} origin Origine du segment.
 * @param {Cartesian3} target Extrémité du segment.
 * @param {object} descriptor Descripteur avec `inverseMatrix`, `minimum`, `maximum`.
 * @returns {{hit: boolean, t: number|null}}
 */
export function segmentBox(origin, target, descriptor) {
  const localOrigin = toLocal(origin, descriptor.inverseMatrix, scratchOrigin);
  const localTarget = toLocal(target, descriptor.inverseMatrix, scratchTarget);
  const minimum = descriptor.minimum;
  const maximum = descriptor.maximum;

  const ox = localOrigin.x;
  const oy = localOrigin.y;
  const oz = localOrigin.z;
  const dx = localTarget.x - ox;
  const dy = localTarget.y - oy;
  const dz = localTarget.z - oz;

  let tEnter = 0.0;
  let tExit = 1.0;
  let t1;
  let t2;
  let swap;

  // Trois dalles (slabs) X, Y, Z.
  if (Math.abs(dx) < EPSILON) {
    if (ox < minimum.x || ox > maximum.x) {
      return miss();
    }
  } else {
    t1 = (minimum.x - ox) / dx;
    t2 = (maximum.x - ox) / dx;
    if (t1 > t2) {
      swap = t1;
      t1 = t2;
      t2 = swap;
    }
    if (t1 > tEnter) {
      tEnter = t1;
    }
    if (t2 < tExit) {
      tExit = t2;
    }
    if (tEnter > tExit) {
      return miss();
    }
  }

  if (Math.abs(dy) < EPSILON) {
    if (oy < minimum.y || oy > maximum.y) {
      return miss();
    }
  } else {
    t1 = (minimum.y - oy) / dy;
    t2 = (maximum.y - oy) / dy;
    if (t1 > t2) {
      swap = t1;
      t1 = t2;
      t2 = swap;
    }
    if (t1 > tEnter) {
      tEnter = t1;
    }
    if (t2 < tExit) {
      tExit = t2;
    }
    if (tEnter > tExit) {
      return miss();
    }
  }

  if (Math.abs(dz) < EPSILON) {
    if (oz < minimum.z || oz > maximum.z) {
      return miss();
    }
  } else {
    t1 = (minimum.z - oz) / dz;
    t2 = (maximum.z - oz) / dz;
    if (t1 > t2) {
      swap = t1;
      t1 = t2;
      t2 = swap;
    }
    if (t1 > tEnter) {
      tEnter = t1;
    }
    if (t2 < tExit) {
      tExit = t2;
    }
    if (tEnter > tExit) {
      return miss();
    }
  }

  return isSegmentParameter(tEnter) ? hit(tEnter) : miss();
}

/**
 * Intersection segment/ellipsoïde orienté.
 *
 * @param {Cartesian3} origin Origine du segment.
 * @param {Cartesian3} target Extrémité du segment.
 * @param {object} descriptor Descripteur avec `inverseMatrix` et `radii`.
 * @returns {{hit: boolean, t: number|null}}
 */
export function segmentEllipsoid(origin, target, descriptor) {
  const localOrigin = toLocal(origin, descriptor.inverseMatrix, scratchOrigin);
  const localTarget = toLocal(target, descriptor.inverseMatrix, scratchTarget);
  const radii = descriptor.radii;
  if (!(radii.x > 0.0) || !(radii.y > 0.0) || !(radii.z > 0.0)) {
    return miss();
  }

  const ox = localOrigin.x / radii.x;
  const oy = localOrigin.y / radii.y;
  const oz = localOrigin.z / radii.z;
  const px = localTarget.x / radii.x;
  const py = localTarget.y / radii.y;
  const pz = localTarget.z / radii.z;

  // Origine ou cible à l’intérieur : l’ellipsoïde n’est pas traversé.
  if (ox * ox + oy * oy + oz * oz < 1.0) {
    return miss();
  }
  if (px * px + py * py + pz * pz < 1.0) {
    return miss();
  }

  const dx = px - ox;
  const dy = py - oy;
  const dz = pz - oz;
  const a = dx * dx + dy * dy + dz * dz;
  if (a <= 0.0) {
    return miss();
  }
  const b = 2.0 * (ox * dx + oy * dy + oz * dz);
  const c = ox * ox + oy * oy + oz * oz - 1.0;
  const discriminant = b * b - 4.0 * a * c;
  if (discriminant < 0.0) {
    return miss();
  }

  const sqrtDiscriminant = Math.sqrt(discriminant);
  const t0 = (-b - sqrtDiscriminant) / (2.0 * a);
  const t1 = (-b + sqrtDiscriminant) / (2.0 * a);
  const t = t0 > EPSILON ? t0 : t1;

  return isSegmentParameter(t) ? hit(t) : miss();
}

/**
 * Intersection segment/cylindre tronqué orienté.
 *
 * Le cylindre de Cesium est centré sur l’origine locale, d’axe local +Z, de
 * hauteur `length`, avec `bottomRadius` en `-length/2` et `topRadius` en
 * `+length/2`.
 *
 * @param {Cartesian3} origin Origine du segment.
 * @param {Cartesian3} target Extrémité du segment.
 * @param {object} descriptor Descripteur avec `inverseMatrix`, `length`,
 *   `topRadius` et `bottomRadius`.
 * @returns {{hit: boolean, t: number|null}}
 */
export function segmentCylinder(origin, target, descriptor) {
  const length = descriptor.length;
  const bottomRadius = descriptor.bottomRadius;
  const topRadius = descriptor.topRadius;
  if (!(length > 0.0) || bottomRadius < 0.0 || topRadius < 0.0) {
    return miss();
  }

  const localOrigin = toLocal(origin, descriptor.inverseMatrix, scratchOrigin);
  const localTarget = toLocal(target, descriptor.inverseMatrix, scratchTarget);

  const halfLength = length * 0.5;
  const ox = localOrigin.x;
  const oy = localOrigin.y;
  const oz = localOrigin.z;
  const dx = localTarget.x - ox;
  const dy = localTarget.y - oy;
  const dz = localTarget.z - oz;

  // Rayon linéaire en z : r(z) = bottomRadius + slope * (z + halfLength).
  const slope = (topRadius - bottomRadius) / length;
  const startRadius = bottomRadius + slope * (oz + halfLength);
  const radiusSlope = slope * dz;

  const a = dx * dx + dy * dy - radiusSlope * radiusSlope;
  const b = 2.0 * (ox * dx + oy * dy - startRadius * radiusSlope);
  const c = ox * ox + oy * oy - startRadius * startRadius;

  let best = null;

  if (Math.abs(a) > EPSILON) {
    const discriminant = b * b - 4.0 * a * c;
    if (discriminant >= 0.0) {
      const sqrtDiscriminant = Math.sqrt(discriminant);
      const t0 = (-b - sqrtDiscriminant) / (2.0 * a);
      const t1 = (-b + sqrtDiscriminant) / (2.0 * a);
      const candidates = [t0, t1];
      for (let i = 0; i < candidates.length; i++) {
        const t = candidates[i];
        if (!isSegmentParameter(t)) {
          continue;
        }
        const z = oz + dz * t;
        if (z < -halfLength - EPSILON || z > halfLength + EPSILON) {
          continue;
        }
        if (best === null || t < best) {
          best = t;
        }
      }
    }
  }

  // Bouchons.
  if (Math.abs(dz) > EPSILON) {
    const capTs = [(-halfLength - oz) / dz, (halfLength - oz) / dz];
    for (let i = 0; i < capTs.length; i++) {
      const t = capTs[i];
      if (!isSegmentParameter(t)) {
        continue;
      }
      const x = ox + dx * t;
      const y = oy + dy * t;
      const capRadius = i === 0 ? bottomRadius : topRadius;
      if (x * x + y * y > capRadius * capRadius + EPSILON) {
        continue;
      }
      if (best === null || t < best) {
        best = t;
      }
    }
  }

  return best === null ? miss() : hit(best);
}

/**
 * Intersection segment/plan.
 *
 * Le plan est celui de Cesium : local `z = 0`, normale locale `+Z`, surface
 * infinie. Une occlusion n’a lieu que si le segment traverse le plan du côté
 * positif vers le côté négatif.
 *
 * @param {Cartesian3} origin Origine du segment.
 * @param {Cartesian3} target Extrémité du segment.
 * @param {object} descriptor Descripteur avec `inverseMatrix`.
 * @returns {{hit: boolean, t: number|null}}
 */
export function segmentPlane(origin, target, descriptor) {
  const localOrigin = toLocal(origin, descriptor.inverseMatrix, scratchOrigin);
  const localTarget = toLocal(target, descriptor.inverseMatrix, scratchTarget);

  const oz = localOrigin.z;
  const pz = localTarget.z;
  if (oz <= 0.0 || pz >= 0.0) {
    return miss();
  }

  const t = oz / (oz - pz);
  return isSegmentParameter(t) ? hit(t) : miss();
}

/**
 * Intersection segment/triangles (Möller-Trumbore, faces non cullées).
 *
 * @param {Cartesian3} origin Origine du segment.
 * @param {Cartesian3} target Extrémité du segment.
 * @param {number[]|Float64Array} triangles Sommets monde, 9 nombres par triangle.
 * @returns {{hit: boolean, t: number|null}}
 */
export function segmentTriangles(origin, target, triangles) {
  if (!defined(triangles) || triangles.length < 9) {
    return miss();
  }

  const dx = target.x - origin.x;
  const dy = target.y - origin.y;
  const dz = target.z - origin.z;

  let best = null;

  for (let i = 0; i + 8 < triangles.length; i += 9) {
    const ax = triangles[i];
    const ay = triangles[i + 1];
    const az = triangles[i + 2];
    const e1x = triangles[i + 3] - ax;
    const e1y = triangles[i + 4] - ay;
    const e1z = triangles[i + 5] - az;
    const e2x = triangles[i + 6] - ax;
    const e2y = triangles[i + 7] - ay;
    const e2z = triangles[i + 8] - az;

    // p = d × e2
    const px = dy * e2z - dz * e2y;
    const py = dz * e2x - dx * e2z;
    const pz = dx * e2y - dy * e2x;

    const determinant = e1x * px + e1y * py + e1z * pz;
    if (Math.abs(determinant) < 1e-12) {
      continue;
    }
    const inverseDeterminant = 1.0 / determinant;

    const tx = origin.x - ax;
    const ty = origin.y - ay;
    const tz = origin.z - az;

    const u = (tx * px + ty * py + tz * pz) * inverseDeterminant;
    if (u < 0.0 || u > 1.0) {
      continue;
    }

    // q = t × e1
    const qx = ty * e1z - tz * e1y;
    const qy = tz * e1x - tx * e1z;
    const qz = tx * e1y - ty * e1x;

    const v = (dx * qx + dy * qy + dz * qz) * inverseDeterminant;
    if (v < 0.0 || u + v > 1.0) {
      continue;
    }

    const t = (e2x * qx + e2y * qy + e2z * qz) * inverseDeterminant;
    if (!isSegmentParameter(t)) {
      continue;
    }
    if (best === null || t < best) {
      best = t;
    }
  }

  return best === null ? miss() : hit(best);
}

/**
 * Indique si un point est à l’intérieur du volume d’un occluder.
 *
 * Utilisé pour ne pas occulter un point cible contenu dans l’occluder, ni
 * traiter un senseur situé à l’intérieur d’un volume.
 *
 * @param {Cartesian3} point Point testé.
 * @param {object} descriptor Descripteur d’occluder.
 * @returns {boolean}
 */
export function shapeContainsPoint(point, descriptor) {
  const local = toLocal(point, descriptor.inverseMatrix, scratchOrigin);
  const x = local.x;
  const y = local.y;
  const z = local.z;

  switch (descriptor.kind) {
    case "box":
      return (
        x >= descriptor.minimum.x - EPSILON &&
        x <= descriptor.maximum.x + EPSILON &&
        y >= descriptor.minimum.y - EPSILON &&
        y <= descriptor.maximum.y + EPSILON &&
        z >= descriptor.minimum.z - EPSILON &&
        z <= descriptor.maximum.z + EPSILON
      );
    case "ellipsoid": {
      const radii = descriptor.radii;
      if (!(radii.x > 0.0) || !(radii.y > 0.0) || !(radii.z > 0.0)) {
        return false;
      }
      const sx = x / radii.x;
      const sy = y / radii.y;
      const sz = z / radii.z;
      return sx * sx + sy * sy + sz * sz < 1.0;
    }
    case "cylinder": {
      const halfLength = descriptor.length * 0.5;
      if (Math.abs(z) > halfLength + EPSILON) {
        return false;
      }
      const topRadius = descriptor.topRadius;
      const bottomRadius = descriptor.bottomRadius;
      const slope = (topRadius - bottomRadius) / descriptor.length;
      const radius = bottomRadius + slope * (z + halfLength);
      return x * x + y * y <= radius * radius + EPSILON;
    }
    default:
      return false;
  }
}

/**
 * Test complet segment/occluder : culling par sphère englobante, puis
 * intersection fine selon le type de forme.
 *
 * @param {Cartesian3} origin Origine du rayon (senseur).
 * @param {Cartesian3} target Point cible.
 * @param {object} descriptor Descripteur d’occluder.
 * @returns {{hit: boolean, t: number|null}} `t` paramètre dans (0, 1).
 */
export function segmentOccluder(origin, target, descriptor) {
  if (!defined(descriptor)) {
    return miss();
  }

  const sphere = descriptor.boundingSphere;
  if (
    defined(sphere) &&
    !segmentIntersectsSphere(origin, target, sphere.center, sphere.radius)
  ) {
    return miss();
  }

  if (
    shapeContainsPoint(origin, descriptor) ||
    shapeContainsPoint(target, descriptor)
  ) {
    return miss();
  }

  switch (descriptor.kind) {
    case "box":
      return segmentBox(origin, target, descriptor);
    case "ellipsoid":
      return segmentEllipsoid(origin, target, descriptor);
    case "cylinder":
      return segmentCylinder(origin, target, descriptor);
    case "plane":
      return segmentPlane(origin, target, descriptor);
    case "triangles":
      return segmentTriangles(origin, target, descriptor.triangles);
    default:
      return miss();
  }
}
