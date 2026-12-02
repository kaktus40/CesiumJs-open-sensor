/**
 * Occlusion 3D Tiles réels par injection des maillages (`b3dm` / `glb`) et
 * repli OBB dans le LBVH GPU (`OccluderRegistry`), compatible WebGPU et WebGL2
 * y compris hors frustum caméra et sans dépendance aux internes `ShadowMap`.
 *
 * Prend en charge :
 * - le parsing binaire `b3dm` v1 (en-têtes courant et hérités, `RTC_CENTER`
 *   JSON ou binaire, `gltfUpAxis` Y/X/Z) et `glb` (3D Tiles 1.1) ;
 * - l'abonnement aux événements `Cesium3DTileset` (`tileLoad`, `tileUnload`,
 *   `tileVisible`) avec invalidation spatiale ciblée par `boundingSphere` ;
 * - la bascule instantanée ON/OFF (`setTilesetEnabled` / `tileset.show`) sans
 *   re-téléchargement ;
 * - le nettoyage complet et atomique au `detachTileset()` / `destroy()`.
 *
 * @module gpu/Tiles3DOcclusionGpu
 */

import { getCesium } from "../cesium.js";
import {
  parseGlbTriangles,
  transformTrianglesToWorld,
} from "../core/GltfTriangles.js";
import { OCCLUDED_KIND } from "./AtlasEncoding.js";

const B3DM_MAGIC = 0x6d643362; // "b3dm"
const GLB_MAGIC = 0x46546c67; // "glTF"
const LEGACY_HEADER_THRESHOLD = 570425344; // 0x22000000

// Matrices column-major identiques à Cesium Axis.Y_UP_TO_Z_UP / X_UP_TO_Z_UP
const MAT_IDENTITY = new Float64Array([
  1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
]);
const MAT_Y_UP_TO_Z_UP = new Float64Array([
  1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1,
]);
const MAT_X_UP_TO_Z_UP = new Float64Array([
  0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 0, 1,
]);

function mulMat4(a, b) {
  const out = new Float64Array(16);
  for (let col = 0; col < 4; col++) {
    const c = col * 4;
    const b0 = b[c];
    const b1 = b[c + 1];
    const b2 = b[c + 2];
    const b3 = b[c + 3];
    out[c] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[c + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[c + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[c + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out;
}

function upAxisMatrix(upAxis) {
  if (upAxis === "Z" || upAxis === "z" || upAxis === 2) {
    return MAT_IDENTITY;
  }
  if (upAxis === "X" || upAxis === "x" || upAxis === 0) {
    return MAT_X_UP_TO_Z_UP;
  }
  // Défaut 3D Tiles 1.0 & 1.1 : glTF est Y-up
  return MAT_Y_UP_TO_Z_UP;
}

function translationMatrix(vec3) {
  const m = new Float64Array(MAT_IDENTITY);
  m[12] = vec3[0];
  m[13] = vec3[1];
  m[14] = vec3[2];
  return m;
}

function matricesEqual(a, b) {
  if (!a || !b) {
    return false;
  }
  for (let i = 0; i < 16; i++) {
    if (Math.abs(a[i] - b[i]) > 1e-9) {
      return false;
    }
  }
  return true;
}

function decodeJson(bytes) {
  const text = new globalThis.TextDecoder("utf-8").decode(bytes).trim();
  if (!text) {
    return {};
  }
  return JSON.parse(text);
}

function readRtcCenter(featureTableJson, featureTableBinary) {
  const raw = featureTableJson?.RTC_CENTER;
  if (!raw) {
    return null;
  }
  if (Array.isArray(raw) && raw.length >= 3) {
    return [Number(raw[0]), Number(raw[1]), Number(raw[2])];
  }
  if (
    typeof raw === "object" &&
    typeof raw.byteOffset === "number" &&
    featureTableBinary &&
    raw.byteOffset + 12 <= featureTableBinary.byteLength
  ) {
    const dv = new DataView(
      featureTableBinary.buffer,
      featureTableBinary.byteOffset + raw.byteOffset,
      12,
    );
    return [
      dv.getFloat32(0, true),
      dv.getFloat32(4, true),
      dv.getFloat32(8, true),
    ];
  }
  return null;
}

/**
 * Parse un tampon binaire `b3dm` (3D Tiles 1.0) ou `glb` (3D Tiles 1.1) et
 * extrait les triangles transformés par `upAxis`, `RTC_CENTER` et la matrice
 * optionnelle `tileTransform`.
 *
 * @param {ArrayBuffer|Uint8Array} data Contenu binaire `b3dm` ou `glb`.
 * @param {object} [options]
 * @param {"X"|"Y"|"Z"|number} [options.upAxis="Y"] Axe vertical du glTF source.
 * @param {ArrayLike<number>|null} [options.tileTransform=null] Matrice 4×4 `tile.computedTransform`.
 * @returns {object} Résultat `{ triangles, triangleCount, minimum, maximum, rtcCenter, batchLength }`.
 */
export function parseB3dmTriangles(data, options = {}) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.byteLength < 12) {
    throw new Error("Invalid 3D Tile buffer: too short.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);

  let glbBytes;
  let rtcCenter = null;
  let batchLength = 0;

  if (magic === GLB_MAGIC) {
    glbBytes = bytes;
  } else if (magic === B3DM_MAGIC) {
    if (bytes.byteLength < 28) {
      throw new Error("Invalid b3dm header: too short.");
    }
    const version = view.getUint32(4, true);
    if (version !== 1) {
      throw new Error(`Unsupported b3dm version: ${version}.`);
    }
    const byteLength = Math.min(view.getUint32(8, true), bytes.byteLength);
    let ftJsonLen = view.getUint32(12, true);
    let ftBinLen = view.getUint32(16, true);
    let btJsonLen = view.getUint32(20, true);
    let btBinLen = view.getUint32(24, true);
    let offset = 28;

    if (btJsonLen >= LEGACY_HEADER_THRESHOLD) {
      offset = 20;
      batchLength = ftJsonLen;
      btJsonLen = ftBinLen;
      btBinLen = 0;
      ftJsonLen = 0;
      ftBinLen = 0;
    } else if (btBinLen >= LEGACY_HEADER_THRESHOLD) {
      offset = 24;
      batchLength = btJsonLen;
      btJsonLen = ftJsonLen;
      btBinLen = ftBinLen;
      ftJsonLen = 0;
      ftBinLen = 0;
    }

    let featureTableJson = { BATCH_LENGTH: batchLength };
    if (ftJsonLen > 0) {
      featureTableJson = decodeJson(bytes.subarray(offset, offset + ftJsonLen));
      offset += ftJsonLen;
    }
    const featureTableBinary = bytes.subarray(offset, offset + ftBinLen);
    offset += ftBinLen;
    offset += btJsonLen + btBinLen;

    if (typeof featureTableJson.BATCH_LENGTH === "number") {
      batchLength = featureTableJson.BATCH_LENGTH;
    }
    rtcCenter = readRtcCenter(featureTableJson, featureTableBinary);

    if (offset >= byteLength) {
      throw new Error("b3dm does not contain an embedded GLB payload.");
    }
    // Aligne sur 4 octets si nécessaire pour DataView dans parseGlbTriangles
    const slice = bytes.subarray(offset, byteLength);
    glbBytes = (slice.byteOffset & 3) === 0 ? slice : new Uint8Array(slice);
  } else {
    throw new Error(
      `Unsupported 3D Tile payload magic: 0x${magic.toString(16)}.`,
    );
  }

  let localMat = upAxisMatrix(options.upAxis);
  if (rtcCenter) {
    localMat = mulMat4(translationMatrix(rtcCenter), localMat);
  }
  const finalMat = options.tileTransform
    ? mulMat4(Float64Array.from(options.tileTransform), localMat)
    : localMat;

  const parsed = parseGlbTriangles(glbBytes, finalMat);
  return {
    triangles: parsed.triangles,
    triangleCount: parsed.triangleCount,
    minimum: parsed.minimum,
    maximum: parsed.maximum,
    rtcCenter,
    batchLength,
  };
}

/**
 * Construit un tampon binaire `b3dm` v1 minimal autour d'un GLB.
 * Utile pour les tests unitaires et E2E de tuiles 3D Tiles concaves.
 *
 * @param {Uint8Array|ArrayBuffer} glbData Tampon GLB valide.
 * @param {object} [options]
 * @param {number[]} [options.rtcCenter] Centre RTC `[x, y, z]` optionnel.
 * @param {string[]} [options.ids] Identifiants de batch table optionnels.
 * @returns {Uint8Array}
 */
export function buildMinimalB3dm(glbData, options = {}) {
  const glb = glbData instanceof Uint8Array ? glbData : new Uint8Array(glbData);
  const ids = Array.isArray(options.ids) ? options.ids : [];
  const featureObj = { BATCH_LENGTH: ids.length };
  if (Array.isArray(options.rtcCenter) && options.rtcCenter.length === 3) {
    featureObj.RTC_CENTER = options.rtcCenter;
  }

  const encoder = new globalThis.TextEncoder();
  const pad8 = (raw) => {
    const rem = raw.byteLength % 8;
    if (rem === 0) {
      return raw;
    }
    const out = new Uint8Array(raw.byteLength + (8 - rem));
    out.set(raw, 0);
    out.fill(0x20, raw.byteLength);
    return out;
  };

  // En-tête 28 octets (4 mod 8) → pad featureTableJson pour aligner le GLB sur 4/8 octets
  const ftJson = pad8(encoder.encode(JSON.stringify(featureObj)));
  const btJson =
    ids.length > 0
      ? pad8(encoder.encode(JSON.stringify({ id: ids })))
      : new Uint8Array(0);
  const totalLen = 28 + ftJson.byteLength + btJson.byteLength + glb.byteLength;

  const out = new Uint8Array(totalLen);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, B3DM_MAGIC, true);
  dv.setUint32(4, 1, true);
  dv.setUint32(8, totalLen, true);
  dv.setUint32(12, ftJson.byteLength, true);
  dv.setUint32(16, 0, true);
  dv.setUint32(20, btJson.byteLength, true);
  dv.setUint32(24, 0, true);

  let cursor = 28;
  out.set(ftJson, cursor);
  cursor += ftJson.byteLength;
  if (btJson.byteLength > 0) {
    out.set(btJson, cursor);
    cursor += btJson.byteLength;
  }
  out.set(glb, cursor);
  return out;
}

/**
 * Convertit une boîte orientée `(center, halfAxes)` en 12 triangles monde
 * (`Float64Array` de 108 doubles).
 *
 * @param {{x: number, y: number, z: number}} center Centre ECEF.
 * @param {ArrayLike<number>} halfAxes Matrice 3×3 column-major des demi-axes.
 * @returns {Float64Array}
 */
export function extractObbTriangles(center, halfAxes) {
  const cx = center.x;
  const cy = center.y;
  const cz = center.z;
  const ux = halfAxes[0];
  const uy = halfAxes[1];
  const uz = halfAxes[2];
  const vx = halfAxes[3];
  const vy = halfAxes[4];
  const vz = halfAxes[5];
  const wx = halfAxes[6];
  const wy = halfAxes[7];
  const wz = halfAxes[8];

  const corners = [
    [-1, -1, -1],
    [1, -1, -1],
    [1, 1, -1],
    [-1, 1, -1],
    [-1, -1, 1],
    [1, -1, 1],
    [1, 1, 1],
    [-1, 1, 1],
  ].map(([sx, sy, sz]) => [
    cx + sx * ux + sy * vx + sz * wx,
    cy + sx * uy + sy * vy + sz * wy,
    cz + sx * uz + sy * vz + sz * wz,
  ]);

  const quads = [
    [4, 5, 6, 7], // +Z
    [3, 2, 1, 0], // -Z
    [0, 1, 5, 4], // -Y
    [2, 3, 7, 6], // +Y
    [1, 2, 6, 5], // +X
    [3, 0, 4, 7], // -X
  ];

  const tris = new Float64Array(12 * 9);
  let cursor = 0;
  for (let q = 0; q < quads.length; q++) {
    const [a, b, c, d] = quads[q];
    const pa = corners[a];
    const pb = corners[b];
    const pc = corners[c];
    const pd = corners[d];
    tris.set(pa, cursor);
    tris.set(pb, cursor + 3);
    tris.set(pc, cursor + 6);
    cursor += 9;
    tris.set(pa, cursor);
    tris.set(pc, cursor + 3);
    tris.set(pd, cursor + 6);
    cursor += 9;
  }
  return tris;
}

/**
 * Extrait un repli OBB (12 triangles monde) depuis le volume englobant d'une
 * tuile `Cesium3DTile`.
 *
 * @param {object} tile Tuile CesiumJS.
 * @returns {Float64Array|null}
 */
export function extractTileObbTriangles(tile) {
  const bvWrapper = tile?.contentBoundingVolume || tile?.boundingVolume;
  const obb = bvWrapper?.boundingVolume;
  if (obb && obb.center && obb.halfAxes) {
    return extractObbTriangles(obb.center, obb.halfAxes);
  }
  const sphere = tile?.boundingSphere || bvWrapper?.boundingSphere;
  if (sphere && sphere.center && sphere.radius > 0) {
    const r = sphere.radius;
    return extractObbTriangles(sphere.center, [r, 0, 0, 0, r, 0, 0, 0, r]);
  }
  return null;
}

function resolveTilesetUpAxis(tileset) {
  if (tileset?.asset?.gltfUpAxis !== undefined) {
    return tileset.asset.gltfUpAxis;
  }
  if (tileset?._modelUpAxis !== undefined) {
    return tileset._modelUpAxis;
  }
  if (tileset?.modelUpAxis !== undefined) {
    return tileset.modelUpAxis;
  }
  return "Y";
}

function collectTileContentUrls(tile) {
  const urls = [];
  const content = tile?.content;
  if (!content) {
    return urls;
  }
  if (Array.isArray(content.innerContents)) {
    for (let i = 0; i < content.innerContents.length; i++) {
      const inner = content.innerContents[i];
      const u = inner?.url || inner?._resource?.url;
      if (typeof u === "string" && u.length > 0) {
        urls.push(u);
      }
    }
    return urls;
  }
  const u =
    content.url || content._resource?.url || tile._contentResource?.url || null;
  if (typeof u === "string" && u.length > 0) {
    urls.push(u);
  }
  return urls;
}

function isMeshPayloadUrl(url) {
  const clean = url.split("?")[0].split("#")[0].toLowerCase();
  return (
    clean.endsWith(".b3dm") ||
    clean.endsWith(".glb") ||
    clean.endsWith(".gltf") ||
    clean.startsWith("memory://") ||
    clean.startsWith("blob:")
  );
}

/**
 * Détecte par duck-typing si un objet est un `Cesium3DTileset` (réel ou mock).
 *
 * @param {*} obj
 * @returns {boolean}
 */
export function isTileset(obj) {
  if (!obj || typeof obj !== "object") {
    return false;
  }
  if (
    obj.box ||
    obj.ellipsoid ||
    obj.cylinder ||
    obj.wall ||
    obj.polygon ||
    obj.model ||
    obj.position ||
    obj.detailedSensor
  ) {
    return false;
  }
  if (
    typeof obj.tileLoad?.addEventListener === "function" ||
    typeof obj.tileVisible?.addEventListener === "function" ||
    typeof obj.allTilesLoaded?.addEventListener === "function"
  ) {
    return true;
  }
  return Boolean(
    "root" in obj &&
    ("maximumScreenSpaceError" in obj ||
      "allTilesLoaded" in obj ||
      "_url" in obj ||
      "basePath" in obj),
  );
}

/**
 * Détecte par duck-typing si un objet est une `PrimitiveCollection` Cesium
 * (distincte d'une `EntityCollection`).
 *
 * @param {*} obj
 * @returns {boolean}
 */
export function isPrimitiveCollection(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj.values)) {
    return false;
  }
  return (
    typeof obj.get === "function" &&
    typeof obj.length === "number" &&
    (typeof obj.primitiveAdded?.addEventListener === "function" ||
      typeof obj.contains === "function")
  );
}

/**
 * Pont d'occlusion 3D Tiles → `OccluderRegistry` / LBVH GPU.
 */
export class Tiles3DOcclusionGpu {
  /**
   * @param {object} options
   * @param {object} options.registry Instance `OccluderRegistry`.
   * @param {Function} [options.fetcher]
   *   Fonction HTTP personnalisable (défaut `globalThis.fetch`).
   * @param {boolean} [options.fallbackToObb=true] Active le repli OBB 12
   *   triangles si le contenu d'une tuile n'est pas parseable en maillage.
   * @param {number} [options.maxTrianglesPerTile=250000] Plafond de sécurité par tuile.
   */
  constructor(options = {}) {
    if (!options.registry) {
      throw new Error("Tiles3DOcclusionGpu requires an OccluderRegistry.");
    }
    const { Event } = getCesium();
    this._registry = options.registry;
    this._fetcher =
      options.fetcher ||
      (typeof globalThis.fetch === "function"
        ? (url) => globalThis.fetch(url)
        : null);
    this._fallbackToObb = options.fallbackToObb !== false;
    this._maxTrianglesPerTile = options.maxTrianglesPerTile || 250000;

    this._tilesets = new Map(); // tileset -> entry
    this._idToTileset = new Map(); // id -> tileset
    this._collections = new Map(); // PrimitiveCollection -> { removers: Function[] }
    this._urlMeshCache = new Map(); // url -> { localMesh, upAxis }
    this._nextTilesetId = 1;
    this._invalidated = new Event();
    this._destroyed = false;
  }

  /**
   * Événement déclenché à chaque ajout, mise à jour, bascule ou retrait de
   * tuile avec `{ tileset, tile, boundingSphere, reason }`.
   */
  get invalidated() {
    return this._invalidated;
  }

  isDestroyed() {
    return this._destroyed;
  }

  /**
   * Retourne les statistiques courantes des tilesets suivis.
   */
  getStats() {
    let tileCount = 0;
    let triangleCount = 0;
    let pendingLoads = 0;
    this._tilesets.forEach((entry) => {
      pendingLoads += entry.pending.size;
      if (!entry.enabled) {
        return;
      }
      entry.tiles.forEach((rec) => {
        if (rec.active) {
          tileCount++;
          triangleCount += rec.triangleCount;
        }
      });
    });
    return {
      tilesetCount: this._tilesets.size,
      tileCount,
      triangleCount,
      pendingLoads,
    };
  }

  hasTileset(tileset) {
    return this._tilesets.has(tileset);
  }

  getTilesetById(id) {
    return this._idToTileset.get(id) || null;
  }

  getTilesets() {
    return Array.from(this._tilesets.keys());
  }

  /**
   * Attache un `Cesium3DTileset` au pipeline d'occlusion GPU.
   *
   * @param {object} tileset Instance `Cesium3DTileset`.
   * @param {object} [options]
   * @param {string} [options.id] Identifiant logique (défaut `tileset.id` ou généré).
   * @param {boolean} [options.enabled] Force l'état initial (défaut `tileset.show !== false`).
   * @returns {Function} Fonction de détachement.
   */
  attachTileset(tileset, options = {}) {
    if (this._destroyed || !tileset) {
      return () => {};
    }
    const existing = this._tilesets.get(tileset);
    if (existing) {
      if (options._collection) {
        existing.collections.add(options._collection);
      } else {
        existing.explicit = true;
      }
      return () => this.detachTileset(tileset);
    }

    const explicitId =
      options.id !== undefined && options.id !== null
        ? options.id
        : tileset.id !== undefined && tileset.id !== null
          ? tileset.id
          : null;
    const id =
      explicitId !== null ? explicitId : `tiles3d_${this._nextTilesetId++}`;
    const owner = this._idToTileset.get(id);
    if (owner && owner !== tileset) {
      throw new Error(
        `Tiles3DOcclusionGpu ID collision: another tileset already owns id "${id}".`,
      );
    }

    const tag = this._registry.allocateTag();
    this._registry.registerExternalAlias(id, tag);

    const entry = {
      id,
      tag,
      tileset,
      explicit: !options._collection,
      collections: new Set(options._collection ? [options._collection] : []),
      syncWithShow: options.enabled === undefined,
      enabled:
        options.enabled !== undefined
          ? Boolean(options.enabled)
          : tileset.show !== false,
      tiles: new Map(), // tile -> { key, localMesh, worldTriangles, triangleCount, lastTransform, active, generation }
      pending: new Set(),
      removers: [],
      nextTileSeq: 1,
      detached: false,
    };
    this._tilesets.set(tileset, entry);
    this._idToTileset.set(id, tileset);

    if (tileset.tileLoad?.addEventListener) {
      entry.removers.push(
        tileset.tileLoad.addEventListener((tile) => {
          this._onTileLoad(entry, tile);
        }),
      );
    }
    if (tileset.tileUnload?.addEventListener) {
      entry.removers.push(
        tileset.tileUnload.addEventListener((tile) => {
          this._onTileUnload(entry, tile);
        }),
      );
    }
    if (tileset.tileVisible?.addEventListener) {
      entry.removers.push(
        tileset.tileVisible.addEventListener((tile) => {
          this._onTileVisible(entry, tile);
        }),
      );
    }

    // Balaye les tuiles déjà chargées avant l'appel à attachTileset()
    if (tileset.root) {
      this._scanLoadedTree(entry, tileset.root);
    }

    return () => this.detachTileset(tileset);
  }

  /**
   * Détache un tileset et supprime immédiatement tous ses triangles du LBVH.
   *
   * @param {object} tileset
   * @returns {boolean}
   */
  detachTileset(tileset) {
    const entry = this._tilesets.get(tileset);
    if (!entry) {
      return false;
    }
    entry.detached = true;
    entry.removers.forEach((fn) => fn?.());
    entry.removers.length = 0;

    let removedAny = false;
    entry.tiles.forEach((rec) => {
      if (this._registry.removeExternalTriangles(rec.key)) {
        removedAny = true;
      }
      rec.active = false;
    });
    entry.tiles.clear();
    entry.pending.clear();
    this._tilesets.delete(tileset);
    if (this._idToTileset.get(entry.id) === tileset) {
      this._idToTileset.delete(entry.id);
    }
    this._registry.unregisterExternalAlias(entry.id);

    if (removedAny || !this._destroyed) {
      this._invalidated.raiseEvent({
        tileset,
        tile: null,
        boundingSphere: tileset?.boundingSphere || null,
        reason: "detach",
      });
    }
    return true;
  }

  /**
   * Active ou désactive instantanément l'occlusion d'un tileset attaché sans
   * re-télécharger ses tuiles (bascule « Bâtiments 3D : ON/OFF »).
   *
   * @param {object} tileset
   * @param {boolean} enabled
   * @param {object} [options]
   */
  setTilesetEnabled(tileset, enabled, options = {}) {
    const entry = this._tilesets.get(tileset);
    if (!entry || entry.detached) {
      return;
    }
    if (!options._fromShowSync) {
      entry.syncWithShow = false;
    }
    const next = Boolean(enabled);
    if (entry.enabled === next) {
      return;
    }
    entry.enabled = next;

    entry.tiles.forEach((rec) => {
      if (next) {
        if (rec.worldTriangles && rec.worldTriangles.length > 0) {
          this._registry.setExternalTriangles(
            rec.key,
            rec.worldTriangles,
            OCCLUDED_KIND.TILES3D,
            entry.tag,
          );
          rec.active = true;
        }
      } else {
        this._registry.removeExternalTriangles(rec.key);
        rec.active = false;
      }
    });

    this._invalidated.raiseEvent({
      tileset,
      tile: null,
      boundingSphere: tileset?.boundingSphere || null,
      reason: next ? "enable" : "disable",
    });
  }

  /**
   * Synchronise l'état ON/OFF d'un tileset attaché avec sa propriété Cesium
   * `tileset.show`.
   *
   * @param {object} tileset
   */
  syncTilesetVisibility(tileset) {
    const entry = this._tilesets.get(tileset);
    if (!entry) {
      return;
    }
    entry.syncWithShow = true;
    this.setTilesetEnabled(tileset, tileset.show !== false, {
      _fromShowSync: true,
    });
  }

  /**
   * Synchronise `tileset.show` pour tous les tilesets en suivi automatique.
   */
  syncAllVisibility() {
    if (this._destroyed) {
      return;
    }
    this._tilesets.forEach((entry) => {
      if (!entry.detached && entry.syncWithShow) {
        this.setTilesetEnabled(entry.tileset, entry.tileset.show !== false, {
          _fromShowSync: true,
        });
      }
    });
  }

  /**
   * Suit une `PrimitiveCollection` Cesium (ex. `viewer.scene.primitives`) et
   * attache automatiquement chaque `Cesium3DTileset` présent ou ajouté.
   *
   * @param {object} collection
   * @param {object} [options]
   * @returns {boolean}
   */
  attachCollection(collection, options = {}) {
    if (
      this._destroyed ||
      !isPrimitiveCollection(collection) ||
      this._collections.has(collection)
    ) {
      return false;
    }
    const len = collection.length || 0;
    for (let i = 0; i < len; i++) {
      const prim = collection.get(i);
      if (isTileset(prim)) {
        this.attachTileset(prim, { ...options, _collection: collection });
      }
    }
    const removers = [];
    if (typeof collection.primitiveAdded?.addEventListener === "function") {
      removers.push(
        collection.primitiveAdded.addEventListener((prim) => {
          if (!this._destroyed && isTileset(prim)) {
            this.attachTileset(prim, { ...options, _collection: collection });
          }
        }),
      );
    }
    if (typeof collection.primitiveRemoved?.addEventListener === "function") {
      removers.push(
        collection.primitiveRemoved.addEventListener((prim) => {
          if (this._destroyed) {
            return;
          }
          const entry = this._tilesets.get(prim);
          if (entry) {
            entry.collections.delete(collection);
            if (!entry.explicit && entry.collections.size === 0) {
              this.detachTileset(prim);
            }
          }
        }),
      );
    }
    this._collections.set(collection, { removers });
    return true;
  }

  /**
   * Détache une `PrimitiveCollection` suivie et retire les tilesets qui n'en
   * proviennent que par cette collection.
   *
   * @param {object} collection
   * @returns {boolean}
   */
  detachCollection(collection) {
    const rec = this._collections.get(collection);
    if (!rec) {
      return false;
    }
    rec.removers.forEach((fn) => fn?.());
    rec.removers.length = 0;
    this._collections.delete(collection);

    const toDetach = [];
    this._tilesets.forEach((entry, tileset) => {
      if (entry.collections.delete(collection)) {
        if (!entry.explicit && entry.collections.size === 0) {
          toDetach.push(tileset);
        }
      }
    });
    for (let i = 0; i < toDetach.length; i++) {
      this.detachTileset(toDetach[i]);
    }
    return true;
  }

  /**
   * Attend la fin de toutes les extractions asynchrones en cours (pour un
   * tileset donné ou pour tous).
   *
   * @param {object} [tileset]
   * @returns {Promise<void>}
   */
  async whenReady(tileset) {
    const targets = tileset
      ? [this._tilesets.get(tileset)].filter(Boolean)
      : Array.from(this._tilesets.values());

    for (let guard = 0; guard < 16; guard++) {
      const promises = [];
      for (let i = 0; i < targets.length; i++) {
        targets[i].pending.forEach((p) => promises.push(p));
      }
      if (promises.length === 0) {
        break;
      }
      await Promise.allSettled(promises);
    }
  }

  _scanLoadedTree(entry, tile) {
    if (!tile || entry.detached) {
      return;
    }
    if (tile.contentReady || (tile.content && tile.content.ready !== false)) {
      this._onTileLoad(entry, tile);
    }
    const children = tile.children || tile._children;
    if (Array.isArray(children)) {
      for (let i = 0; i < children.length; i++) {
        this._scanLoadedTree(entry, children[i]);
      }
    }
  }

  _onTileVisible(entry, tile) {
    if (entry.detached || this._destroyed) {
      return;
    }
    if (entry.tileset.show === false && entry.enabled) {
      this.setTilesetEnabled(entry.tileset, false);
      return;
    }
    if (entry.tileset.show !== false && !entry.enabled) {
      this.setTilesetEnabled(entry.tileset, true);
    }

    const rec = entry.tiles.get(tile);
    if (!rec) {
      this._onTileLoad(entry, tile);
      return;
    }
    if (
      rec.localMesh &&
      tile.computedTransform &&
      !matricesEqual(rec.lastTransform, tile.computedTransform)
    ) {
      this._applyTileMesh(entry, tile, rec, rec.localMesh, "transform");
    }
  }

  _onTileUnload(entry, tile) {
    const rec = entry.tiles.get(tile);
    if (!rec) {
      return;
    }
    rec.generation++;
    entry.tiles.delete(tile);
    if (this._registry.removeExternalTriangles(rec.key)) {
      this._invalidated.raiseEvent({
        tileset: entry.tileset,
        tile,
        boundingSphere: tile?.boundingSphere || null,
        reason: "tileUnload",
      });
    }
  }

  _onTileLoad(entry, tile) {
    if (entry.detached || this._destroyed || !tile) {
      return;
    }
    if (entry.tiles.has(tile)) {
      return;
    }

    const key = `${entry.id}::tile_${entry.nextTileSeq++}`;
    const rec = {
      key,
      localMesh: null,
      worldTriangles: null,
      triangleCount: 0,
      lastTransform: null,
      active: false,
      generation: 1,
    };
    entry.tiles.set(tile, rec);

    // 1. Tampon binaire directement fourni (tests ou hook personnalisé)
    const inlineBuffer =
      tile.content?._b3dmBuffer ||
      tile.content?.b3dmBuffer ||
      tile._b3dmBuffer ||
      null;
    const upAxis = resolveTilesetUpAxis(entry.tileset);

    if (inlineBuffer) {
      try {
        const localMesh = parseB3dmTriangles(inlineBuffer, { upAxis });
        this._applyTileMesh(entry, tile, rec, localMesh, "tileLoad");
        return;
      } catch {
        // Repli ci-dessous
      }
    }

    // 2. Extraction asynchrone depuis les URLs b3dm/glb (cache HTTP navigateur)
    const urls = collectTileContentUrls(tile).filter(isMeshPayloadUrl);
    if (urls.length > 0 && typeof this._fetcher === "function") {
      const gen = rec.generation;
      const promise = this._loadTileUrls(entry, tile, rec, urls, upAxis, gen);
      entry.pending.add(promise);
      promise.finally(() => {
        entry.pending.delete(promise);
      });
      return;
    }

    // 3. Repli OBB conservateur si pas de maillage b3dm/glb disponible
    if (this._fallbackToObb) {
      const obbTris = extractTileObbTriangles(tile);
      if (obbTris && obbTris.length > 0) {
        this._setWorldTriangles(entry, tile, rec, obbTris, "tileObbFallback");
      }
    }
  }

  async _loadTileUrls(entry, tile, rec, urls, upAxis, gen) {
    const parts = [];
    let totalFloats = 0;

    for (let i = 0; i < urls.length; i++) {
      const url = urls[i];
      if (entry.detached || this._destroyed || rec.generation !== gen) {
        return;
      }
      const cacheKey = `${upAxis}::${url}`;
      let mesh = this._urlMeshCache.get(cacheKey) || null;
      if (!mesh) {
        try {
          const resp = await this._fetcher(url);
          if (entry.detached || this._destroyed || rec.generation !== gen) {
            return;
          }
          let buf;
          if (resp instanceof ArrayBuffer || resp instanceof Uint8Array) {
            buf = resp;
          } else if (resp && typeof resp.arrayBuffer === "function") {
            if (resp.ok === false) {
              continue;
            }
            buf = await resp.arrayBuffer();
          } else {
            continue;
          }
          mesh = parseB3dmTriangles(buf, { upAxis });
          if (mesh.triangleCount <= this._maxTrianglesPerTile) {
            this._urlMeshCache.set(cacheKey, mesh);
          }
        } catch {
          mesh = null;
        }
      }
      if (mesh && mesh.triangleCount > 0) {
        if (totalFloats / 9 + mesh.triangleCount <= this._maxTrianglesPerTile) {
          parts.push(mesh.triangles);
          totalFloats += mesh.triangles.length;
        }
      }
    }

    if (entry.detached || this._destroyed || rec.generation !== gen) {
      return;
    }

    if (totalFloats > 0) {
      const merged = new Float64Array(totalFloats);
      let cursor = 0;
      for (let i = 0; i < parts.length; i++) {
        merged.set(parts[i], cursor);
        cursor += parts[i].length;
      }
      this._applyTileMesh(
        entry,
        tile,
        rec,
        { triangles: merged, triangleCount: totalFloats / 9 },
        "tileLoad",
      );
    } else if (this._fallbackToObb) {
      const obbTris = extractTileObbTriangles(tile);
      if (obbTris && obbTris.length > 0) {
        this._setWorldTriangles(entry, tile, rec, obbTris, "tileObbFallback");
      }
    }
  }

  _applyTileMesh(entry, tile, rec, localMesh, reason) {
    rec.localMesh = localMesh;
    const xform = tile.computedTransform
      ? Float64Array.from(tile.computedTransform)
      : new Float64Array(MAT_IDENTITY);
    rec.lastTransform = xform;
    const worldMesh = transformTrianglesToWorld(localMesh, xform);
    this._setWorldTriangles(entry, tile, rec, worldMesh.triangles, reason);
  }

  _setWorldTriangles(entry, tile, rec, worldTriangles, reason) {
    if (entry.detached || this._destroyed) {
      return;
    }
    rec.worldTriangles = worldTriangles;
    rec.triangleCount = worldTriangles.length / 9;

    if (entry.enabled && rec.triangleCount > 0) {
      this._registry.setExternalTriangles(
        rec.key,
        worldTriangles,
        OCCLUDED_KIND.TILES3D,
        entry.tag,
      );
      rec.active = true;
      this._invalidated.raiseEvent({
        tileset: entry.tileset,
        tile,
        boundingSphere: tile?.boundingSphere || null,
        reason,
      });
    }
  }

  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    const collections = Array.from(this._collections.keys());
    for (let i = 0; i < collections.length; i++) {
      this.detachCollection(collections[i]);
    }
    const tilesets = Array.from(this._tilesets.keys());
    for (let i = 0; i < tilesets.length; i++) {
      this.detachTileset(tilesets[i]);
    }
    this._idToTileset.clear();
    this._urlMeshCache.clear();
  }
}
