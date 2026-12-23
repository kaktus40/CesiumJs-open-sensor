/**
 * Registre des occulteurs de scène et conversion en primitives unifiées pour
 * le LBVH GPU (`OBB`, `ELLIPSOID`, `CYLINDER`, `TRIANGLE`).
 *
 * Prend en charge :
 * - l'ajout/retrait explicite d'entités ;
 * - le suivi opt-in d'`EntityCollection` sans perte de provenance ;
 * - le rejet atomique des collisions d'identifiants entre entités distinctes ;
 * - les modèles glTF concaves (triangles exacts via `GltfMeshCache`, avec
 *   repli boîte englobante pendant le chargement asynchrone) ;
 * - l'injection de triangles externes (ex. 3D Tiles du Lot L4).
 *
 * @module core/OccluderRegistry
 */

import { getCesium } from "../cesium.js";
import { OCCLUDED_KIND } from "../gpu/AtlasEncoding.js";
import { GltfMeshCache, transformTrianglesToWorld } from "./GltfTriangles.js";

export const OCCLUDER_PRIM_TYPE = Object.freeze({
  OBB: 0,
  ELLIPSOID: 1,
  CYLINDER: 2,
  TRIANGLE: 3,
});

export const OCCLUDER_GRAPHICS = Object.freeze([
  "box",
  "ellipsoid",
  "cylinder",
  "wall",
  "polygon",
  "model",
]);

function readProp(prop, time) {
  if (prop === undefined || prop === null) {
    return undefined;
  }
  return typeof prop.getValue === "function" ? prop.getValue(time) : prop;
}

function isOpaqueMaterial(material, time) {
  if (!material) {
    return true;
  }
  const color = readProp(material.color, time);
  if (color && typeof color.alpha === "number") {
    return color.alpha >= 1.0 - 1e-6;
  }
  return true;
}

/**
 * Filtre par défaut des entités volumiques opaques lors du suivi d'une
 * `EntityCollection`.
 *
 * @param {object} entity Entité Cesium.
 * @param {object} [time] Instant optionnel.
 * @returns {boolean}
 */
export function isOccluderEntity(entity, time) {
  if (!entity || entity.show === false || entity.detailedSensor) {
    return false;
  }
  for (let i = 0; i < OCCLUDER_GRAPHICS.length; i++) {
    const g = entity[OCCLUDER_GRAPHICS[i]];
    if (!g) {
      continue;
    }
    const show = readProp(g.show, time);
    if (show === false) {
      continue;
    }
    if (OCCLUDER_GRAPHICS[i] === "model") {
      return true;
    }
    if (isOpaqueMaterial(g.material, time)) {
      return true;
    }
  }
  return false;
}

function entityWorldTransform(entity, time) {
  const { Cartesian3, Matrix3, Matrix4, Quaternion, Transforms } = getCesium();
  const pos = readProp(entity.position, time);
  if (!pos) {
    return null;
  }
  const orientation = readProp(entity.orientation, time);
  let rot;
  if (orientation && typeof orientation.x === "number") {
    rot = Matrix3.fromQuaternion(
      new Quaternion(
        orientation.x,
        orientation.y,
        orientation.z,
        orientation.w,
      ),
      new Matrix3(),
    );
  } else if (
    Transforms &&
    typeof Transforms.eastNorthUpToFixedFrame === "function" &&
    Cartesian3.magnitudeSquared(pos) > 1e8
  ) {
    const enu = Transforms.eastNorthUpToFixedFrame(
      pos,
      undefined,
      new Matrix4(),
    );
    rot = Matrix4.getMatrix3(enu, new Matrix3());
  } else {
    rot = Matrix3.clone(Matrix3.IDENTITY, new Matrix3());
  }

  const invRot = Matrix3.transpose(rot, new Matrix3());
  const modelMatrix = Matrix4.fromRotationTranslation(rot, pos, new Matrix4());
  return { center: pos, rot, invRot, modelMatrix };
}

function worldAabbFromObb(center, rot, hx, hy, hz) {
  // Demi-étendues monde = |R| * (hx, hy, hz)
  const ex =
    Math.abs(rot[0]) * hx + Math.abs(rot[3]) * hy + Math.abs(rot[6]) * hz;
  const ey =
    Math.abs(rot[1]) * hx + Math.abs(rot[4]) * hy + Math.abs(rot[7]) * hz;
  const ez =
    Math.abs(rot[2]) * hx + Math.abs(rot[5]) * hy + Math.abs(rot[8]) * hz;
  return {
    min: [center.x - ex, center.y - ey, center.z - ez],
    max: [center.x + ex, center.y + ey, center.z + ez],
  };
}

function pushTrianglePrimitive(
  out,
  ax,
  ay,
  az,
  bx,
  by,
  bz,
  cx,
  cy,
  cz,
  tag,
  kind,
) {
  const minX = Math.min(ax, bx, cx);
  const minY = Math.min(ay, by, cy);
  const minZ = Math.min(az, bz, cz);
  const maxX = Math.max(ax, bx, cx);
  const maxY = Math.max(ay, by, cy);
  const maxZ = Math.max(az, bz, cz);
  const r = 0.5 * Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
  out.push({
    type: OCCLUDER_PRIM_TYPE.TRIANGLE,
    v0: [ax, ay, az],
    v1: [bx, by, bz],
    v2: [cx, cy, cz],
    entityTag: tag,
    kind,
    boundingRadius: r,
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
  });
}

function extractWallTriangles(wall, time, tag, out) {
  const { Cartesian3, Cartographic, Ellipsoid } = getCesium();
  const positions = readProp(wall.positions, time);
  if (!Array.isArray(positions) || positions.length < 2) {
    return;
  }
  const minHeights = readProp(wall.minimumHeights, time);
  const maxHeights = readProp(wall.maximumHeights, time);

  const bottoms = [];
  const tops = [];
  for (let i = 0; i < positions.length; i++) {
    const p = positions[i];
    const hasCustomH = Array.isArray(minHeights) || Array.isArray(maxHeights);
    if (hasCustomH && Cartographic && Ellipsoid) {
      const c = Cartographic.fromCartesian(p);
      if (c) {
        const hMin = Array.isArray(minHeights) ? minHeights[i] : 0.0;
        const hMax = Array.isArray(maxHeights) ? maxHeights[i] : c.height;
        bottoms.push(Cartesian3.fromRadians(c.longitude, c.latitude, hMin));
        tops.push(Cartesian3.fromRadians(c.longitude, c.latitude, hMax));
        continue;
      }
    }
    const len = Cartesian3.magnitude(p);
    if (len > 1e6) {
      const dir = Cartesian3.normalize(p, new Cartesian3());
      const bottom = Cartesian3.multiplyByScalar(
        dir,
        Math.max(0, len - 10.0),
        new Cartesian3(),
      );
      bottoms.push(bottom);
      tops.push(p);
    } else {
      bottoms.push({ x: p.x, y: p.y, z: 0.0 });
      tops.push(p);
    }
  }

  for (let i = 0; i + 1 < positions.length; i++) {
    const b0 = bottoms[i];
    const b1 = bottoms[i + 1];
    const t0 = tops[i];
    const t1 = tops[i + 1];
    pushTrianglePrimitive(
      out,
      b0.x,
      b0.y,
      b0.z,
      b1.x,
      b1.y,
      b1.z,
      t1.x,
      t1.y,
      t1.z,
      tag,
      OCCLUDED_KIND.ENTITY,
    );
    pushTrianglePrimitive(
      out,
      b0.x,
      b0.y,
      b0.z,
      t1.x,
      t1.y,
      t1.z,
      t0.x,
      t0.y,
      t0.z,
      tag,
      OCCLUDED_KIND.ENTITY,
    );
  }
}

function polygonSignedArea2D(pts) {
  let area = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    area += pts[j].x * pts[i].y - pts[i].x * pts[j].y;
  }
  return area * 0.5;
}

function pointInTriangle2D(p, a, b, c) {
  const c1 = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
  const c2 = (c.x - b.x) * (p.y - b.y) - (c.y - b.y) * (p.x - b.x);
  const c3 = (a.x - c.x) * (p.y - c.y) - (a.y - c.y) * (p.x - c.x);
  return c1 >= -1e-9 && c2 >= -1e-9 && c3 >= -1e-9;
}

function earClip2D(pts2d) {
  const n = pts2d.length;
  if (n < 3) {
    return [];
  }
  const indices = [];
  if (polygonSignedArea2D(pts2d) >= 0) {
    for (let i = 0; i < n; i++) indices.push(i);
  } else {
    for (let i = n - 1; i >= 0; i--) indices.push(i);
  }

  const triangles = [];
  let guard = indices.length * indices.length + 16;
  let i = 0;
  while (indices.length > 2 && guard-- > 0) {
    const m = indices.length;
    const prevIdx = indices[(i + m - 1) % m];
    const currIdx = indices[i % m];
    const nextIdx = indices[(i + 1) % m];
    const a = pts2d[prevIdx];
    const b = pts2d[currIdx];
    const c = pts2d[nextIdx];
    const cross = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);

    if (cross > 1e-9) {
      let hasInside = false;
      for (let k = 0; k < m; k++) {
        const testIdx = indices[k];
        if (testIdx === prevIdx || testIdx === currIdx || testIdx === nextIdx) {
          continue;
        }
        const pt = pts2d[testIdx];
        if (
          (Math.abs(pt.x - a.x) < 1e-9 && Math.abs(pt.y - a.y) < 1e-9) ||
          (Math.abs(pt.x - b.x) < 1e-9 && Math.abs(pt.y - b.y) < 1e-9) ||
          (Math.abs(pt.x - c.x) < 1e-9 && Math.abs(pt.y - c.y) < 1e-9)
        ) {
          continue;
        }
        if (pointInTriangle2D(pt, a, b, c)) {
          hasInside = true;
          break;
        }
      }
      if (!hasInside) {
        triangles.push(prevIdx, currIdx, nextIdx);
        indices.splice(i % m, 1);
        i = 0;
        continue;
      }
    }
    i = (i + 1) % m;
  }
  return triangles;
}

function bridgePolygonHoles(outer2d, holes2d, outer3d, holes3d) {
  // Concatenate outer + holes into a single bridged ring if holes exist;
  // bridge each hole's rightmost vertex to a mutually visible outer vertex.
  let ring2d = outer2d.slice();
  let ring3d = outer3d.slice();
  if (polygonSignedArea2D(ring2d) < 0) {
    ring2d.reverse();
    ring3d.reverse();
  }

  const sortedHoles = holes2d
    .map((h2, idx) => {
      const h3 = holes3d[idx].slice();
      const copy2 = h2.slice();
      if (polygonSignedArea2D(copy2) > 0) {
        copy2.reverse();
        h3.reverse();
      }
      let maxX = -Infinity;
      let maxIdx = 0;
      for (let k = 0; k < copy2.length; k++) {
        if (copy2[k].x > maxX) {
          maxX = copy2[k].x;
          maxIdx = k;
        }
      }
      return { copy2, h3, maxX, maxIdx };
    })
    .sort((a, b) => b.maxX - a.maxX);

  for (const hole of sortedHoles) {
    const mIdx = hole.maxIdx;
    const hx = hole.copy2[mIdx].x;
    const hy = hole.copy2[mIdx].y;
    let bestOuterIdx = 0;
    let bestDist = Infinity;
    for (let j = 0; j < ring2d.length; j++) {
      const ox = ring2d[j].x;
      const oy = ring2d[j].y;
      if (ox >= hx - 1e-6) {
        const d = Math.hypot(ox - hx, oy - hy);
        if (d < bestDist) {
          bestDist = d;
          bestOuterIdx = j;
        }
      }
    }
    const holeLen = hole.copy2.length;
    const rotated2 = [];
    const rotated3 = [];
    for (let k = 0; k <= holeLen; k++) {
      const idx = (mIdx + k) % holeLen;
      rotated2.push(hole.copy2[idx]);
      rotated3.push(hole.h3[idx]);
    }
    rotated2.push(ring2d[bestOuterIdx]);
    rotated3.push(ring3d[bestOuterIdx]);
    ring2d.splice(bestOuterIdx + 1, 0, ...rotated2);
    ring3d.splice(bestOuterIdx + 1, 0, ...rotated3);
  }
  return { ring2d, ring3d };
}

function projectRingToLocal2d(ring3d, origin, east, north) {
  return ring3d.map((p) => {
    const dx = p.x - origin.x;
    const dy = p.y - origin.y;
    const dz = p.z - origin.z;
    return {
      x: dx * east.x + dy * east.y + dz * east.z,
      y: dx * north.x + dy * north.y + dz * north.z,
    };
  });
}

function pushCapTriangles(ring3d, triIndices, tag, out) {
  for (let i = 0; i + 2 < triIndices.length; i += 3) {
    const p0 = ring3d[triIndices[i]];
    const p1 = ring3d[triIndices[i + 1]];
    const p2 = ring3d[triIndices[i + 2]];
    pushTrianglePrimitive(
      out,
      p0.x,
      p0.y,
      p0.z,
      p1.x,
      p1.y,
      p1.z,
      p2.x,
      p2.y,
      p2.z,
      tag,
      OCCLUDED_KIND.ENTITY,
    );
  }
}

function pushWallQuads(ringBase, ringTop, tag, out) {
  for (let i = 0; i < ringBase.length; i++) {
    const next = (i + 1) % ringBase.length;
    const b0 = ringBase[i];
    const b1 = ringBase[next];
    const u0 = ringTop[i];
    const u1 = ringTop[next];
    pushTrianglePrimitive(
      out,
      b0.x,
      b0.y,
      b0.z,
      b1.x,
      b1.y,
      b1.z,
      u1.x,
      u1.y,
      u1.z,
      tag,
      OCCLUDED_KIND.ENTITY,
    );
    pushTrianglePrimitive(
      out,
      b0.x,
      b0.y,
      b0.z,
      u1.x,
      u1.y,
      u1.z,
      u0.x,
      u0.y,
      u0.z,
      tag,
      OCCLUDED_KIND.ENTITY,
    );
  }
}

function liftRing(positions, targetHeight, perPositionHeight) {
  const { Cartesian3, Cartographic, Ellipsoid } = getCesium();
  return positions.map((p) => {
    if (
      !perPositionHeight &&
      typeof targetHeight === "number" &&
      Cartographic &&
      Ellipsoid
    ) {
      const c = Cartographic.fromCartesian(p);
      if (c) {
        return Cartesian3.fromRadians(c.longitude, c.latitude, targetHeight);
      }
    }
    return { x: p.x, y: p.y, z: p.z };
  });
}

function extractPolygonTriangles(polygon, time, tag, out) {
  const hierarchy = readProp(polygon.hierarchy, time);
  const positions = Array.isArray(hierarchy)
    ? hierarchy
    : hierarchy && Array.isArray(hierarchy.positions)
      ? hierarchy.positions
      : null;
  if (!positions || positions.length < 3) {
    return;
  }

  const height = readProp(polygon.height, time);
  const extruded = readProp(polygon.extrudedHeight, time);
  const perPos = Boolean(readProp(polygon.perPositionHeight, time));
  const baseH = typeof height === "number" ? height : 0;

  const outerBase = liftRing(positions, baseH, perPos && height === undefined);
  const holesRaw = Array.isArray(hierarchy?.holes) ? hierarchy.holes : [];
  const holesBase = holesRaw
    .map((h) => (Array.isArray(h) ? h : h?.positions))
    .filter((arr) => Array.isArray(arr) && arr.length >= 3)
    .map((arr) => liftRing(arr, baseH, perPos && height === undefined));

  // Build a local ENU tangent basis around outerBase[0] for ear-clipping.
  const origin = outerBase[0];
  const lenO = Math.hypot(origin.x, origin.y, origin.z) || 1;
  const up = { x: origin.x / lenO, y: origin.y / lenO, z: origin.z / lenO };
  const ref =
    Math.abs(up.z) < 0.9 ? { x: 0, y: 0, z: 1 } : { x: 1, y: 0, z: 0 };
  const ex = ref.y * up.z - ref.z * up.y;
  const ey = ref.z * up.x - ref.x * up.z;
  const ez = ref.x * up.y - ref.y * up.x;
  const eLen = Math.hypot(ex, ey, ez) || 1;
  const east = { x: ex / eLen, y: ey / eLen, z: ez / eLen };
  const north = {
    x: up.y * east.z - up.z * east.y,
    y: up.z * east.x - up.x * east.z,
    z: up.x * east.y - up.y * east.x,
  };

  const outer2d = projectRingToLocal2d(outerBase, origin, east, north);
  const holes2d = holesBase.map((hb) =>
    projectRingToLocal2d(hb, origin, east, north),
  );
  const bridgedBase = bridgePolygonHoles(
    outer2d,
    holes2d,
    outerBase,
    holesBase,
  );
  const capTris = earClip2D(bridgedBase.ring2d);
  pushCapTriangles(bridgedBase.ring3d, capTris, tag, out);

  if (typeof extruded === "number" && extruded !== baseH) {
    const outerTop = liftRing(positions, extruded, false);
    const holesTop = holesRaw
      .map((h) => (Array.isArray(h) ? h : h?.positions))
      .filter((arr) => Array.isArray(arr) && arr.length >= 3)
      .map((arr) => liftRing(arr, extruded, false));

    const bridgedTop = bridgePolygonHoles(outer2d, holes2d, outerTop, holesTop);
    pushCapTriangles(bridgedTop.ring3d, capTris, tag, out);
    pushWallQuads(outerBase, outerTop, tag, out);
    for (let hIdx = 0; hIdx < holesBase.length; hIdx++) {
      pushWallQuads(holesBase[hIdx], holesTop[hIdx], tag, out);
    }
  }
}

/**
 * Registre central des occulteurs (entités + modèles glTF + triangles externes).
 */
export class OccluderRegistry {
  /**
   * @param {object} [options]
   * @param {Function} [options.filter] Filtre `(entity) => boolean` pour collections.
   * @param {GltfMeshCache} [options.gltfCache] Cache partagé de triangles glTF.
   */
  constructor(options = {}) {
    const { Event } = getCesium();
    this._filter =
      typeof options.filter === "function" ? options.filter : isOccluderEntity;
    this._ownsGltfCache = !options.gltfCache;
    this._gltfCache = options.gltfCache || new GltfMeshCache();

    // entity -> { explicit: boolean, collections: Set, tag: number, removeDefChanged }
    this._entries = new Map();
    this._idToEntity = new Map();
    this._collections = new Map();
    this._externalMeshes = new Map(); // id -> { triangles, kind, tag }
    this._externalAliases = new Map(); // id -> tag (ex. tilesetId partagé)

    this._nextTag = 1;
    this._version = 0;
    this._changed = new Event();
    this._destroyed = false;

    this._removeGltfListener = this._gltfCache.onLoaded(() => {
      if (!this._destroyed) {
        this._version++;
        this._changed.raiseEvent(this);
      }
    });
  }

  get version() {
    return this._version;
  }

  get changed() {
    return this._changed;
  }

  get gltfCache() {
    return this._gltfCache;
  }

  get count() {
    return this._entries.size;
  }

  isDestroyed() {
    return this._destroyed;
  }

  allocateTag() {
    return this._nextTag++;
  }

  registerExternalAlias(id, tag) {
    if (
      this._destroyed ||
      (typeof id !== "string" && typeof id !== "number") ||
      !(tag > 0)
    ) {
      return;
    }
    this._externalAliases.set(id, tag);
  }

  unregisterExternalAlias(id) {
    return this._externalAliases.delete(id);
  }

  getEntityTag(entityOrId) {
    if (typeof entityOrId === "string" || typeof entityOrId === "number") {
      const ent = this._idToEntity.get(entityOrId);
      if (ent) {
        return this._entries.get(ent)?.tag ?? 0;
      }
      const meshTag = this._externalMeshes.get(entityOrId)?.tag;
      if (meshTag !== undefined) {
        return meshTag;
      }
      return this._externalAliases.get(entityOrId) ?? 0;
    }
    return this._entries.get(entityOrId)?.tag ?? 0;
  }

  _checkCollision(entity) {
    if (entity.id === undefined || entity.id === null) {
      return;
    }
    const existing = this._idToEntity.get(entity.id);
    if (existing && existing !== entity) {
      throw new Error(
        `OccluderRegistry ID collision: another entity already owns id "${entity.id}".`,
      );
    }
  }

  _registerInternal(entity, { explicit = false, collection = null }) {
    this._checkCollision(entity);
    let entry = this._entries.get(entity);
    let added = false;

    if (!entry) {
      const tag = this._nextTag++;
      const removeDefChanged =
        entity.definitionChanged &&
        typeof entity.definitionChanged.addEventListener === "function"
          ? entity.definitionChanged.addEventListener(() => {
              if (!this._destroyed) {
                this._version++;
                this._changed.raiseEvent(this);
              }
            })
          : null;
      entry = {
        explicit: false,
        collections: new Set(),
        tag,
        removeDefChanged,
      };
      this._entries.set(entity, entry);
      if (entity.id !== undefined && entity.id !== null) {
        this._idToEntity.set(entity.id, entity);
      }
      added = true;
    }

    if (explicit) {
      entry.explicit = true;
    }
    if (collection) {
      entry.collections.add(collection);
    }
    return added;
  }

  _unregisterInternal(entity, { explicit = false, collection = null }) {
    const entry = this._entries.get(entity);
    if (!entry) {
      return false;
    }
    if (explicit) {
      entry.explicit = false;
    }
    if (collection) {
      entry.collections.delete(collection);
    }
    if (!entry.explicit && entry.collections.size === 0) {
      entry.removeDefChanged?.();
      this._entries.delete(entity);
      if (entity.id !== undefined && entity.id !== null) {
        if (this._idToEntity.get(entity.id) === entity) {
          this._idToEntity.delete(entity.id);
        }
      }
      return true;
    }
    return false;
  }

  add(entity) {
    if (this._destroyed || !entity) {
      return false;
    }
    const changed = this._registerInternal(entity, { explicit: true });
    if (changed) {
      this._version++;
      this._changed.raiseEvent(this);
    }
    return changed;
  }

  remove(entity) {
    if (this._destroyed || !entity) {
      return false;
    }
    const removed = this._unregisterInternal(entity, { explicit: true });
    if (removed) {
      this._version++;
      this._changed.raiseEvent(this);
    }
    return removed;
  }

  has(entity) {
    return this._entries.has(entity);
  }

  addCollection(collection) {
    if (this._destroyed || !collection || this._collections.has(collection)) {
      return false;
    }
    const values = Array.isArray(collection.values) ? collection.values : [];
    const candidates = values.filter((e) => this._filter(e));

    // Validation atomique des collisions avant toute mutation
    const seenIds = new Map();
    for (let i = 0; i < candidates.length; i++) {
      const e = candidates[i];
      this._checkCollision(e);
      if (e.id !== undefined && e.id !== null) {
        if (seenIds.has(e.id) && seenIds.get(e.id) !== e) {
          throw new Error(
            `OccluderRegistry ID collision inside collection for id "${e.id}".`,
          );
        }
        seenIds.set(e.id, e);
      }
    }

    let anyChanged = false;
    for (let i = 0; i < candidates.length; i++) {
      if (this._registerInternal(candidates[i], { collection })) {
        anyChanged = true;
      }
    }

    const removeListener =
      collection.collectionChanged &&
      typeof collection.collectionChanged.addEventListener === "function"
        ? collection.collectionChanged.addEventListener(
            (_col, added, removed) => {
              if (this._destroyed) {
                return;
              }
              let mutated = false;
              (removed || []).forEach((e) => {
                if (this._unregisterInternal(e, { collection })) {
                  mutated = true;
                }
              });
              (added || []).forEach((e) => {
                if (this._filter(e)) {
                  if (this._registerInternal(e, { collection })) {
                    mutated = true;
                  }
                }
              });
              if (mutated) {
                this._version++;
                this._changed.raiseEvent(this);
              }
            },
          )
        : null;

    this._collections.set(collection, removeListener);
    if (anyChanged) {
      this._version++;
      this._changed.raiseEvent(this);
    }
    return true;
  }

  removeCollection(collection) {
    if (!this._collections.has(collection)) {
      return false;
    }
    const removeListener = this._collections.get(collection);
    removeListener?.();
    this._collections.delete(collection);

    let anyRemoved = false;
    const entities = Array.from(this._entries.keys());
    for (let i = 0; i < entities.length; i++) {
      if (this._unregisterInternal(entities[i], { collection })) {
        anyRemoved = true;
      }
    }
    if (anyRemoved) {
      this._version++;
      this._changed.raiseEvent(this);
    }
    return true;
  }

  /**
   * Ajoute ou remplace un maillage de triangles externes (ex. tuile 3D Tiles).
   *
   * @param {string} id Identifiant unique du lot.
   * @param {Float64Array} trianglesWorld 9 doubles par triangle.
   * @param {number} [kind=OCCLUDED_KIND.TILES3D]
   * @param {number|null} [tagOverride=null] Tag partagé optionnel (ex. tag du tileset parent).
   */
  setExternalTriangles(
    id,
    trianglesWorld,
    kind = OCCLUDED_KIND.TILES3D,
    tagOverride = null,
  ) {
    if (this._destroyed) {
      return;
    }
    const existing = this._externalMeshes.get(id);
    const tag =
      typeof tagOverride === "number" && tagOverride > 0
        ? tagOverride
        : existing
          ? existing.tag
          : this._nextTag++;
    this._externalMeshes.set(id, { triangles: trianglesWorld, kind, tag });
    this._version++;
    this._changed.raiseEvent(this);
  }

  removeExternalTriangles(id) {
    if (!this._externalMeshes.delete(id)) {
      return false;
    }
    this._version++;
    this._changed.raiseEvent(this);
    return true;
  }

  /**
   * Convertit toutes les entités et maillages externes actifs en primitives
   * monde prêtes pour `buildLbvh()`.
   *
   * @param {object} [time] Instant Cesium `JulianDate`.
   * @returns {object[]}
   */
  extractPrimitives(time) {
    const primitives = [];

    this._entries.forEach((entry, entity) => {
      if (entity.show === false) {
        return;
      }
      const tag = entry.tag;

      if (entity.box && readProp(entity.box.show, time) !== false) {
        const xform = entityWorldTransform(entity, time);
        const dims = readProp(entity.box.dimensions, time);
        if (xform && dims) {
          const hx = 0.5 * dims.x;
          const hy = 0.5 * dims.y;
          const hz = 0.5 * dims.z;
          const aabb = worldAabbFromObb(xform.center, xform.rot, hx, hy, hz);
          primitives.push({
            type: OCCLUDER_PRIM_TYPE.OBB,
            center: [xform.center.x, xform.center.y, xform.center.z],
            invRot: xform.invRot,
            dims: [hx, hy, hz],
            boundingRadius: Math.hypot(hx, hy, hz),
            entityTag: tag,
            kind: OCCLUDED_KIND.ENTITY,
            min: aabb.min,
            max: aabb.max,
          });
        }
      }

      if (entity.ellipsoid && readProp(entity.ellipsoid.show, time) !== false) {
        const xform = entityWorldTransform(entity, time);
        const radii = readProp(entity.ellipsoid.radii, time);
        if (xform && radii) {
          const aabb = worldAabbFromObb(
            xform.center,
            xform.rot,
            radii.x,
            radii.y,
            radii.z,
          );
          primitives.push({
            type: OCCLUDER_PRIM_TYPE.ELLIPSOID,
            center: [xform.center.x, xform.center.y, xform.center.z],
            invRot: xform.invRot,
            dims: [radii.x, radii.y, radii.z],
            boundingRadius: Math.max(radii.x, radii.y, radii.z),
            entityTag: tag,
            kind: OCCLUDED_KIND.ENTITY,
            min: aabb.min,
            max: aabb.max,
          });
        }
      }

      if (entity.cylinder && readProp(entity.cylinder.show, time) !== false) {
        const xform = entityWorldTransform(entity, time);
        const length = readProp(entity.cylinder.length, time);
        const topRadius = readProp(entity.cylinder.topRadius, time);
        const bottomRadius = readProp(entity.cylinder.bottomRadius, time);
        if (
          xform &&
          Number.isFinite(length) &&
          Number.isFinite(topRadius) &&
          Number.isFinite(bottomRadius)
        ) {
          const maxR = Math.max(topRadius, bottomRadius);
          const halfLen = 0.5 * length;
          const aabb = worldAabbFromObb(
            xform.center,
            xform.rot,
            maxR,
            maxR,
            halfLen,
          );
          primitives.push({
            type: OCCLUDER_PRIM_TYPE.CYLINDER,
            center: [xform.center.x, xform.center.y, xform.center.z],
            invRot: xform.invRot,
            dims: [topRadius, bottomRadius, halfLen],
            boundingRadius: Math.hypot(maxR, halfLen),
            entityTag: tag,
            kind: OCCLUDED_KIND.ENTITY,
            min: aabb.min,
            max: aabb.max,
          });
        }
      }

      if (entity.wall && readProp(entity.wall.show, time) !== false) {
        extractWallTriangles(entity.wall, time, tag, primitives);
      }

      if (entity.polygon && readProp(entity.polygon.show, time) !== false) {
        extractPolygonTriangles(entity.polygon, time, tag, primitives);
      }

      if (entity.model && readProp(entity.model.show, time) !== false) {
        const xform = entityWorldTransform(entity, time);
        if (xform) {
          const uri = readProp(entity.model.uri, time);
          const scale = readProp(entity.model.scale, time) ?? 1.0;
          const inlineMesh = entity.model._trianglesMesh;
          const cachedMesh =
            inlineMesh ||
            (typeof uri === "string" ? this._gltfCache.get(uri) : null);

          if (cachedMesh && cachedMesh.triangleCount > 0) {
            const m = Float64Array.from(xform.modelMatrix);
            if (scale !== 1.0) {
              for (let c = 0; c < 3; c++) {
                m[c * 4] *= scale;
                m[c * 4 + 1] *= scale;
                m[c * 4 + 2] *= scale;
              }
            }
            const worldMesh = transformTrianglesToWorld(cachedMesh, m);
            const tris = worldMesh.triangles;
            for (let i = 0; i < tris.length; i += 9) {
              pushTrianglePrimitive(
                primitives,
                tris[i],
                tris[i + 1],
                tris[i + 2],
                tris[i + 3],
                tris[i + 4],
                tris[i + 5],
                tris[i + 6],
                tris[i + 7],
                tris[i + 8],
                tag,
                OCCLUDED_KIND.ENTITY,
              );
            }
          } else {
            if (typeof uri === "string") {
              this._gltfCache.request(uri);
            }
            // Repli boîte englobante conservatrice pendant le chargement glTF
            const fallbackHalf =
              (readProp(entity.model.fallbackRadius, time) ?? 10.0) * scale;
            const aabb = worldAabbFromObb(
              xform.center,
              xform.rot,
              fallbackHalf,
              fallbackHalf,
              fallbackHalf,
            );
            primitives.push({
              type: OCCLUDER_PRIM_TYPE.OBB,
              center: [xform.center.x, xform.center.y, xform.center.z],
              invRot: xform.invRot,
              dims: [fallbackHalf, fallbackHalf, fallbackHalf],
              boundingRadius: Math.hypot(
                fallbackHalf,
                fallbackHalf,
                fallbackHalf,
              ),
              entityTag: tag,
              kind: OCCLUDED_KIND.ENTITY,
              min: aabb.min,
              max: aabb.max,
            });
          }
        }
      }
    });

    this._externalMeshes.forEach((ext) => {
      const tris = ext.triangles;
      for (let i = 0; i < tris.length; i += 9) {
        pushTrianglePrimitive(
          primitives,
          tris[i],
          tris[i + 1],
          tris[i + 2],
          tris[i + 3],
          tris[i + 4],
          tris[i + 5],
          tris[i + 6],
          tris[i + 7],
          tris[i + 8],
          ext.tag,
          ext.kind,
        );
      }
    });

    return primitives;
  }

  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._removeGltfListener?.();
    this._collections.forEach((removeListener) => removeListener?.());
    this._collections.clear();
    this._entries.forEach((entry) => entry.removeDefChanged?.());
    this._entries.clear();
    this._idToEntity.clear();
    this._externalMeshes.clear();
    this._externalAliases.clear();
    if (this._ownsGltfCache) {
      this._gltfCache.clear();
    }
  }
}
