import { getCesium } from "../cesium.js";

const Cesium = getCesium();
const { Cartesian3 = Cesium.Cartesian3, Ellipsoid = Cesium.Ellipsoid } = Cesium;

import { segmentOccluder } from "./RayShapes.js";

// Un mur de 200 m à 20 km ne couvre que ~0,6° : un échantillonnage fin est
// nécessaire pour que la trace sur l'occluder soit continue.
const DEFAULT_SAMPLES = 2048;
const DEFAULT_GROUND_OFFSET = 1.5;
const DEFAULT_OCCLUDER_OFFSET = 0.75;

const scratchDirection = new Cartesian3();
const scratchEnd = new Cartesian3();
const scratchNormal = new Cartesian3();
const scratchU = new Cartesian3();
const scratchV = new Cartesian3();

/**
 * Base orthonormée perpendiculaire à l'axe du cône.
 *
 * @private
 */
function orthonormalBasis(axis, u, v) {
  const helper = Math.abs(axis.z) < 0.9 ? Cartesian3.UNIT_Z : Cartesian3.UNIT_X;
  Cartesian3.cross(axis, helper, u);
  Cartesian3.normalize(u, u);
  Cartesian3.cross(axis, u, v);
  Cartesian3.normalize(v, v);
}

/**
 * Distance le long du rayon jusqu'à la face avant de l'ellipsoïde.
 *
 * @private
 * @returns {number|null} Distance en mètres, ou null si le rayon ne rencontre
 *   pas l'ellipsoïde dans `maxDistance`.
 */
function rayEllipsoidDistance(origin, direction, inverseRadii, maxDistance) {
  const ox = origin.x * inverseRadii.x;
  const oy = origin.y * inverseRadii.y;
  const oz = origin.z * inverseRadii.z;
  const dx = direction.x * inverseRadii.x;
  const dy = direction.y * inverseRadii.y;
  const dz = direction.z * inverseRadii.z;

  // Dans l'espace mis à l'échelle, `a` vaut ~1e-14 : un seuil en valeur
  // absolue rejetterait tous les rayons. Une direction unitaire donne a > 0.
  const a = dx * dx + dy * dy + dz * dz;
  if (a === 0.0) {
    return null;
  }

  const b = 2.0 * (ox * dx + oy * dy + oz * dz);
  const c = ox * ox + oy * oy + oz * oz - 1.0;
  const discriminant = b * b - 4.0 * a * c;
  if (discriminant < 0.0) {
    return null;
  }

  const root = Math.sqrt(discriminant);
  let t = (-b - root) / (2.0 * a);
  if (t <= 0.0) {
    t = (-b + root) / (2.0 * a);
  }
  if (t <= 0.0 || t > maxDistance) {
    return null;
  }
  return t;
}

/**
 * Premier occluder rencontré sur le segment origine→extrémité.
 *
 * @private
 */
function firstOccluderHit(origin, end, occluders) {
  let best = null;
  for (let i = 0; i < occluders.length; i++) {
    const descriptor = occluders[i];
    const result = segmentOccluder(origin, end, descriptor);
    if (result.hit && (best === null || result.t < best.t)) {
      best = { descriptor, t: result.t };
    }
  }
  return best;
}

/**
 * Découpe une suite de points (null = interruption) en polylignes continues.
 *
 * L'échantillonnage étant circulaire, la dernière et la première polyligne
 * sont recollées lorsqu'aucune interruption ne les sépare.
 *
 * @private
 */
function splitRuns(values) {
  const polylines = [];
  let current = null;

  for (let i = 0; i < values.length; i++) {
    const point = values[i];
    if (point) {
      if (current === null) {
        current = [];
        polylines.push(current);
      }
      current.push(point);
    } else {
      current = null;
    }
  }

  for (let i = polylines.length - 1; i >= 0; i--) {
    if (polylines[i].length < 2) {
      polylines.splice(i, 1);
    }
  }

  if (polylines.length > 1 && values[0] && values[values.length - 1]) {
    const first = polylines.shift();
    const last = polylines[polylines.length - 1];
    for (let i = 0; i < first.length; i++) {
      last.push(first[i]);
    }
  }

  return polylines;
}

/**
 * Géométrie de la trace d'un cône sur l'ellipsoïde et sur les occluders.
 *
 * La trace au sol est l'intersection de la surface du cône avec l'ellipsoïde.
 * Elle est échantillonnée le long des génératrices du cône, puis coupée dès
 * qu'un occluder intercepte le rayon avant le sol. Aux mêmes endroits, le
 * point d'interception est conservé : c'est la trace reportée sur l'occluder.
 *
 * @param {object} options
 * @param {Cartesian3} options.origin Origine du cône (apex), en monde.
 * @param {Cartesian3} options.axis Axe unitaire du cône, en monde.
 * @param {number} options.outerHalfAngle Demi-angle d'ouverture, en radians.
 * @param {number} options.maximumRadius Longueur maximale du cône, en mètres.
 * @param {object[]} [options.occluders] Descripteurs `entityToOccluder`.
 * @param {Ellipsoid} [options.ellipsoid] Ellipsoïde de référence (WGS84).
 * @param {number} [options.samples=128] Nombre de génératrices échantillonnées.
 * @param {number} [options.groundOffset=1.5] Décalage de la trace au sol, le
 *   long de la normale, en mètres.
 * @param {number} [options.occluderOffset=0.75] Décalage de la trace sur
 *   l'occluder, vers le senseur, en mètres.
 * @returns {object} Polylignes de la trace au sol et de la trace par occluder :
 *   `ground` est un tableau de polylignes de `Cartesian3`, et `occluders` un
 *   tableau d'entrées `{ id, polylines }`.
 */
export function buildSensorTrace(options) {
  const origin = options.origin;
  const axis = options.axis;
  const maximumRadius = options.maximumRadius;
  const outerHalfAngle = options.outerHalfAngle;
  const ellipsoid = options.ellipsoid || Ellipsoid.WGS84;
  const occluders = options.occluders || [];
  const samples = Math.max(8, options.samples || DEFAULT_SAMPLES);
  const groundOffset =
    options.groundOffset === undefined
      ? DEFAULT_GROUND_OFFSET
      : options.groundOffset;
  const occluderOffset =
    options.occluderOffset === undefined
      ? DEFAULT_OCCLUDER_OFFSET
      : options.occluderOffset;

  const inverseRadii = ellipsoid.oneOverRadii;
  const cosHalfAngle = Math.cos(outerHalfAngle);
  const sinHalfAngle = Math.sin(outerHalfAngle);
  orthonormalBasis(axis, scratchU, scratchV);

  const groundRuns = [];
  const occluderRuns = new Map();

  for (let i = 0; i < samples; i++) {
    const angle = (2.0 * Math.PI * i) / samples;
    const radialX = Math.cos(angle) * sinHalfAngle;
    const radialY = Math.sin(angle) * sinHalfAngle;
    const direction = scratchDirection;
    direction.x =
      axis.x * cosHalfAngle + scratchU.x * radialX + scratchV.x * radialY;
    direction.y =
      axis.y * cosHalfAngle + scratchU.y * radialX + scratchV.y * radialY;
    direction.z =
      axis.z * cosHalfAngle + scratchU.z * radialX + scratchV.z * radialY;
    Cartesian3.normalize(direction, direction);

    const groundDistance = rayEllipsoidDistance(
      origin,
      direction,
      inverseRadii,
      maximumRadius,
    );
    const groundPoint =
      groundDistance === null
        ? null
        : Cartesian3.add(
            Cartesian3.multiplyByScalar(direction, groundDistance, scratchEnd),
            origin,
            new Cartesian3(),
          );

    const end = Cartesian3.add(
      Cartesian3.multiplyByScalar(direction, maximumRadius, scratchEnd),
      origin,
      scratchEnd,
    );
    const hit = firstOccluderHit(origin, end, occluders);
    const hitDistance = hit === null ? null : hit.t * maximumRadius;

    // `segmentOccluder` traite un point d'arrivée posé sur l'occluder comme
    // « intérieur » et renvoie un miss. On décide donc du blocage en comparant
    // les distances sur le rayon complet, jamais sur un segment arrêté au sol.
    const blocked =
      hit !== null && (groundDistance === null || hitDistance < groundDistance);

    if (
      hit !== null &&
      (groundDistance === null || hitDistance < groundDistance)
    ) {
      let run = occluderRuns.get(hit.descriptor.id);
      if (run === undefined) {
        run = new Array(i).fill(null);
        occluderRuns.set(hit.descriptor.id, run);
      }
      const point = Cartesian3.add(
        origin,
        Cartesian3.multiplyByScalar(
          direction,
          Math.max(0.1, hitDistance - occluderOffset),
          scratchEnd,
        ),
        new Cartesian3(),
      );
      run.push(point);
    } else {
      for (const run of occluderRuns.values()) {
        run.push(null);
      }
    }

    if (groundPoint === null || blocked) {
      groundRuns.push(null);
      continue;
    }

    const normal = ellipsoid.geodeticSurfaceNormal(groundPoint, scratchNormal);
    groundRuns.push(
      Cartesian3.add(
        groundPoint,
        Cartesian3.multiplyByScalar(normal, groundOffset, scratchNormal),
        new Cartesian3(),
      ),
    );
  }

  const occluderTraces = [];
  for (const [id, run] of occluderRuns) {
    occluderTraces.push({ id, polylines: splitRuns(run) });
  }

  return { ground: splitRuns(groundRuns), occluders: occluderTraces };
}
