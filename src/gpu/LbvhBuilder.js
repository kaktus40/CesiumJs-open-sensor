/**
 * Constructeur de LBVH plat (codes de Morton 30 bits) en repère RTC pour
 * l'exécution parallèle sur WebGPU (`storage buffer`) et WebGL2 (`DataTexture`
 * `RGBA32F`), accompagné d'un oracle CPU `Float64` partageant les mêmes
 * formules géométriques.
 *
 * Disposition mémoire GPU (identique WGSL et GLSL ES 300) :
 * - **Nœuds** (`2 × vec4<f32>` = 8 floats / nœud) :
 *   - `2*i + 0` : `(minX, minY, minZ, leftOrPrimStart)`
 *   - `2*i + 1` : `(maxX, maxY, maxZ, rightOrNegCount)` (`< 0` => feuille de `-w` primitives)
 * - **Primitives** (`5 × vec4<f32>` = 20 floats / primitive en repère RTC) :
 *   - `5*p + 0` : `(a.x, a.y, a.z, type)` (`centerRtc` ou `v0`)
 *   - `5*p + 1` : `(b.x, b.y, b.z, entityTag)` (`invRotRow0` ou `e1 = v1 - v0`)
 *   - `5*p + 2` : `(c.x, c.y, c.z, kind)` (`invRotRow1` ou `e2 = v2 - v0`)
 *   - `5*p + 3` : `(d.x, d.y, d.z, 0)` (`invRotRow2` ou `0`)
 *   - `5*p + 4` : `(dim.x, dim.y, dim.z, boundingRadius)`
 *
 * @module gpu/LbvhBuilder
 */

import { OCCLUDER_PRIM_TYPE } from "../core/OccluderRegistry.js";
import { OCCLUDED_KIND } from "./AtlasEncoding.js";

export const LBVH_NODE_FLOATS = 8; // 2 vec4
export const LBVH_PRIM_FLOATS = 20; // 5 vec4

const WGS84_INV_A = 1.0 / 6378137.0;
const WGS84_INV_B = 1.0 / 6356752.314245179;

function expandBits10(v) {
  let x = v & 0x3ff;
  x = (x | (x << 16)) & 0x030000ff;
  x = (x | (x << 8)) & 0x0300f00f;
  x = (x | (x << 4)) & 0x030c30c3;
  x = (x | (x << 2)) & 0x09249249;
  return x >>> 0;
}

function morton3D(nx, ny, nz) {
  const ix = Math.min(1023, Math.max(0, Math.floor(nx * 1023.0)));
  const iy = Math.min(1023, Math.max(0, Math.floor(ny * 1023.0)));
  const iz = Math.min(1023, Math.max(0, Math.floor(nz * 1023.0)));
  return (
    (expandBits10(ix) | (expandBits10(iy) << 1) | (expandBits10(iz) << 2)) >>> 0
  );
}

/**
 * Construit un LBVH plat en coordonnées RTC centrées sur `rtcOrigin`.
 *
 * @param {object[]} worldPrimitives Primitives issues de `OccluderRegistry.extractPrimitives`.
 * @param {{x: number, y: number, z: number}} rtcOrigin Origine RTC `Float64`.
 * @param {object} [options]
 * @param {number} [options.leafSize=4] Nombre maximal de primitives par feuille.
 * @returns {object} LBVH `{ rtcOrigin, nodeCount, primitiveCount, nodes, primitives }`.
 */
export function buildLbvh(worldPrimitives, rtcOrigin, options = {}) {
  const leafSize = Math.max(1, Math.floor(options.leafSize || 4));
  const ox = rtcOrigin.x;
  const oy = rtcOrigin.y;
  const oz = rtcOrigin.z;

  const count = worldPrimitives ? worldPrimitives.length : 0;
  if (count === 0) {
    return {
      rtcOrigin: { x: ox, y: oy, z: oz },
      nodeCount: 0,
      primitiveCount: 0,
      nodes: new Float32Array(0),
      primitives: new Float32Array(0),
    };
  }

  // 1. Conversion en boîtes locales RTC + calcul de la boîte englobante des centroïdes
  const items = new Array(count);
  let cMinX = Infinity;
  let cMinY = Infinity;
  let cMinZ = Infinity;
  let cMaxX = -Infinity;
  let cMaxY = -Infinity;
  let cMaxZ = -Infinity;

  for (let i = 0; i < count; i++) {
    const p = worldPrimitives[i];
    const minX = p.min[0] - ox;
    const minY = p.min[1] - oy;
    const minZ = p.min[2] - oz;
    const maxX = p.max[0] - ox;
    const maxY = p.max[1] - oy;
    const maxZ = p.max[2] - oz;
    const cx = 0.5 * (minX + maxX);
    const cy = 0.5 * (minY + maxY);
    const cz = 0.5 * (minZ + maxZ);
    if (cx < cMinX) cMinX = cx;
    if (cy < cMinY) cMinY = cy;
    if (cz < cMinZ) cMinZ = cz;
    if (cx > cMaxX) cMaxX = cx;
    if (cy > cMaxY) cMaxY = cy;
    if (cz > cMaxZ) cMaxZ = cz;
    items[i] = {
      prim: p,
      minX,
      minY,
      minZ,
      maxX,
      maxY,
      maxZ,
      cx,
      cy,
      cz,
      morton: 0,
    };
  }

  const spanX = Math.max(cMaxX - cMinX, 1e-6);
  const spanY = Math.max(cMaxY - cMinY, 1e-6);
  const spanZ = Math.max(cMaxZ - cMinZ, 1e-6);

  for (let i = 0; i < count; i++) {
    const it = items[i];
    it.morton = morton3D(
      (it.cx - cMinX) / spanX,
      (it.cy - cMinY) / spanY,
      (it.cz - cMinZ) / spanZ,
    );
  }

  // Tri spatial par code de Morton
  items.sort((a, b) => a.morton - b.morton);

  // 2. Empaquetage des primitives triées dans le buffer plat `Float32Array`
  const primitives = new Float32Array(count * LBVH_PRIM_FLOATS);
  for (let i = 0; i < count; i++) {
    const p = items[i].prim;
    const base = i * LBVH_PRIM_FLOATS;
    if (p.type === OCCLUDER_PRIM_TYPE.TRIANGLE) {
      const v0x = p.v0[0] - ox;
      const v0y = p.v0[1] - oy;
      const v0z = p.v0[2] - oz;
      primitives[base + 0] = v0x;
      primitives[base + 1] = v0y;
      primitives[base + 2] = v0z;
      primitives[base + 3] = OCCLUDER_PRIM_TYPE.TRIANGLE;

      primitives[base + 4] = p.v1[0] - p.v0[0];
      primitives[base + 5] = p.v1[1] - p.v0[1];
      primitives[base + 6] = p.v1[2] - p.v0[2];
      primitives[base + 7] = p.entityTag;

      primitives[base + 8] = p.v2[0] - p.v0[0];
      primitives[base + 9] = p.v2[1] - p.v0[1];
      primitives[base + 10] = p.v2[2] - p.v0[2];
      primitives[base + 11] = p.kind;

      primitives[base + 19] = p.boundingRadius;
    } else {
      const r = p.invRot;
      primitives[base + 0] = p.center[0] - ox;
      primitives[base + 1] = p.center[1] - oy;
      primitives[base + 2] = p.center[2] - oz;
      primitives[base + 3] = p.type;

      // Lignes de `invRot` (Matrix3 column-major : ligne 0 = [0, 3, 6], etc.)
      primitives[base + 4] = r[0];
      primitives[base + 5] = r[3];
      primitives[base + 6] = r[6];
      primitives[base + 7] = p.entityTag;

      primitives[base + 8] = r[1];
      primitives[base + 9] = r[4];
      primitives[base + 10] = r[7];
      primitives[base + 11] = p.kind;

      primitives[base + 12] = r[2];
      primitives[base + 13] = r[5];
      primitives[base + 14] = r[8];
      primitives[base + 15] = 0.0;

      primitives[base + 16] = p.dims[0];
      primitives[base + 17] = p.dims[1];
      primitives[base + 18] = p.dims[2];
      primitives[base + 19] = p.boundingRadius;
    }
  }

  // 3. Construction de l'arbre binaire plat (pré-ordre, racine = index 0)
  const rawNodes = [];

  function buildNode(start, end) {
    const nodeIdx = rawNodes.length;
    rawNodes.push({
      minX: Infinity,
      minY: Infinity,
      minZ: Infinity,
      maxX: -Infinity,
      maxY: -Infinity,
      maxZ: -Infinity,
      leftOrStart: 0,
      rightOrNegCount: 0,
    });

    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (let i = start; i < end; i++) {
      const it = items[i];
      if (it.minX < minX) minX = it.minX;
      if (it.minY < minY) minY = it.minY;
      if (it.minZ < minZ) minZ = it.minZ;
      if (it.maxX > maxX) maxX = it.maxX;
      if (it.maxY > maxY) maxY = it.maxY;
      if (it.maxZ > maxZ) maxZ = it.maxZ;
    }

    const node = rawNodes[nodeIdx];
    node.minX = minX;
    node.minY = minY;
    node.minZ = minZ;
    node.maxX = maxX;
    node.maxY = maxY;
    node.maxZ = maxZ;

    const len = end - start;
    if (len <= leafSize) {
      node.leftOrStart = start;
      node.rightOrNegCount = -len;
      return nodeIdx;
    }

    const mid = start + (len >>> 1);
    const leftIdx = buildNode(start, mid);
    const rightIdx = buildNode(mid, end);
    node.leftOrStart = leftIdx;
    node.rightOrNegCount = rightIdx;
    return nodeIdx;
  }

  buildNode(0, count);

  const nodes = new Float32Array(rawNodes.length * LBVH_NODE_FLOATS);
  for (let i = 0; i < rawNodes.length; i++) {
    const n = rawNodes[i];
    const base = i * LBVH_NODE_FLOATS;
    nodes[base + 0] = n.minX;
    nodes[base + 1] = n.minY;
    nodes[base + 2] = n.minZ;
    nodes[base + 3] = n.leftOrStart;
    nodes[base + 4] = n.maxX;
    nodes[base + 5] = n.maxY;
    nodes[base + 6] = n.maxZ;
    nodes[base + 7] = n.rightOrNegCount;
  }

  return {
    rtcOrigin: { x: ox, y: oy, z: oz },
    nodeCount: rawNodes.length,
    primitiveCount: count,
    nodes,
    primitives,
  };
}

/**
 * Intersection analytique `Float64` rayon → ellipsoïde WGS84 (oracle CPU).
 *
 * @param {{x: number, y: number, z: number}} originWorld Origine ECEF (m).
 * @param {{x: number, y: number, z: number}} dirWorld Direction unitaire monde.
 * @param {number} maxT Distance maximale (m).
 * @returns {number} Distance au premier hit, ou `Infinity` si aucun.
 */
export function intersectEllipsoidWgs84Cpu(originWorld, dirWorld, maxT) {
  const ox = originWorld.x * WGS84_INV_A;
  const oy = originWorld.y * WGS84_INV_A;
  const oz = originWorld.z * WGS84_INV_B;
  const dx = dirWorld.x * WGS84_INV_A;
  const dy = dirWorld.y * WGS84_INV_A;
  const dz = dirWorld.z * WGS84_INV_B;

  const a = dx * dx + dy * dy + dz * dz;
  if (!(a > 0.0)) {
    return Infinity;
  }
  const b = ox * dx + oy * dy + oz * dz;
  const c = ox * ox + oy * oy + oz * oz - 1.0;
  const disc = b * b - a * c;
  if (disc < 0.0) {
    return Infinity;
  }
  const sqrtD = Math.sqrt(disc);
  const t0 = (-b - sqrtD) / a;
  if (t0 > 1e-4 && t0 < maxT) {
    return t0;
  }
  const t1 = (-b + sqrtD) / a;
  if (t1 > 1e-4 && t1 < maxT && c < 0.0) {
    return t1;
  }
  return Infinity;
}

function intersectAabbCpu(
  ox,
  oy,
  oz,
  invDx,
  invDy,
  invDz,
  minX,
  minY,
  minZ,
  maxX,
  maxY,
  maxZ,
  tMax,
) {
  const tx1 = (minX - ox) * invDx;
  const tx2 = (maxX - ox) * invDx;
  let tMin = Math.min(tx1, tx2);
  let tFar = Math.max(tx1, tx2);

  const ty1 = (minY - oy) * invDy;
  const ty2 = (maxY - oy) * invDy;
  tMin = Math.max(tMin, Math.min(ty1, ty2));
  tFar = Math.min(tFar, Math.max(ty1, ty2));

  const tz1 = (minZ - oz) * invDz;
  const tz2 = (maxZ - oz) * invDz;
  tMin = Math.max(tMin, Math.min(tz1, tz2));
  tFar = Math.min(tFar, Math.max(tz1, tz2));

  return tFar >= Math.max(0.0, tMin) && tMin < tMax ? tMin : Infinity;
}

function intersectPrimitiveCpu(
  prims,
  base,
  ox,
  oy,
  oz,
  dx,
  dy,
  dz,
  tMax,
  tangencyEps,
) {
  const type = prims[base + 3];
  const radius = prims[base + 19];
  const minPenetration = tangencyEps > 0 ? tangencyEps * radius : 0.0;

  if (type === OCCLUDER_PRIM_TYPE.TRIANGLE) {
    const v0x = prims[base + 0];
    const v0y = prims[base + 1];
    const v0z = prims[base + 2];
    const e1x = prims[base + 4];
    const e1y = prims[base + 5];
    const e1z = prims[base + 6];
    const e2x = prims[base + 8];
    const e2y = prims[base + 9];
    const e2z = prims[base + 10];

    const px = dy * e2z - dz * e2y;
    const py = dz * e2x - dx * e2z;
    const pz = dx * e2y - dy * e2x;
    const det = e1x * px + e1y * py + e1z * pz;
    if (Math.abs(det) < 1e-8) {
      return Infinity;
    }
    const invDet = 1.0 / det;
    const tx = ox - v0x;
    const ty = oy - v0y;
    const tz = oz - v0z;
    const u = (tx * px + ty * py + tz * pz) * invDet;
    if (u < 0.0 || u > 1.0) {
      return Infinity;
    }
    const qx = ty * e1z - tz * e1y;
    const qy = tz * e1x - tx * e1z;
    const qz = tx * e1y - ty * e1x;
    const v = (dx * qx + dy * qy + dz * qz) * invDet;
    if (v < 0.0 || u + v > 1.0) {
      return Infinity;
    }
    const t = (e2x * qx + e2y * qy + e2z * qz) * invDet;
    return t > 1e-4 && t < tMax ? t : Infinity;
  }

  // Transforme rayon dans le repère local de l'occulteur analytique
  const relX = ox - prims[base + 0];
  const relY = oy - prims[base + 1];
  const relZ = oz - prims[base + 2];

  const r00 = prims[base + 4];
  const r01 = prims[base + 5];
  const r02 = prims[base + 6];
  const r10 = prims[base + 8];
  const r11 = prims[base + 9];
  const r12 = prims[base + 10];
  const r20 = prims[base + 12];
  const r21 = prims[base + 13];
  const r22 = prims[base + 14];

  const lox = r00 * relX + r01 * relY + r02 * relZ;
  const loy = r10 * relX + r11 * relY + r12 * relZ;
  const loz = r20 * relX + r21 * relY + r22 * relZ;

  const ldx = r00 * dx + r01 * dy + r02 * dz;
  const ldy = r10 * dx + r11 * dy + r12 * dz;
  const ldz = r20 * dx + r21 * dy + r22 * dz;

  const dimX = prims[base + 16];
  const dimY = prims[base + 17];
  const dimZ = prims[base + 18];

  if (type === OCCLUDER_PRIM_TYPE.OBB) {
    const idx = Math.abs(ldx) > 1e-12 ? 1.0 / ldx : 1e12;
    const idy = Math.abs(ldy) > 1e-12 ? 1.0 / ldy : 1e12;
    const idz = Math.abs(ldz) > 1e-12 ? 1.0 / ldz : 1e12;
    const tx1 = (-dimX - lox) * idx;
    const tx2 = (dimX - lox) * idx;
    const ty1 = (-dimY - loy) * idy;
    const ty2 = (dimY - loy) * idy;
    const tz1 = (-dimZ - loz) * idz;
    const tz2 = (dimZ - loz) * idz;
    const tNear = Math.max(
      Math.min(tx1, tx2),
      Math.min(ty1, ty2),
      Math.min(tz1, tz2),
    );
    const tFar = Math.min(
      Math.max(tx1, tx2),
      Math.max(ty1, ty2),
      Math.max(tz1, tz2),
    );
    if (tFar < Math.max(0.0, tNear) || tNear >= tMax) {
      return Infinity;
    }
    if (tFar - Math.max(0.0, tNear) < minPenetration) {
      return Infinity;
    }
    const hitT = tNear > 1e-4 ? tNear : tFar > 1e-4 ? tFar : Infinity;
    return hitT < tMax ? hitT : Infinity;
  }

  if (type === OCCLUDER_PRIM_TYPE.ELLIPSOID) {
    const irx = 1.0 / Math.max(dimX, 1e-6);
    const iry = 1.0 / Math.max(dimY, 1e-6);
    const irz = 1.0 / Math.max(dimZ, 1e-6);
    const sox = lox * irx;
    const soy = loy * iry;
    const soz = loz * irz;
    const sdx = ldx * irx;
    const sdy = ldy * iry;
    const sdz = ldz * irz;
    const a = sdx * sdx + sdy * sdy + sdz * sdz;
    const b = sox * sdx + soy * sdy + soz * sdz;
    const c = sox * sox + soy * soy + soz * soz - 1.0;
    const disc = b * b - a * c;
    if (disc < 0.0) {
      return Infinity;
    }
    const sqrtD = Math.sqrt(disc);
    const tNear = (-b - sqrtD) / a;
    const tFar = (-b + sqrtD) / a;
    if (tFar < 1e-4 || tNear >= tMax) {
      return Infinity;
    }
    if (tFar - Math.max(0.0, tNear) < minPenetration) {
      return Infinity;
    }
    const hitT = tNear > 1e-4 ? tNear : tFar;
    return hitT < tMax ? hitT : Infinity;
  }

  if (type === OCCLUDER_PRIM_TYPE.CYLINDER) {
    // Cylindre tronqué (topRadius=dimX à z=+halfLen, bottomRadius=dimY à z=-halfLen)
    const topR = dimX;
    const botR = dimY;
    const halfH = Math.max(dimZ, 1e-6);
    let tBest = Infinity;
    let tEnter = Infinity;
    let tExit = -Infinity;

    // 1. Paroi latérale : r(z) = rMid + slope * z
    const rMid = 0.5 * (topR + botR);
    const slope = (topR - botR) / (2.0 * halfH);
    const r0 = rMid + slope * loz;
    const dr = slope * ldz;
    const a = ldx * ldx + ldy * ldy - dr * dr;
    const b = lox * ldx + loy * ldy - r0 * dr;
    const c = lox * lox + loy * loy - r0 * r0;
    if (Math.abs(a) > 1e-12) {
      const disc = b * b - a * c;
      if (disc >= 0.0) {
        const s = Math.sqrt(disc);
        const roots = [(-b - s) / a, (-b + s) / a];
        for (let k = 0; k < 2; k++) {
          const t = roots[k];
          const z = loz + t * ldz;
          if (z >= -halfH && z <= halfH) {
            if (t < tEnter) tEnter = t;
            if (t > tExit) tExit = t;
            if (t > 1e-4 && t < tBest) tBest = t;
          }
        }
      }
    }

    // 2. Capots supérieur (+halfH) et inférieur (-halfH)
    if (Math.abs(ldz) > 1e-12) {
      const caps = [
        [halfH, topR],
        [-halfH, botR],
      ];
      for (let k = 0; k < 2; k++) {
        const [zc, rc] = caps[k];
        const t = (zc - loz) / ldz;
        const x = lox + t * ldx;
        const y = loy + t * ldy;
        if (x * x + y * y <= rc * rc) {
          if (t < tEnter) tEnter = t;
          if (t > tExit) tExit = t;
          if (t > 1e-4 && t < tBest) tBest = t;
        }
      }
    }

    if (tBest >= tMax || tExit - Math.max(0.0, tEnter) < minPenetration) {
      return Infinity;
    }
    return tBest;
  }

  return Infinity;
}

/**
 * Traversée CPU de référence du LBVH + ellipsoïde WGS84 (oracle mathématique
 * des kernels WGSL et GLSL ES 300).
 *
 * @param {object} lbvh LBVH issu de `buildLbvh`.
 * @param {{x: number, y: number, z: number}} rayOriginWorld Origine monde ECEF.
 * @param {{x: number, y: number, z: number}} rayDirWorld Direction unitaire monde.
 * @param {number} maxT Portée maximale (m).
 * @param {object} [options]
 * @param {boolean} [options.ellipsoid=true] Activer l'occlusion ellipsoïdale WGS84.
 * @param {number} [options.tangencyEpsilon=1e-3]
 * @param {Set<number>} [options.excludedTags] Tags d'entités à ignorer.
 * @returns {{hit: boolean, distance: number, kind: number, entityTag: number}}
 */
export function raycastLbvhCpu(
  lbvh,
  rayOriginWorld,
  rayDirWorld,
  maxT,
  options = {},
) {
  const useEllipsoid = options.ellipsoid !== false;
  const tangencyEps =
    options.tangencyEpsilon !== undefined ? options.tangencyEpsilon : 1e-3;
  const excludedTags = options.excludedTags || null;

  let bestT = maxT;
  let bestKind = OCCLUDED_KIND.NONE;
  let bestTag = 0;

  if (useEllipsoid) {
    const te = intersectEllipsoidWgs84Cpu(rayOriginWorld, rayDirWorld, bestT);
    if (te < bestT) {
      bestT = te;
      bestKind = OCCLUDED_KIND.ELLIPSOID;
      bestTag = 0;
    }
  }

  if (lbvh && lbvh.nodeCount > 0) {
    const ox = rayOriginWorld.x - lbvh.rtcOrigin.x;
    const oy = rayOriginWorld.y - lbvh.rtcOrigin.y;
    const oz = rayOriginWorld.z - lbvh.rtcOrigin.z;
    const dx = rayDirWorld.x;
    const dy = rayDirWorld.y;
    const dz = rayDirWorld.z;
    const invDx = Math.abs(dx) > 1e-12 ? 1.0 / dx : 1e12;
    const invDy = Math.abs(dy) > 1e-12 ? 1.0 / dy : 1e12;
    const invDz = Math.abs(dz) > 1e-12 ? 1.0 / dz : 1e12;

    const stack = new Int32Array(64);
    let sp = 0;
    stack[sp++] = 0;

    const nodes = lbvh.nodes;
    const prims = lbvh.primitives;

    while (sp > 0) {
      const idx = stack[--sp];
      const nb = idx * LBVH_NODE_FLOATS;
      const hitBox = intersectAabbCpu(
        ox,
        oy,
        oz,
        invDx,
        invDy,
        invDz,
        nodes[nb + 0],
        nodes[nb + 1],
        nodes[nb + 2],
        nodes[nb + 4],
        nodes[nb + 5],
        nodes[nb + 6],
        bestT,
      );
      if (hitBox >= bestT) {
        continue;
      }

      const rightOrNegCount = nodes[nb + 7];
      if (rightOrNegCount < 0) {
        const primStart = nodes[nb + 3] | 0;
        const primCount = -rightOrNegCount | 0;
        for (let i = 0; i < primCount; i++) {
          const pb = (primStart + i) * LBVH_PRIM_FLOATS;
          const tag = prims[pb + 7] | 0;
          if (excludedTags && excludedTags.has(tag)) {
            continue;
          }
          const t = intersectPrimitiveCpu(
            prims,
            pb,
            ox,
            oy,
            oz,
            dx,
            dy,
            dz,
            bestT,
            tangencyEps,
          );
          if (t < bestT) {
            bestT = t;
            bestKind = prims[pb + 11] | 0;
            bestTag = tag;
          }
        }
      } else {
        stack[sp++] = rightOrNegCount | 0;
        stack[sp++] = nodes[nb + 3] | 0;
      }
    }
  }

  return {
    hit: bestKind !== OCCLUDED_KIND.NONE,
    distance: bestT,
    kind: bestKind,
    entityTag: bestTag,
  };
}
