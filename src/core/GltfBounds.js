const GLB_MAGIC = 0x46546c67;
const GLB_JSON_CHUNK = 0x4e4f534a;

const cache = new Map();
const listeners = new Set();

let configuredFetch = null;
let configuredBaseUrl = null;

function identityMatrix() {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

/**
 * Produit colonne majeure `a * b`, comme les matrices glTF.
 *
 * @private
 */
function multiplyMatrix(a, b) {
  const result = new Array(16);
  for (let column = 0; column < 4; column++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0.0;
      for (let i = 0; i < 4; i++) {
        sum += a[i * 4 + row] * b[column * 4 + i];
      }
      result[column * 4 + row] = sum;
    }
  }
  return result;
}

function transformPoint(matrix, x, y, z) {
  return {
    x: matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12],
    y: matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13],
    z: matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14],
  };
}

/**
 * Matrice d’un nœud glTF : `matrix` directe ou composition T * R * S.
 *
 * @private
 */
function nodeMatrix(node) {
  if (Array.isArray(node.matrix) && node.matrix.length === 16) {
    return node.matrix.slice();
  }

  const t = Array.isArray(node.translation) ? node.translation : [0, 0, 0];
  const q = Array.isArray(node.rotation) ? node.rotation : [0, 0, 0, 1];
  const s = Array.isArray(node.scale) ? node.scale : [1, 1, 1];

  const x = q[0];
  const y = q[1];
  const z = q[2];
  const w = q[3];
  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;

  return [
    (1 - (yy + zz)) * s[0],
    (xy + wz) * s[0],
    (xz - wy) * s[0],
    0,
    (xy - wz) * s[1],
    (1 - (xx + zz)) * s[1],
    (yz + wx) * s[1],
    0,
    (xz + wy) * s[2],
    (yz - wx) * s[2],
    (1 - (xx + yy)) * s[2],
    0,
    t[0],
    t[1],
    t[2],
    1,
  ];
}

function emptyBounds() {
  return {
    min: { x: Infinity, y: Infinity, z: Infinity },
    max: { x: -Infinity, y: -Infinity, z: -Infinity },
  };
}

function hasBounds(bounds) {
  return bounds.min.x <= bounds.max.x;
}

function growWithAccessor(bounds, accessor, matrix) {
  if (
    !accessor ||
    !Array.isArray(accessor.min) ||
    !Array.isArray(accessor.max) ||
    accessor.min.length < 3 ||
    accessor.max.length < 3
  ) {
    return;
  }

  const corners = [];
  for (let i = 0; i < 8; i++) {
    const x = i & 1 ? accessor.max[0] : accessor.min[0];
    const y = i & 2 ? accessor.max[1] : accessor.min[1];
    const z = i & 4 ? accessor.max[2] : accessor.min[2];
    corners.push(transformPoint(matrix, x, y, z));
  }

  for (let i = 0; i < corners.length; i++) {
    const point = corners[i];
    bounds.min.x = Math.min(bounds.min.x, point.x);
    bounds.min.y = Math.min(bounds.min.y, point.y);
    bounds.min.z = Math.min(bounds.min.z, point.z);
    bounds.max.x = Math.max(bounds.max.x, point.x);
    bounds.max.y = Math.max(bounds.max.y, point.y);
    bounds.max.z = Math.max(bounds.max.z, point.z);
  }
}

function visitNode(json, nodeIndex, parentMatrix, bounds, visited) {
  if (!Number.isInteger(nodeIndex) || visited.has(nodeIndex)) {
    return;
  }
  visited.add(nodeIndex);

  const nodes = json.nodes;
  if (!Array.isArray(nodes) || nodeIndex >= nodes.length) {
    return;
  }
  const node = nodes[nodeIndex];
  if (!node) {
    return;
  }

  const matrix = multiplyMatrix(parentMatrix, nodeMatrix(node));

  if (Number.isInteger(node.mesh)) {
    const mesh = Array.isArray(json.meshes)
      ? json.meshes[node.mesh]
      : undefined;
    const primitives =
      mesh && Array.isArray(mesh.primitives) ? mesh.primitives : [];
    for (let i = 0; i < primitives.length; i++) {
      const attributes = primitives[i] && primitives[i].attributes;
      const position = attributes ? attributes.POSITION : undefined;
      if (!Number.isInteger(position)) {
        continue;
      }
      const accessors = Array.isArray(json.accessors) ? json.accessors : [];
      growWithAccessor(bounds, accessors[position], matrix);
    }
  }

  if (Array.isArray(node.children)) {
    for (let i = 0; i < node.children.length; i++) {
      visitNode(json, node.children[i], matrix, bounds, visited);
    }
  }
}

/**
 * Décode le JSON d’un glTF ou d’un GLB.
 *
 * @private
 */
function decodeJson(data) {
  if (typeof data === "string") {
    return JSON.parse(data);
  }
  if (
    data &&
    typeof data === "object" &&
    !(data instanceof ArrayBuffer) &&
    !ArrayBuffer.isView(data) &&
    !Array.isArray(data)
  ) {
    return data;
  }

  let bytes;
  if (data instanceof ArrayBuffer) {
    bytes = new Uint8Array(data);
  } else if (ArrayBuffer.isView(data)) {
    bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  } else {
    return null;
  }
  if (bytes.byteLength < 20) {
    return null;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) === GLB_MAGIC) {
    const chunkLength = view.getUint32(12, true);
    const chunkType = view.getUint32(16, true);
    if (
      chunkType !== GLB_JSON_CHUNK ||
      chunkLength === 0 ||
      20 + chunkLength > bytes.byteLength
    ) {
      return null;
    }
    const chunk = bytes.subarray(20, 20 + chunkLength);
    return JSON.parse(new globalThis.TextDecoder("utf-8").decode(chunk));
  }

  return JSON.parse(new globalThis.TextDecoder("utf-8").decode(bytes));
}

/**
 * Boîte englobante d’un glTF, exprimée dans l’espace des maillages (repère
 * Y vers le haut, convention glTF), transformations des nœuds comprises.
 *
 * Les bornes proviennent des `min`/`max` des accesseurs `POSITION`, sans
 * décodage des tampons : un accesseur sans bornes (hors spécification) est
 * ignoré.
 *
 * @param {ArrayBuffer|Uint8Array|string|object} data Contenu glTF, GLB ou JSON
 *   déjà analysé.
 * @returns {{min: {x: number, y: number, z: number}, max: {x: number, y: number, z: number}}|null}
 *   Bornes, ou null si aucune géométrie exploitable n’est décrite.
 */
export function parseGltfBounds(data) {
  let json;
  try {
    json = decodeJson(data);
  } catch {
    return null;
  }
  if (!json || typeof json !== "object") {
    return null;
  }
  if (!Array.isArray(json.nodes) || json.nodes.length === 0) {
    return null;
  }

  const bounds = emptyBounds();
  const visited = new Set();
  const scene =
    Array.isArray(json.scenes) && Number.isInteger(json.scene)
      ? json.scenes[json.scene]
      : Array.isArray(json.scenes) && json.scenes.length > 0
        ? json.scenes[0]
        : undefined;

  const roots =
    scene && Array.isArray(scene.nodes)
      ? scene.nodes
      : json.nodes.map((node, index) => index);

  const identity = identityMatrix();
  for (let i = 0; i < roots.length; i++) {
    visitNode(json, roots[i], identity, bounds, visited);
  }

  return hasBounds(bounds) ? bounds : null;
}

/**
 * Résout une URI de modèle contre une base, ou la retourne si elle est déjà
 * absolue.
 *
 * @private
 */
function resolveUrl(uri, baseUrl) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(uri)) {
    return uri;
  }
  const base =
    baseUrl ||
    configuredBaseUrl ||
    (typeof location !== "undefined" && location.href ? location.href : "");
  if (!base) {
    return uri;
  }
  try {
    return new globalThis.URL(uri, base).href;
  } catch {
    return uri;
  }
}

function notify(url, bounds) {
  listeners.forEach(function (listener) {
    try {
      listener(url, bounds);
    } catch {
      // Un abonné défaillant ne doit pas interrompre les autres.
    }
  });
}

/**
 * Configure la résolution des modèles : base des URI relatives et
 * implémentation de `fetch` (utile pour les tests).
 *
 * @param {object} [options]
 * @param {function} [options.fetch] Remplacement de `fetch`.
 * @param {string} [options.baseUrl] Base des URI relatives.
 */
export function configureModelBounds(options = {}) {
  if ("fetch" in options) {
    configuredFetch = options.fetch || null;
  }
  if ("baseUrl" in options) {
    configuredBaseUrl = options.baseUrl || null;
  }
}

/**
 * Lebornes déjà connues d’un modèle, sans attendre.
 *
 * Le premier appel déclenche le chargement ; tant qu’il n’est pas terminé (ou
 * s’il a échoué), la fonction renvoie null : un modèle non résolu n’occulte
 * rien, donc aucun faux positif n’est possible.
 *
 * @param {string} uri URI du modèle (`entity.model.uri` évalué).
 * @param {object} [options]
 * @param {string} [options.baseUrl] Base des URI relatives.
 * @param {function} [options.fetch] Remplacement de `fetch`.
 * @returns {{min: object, max: object}|null} Bornes, ou null.
 */
export function getModelBounds(uri, options = {}) {
  if (typeof uri !== "string" || uri.length === 0) {
    return null;
  }
  const url = resolveUrl(uri, options.baseUrl);
  const entry = cache.get(url);
  if (entry) {
    return entry.state === "ready" ? entry.bounds : null;
  }
  requestModelBounds(url, options);
  return null;
}

/**
 * Charge les bornes d’un modèle si nécessaire.
 *
 * @param {string} uri URI du modèle.
 * @param {object} [options] Mêmes options que {@link getModelBounds}.
 * @returns {Promise<{min: object, max: object}|null>} Bornes, ou null en cas
 *   d’échec ou de modèle sans géométrie exploitable.
 */
export function requestModelBounds(uri, options = {}) {
  if (typeof uri !== "string" || uri.length === 0) {
    return Promise.resolve(null);
  }
  const url = resolveUrl(uri, options.baseUrl);
  const existing = cache.get(url);
  if (existing) {
    return existing.promise || Promise.resolve(existing.bounds || null);
  }

  const fetchImplementation =
    options.fetch || configuredFetch || globalThis.fetch;
  if (typeof fetchImplementation !== "function") {
    return Promise.resolve(null);
  }

  const entry = { state: "loading", bounds: null, promise: null };
  cache.set(url, entry);

  entry.promise = Promise.resolve()
    .then(function () {
      return fetchImplementation(url);
    })
    .then(function (response) {
      if (!response || response.ok === false) {
        throw new Error("Model bounds request failed: " + url);
      }
      return typeof response.arrayBuffer === "function"
        ? response.arrayBuffer()
        : response.json();
    })
    .then(function (data) {
      const bounds = parseGltfBounds(data);
      entry.bounds = bounds;
      entry.state = bounds ? "ready" : "empty";
      return bounds;
    })
    .catch(function () {
      entry.state = "failed";
      entry.bounds = null;
      return null;
    })
    .then(function (bounds) {
      entry.promise = null;
      if (bounds) {
        notify(url, bounds);
      }
      return bounds;
    });

  return entry.promise;
}

/**
 * S’abonne à l’arrivée de bornes de modèle.
 *
 * L’abonné est appelé `(url, bounds)` quand un chargement aboutit : le
 * registre d’occluders s’en sert pour invalider ses descripteurs, sans quoi un
 * modèle récemment chargé n’occulterait qu’au prochain changement d’entité.
 *
 * @param {function} listener Abonné.
 * @returns {function} Fonction de désabonnement.
 */
export function onModelBoundsLoaded(listener) {
  if (typeof listener !== "function") {
    return function () {};
  }
  listeners.add(listener);
  return function () {
    listeners.delete(listener);
  };
}

/**
 * Vide le cache (tests et changement de scène).
 */
export function clearModelBoundsCache() {
  cache.clear();
}
