import { rayAabb } from "./SensorBounds.js";

const MAX_CELLS_PER_AXIS = 8;

function overlaps(minimumA, maximumA, minimumB, maximumB) {
  return (
    minimumA.x <= maximumB.x &&
    maximumA.x >= minimumB.x &&
    minimumA.y <= maximumB.y &&
    maximumA.y >= minimumB.y &&
    minimumA.z <= maximumB.z &&
    maximumA.z >= minimumB.z
  );
}

function cellKey(x, y, z) {
  return `${x}:${y}:${z}`;
}

/**
 * Grille spatiale uniforme pour la phase large.
 *
 * Chaque occulteur est inséré dans les cellules que couvre sa boîte. Les
 * boîtes très grandes sont placées dans une liste à part pour éviter une
 * explosion du nombre de cellules. Une requête par boîte ne visite que les
 * cellules recouvertes, ce qui donne un coût moyen constant par occulteur
 * candidat au lieu d'un balayage complet du registre.
 *
 * @param {object} [options]
 * @param {number} [options.cellSize] Taille d'une cellule dans le repère local.
 * @returns {object} Grille `{ insert, remove, query, clear, size, cellSize }`.
 */
export function createSpatialHashGrid(options = {}) {
  const cellSize = options.cellSize > 0 ? options.cellSize : 1000.0;
  const items = new Map();
  const cells = new Map();
  const oversized = new Set();

  function insert(item, minimum, maximum) {
    if (!item || !minimum || !maximum) {
      throw new Error("insert requires an item and its AABB.");
    }
    if (items.has(item)) {
      remove(item);
    }
    const bounds = { minimum: minimum, maximum: maximum };
    items.set(item, bounds);

    const x0 = Math.floor(minimum.x / cellSize);
    const x1 = Math.floor(maximum.x / cellSize);
    const y0 = Math.floor(minimum.y / cellSize);
    const y1 = Math.floor(maximum.y / cellSize);
    const z0 = Math.floor(minimum.z / cellSize);
    const z1 = Math.floor(maximum.z / cellSize);
    if (
      x1 - x0 + 1 > MAX_CELLS_PER_AXIS ||
      y1 - y0 + 1 > MAX_CELLS_PER_AXIS ||
      z1 - z0 + 1 > MAX_CELLS_PER_AXIS
    ) {
      oversized.add(item);
      return;
    }

    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        for (let z = z0; z <= z1; z++) {
          const key = cellKey(x, y, z);
          let bucket = cells.get(key);
          if (!bucket) {
            bucket = new Set();
            cells.set(key, bucket);
          }
          bucket.add(item);
        }
      }
    }
  }

  function remove(item) {
    const bounds = items.get(item);
    if (!bounds) {
      return false;
    }
    items.delete(item);
    oversized.delete(item);

    const minimum = bounds.minimum;
    const maximum = bounds.maximum;
    const x0 = Math.floor(minimum.x / cellSize);
    const x1 = Math.floor(maximum.x / cellSize);
    const y0 = Math.floor(minimum.y / cellSize);
    const y1 = Math.floor(maximum.y / cellSize);
    const z0 = Math.floor(minimum.z / cellSize);
    const z1 = Math.floor(maximum.z / cellSize);
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        for (let z = z0; z <= z1; z++) {
          const key = cellKey(x, y, z);
          const bucket = cells.get(key);
          if (bucket && bucket.delete(item) && bucket.size === 0) {
            cells.delete(key);
          }
        }
      }
    }
    return true;
  }

  function query(minimum, maximum, result) {
    const found = result || [];
    found.length = 0;
    const seen = new Set();

    oversized.forEach(function (item) {
      seen.add(item);
      found.push(item);
    });

    const x0 = Math.floor(minimum.x / cellSize);
    const x1 = Math.floor(maximum.x / cellSize);
    const y0 = Math.floor(minimum.y / cellSize);
    const y1 = Math.floor(maximum.y / cellSize);
    const z0 = Math.floor(minimum.z / cellSize);
    const z1 = Math.floor(maximum.z / cellSize);
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        for (let z = z0; z <= z1; z++) {
          const bucket = cells.get(cellKey(x, y, z));
          if (!bucket) {
            continue;
          }
          bucket.forEach(function (item) {
            if (seen.has(item)) {
              return;
            }
            seen.add(item);
            const bounds = items.get(item);
            if (overlaps(bounds.minimum, bounds.maximum, minimum, maximum)) {
              found.push(item);
            }
          });
        }
      }
    }
    return found;
  }

  function clear() {
    items.clear();
    cells.clear();
    oversized.clear();
  }

  return {
    insert: insert,
    remove: remove,
    query: query,
    clear: clear,
    cellSize: cellSize,
    get size() {
      return items.size;
    },
  };
}

function unionBounds(a, b) {
  return {
    minimum: {
      x: Math.min(a.minimum.x, b.minimum.x),
      y: Math.min(a.minimum.y, b.minimum.y),
      z: Math.min(a.minimum.z, b.minimum.z),
    },
    maximum: {
      x: Math.max(a.maximum.x, b.maximum.x),
      y: Math.max(a.maximum.y, b.maximum.y),
      z: Math.max(a.maximum.z, b.maximum.z),
    },
  };
}

function centroid(entry, axis) {
  if (axis === 0) {
    return 0.5 * (entry.minimum.x + entry.maximum.x);
  }
  if (axis === 1) {
    return 0.5 * (entry.minimum.y + entry.maximum.y);
  }
  return 0.5 * (entry.minimum.z + entry.maximum.z);
}

function buildNode(entries, leafSize) {
  if (entries.length <= leafSize) {
    let bounds = entries[0];
    for (let i = 1; i < entries.length; i++) {
      bounds = unionBounds(bounds, entries[i]);
    }
    return {
      minimum: bounds.minimum,
      maximum: bounds.maximum,
      entries: entries,
    };
  }

  let span = [-Infinity, -Infinity, -Infinity];
  let start = [Infinity, Infinity, Infinity];
  for (let i = 0; i < entries.length; i++) {
    for (let axis = 0; axis < 3; axis++) {
      span[axis] = Math.max(span[axis], centroid(entries[i], axis));
      start[axis] = Math.min(start[axis], centroid(entries[i], axis));
    }
  }
  let axis = 0;
  let widest = span[0] - start[0];
  if (span[1] - start[1] > widest) {
    axis = 1;
    widest = span[1] - start[1];
  }
  if (span[2] - start[2] > widest) {
    axis = 2;
  }

  const sorted = entries.slice().sort(function (a, b) {
    return centroid(a, axis) - centroid(b, axis);
  });
  const middle = Math.floor(sorted.length / 2);
  const left = buildNode(sorted.slice(0, middle), leafSize);
  const right = buildNode(sorted.slice(middle), leafSize);
  const bounds = unionBounds(left, right);
  return {
    minimum: bounds.minimum,
    maximum: bounds.maximum,
    left: left,
    right: right,
  };
}

/**
 * Arbre de volumes englobants (BVH) construit une fois pour un ensemble
 * d'occulteurs statiques. Deux requêtes sont proposées : `query` pour la phase
 * large (boîte ↔ boîte) et `raycast` pour le premier hit, avec traversal des
 * enfants du plus proche au plus loin afin de permettre un arrêt anticipé.
 *
 * @param {Array<object>} entries Entrées `{ item, minimum, maximum }`.
 * @param {object} [options]
 * @param {number} [options.leafSize] Nombre d'entrées par feuille (défaut 4).
 * @returns {object|null} Arbre, ou null si aucune entrée.
 */
export function createAabbTree(entries, options = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return null;
  }
  const leafSize = options.leafSize > 0 ? options.leafSize : 4;
  const root = buildNode(entries, leafSize);

  function query(minimum, maximum, result) {
    const found = result || [];
    found.length = 0;
    const stack = [root];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!overlaps(node.minimum, node.maximum, minimum, maximum)) {
        continue;
      }
      if (node.entries) {
        for (let i = 0; i < node.entries.length; i++) {
          const entry = node.entries[i];
          if (overlaps(entry.minimum, entry.maximum, minimum, maximum)) {
            found.push(entry.item);
          }
        }
      } else {
        stack.push(node.left);
        stack.push(node.right);
      }
    }
    return found;
  }

  function raycast(origin, direction, maxT, visitor) {
    const stack = [{ node: root, near: 0.0 }];
    while (stack.length > 0) {
      stack.sort(function (a, b) {
        return b.near - a.near;
      });
      const current = stack.pop();
      const node = current.node;
      const hit = rayAabb(origin, direction, node.minimum, node.maximum, maxT);
      if (!hit) {
        continue;
      }
      if (node.entries) {
        const leaves = node.entries
          .map(function (entry) {
            return {
              entry: entry,
              hit: rayAabb(
                origin,
                direction,
                entry.minimum,
                entry.maximum,
                maxT,
              ),
            };
          })
          .filter(function (candidate) {
            return candidate.hit !== null;
          })
          .sort(function (a, b) {
            return a.hit.near - b.hit.near;
          });
        for (let i = 0; i < leaves.length; i++) {
          if (visitor(leaves[i].entry.item, leaves[i].hit.near) === false) {
            return;
          }
        }
      } else {
        const leftHit = rayAabb(
          origin,
          direction,
          node.left.minimum,
          node.left.maximum,
          maxT,
        );
        const rightHit = rayAabb(
          origin,
          direction,
          node.right.minimum,
          node.right.maximum,
          maxT,
        );
        if (leftHit) {
          stack.push({ node: node.left, near: leftHit.near });
        }
        if (rightHit) {
          stack.push({ node: node.right, near: rightHit.near });
        }
      }
    }
  }

  return {
    query: query,
    raycast: raycast,
    root: root,
  };
}
