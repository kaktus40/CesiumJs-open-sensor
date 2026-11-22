import { getCesium } from "../cesium.js";

const Cesium = getCesium();
const {
  Cartesian3 = Cesium.Cartesian3,
  Cartesian4 = Cesium.Cartesian4,
  Matrix4 = Cesium.Matrix4,
  defined = Cesium.defined,
} = Cesium;

/**
 * Nombre maximal d'occluders analytiques transmis au fragment shader du cône.
 * La capacité fait partie du contrat GLSL (`OCCLUDER_CAPACITY`) : la modifier
 * invalide le shader compilé.
 *
 * @type {number}
 * @constant
 */
export const SHADER_OCCLUDER_CAPACITY = 8;

/**
 * Encodage du type d'occluder dans `u_occluderParams[].w`.
 *
 * @type {object}
 * @constant
 */
export const SHADER_OCCLUDER_KIND = {
  box: 0,
  cylinder: 1,
  ellipsoid: 2,
  plane: 3,
};

/**
 * Tableaux d'uniformes préalloués, mutés en place à chaque mise à jour.
 *
 * Les tableaux sont réutilisés tels quels : Cesium compare les matrices et les
 * vecteurs avant de renvoyer les données au GPU (`uniformMatrix4fv`).
 *
 * @param {number} [capacity=SHADER_OCCLUDER_CAPACITY] Nombre d'emplacements.
 * @returns {{count: number, worldToLocal: Matrix4[], originLocal: Cartesian3[], minimum: Cartesian3[], maximum: Cartesian3[], params: Cartesian4[]}}
 */
export function createOccluderUniformArrays(capacity) {
  const size = Math.max(
    1,
    Math.floor(Number.isFinite(capacity) ? capacity : SHADER_OCCLUDER_CAPACITY),
  );
  const arrays = {
    count: 0,
    worldToLocal: new Array(size),
    originLocal: new Array(size),
    minimum: new Array(size),
    maximum: new Array(size),
    params: new Array(size),
  };

  for (let i = 0; i < size; i++) {
    arrays.worldToLocal[i] = Matrix4.clone(Matrix4.IDENTITY, new Matrix4());
    arrays.originLocal[i] = new Cartesian3();
    arrays.minimum[i] = new Cartesian3();
    arrays.maximum[i] = new Cartesian3();
    arrays.params[i] = new Cartesian4();
  }

  return arrays;
}

function descriptorKind(descriptor) {
  if (!defined(descriptor) || !defined(descriptor.kind)) {
    return undefined;
  }
  return SHADER_OCCLUDER_KIND[descriptor.kind];
}

function isUsable(descriptor, kind) {
  if (!defined(descriptor.inverseMatrix)) {
    return false;
  }
  if (
    kind === SHADER_OCCLUDER_KIND.box &&
    (!defined(descriptor.minimum) || !defined(descriptor.maximum))
  ) {
    return false;
  }
  if (kind === SHADER_OCCLUDER_KIND.cylinder) {
    if (
      !(descriptor.length > 0.0) ||
      !(descriptor.topRadius >= 0.0) ||
      !(descriptor.bottomRadius >= 0.0)
    ) {
      return false;
    }
  }
  if (kind === SHADER_OCCLUDER_KIND.ellipsoid) {
    const radii = descriptor.radii;
    if (
      !defined(radii) ||
      !(radii.x > 0.0) ||
      !(radii.y > 0.0) ||
      !(radii.z > 0.0)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Filtre et cull les occluders d'un senseur, dans l'ordre où ils seront
 * encodés.
 *
 * L'ordre est celui du lot transmis au shader : les occulteurs les plus
 * proches de l'apex sont conservés en priorité par la troncature.
 *
 * @param {object[]} descriptors Descripteurs `OccluderRegistry.getDescriptors`.
 * @param {Cartesian3} apex Origine du cône, en monde.
 * @param {number} maximumRadius Portée du cône, en mètres.
 * @param {object} [options]
 * @param {number} [options.maxOccluders] Nombre maximal d'occluders retenus.
 * @param {number} [options.capacity=SHADER_OCCLUDER_CAPACITY] Plafond absolu,
 *   utile pour compter les candidats avant troncature.
 * @returns {object[]} Descripteurs retenus, triés par distance à l'apex.
 */
export function selectShaderOccluders(
  descriptors,
  apex,
  maximumRadius,
  options = {},
) {
  const capacity = Number.isFinite(options.capacity)
    ? Math.floor(options.capacity)
    : SHADER_OCCLUDER_CAPACITY;
  const requested = Number.isFinite(options.maxOccluders)
    ? Math.floor(options.maxOccluders)
    : capacity;
  const maxCount = Math.max(0, Math.min(capacity, requested));

  const candidates = [];
  if (maxCount > 0 && Array.isArray(descriptors)) {
    for (let i = 0; i < descriptors.length; i++) {
      const descriptor = descriptors[i];
      const kind = descriptorKind(descriptor);
      if (kind === undefined || !isUsable(descriptor, kind)) {
        continue;
      }

      // Un demi-espace n'a pas de sphère englobante fiable : il est toujours
      // retenu, le shader décidant du côté du plan.
      if (kind === SHADER_OCCLUDER_KIND.plane) {
        candidates.push({ descriptor, kind, distance: 0.0 });
        continue;
      }

      const sphere = descriptor.boundingSphere;
      if (!defined(sphere)) {
        candidates.push({
          descriptor,
          kind,
          distance: Number.POSITIVE_INFINITY,
        });
        continue;
      }

      const distance = Cartesian3.distance(apex, sphere.center);
      if (distance - sphere.radius > maximumRadius) {
        continue;
      }
      candidates.push({ descriptor, kind, distance });
    }
  }

  candidates.sort(function (a, b) {
    return a.distance - b.distance;
  });

  const count = Math.min(candidates.length, maxCount);
  const selected = new Array(count);
  for (let i = 0; i < count; i++) {
    selected[i] = candidates[i].descriptor;
  }
  return selected;
}

/**
 * Filtre, cull et encode les occluders d'un senseur dans les tableaux
 * d'uniformes.
 *
 * Le culling est volontairement conservateur (sphère englobante contre la
 * sphère du cône) : un occluder retenu mais absent du volume est éliminé par le
 * test de dalles côté shader, donc aucun faux positif n'est possible. Les
 * occluders sont triés par distance à l'apex pour que le plafond conserve les
 * plus proches.
 *
 * @param {object[]} descriptors Descripteurs `OccluderRegistry.getDescriptors`.
 * @param {Cartesian3} apex Origine du cône, en monde.
 * @param {number} maximumRadius Portée du cône, en mètres.
 * @param {object} arrays Tableaux de `createOccluderUniformArrays`, mutés.
 * @param {object} [options]
 * @param {number} [options.maxOccluders] Nombre maximal d'occluders retenus.
 * @returns {number} Nombre d'occluders écrits.
 */
export function packShaderOccluders(
  descriptors,
  apex,
  maximumRadius,
  arrays,
  options = {},
) {
  const capacity = arrays.worldToLocal.length;
  const selected = selectShaderOccluders(descriptors, apex, maximumRadius, {
    maxOccluders: options.maxOccluders,
    capacity: capacity,
  });
  const count = selected.length;

  for (let i = 0; i < count; i++) {
    const descriptor = selected[i];
    const kind = descriptorKind(descriptor);
    const params = arrays.params[i];

    Matrix4.clone(descriptor.inverseMatrix, arrays.worldToLocal[i]);
    Matrix4.multiplyByPoint(
      descriptor.inverseMatrix,
      apex,
      arrays.originLocal[i],
    );
    Cartesian3.clone(Cartesian3.ZERO, arrays.minimum[i]);
    Cartesian3.clone(Cartesian3.ZERO, arrays.maximum[i]);
    params.x = 0.0;
    params.y = 0.0;
    params.z = 0.0;
    params.w = kind;

    switch (kind) {
      case SHADER_OCCLUDER_KIND.box:
        Cartesian3.clone(descriptor.minimum, arrays.minimum[i]);
        Cartesian3.clone(descriptor.maximum, arrays.maximum[i]);
        break;
      case SHADER_OCCLUDER_KIND.cylinder:
        params.x = descriptor.topRadius;
        params.y = descriptor.bottomRadius;
        params.z = descriptor.length;
        break;
      case SHADER_OCCLUDER_KIND.ellipsoid:
        params.x = descriptor.radii.x;
        params.y = descriptor.radii.y;
        params.z = descriptor.radii.z;
        break;
      default:
        break;
    }
  }

  for (let i = count; i < capacity; i++) {
    arrays.params[i].w = -1.0;
  }

  arrays.count = count;
  return count;
}
