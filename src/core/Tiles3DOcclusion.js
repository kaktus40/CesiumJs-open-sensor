import { getCesium } from "../cesium.js";

import { createAabbTree } from "./SpatialIndex.js";

const Cesium = getCesium();
const {
  Cartesian3 = Cesium.Cartesian3,
  Matrix3 = Cesium.Matrix3,
  defined = Cesium.defined,
} = Cesium;

/**
 * Index de proxies 3D Tiles — lot P11.11b.
 *
 * Chaque tuile chargée fournit une sphère englobante conservative, éventuellement
 * affinée par l'OBB de son contenu. L'index est un BVH de ces sphères : un rayon
 * ne teste que les tuiles dont la boîte englobante est traversée, une seule fois
 * par faisceau. Aucun `pickFromRay` par tuile n'est appelé.
 *
 * Le sampler respecte le contrat `(apexWC, directionWC, maximumRadius) =>
 * distance | null`, identique à celui du terrain.
 *
 * @module Tiles3DOcclusion
 */

/**
 * @type {object}
 * @constant
 */
export const TILES3D_OCCLUSION_DEFAULTS = {
  leafSize: 4,
};

const scratchDelta = new Cartesian3();
const scratchLocalOrigin = new Cartesian3();
const scratchLocalDirection = new Cartesian3();
const scratchDirection = new Cartesian3();

/**
 * Extrait la sphère monde d'une tuile, sans inventer de volume.
 *
 * @param {object} tile Tuile Cesium.
 * @returns {object|undefined} `{center, radius}` ou `undefined` si la tuile
 *   n'a pas de sphère finie.
 */
export function getTiles3DSphere(tile) {
  if (!defined(tile)) {
    return undefined;
  }
  const candidates = [
    tile.boundingSphere,
    defined(tile.contentBoundingVolume)
      ? tile.contentBoundingVolume.boundingSphere
      : undefined,
  ];
  for (let i = 0; i < candidates.length; i++) {
    const sphere = candidates[i];
    if (
      defined(sphere) &&
      defined(sphere.center) &&
      Number.isFinite(sphere.radius) &&
      sphere.radius > 0.0
    ) {
      return {
        center: new Cartesian3(
          sphere.center.x,
          sphere.center.y,
          sphere.center.z,
        ),
        radius: sphere.radius,
      };
    }
  }
  return undefined;
}

function getTiles3DOBB(tile) {
  if (!defined(tile)) {
    return undefined;
  }
  const candidates = [
    defined(tile.contentBoundingVolume)
      ? tile.contentBoundingVolume.orientedBoundingBox
      : undefined,
    tile.orientedBoundingBox,
  ];
  for (let i = 0; i < candidates.length; i++) {
    const obb = candidates[i];
    if (defined(obb) && defined(obb.center) && defined(obb.halfAxes)) {
      return obb;
    }
  }
  return undefined;
}

/**
 * Crée l'index des proxies des tuiles chargées.
 *
 * L'arbre n'est reconstruit qu'après une mutation, au premier rayon suivant.
 *
 * @param {object} [options]
 * @param {number} [options.leafSize=4] Taille des feuilles du BVH.
 * @returns {object} Index `{add, remove, clear, raycast, count, proxies}`.
 */
export function createTiles3DProxyIndex(options = {}) {
  const leafSize =
    options.leafSize > 0
      ? options.leafSize
      : TILES3D_OCCLUSION_DEFAULTS.leafSize;
  const proxies = new Map();
  let tree = null;
  let dirty = false;

  function ensureTree() {
    if (!dirty && tree !== null) {
      return tree;
    }
    const entries = [];
    proxies.forEach(function (proxy) {
      entries.push({
        item: proxy,
        minimum: new Cartesian3(
          proxy.center.x - proxy.radius,
          proxy.center.y - proxy.radius,
          proxy.center.z - proxy.radius,
        ),
        maximum: new Cartesian3(
          proxy.center.x + proxy.radius,
          proxy.center.y + proxy.radius,
          proxy.center.z + proxy.radius,
        ),
      });
    });
    tree = createAabbTree(entries, { leafSize: leafSize });
    dirty = false;
    return tree;
  }

  return {
    add: function (tile) {
      const sphere = getTiles3DSphere(tile);
      if (!sphere || proxies.has(tile)) {
        return false;
      }
      proxies.set(tile, {
        center: sphere.center,
        radius: sphere.radius,
        obb: getTiles3DOBB(tile),
      });
      dirty = true;
      return true;
    },
    remove: function (tile) {
      if (!proxies.delete(tile)) {
        return false;
      }
      dirty = true;
      return true;
    },
    clear: function () {
      if (proxies.size === 0) {
        return;
      }
      proxies.clear();
      tree = null;
      dirty = false;
    },
    raycast: function (origin, direction, maximumRadius, visitor) {
      const current = ensureTree();
      if (current) {
        current.raycast(origin, direction, maximumRadius, visitor);
      }
    },
    get count() {
      return proxies.size;
    },
    proxies: proxies,
  };
}

/**
 * Distance d'entrée d'un rayon dans une sphère, en ignorant un sommet déjà
 * dans la sphère (un senseur dans une tuile ne doit pas s'occulter lui-même).
 *
 * @private
 */
function raySphereDistance(origin, direction, proxy, maximumRadius) {
  const ox = origin.x - proxy.center.x;
  const oy = origin.y - proxy.center.y;
  const oz = origin.z - proxy.center.z;
  const c = ox * ox + oy * oy + oz * oz - proxy.radius * proxy.radius;
  const b = ox * direction.x + oy * direction.y + oz * direction.z;
  const discriminant = b * b - c;
  if (discriminant < 0.0) {
    return null;
  }
  const root = Math.sqrt(discriminant);
  let distance = -b - root;
  if (distance <= 0.0) {
    if (c <= 0.0) {
      return null; // origine dans la sphère : pas d'auto-occlusion
    }
    distance = -b + root;
  }
  if (!(distance > 0.0 && distance <= maximumRadius)) {
    return null;
  }
  return distance;
}

/**
 * Affine un hit de sphère par l'OBB du contenu quand il est disponible.
 *
 * L'OBB est transformé dans sa base locale (`halfAxes`), puis testé par la
 * méthode des slabs sur [-1, 1]^3. Le paramètre `t` reste celui du rayon monde.
 *
 * @private
 */
function refineWithObb(origin, direction, proxy, maximumRadius) {
  const obb = proxy.obb;
  if (!defined(obb) || !defined(Matrix3)) {
    return maximumRadius;
  }
  const inverse = Matrix3.inverse(obb.halfAxes, new Matrix3());
  if (!inverse) {
    return null;
  }
  Cartesian3.subtract(origin, obb.center, scratchDelta);
  Matrix3.multiplyByVector(inverse, scratchDelta, scratchLocalOrigin);
  Matrix3.multiplyByVector(inverse, direction, scratchLocalDirection);

  let near = -Infinity;
  let far = Infinity;
  const axes = [
    [scratchLocalOrigin.x, scratchLocalDirection.x],
    [scratchLocalOrigin.y, scratchLocalDirection.y],
    [scratchLocalOrigin.z, scratchLocalDirection.z],
  ];
  for (let i = 0; i < axes.length; i++) {
    const originAxis = axes[i][0];
    const directionAxis = axes[i][1];
    if (Math.abs(directionAxis) < 1e-12) {
      if (Math.abs(originAxis) > 1.0) {
        return null;
      }
      continue;
    }
    const first = (-1.0 - originAxis) / directionAxis;
    const second = (1.0 - originAxis) / directionAxis;
    near = Math.max(near, Math.min(first, second));
    far = Math.min(far, Math.max(first, second));
  }
  if (far < Math.max(near, 0.0)) {
    return null;
  }
  const distance = near >= 0.0 ? near : far;
  return distance > 0.0 && distance <= maximumRadius ? distance : null;
}

/**
 * Crée le sampler à partir d'un index de proxies.
 *
 * Le BVH visite les tuiles du plus proche au plus loin. Dès qu'un hit exact est
 * trouvé, les boîtes dont l'entrée est plus lointaine sont ignorées.
 *
 * @param {object} index Index issu de {@link createTiles3DProxyIndex}.
 * @returns {Function} `(apexWC, directionWC, maximumRadius) => distance | null`.
 */
export function createTiles3DFirstHitSampler(index) {
  if (!defined(index) || typeof index.raycast !== "function") {
    throw new Error("createTiles3DFirstHitSampler requires a proxy index.");
  }

  return function tiles3DFirstHitSampler(apex, direction, maximumRadius) {
    if (
      !defined(apex) ||
      !defined(direction) ||
      !Number.isFinite(maximumRadius) ||
      !(maximumRadius > 0.0)
    ) {
      return null;
    }
    const magnitude = Cartesian3.magnitude(direction);
    if (!(magnitude > 0.0)) {
      return null;
    }
    Cartesian3.divideByScalar(direction, magnitude, scratchDirection);

    let closest = null;
    index.raycast(
      apex,
      scratchDirection,
      maximumRadius,
      function (proxy, near) {
        if (closest !== null && near >= closest) {
          return false;
        }
        let distance = raySphereDistance(
          apex,
          scratchDirection,
          proxy,
          maximumRadius,
        );
        if (distance !== null && proxy.obb) {
          const refined = refineWithObb(
            apex,
            scratchDirection,
            proxy,
            maximumRadius,
          );
          if (refined === null) {
            return true;
          }
          distance = refined;
        }
        if (distance !== null && (closest === null || distance < closest)) {
          closest = distance;
        }
        return closest === null || near < closest;
      },
    );
    return closest;
  };
}

/**
 * Raccourci index + sampler.
 *
 * @param {object} [options] Options de l'index.
 * @returns {object} `{index, sampler}`.
 */
export function createTiles3DOcclusion(options = {}) {
  const index = createTiles3DProxyIndex(options);
  return { index, sampler: createTiles3DFirstHitSampler(index) };
}
