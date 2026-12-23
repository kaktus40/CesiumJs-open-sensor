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
import { fetchBinaryResource } from "../cesiumAdapter.js";
import { transformTrianglesToWorld } from "../core/GltfTriangles.js";
import { OCCLUDED_KIND } from "./AtlasEncoding.js";
import {
  MAT_IDENTITY,
  buildMinimalB3dm,
  collectTileContentUrls,
  extractObbTriangles,
  extractTileObbTriangles,
  isMeshPayloadUrl,
  isPrimitiveCollection,
  isTileset,
  matricesEqual,
  parseB3dmTriangles,
  parseB3dmTrianglesAsync,
  resolveTilesetUpAxis,
} from "./Tiles3dParser.js";
import { Tiles3dWorkerPool } from "./Tiles3dWorkerPool.js";

export {
  buildMinimalB3dm,
  extractObbTriangles,
  extractTileObbTriangles,
  isPrimitiveCollection,
  isTileset,
  parseB3dmTriangles,
};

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
    this._fetcher = options.fetcher || fetchBinaryResource;
    this._resolveTileBytes =
      typeof options.resolveTileBytes === "function"
        ? options.resolveTileBytes
        : null;
    this._fallbackToObb = options.fallbackToObb !== false;
    this._maxTrianglesPerTile = options.maxTrianglesPerTile || 250000;

    this._tilesets = new Map(); // tileset -> entry
    this._idToTileset = new Map(); // id -> tileset
    this._collections = new Map(); // PrimitiveCollection -> { removers: Function[] }
    this._urlMeshCache = new Map(); // url -> { localMesh, upAxis }
    this._workerPool = options.useWorkers
      ? new Tiles3dWorkerPool({
          maxWorkers: options.maxWorkers || 2,
          enabled: options.useWorkers !== false,
        })
      : null;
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
      resolveTileBytes:
        typeof options.resolveTileBytes === "function"
          ? options.resolveTileBytes
          : null,
      excludeFeatureIds: options.excludeFeatureIds || null,
      featureFilter:
        typeof options.featureFilter === "function"
          ? options.featureFilter
          : null,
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
   * Preloads and decodes an explicit list of off-frustum 3D Tile URIs (e.g.,
   * returned by `cesium-pmtiles` `query3dTilesInBounds`) into `OccluderRegistry`
   * for 360-degree LBVH occlusion even when tiles are outside the camera frustum.
   *
   * @param {string[]} uris Tile URIs (`.glb`/`.b3dm`/`.cmpt`).
   * @param {object} [options]
   * @param {Function} [options.resolveTileBytes] Async `(uri) => ArrayBuffer|Uint8Array|null`.
   * @param {string|number} [options.id="tiles3d_offfrustum"] Logical occluder alias ID.
   * @param {"X"|"Y"|"Z"} [options.upAxis="Y"] glTF up-axis.
   * @param {Set<number>|number[]} [options.excludeFeatureIds]
   * @param {Function} [options.featureFilter]
   * @returns {Promise<{ tileCount: number, triangleCount: number, uris: string[] }>}
   */
  async preloadBoundsFromUris(uris = [], options = {}) {
    if (this._destroyed || !Array.isArray(uris) || uris.length === 0) {
      return { tileCount: 0, triangleCount: 0, uris: [] };
    }
    const id = options.id || "tiles3d_offfrustum";
    const upAxis = options.upAxis || "Y";
    const tag = this._registry.allocateTag();
    this._registry.registerExternalAlias(id, tag);

    const resolveFn =
      typeof options.resolveTileBytes === "function"
        ? options.resolveTileBytes
        : this._resolveTileBytes;
    const decodeOpts = {
      upAxis,
      excludeFeatureIds: options.excludeFeatureIds || null,
      featureFilter:
        typeof options.featureFilter === "function"
          ? options.featureFilter
          : null,
    };

    const decoded = this._workerPool
      ? await this._workerPool.decodeFromUris(uris, {
          ...decodeOpts,
          resolveTileBytes: resolveFn,
        })
      : await Promise.all(
          uris.map(async (u) => {
            const bytes = resolveFn
              ? await resolveFn(u)
              : await this._fetcher(u);
            if (!bytes) return null;
            const buf =
              bytes instanceof ArrayBuffer || bytes instanceof Uint8Array
                ? bytes
                : typeof bytes.arrayBuffer === "function"
                  ? await bytes.arrayBuffer()
                  : null;
            return buf ? parseB3dmTrianglesAsync(buf, decodeOpts) : null;
          }),
        );

    let tileCount = 0;
    let triangleCount = 0;
    const loadedUris = [];
    for (let i = 0; i < uris.length; i++) {
      const mesh = decoded[i];
      if (!mesh || !(mesh.triangleCount > 0)) {
        continue;
      }
      const key = `${id}::${uris[i]}`;
      this._registry.setExternalTriangles(
        key,
        mesh.triangles,
        OCCLUDED_KIND.TILES3D,
        tag,
      );
      tileCount++;
      triangleCount += mesh.triangleCount;
      loadedUris.push(uris[i]);
    }

    if (tileCount > 0) {
      this._invalidated.raiseEvent({
        tileset: null,
        tile: null,
        boundingSphere: null,
        reason: "offFrustumPreload",
      });
    }
    return { tileCount, triangleCount, uris: loadedUris };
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

    // 2. Extraction asynchrone depuis les URLs b3dm/glb/cmpt (cache HTTP navigateur)
    const rawUrls = collectTileContentUrls(tile);
    const urls = rawUrls.filter(isMeshPayloadUrl);
    if (urls.length > 0 && typeof this._fetcher === "function") {
      const gen = rec.generation;
      const promise = this._loadTileUrls(entry, tile, rec, urls, upAxis, gen);
      entry.pending.add(promise);
      promise.finally(() => {
        entry.pending.delete(promise);
      });
      return;
    }

    // Do not fall back to OBB for external tileset/subtree JSON or parent container tiles.
    const isSubtreeOrContainer =
      rawUrls.some((u) =>
        u.split("?")[0].split("#")[0].toLowerCase().endsWith(".json"),
      ) ||
      (Array.isArray(tile.children) && tile.children.length > 0);
    if (isSubtreeOrContainer) {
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
      const exKey = Array.isArray(entry.excludeFeatureIds)
        ? entry.excludeFeatureIds.join(",")
        : entry.excludeFeatureIds instanceof Set
          ? Array.from(entry.excludeFeatureIds).join(",")
          : "";
      const filterKey = entry.featureFilter ? "fn" : "";
      const cacheKey = `${entry.id}::${upAxis}::${exKey}::${filterKey}::${url}`;
      let mesh = this._urlMeshCache.get(cacheKey) || null;
      if (!mesh) {
        try {
          const resolveFn = entry.resolveTileBytes || this._resolveTileBytes;
          const resolved = resolveFn ? await resolveFn(url) : null;
          const resp =
            resolved instanceof ArrayBuffer || resolved instanceof Uint8Array
              ? resolved
              : await this._fetcher(url);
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
          const decodeOpts = {
            upAxis,
            excludeFeatureIds: entry.excludeFeatureIds,
            featureFilter: entry.featureFilter,
          };
          mesh = this._workerPool
            ? await this._workerPool.decode(buf, decodeOpts)
            : await parseB3dmTrianglesAsync(buf, decodeOpts);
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
    this._workerPool?.destroy();
    this._workerPool = null;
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
