/**
 * Enveloppe cylindrique BDV et sphère englobante locale d'un senseur.
 *
 * Jamais rendue : sert au frustum culling, au clustering écran `16×16` et à
 * l'invalidation spatiale ciblée des occulteurs.
 *
 * @module core/SensorBounds
 */

const EPSILON = 1e-6;

/**
 * Calcule les bornes cylindriques BDV et la sphère englobante locale d'un
 * senseur.
 *
 * @param {object} pattern Motif issu de `createSensorPattern`.
 * @param {number} zMin Borne inférieure projetée sur +Z (`>= 0`).
 * @param {number} zMax Borne supérieure projetée sur +Z (`> zMin`).
 * @param {number} [maxRadius] Plafond optionnel du rayon radial.
 * @returns {object} Descripteur figé des bornes locales.
 */
export function computeSensorBounds(pattern, zMin, zMax, maxRadius) {
  if (!pattern || !Number.isFinite(pattern.elevationMin)) {
    throw new Error("computeSensorBounds requires a valid pattern.");
  }
  const minZ = Number.isFinite(zMin) ? zMin : 0.0;
  if (minZ < 0.0) {
    throw new Error("zMin must be >= 0.");
  }
  if (!Number.isFinite(zMax) || !(zMax > minZ)) {
    throw new Error("zMax must be a finite number greater than zMin.");
  }

  const isSpherical = pattern.elevationMin <= 0.0;
  let radius;
  let maxDistance;
  if (isSpherical) {
    radius =
      Number.isFinite(maxRadius) && maxRadius > 0.0
        ? Math.min(maxRadius, zMax)
        : zMax;
    maxDistance = radius;
  } else {
    const tanMin = Math.tan(pattern.elevationMin);
    const sinMin = Math.sin(pattern.elevationMin);
    radius = zMax / Math.max(tanMin, EPSILON);
    if (Number.isFinite(maxRadius) && maxRadius > 0.0) {
      radius = Math.min(radius, maxRadius);
    }
    maxDistance = Math.min(
      zMax / Math.max(sinMin, EPSILON),
      Math.hypot(radius, zMax),
    );
  }
  const boundMinZ =
    pattern.elevationMin < 0.0
      ? Math.max(-radius, radius * Math.sin(pattern.elevationMin))
      : minZ;
  const centerZ = 0.5 * (boundMinZ + zMax);
  const halfHeight = 0.5 * (zMax - boundMinZ);
  const boundingSphereRadius = Math.hypot(radius, halfHeight);

  return Object.freeze({
    zMin: minZ,
    zMax,
    centerZ,
    halfHeight,
    radius,
    maxDistance,
    boundingSphereRadius,
    minimum: Object.freeze({ x: -radius, y: -radius, z: boundMinZ }),
    maximum: Object.freeze({ x: radius, y: radius, z: zMax }),
  });
}

/**
 * Teste si une sphère exprimée en repère local du senseur intersecte sa BDV
 * cylindrique alignée sur +Z.
 *
 * @param {object} bounds Bornes issues de `computeSensorBounds`.
 * @param {{x: number, y: number, z: number}} center Centre local de la sphère.
 * @param {number} sphereRadius Rayon de la sphère (>= 0).
 * @returns {boolean}
 */
export function cylinderIntersectsSphere(bounds, center, sphereRadius) {
  if (!bounds || !center || !(sphereRadius >= 0.0)) {
    return false;
  }
  if (
    center.z + sphereRadius < bounds.zMin ||
    center.z - sphereRadius > bounds.zMax
  ) {
    return false;
  }
  const radialSq = center.x * center.x + center.y * center.y;
  const maxRadial = bounds.radius + sphereRadius;
  return radialSq <= maxRadial * maxRadial;
}
