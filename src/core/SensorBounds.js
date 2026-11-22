import { getCesium } from "../cesium.js";

const Cesium = getCesium();
const { Cartesian3 = Cesium.Cartesian3, Matrix4 = Cesium.Matrix4 } = Cesium;

const EPSILON = 1e-9;
const TOLERANCE = 1e-6;

const IDENTITY_AXES = [
  [1.0, 0.0, 0.0],
  [0.0, 1.0, 0.0],
  [0.0, 0.0, 1.0],
];

/**
 * Enveloppe englobante (BDV) d'un senseur détaillé, en repère local.
 *
 * La BDV est un cylindre aligné sur +Z, centré sur l'origine du senseur, dont
 * le rayon est fixé par l'élévation minimale du motif : un faisceau à
 * élévation βmin atteint le plan zMax à la distance radiale
 * `zMax / tan(βmin)`. Le cylindre est donc conservateur pour tous les
 * faisceaux du motif, contrairement à une formule pilotée par l'élévation
 * maximale.
 *
 * @param {object} pattern Motif normalisé ({@link createSensorPattern}).
 * @param {number} zMin Borne inférieure projetée sur Z (≥ 0).
 * @param {number} zMax Borne supérieure projetée sur Z (> zMin).
 * @param {number} [maxRadius] Plafond du rayon quand βmin tend vers 0.
 * @returns {object} BDV locale `{ radius, zMin, zMax, centerZ, halfHeight,
 *   minimum, maximum, elevationMin }`.
 */
export function computeSensorBounds(pattern, zMin, zMax, maxRadius) {
  if (!Number.isFinite(zMin) || zMin < 0.0) {
    throw new Error("zMin must be finite and >= 0.");
  }
  if (!Number.isFinite(zMax) || zMax <= zMin) {
    throw new Error("zMax must be finite and > zMin.");
  }
  if (!pattern || !(pattern.elevationMin > EPSILON)) {
    throw new Error("The pattern must have a strictly positive elevationMin.");
  }

  const unboundedRadius = zMax / Math.tan(pattern.elevationMin);
  const ceiling = definedMaxRadius(maxRadius);
  const radius = Math.min(unboundedRadius, ceiling);

  const minimum = new Cartesian3(-radius, -radius, zMin);
  const maximum = new Cartesian3(radius, radius, zMax);

  return {
    radius: radius,
    zMin: zMin,
    zMax: zMax,
    centerZ: 0.5 * (zMin + zMax),
    halfHeight: 0.5 * (zMax - zMin),
    elevationMin: pattern.elevationMin,
    maximumRadiusReached: unboundedRadius > ceiling,
    minimum: minimum,
    maximum: maximum,
  };
}

function definedMaxRadius(maxRadius) {
  if (maxRadius === undefined || maxRadius === null) {
    return Infinity;
  }
  if (!Number.isFinite(maxRadius) || maxRadius <= 0.0) {
    throw new Error("maxRadius must be positive when provided.");
  }
  return maxRadius;
}

/**
 * Test cylindre ↔ sphère dans le repère local du senseur.
 *
 * @param {object} bounds BDV locale.
 * @param {Cartesian3} center Centre de la sphère (repère local).
 * @param {number} radius Rayon de la sphère.
 * @returns {boolean}
 */
export function cylinderIntersectsSphere(bounds, center, radius) {
  if (!(center instanceof Cartesian3) || !Number.isFinite(radius)) {
    return false;
  }
  const rho = Math.hypot(center.x, center.y);
  const radialGap = Math.max(0.0, rho - bounds.radius);
  const zGap = Math.max(0.0, bounds.zMin - center.z, center.z - bounds.zMax);
  return radialGap * radialGap + zGap * zGap <= radius * radius + TOLERANCE;
}

/**
 * Projection d'un cylindre fini sur un axe unitaire.
 * @private
 */
function cylinderProjection(bounds, nx, ny, nz) {
  const axial = Math.abs(nz);
  const radial = Math.sqrt(Math.max(0.0, 1.0 - axial * axial));
  return bounds.halfHeight * axial + bounds.radius * radial;
}

/**
 * Test de séparation sur un axe pour le SAT cylindre ↔ OBB.
 * @private
 */
function separatesOnAxis(bounds, axis, box, extents) {
  const length = Math.hypot(axis[0], axis[1], axis[2]);
  if (length < EPSILON) {
    return false;
  }
  const nx = axis[0] / length;
  const ny = axis[1] / length;
  const nz = axis[2] / length;

  const dx = box.x;
  const dy = box.y;
  const dz = box.z - bounds.centerZ;
  const distance = Math.abs(nx * dx + ny * dy + nz * dz);

  let boxProjection = 0.0;
  for (let k = 0; k < 3; k++) {
    const u = box.axes[k];
    boxProjection += Math.abs(nx * u[0] + ny * u[1] + nz * u[2]) * extents[k];
  }

  return (
    distance >
    cylinderProjection(bounds, nx, ny, nz) + boxProjection + TOLERANCE
  );
}

/**
 * Test cylindre ↔ boîte orientée (OBB) par axes de séparation.
 *
 * Les sept axes du SAT sont l'axe du cylindre, les trois axes de la boîte et
 * les trois produits croisés axe du cylindre × axe de boîte. C'est le test
 * standard pour un cylindre fini et une boîte convexe ; il évite d'enfermer le
 * cylindre dans une AABB trop large quand l'occulteur est orienté.
 *
 * @param {object} bounds BDV locale.
 * @param {Cartesian3} center Centre de la boîte (repère local).
 * @param {Array<Array<number>>} axes Trois axes unitaires de la boîte.
 * @param {Array<number>} extents Trois demi-longueurs de la boîte.
 * @returns {boolean}
 */
export function cylinderIntersectsObb(bounds, center, axes, extents) {
  if (
    !(center instanceof Cartesian3) ||
    !Array.isArray(axes) ||
    axes.length !== 3 ||
    !Array.isArray(extents) ||
    extents.length !== 3
  ) {
    return false;
  }
  const box = { x: center.x, y: center.y, z: center.z, axes: axes };
  const candidates = [
    [0.0, 0.0, 1.0],
    axes[0],
    axes[1],
    axes[2],
    [-axes[0][1], axes[0][0], 0.0],
    [-axes[1][1], axes[1][0], 0.0],
    [-axes[2][1], axes[2][0], 0.0],
  ];
  for (let i = 0; i < candidates.length; i++) {
    if (separatesOnAxis(bounds, candidates[i], box, extents)) {
      return false;
    }
  }
  return true;
}

/**
 * Test cylindre ↔ AABB. Cas particulier d'{@link cylinderIntersectsObb} avec
 * des axes alignés sur le repère local.
 *
 * @param {object} bounds BDV locale.
 * @param {Cartesian3} minimum Coin minimum.
 * @param {Cartesian3} maximum Coin maximum.
 * @returns {boolean}
 */
export function cylinderIntersectsAabb(bounds, minimum, maximum) {
  if (!(minimum instanceof Cartesian3) || !(maximum instanceof Cartesian3)) {
    return false;
  }
  const center = new Cartesian3(
    0.5 * (minimum.x + maximum.x),
    0.5 * (minimum.y + maximum.y),
    0.5 * (minimum.z + maximum.z),
  );
  const extents = [
    0.5 * Math.abs(maximum.x - minimum.x),
    0.5 * Math.abs(maximum.y - minimum.y),
    0.5 * Math.abs(maximum.z - minimum.z),
  ];
  return cylinderIntersectsObb(bounds, center, IDENTITY_AXES, extents);
}

/**
 * Intersection rayon ↔ AABB (méthode des plans), utilisée par le BVH.
 *
 * @param {Cartesian3} origin Origine du rayon.
 * @param {Cartesian3} direction Direction unitaire.
 * @param {Cartesian3} minimum Coin minimum de la boîte.
 * @param {Cartesian3} maximum Coin maximum de la boîte.
 * @param {number} maxT Distance maximale.
 * @returns {{near: number, far: number}|null} Intervalle [near, far] ou null.
 */
export function rayAabb(origin, direction, minimum, maximum, maxT) {
  let near = 0.0;
  let far = maxT;
  const o = [origin.x, origin.y, origin.z];
  const d = [direction.x, direction.y, direction.z];
  const lo = [minimum.x, minimum.y, minimum.z];
  const hi = [maximum.x, maximum.y, maximum.z];

  for (let axis = 0; axis < 3; axis++) {
    const component = d[axis];
    if (Math.abs(component) < EPSILON) {
      if (o[axis] < lo[axis] || o[axis] > hi[axis]) {
        return null;
      }
      continue;
    }
    const inverse = 1.0 / component;
    let t0 = (lo[axis] - o[axis]) * inverse;
    let t1 = (hi[axis] - o[axis]) * inverse;
    if (t0 > t1) {
      const swap = t0;
      t0 = t1;
      t1 = swap;
    }
    near = Math.max(near, t0);
    far = Math.min(far, t1);
    if (near > far) {
      return null;
    }
  }
  return { near: near, far: far };
}

/**
 * Convertit le descripteur d'occulteur en repère local du senseur pour les
 * tests de BDV. Le descripteur doit exposer `inverseMatrix`, comme ceux de
 * {@link OccluderRegistry#getDescriptors}.
 *
 * @param {object} descriptor Descripteur d'occulteur.
 * @param {Matrix4} modelMatrix Matrice du senseur (local → monde).
 * @param {Matrix4} inverseModelMatrix Inverse de la matrice du senseur.
 * @returns {object|null} Descripteur local ou null si non convertible.
 */
export function descriptorToLocal(descriptor, modelMatrix, inverseModelMatrix) {
  if (!descriptor || !descriptor.boundingSphere) {
    return null;
  }
  const center = Matrix4.multiplyByPoint(
    inverseModelMatrix,
    descriptor.boundingSphere.center,
    new Cartesian3(),
  );
  const scale = Matrix4.getScale(inverseModelMatrix, new Cartesian3());
  const radius =
    descriptor.boundingSphere.radius *
    Math.max(Math.abs(scale.x), Math.abs(scale.y), Math.abs(scale.z));

  let axes;
  let extents;
  if (descriptor.kind === "box" && descriptor.inverseMatrix) {
    const localToSensor = Matrix4.multiply(
      inverseModelMatrix,
      Matrix4.inverseTransformation(descriptor.inverseMatrix, new Matrix4()),
      new Matrix4(),
    );
    axes = [0, 1, 2].map(function (column) {
      const value = Matrix4.getColumn(localToSensor, column, new Cartesian3());
      return [
        value.x / Math.hypot(value.x, value.y, value.z),
        value.y / Math.hypot(value.x, value.y, value.z),
        value.z / Math.hypot(value.x, value.y, value.z),
      ];
    });
    extents = [
      Math.abs(descriptor.maximum.x),
      Math.abs(descriptor.maximum.y),
      Math.abs(descriptor.maximum.z),
    ];
  }

  const localDescriptor = Object.assign({}, descriptor, {
    boundingSphere: { center: center, radius: radius },
  });
  // Les triangles d'un descripteur sont exprimés en coordonnées monde. Le
  // test fin (`segmentTriangles`) reçoit une origine et une cible en repère
  // senseur : il faut donc convertir les sommets avec la même matrice que la
  // sphère englobante, sinon le mur n'est jamais touché.
  if (descriptor.kind === "triangles" && Array.isArray(descriptor.triangles)) {
    const triangles = new Array(descriptor.triangles.length);
    const vertex = new Cartesian3();
    for (let i = 0; i < descriptor.triangles.length; i += 3) {
      Cartesian3.unpack(descriptor.triangles, i, vertex);
      const local = Matrix4.multiplyByPoint(inverseModelMatrix, vertex, vertex);
      triangles[i] = local.x;
      triangles[i + 1] = local.y;
      triangles[i + 2] = local.z;
    }
    localDescriptor.triangles = triangles;
  }
  if (descriptor.inverseMatrix) {
    // L'inverse du descripteur mappe monde → occulteur-local ; composer avec
    // la matrice du senseur donne senseur-local → occulteur-local.
    localDescriptor.inverseMatrix = Matrix4.multiply(
      descriptor.inverseMatrix,
      modelMatrix,
      new Matrix4(),
    );
  }

  return {
    id: descriptor.id,
    kind: descriptor.kind,
    center: center,
    radius: radius,
    axes: axes,
    extents: extents,
    descriptor: localDescriptor,
  };
}

/**
 * Filtre grossier des occulteurs par la BDV : d'abord la sphère englobante,
 * puis le SAT cylindre/OBB quand la boîte est disponible.
 *
 * @param {object} bounds BDV locale.
 * @param {Array<object>} locals Descripteurs locaux ({@link descriptorToLocal}).
 * @param {Array<object>} [result] Tableau de sortie.
 * @returns {Array<object>} Occulteurs candidats.
 */
export function filterCandidates(bounds, locals, result) {
  const candidates = result || [];
  candidates.length = 0;
  for (let i = 0; i < locals.length; i++) {
    const local = locals[i];
    if (!cylinderIntersectsSphere(bounds, local.center, local.radius)) {
      continue;
    }
    if (
      local.axes &&
      !cylinderIntersectsObb(bounds, local.center, local.axes, local.extents)
    ) {
      continue;
    }
    candidates.push(local);
  }
  return candidates;
}
