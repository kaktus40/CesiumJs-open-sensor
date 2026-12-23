/**
 * Extraction de triangles depuis un maillage ou un fichier GLB (glTF 2.0) pour
 * l'occlusion exacte des modèles concaves dans le LBVH GPU.
 *
 * Prend en charge :
 * - le parsing binaire GLB (chunks JSON + BIN, hiérarchie de nœuds/matrices,
 *   accesseurs `VEC3/FLOAT` et indices `U8/U16/U32`) ;
 * - l'extraction directe depuis des tableaux `(positions, indices, matrix)`
 *   (réutilisable aussi par les contenus `b3dm` du Lot L4) ;
 * - un cache asynchrone `GltfMeshCache` permettant le repli AABB pendant le
 *   chargement puis l'invalidation automatique dès que les triangles arrivent.
 *
 * @module core/GltfTriangles
 */

import { getCesium } from "../cesium.js";
import {
  decodeDracoPrimitiveAsync,
  decodeDracoPrimitiveSync,
} from "./GltfDracoDecoder.js";
import { MeshoptDecoder } from "../vendor/meshopt_decoder.mjs";

void MeshoptDecoder.ready.catch(() => {});

const GLB_MAGIC = 0x46546c67; // "glTF"
const CHUNK_JSON = 0x4e4f534a; // "JSON"
const CHUNK_BIN = 0x004e4942; // "BIN\0"

const COMPONENT_BYTE = 5120;
const COMPONENT_UBYTE = 5121;
const COMPONENT_SHORT = 5122;
const COMPONENT_USHORT = 5123;
const COMPONENT_UINT = 5125;
const COMPONENT_FLOAT = 5126;

const MODE_TRIANGLES = 4;
const MODE_TRIANGLE_STRIP = 5;
const MODE_TRIANGLE_FAN = 6;

function mulMat4(a, b, out) {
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

function identityMat4() {
  const m = new Float64Array(16);
  m[0] = 1;
  m[5] = 1;
  m[10] = 1;
  m[15] = 1;
  return m;
}

function nodeLocalMatrix(node) {
  if (Array.isArray(node.matrix) && node.matrix.length === 16) {
    return Float64Array.from(node.matrix);
  }
  const t = node.translation || [0, 0, 0];
  const r = node.rotation || [0, 0, 0, 1];
  const s = node.scale || [1, 1, 1];
  const [qx, qy, qz, qw] = r;
  const x2 = qx + qx;
  const y2 = qy + qy;
  const z2 = qz + qz;
  const xx = qx * x2;
  const xy = qx * y2;
  const xz = qx * z2;
  const yy = qy * y2;
  const yz = qy * z2;
  const zz = qz * z2;
  const wx = qw * x2;
  const wy = qw * y2;
  const wz = qw * z2;

  const m = new Float64Array(16);
  m[0] = (1 - (yy + zz)) * s[0];
  m[1] = (xy + wz) * s[0];
  m[2] = (xz - wy) * s[0];
  m[3] = 0;
  m[4] = (xy - wz) * s[1];
  m[5] = (1 - (xx + zz)) * s[1];
  m[6] = (yz + wx) * s[1];
  m[7] = 0;
  m[8] = (xz + wy) * s[2];
  m[9] = (yz - wx) * s[2];
  m[10] = (1 - (xx + yy)) * s[2];
  m[11] = 0;
  m[12] = t[0];
  m[13] = t[1];
  m[14] = t[2];
  m[15] = 1;
  return m;
}

function transformPoint(m, x, y, z, out, offset) {
  out[offset] = m[0] * x + m[4] * y + m[8] * z + m[12];
  out[offset + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
  out[offset + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
}

function computeTriangleBounds(triangles) {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < triangles.length; i += 3) {
    const x = triangles[i];
    const y = triangles[i + 1];
    const z = triangles[i + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return {
    minimum: [minX, minY, minZ],
    maximum: [maxX, maxY, maxZ],
  };
}

/**
 * Extrait des triangles en coordonnées monde (`Float64Array` de 9 doubles par
 * triangle) depuis un tableau de sommets et des indices optionnels.
 *
 * @param {ArrayLike<number>} positions Sommets `[x0, y0, z0, ...]`.
 * @param {ArrayLike<number>|null} [indices=null] Indices de triangles (ou null si non indexé).
 * @param {ArrayLike<number>|null} [worldMatrix=null] Matrice 4×4 column-major optionnelle.
 * @returns {{triangles: Float64Array, triangleCount: number, minimum: number[], maximum: number[]}}
 */
export function extractTrianglesFromMeshData(
  positions,
  indices = null,
  worldMatrix = null,
) {
  const mat = worldMatrix ? Float64Array.from(worldMatrix) : identityMat4();
  const triCount = indices
    ? Math.floor(indices.length / 3)
    : Math.floor(positions.length / 9);
  const triangles = new Float64Array(triCount * 9);

  for (let t = 0; t < triCount; t++) {
    const i0 = indices ? indices[t * 3] : t * 3;
    const i1 = indices ? indices[t * 3 + 1] : t * 3 + 1;
    const i2 = indices ? indices[t * 3 + 2] : t * 3 + 2;
    const dst = t * 9;
    transformPoint(
      mat,
      positions[i0 * 3],
      positions[i0 * 3 + 1],
      positions[i0 * 3 + 2],
      triangles,
      dst,
    );
    transformPoint(
      mat,
      positions[i1 * 3],
      positions[i1 * 3 + 1],
      positions[i1 * 3 + 2],
      triangles,
      dst + 3,
    );
    transformPoint(
      mat,
      positions[i2 * 3],
      positions[i2 * 3 + 1],
      positions[i2 * 3 + 2],
      triangles,
      dst + 6,
    );
  }

  const bounds =
    triCount > 0
      ? computeTriangleBounds(triangles)
      : { minimum: [0, 0, 0], maximum: [0, 0, 0] };

  return {
    triangles,
    triangleCount: triCount,
    minimum: bounds.minimum,
    maximum: bounds.maximum,
  };
}

function resolveBufferViewData(gltf, binView, bufferViewIndex, decodedCache) {
  const bv = gltf.bufferViews?.[bufferViewIndex];
  if (!bv) {
    return null;
  }
  const meshopt = bv.extensions?.EXT_meshopt_compression;
  if (meshopt) {
    let cached = decodedCache.get(bufferViewIndex);
    if (!cached) {
      const count = meshopt.count || 0;
      const stride = meshopt.byteStride || bv.byteStride || 0;
      const srcOffset = meshopt.byteOffset || 0;
      const srcLen = meshopt.byteLength || 0;
      if (
        !MeshoptDecoder.supported ||
        count <= 0 ||
        stride <= 0 ||
        srcOffset + srcLen > binView.byteLength
      ) {
        return null;
      }
      const srcBytes = new Uint8Array(
        binView.buffer,
        binView.byteOffset + srcOffset,
        srcLen,
      );
      const target = new Uint8Array(count * stride);
      MeshoptDecoder.decodeGltfBuffer(
        target,
        count,
        stride,
        srcBytes,
        meshopt.mode || "ATTRIBUTES",
        meshopt.filter || "NONE",
      );
      cached = {
        view: new DataView(target.buffer, target.byteOffset, target.byteLength),
        baseOffset: 0,
        byteStride: stride,
      };
      decodedCache.set(bufferViewIndex, cached);
    }
    return cached;
  }
  return {
    view: binView,
    baseOffset: bv.byteOffset || 0,
    byteStride: bv.byteStride || 0,
  };
}

function readNormalizedComponent(view, offset, componentType, normalized) {
  if (componentType === COMPONENT_FLOAT) {
    return view.getFloat32(offset, true);
  }
  if (componentType === COMPONENT_SHORT) {
    const v = view.getInt16(offset, true);
    return normalized ? Math.max(v / 32767.0, -1.0) : v;
  }
  if (componentType === COMPONENT_USHORT) {
    const v = view.getUint16(offset, true);
    return normalized ? v / 65535.0 : v;
  }
  if (componentType === COMPONENT_BYTE) {
    const v = view.getInt8(offset);
    return normalized ? Math.max(v / 127.0, -1.0) : v;
  }
  if (componentType === COMPONENT_UBYTE) {
    const v = view.getUint8(offset);
    return normalized ? v / 255.0 : v;
  }
  return NaN;
}

function componentByteSize(componentType) {
  if (componentType === COMPONENT_FLOAT || componentType === COMPONENT_UINT) {
    return 4;
  }
  if (componentType === COMPONENT_SHORT || componentType === COMPONENT_USHORT) {
    return 2;
  }
  if (componentType === COMPONENT_BYTE || componentType === COMPONENT_UBYTE) {
    return 1;
  }
  return 0;
}

function readAccessorPositions(gltf, binView, accessorIndex, decodedCache) {
  const accessor = gltf.accessors?.[accessorIndex];
  if (!accessor || accessor.type !== "VEC3") {
    return null;
  }
  const compSize = componentByteSize(accessor.componentType);
  if (compSize === 0) {
    return null;
  }
  const resolved = resolveBufferViewData(
    gltf,
    binView,
    accessor.bufferView,
    decodedCache,
  );
  if (!resolved) {
    return null;
  }
  const byteOffset = resolved.baseOffset + (accessor.byteOffset || 0);
  const stride = resolved.byteStride || compSize * 3;
  const count = accessor.count || 0;
  const normalized = Boolean(accessor.normalized);
  const ct = accessor.componentType;
  const out = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const off = byteOffset + i * stride;
    out[i * 3] = readNormalizedComponent(resolved.view, off, ct, normalized);
    out[i * 3 + 1] = readNormalizedComponent(
      resolved.view,
      off + compSize,
      ct,
      normalized,
    );
    out[i * 3 + 2] = readNormalizedComponent(
      resolved.view,
      off + compSize * 2,
      ct,
      normalized,
    );
  }
  return out;
}

function readAccessorIndices(gltf, binView, accessorIndex, decodedCache) {
  const accessor = gltf.accessors?.[accessorIndex];
  if (!accessor) {
    return null;
  }
  const resolved = resolveBufferViewData(
    gltf,
    binView,
    accessor.bufferView,
    decodedCache,
  );
  if (!resolved) {
    return null;
  }
  const byteOffset = resolved.baseOffset + (accessor.byteOffset || 0);
  const count = accessor.count || 0;
  const out = new Uint32Array(count);
  const ct = accessor.componentType;
  if (ct === COMPONENT_UBYTE) {
    const stride = resolved.byteStride || 1;
    for (let i = 0; i < count; i++) {
      out[i] = resolved.view.getUint8(byteOffset + i * stride);
    }
  } else if (ct === COMPONENT_USHORT) {
    const stride = resolved.byteStride || 2;
    for (let i = 0; i < count; i++) {
      out[i] = resolved.view.getUint16(byteOffset + i * stride, true);
    }
  } else if (ct === COMPONENT_UINT) {
    const stride = resolved.byteStride || 4;
    for (let i = 0; i < count; i++) {
      out[i] = resolved.view.getUint32(byteOffset + i * stride, true);
    }
  } else {
    return null;
  }
  return out;
}

function expandTriangleIndices(indices, vertexCount, mode) {
  const count = indices ? indices.length : vertexCount;
  if (mode === MODE_TRIANGLES) {
    return indices;
  }
  if (mode === MODE_TRIANGLE_STRIP) {
    if (count < 3) {
      return new Uint32Array(0);
    }
    const out = new Uint32Array((count - 2) * 3);
    for (let i = 0; i < count - 2; i++) {
      const a = indices ? indices[i] : i;
      const b = indices ? indices[i + 1] : i + 1;
      const c = indices ? indices[i + 2] : i + 2;
      if ((i & 1) === 0) {
        out[i * 3] = a;
        out[i * 3 + 1] = b;
        out[i * 3 + 2] = c;
      } else {
        out[i * 3] = b;
        out[i * 3 + 1] = a;
        out[i * 3 + 2] = c;
      }
    }
    return out;
  }
  if (mode === MODE_TRIANGLE_FAN) {
    if (count < 3) {
      return new Uint32Array(0);
    }
    const out = new Uint32Array((count - 2) * 3);
    const root = indices ? indices[0] : 0;
    for (let i = 1; i < count - 1; i++) {
      const b = indices ? indices[i] : i;
      const c = indices ? indices[i + 1] : i + 1;
      const dst = (i - 1) * 3;
      out[dst] = root;
      out[dst + 1] = b;
      out[dst + 2] = c;
    }
    return out;
  }
  return null;
}

/**
 * Parse un tampon binaire GLB (glTF 2.0) et retourne tous les triangles en
 * repère modèle (ou monde si `worldMatrix` est fournie).
 *
 * @param {ArrayBuffer|Uint8Array} glbData Tampon binaire GLB.
 * @param {ArrayLike<number>|null} [worldMatrix=null] Matrice 4×4 column-major.
 * @returns {{triangles: Float64Array, triangleCount: number, minimum: number[], maximum: number[]}}
 */
function isUnsupportedPrimitive(prim) {
  const primMode = prim?.mode ?? MODE_TRIANGLES;
  if (
    primMode !== MODE_TRIANGLES &&
    primMode !== MODE_TRIANGLE_STRIP &&
    primMode !== MODE_TRIANGLE_FAN
  ) {
    return true;
  }
  const exts = prim?.extensions;
  if (
    exts &&
    (exts.KHR_gaussian_splatting ||
      exts.KHR_gaussian_splatting_compression_spz_2)
  ) {
    return true;
  }
  return false;
}

function readScalarAccessor(gltf, binView, accIdx, decodedCache) {
  const accessor = gltf.accessors?.[accIdx];
  if (!accessor || accessor.bufferView === undefined) {
    return null;
  }
  const resolved = resolveBufferViewData(
    gltf,
    binView,
    accessor.bufferView,
    decodedCache,
  );
  if (!resolved) {
    return null;
  }
  const { view, baseOffset, byteStride } = resolved;
  const compType = accessor.componentType;
  const compSize = componentByteSize(compType);
  const stride = Math.max(compSize, byteStride || compSize);
  const base = baseOffset + (accessor.byteOffset || 0);
  const out = new Float64Array(accessor.count);
  for (let i = 0; i < accessor.count; i++) {
    const off = base + i * stride;
    if (off + compSize > view.byteLength) break;
    if (compType === COMPONENT_UBYTE) out[i] = view.getUint8(off);
    else if (compType === COMPONENT_BYTE) out[i] = view.getInt8(off);
    else if (compType === COMPONENT_USHORT) out[i] = view.getUint16(off, true);
    else if (compType === COMPONENT_SHORT) out[i] = view.getInt16(off, true);
    else if (compType === COMPONENT_UINT) out[i] = view.getUint32(off, true);
    else if (compType === COMPONENT_FLOAT) out[i] = view.getFloat32(off, true);
  }
  return out;
}

function readFeatureMetadataRow(gltf, binView, propTableIdx, featureId) {
  const sm = gltf.extensions?.EXT_structural_metadata;
  const table = sm?.propertyTables?.[propTableIdx];
  if (!table || !table.properties) {
    return {};
  }
  const row = {};
  const bvs = gltf.bufferViews;
  for (const [propName, propDef] of Object.entries(table.properties)) {
    const bvIdx = propDef?.values;
    if (bvIdx === undefined || !bvs?.[bvIdx]) {
      continue;
    }
    const bv = bvs[bvIdx];
    const start = (bv.byteOffset || 0) + featureId * 4;
    if (start + 4 <= binView.byteLength) {
      row[propName] = binView.getFloat32(start, true);
    }
  }
  return row;
}

function filterIndicesByFeature(
  gltf,
  binView,
  prim,
  indices,
  vertexCount,
  options,
  decodedCache,
) {
  const excludeRaw = options?.excludeFeatureIds;
  const excludeSet =
    excludeRaw instanceof Set
      ? excludeRaw
      : Array.isArray(excludeRaw)
        ? new Set(excludeRaw)
        : null;
  const filterFn =
    typeof options?.featureFilter === "function" ? options.featureFilter : null;
  if ((!excludeSet || excludeSet.size === 0) && !filterFn) {
    return indices;
  }

  const extFeat = prim.extensions?.EXT_mesh_features?.featureIds?.[0];
  const attrName =
    extFeat && typeof extFeat.attribute === "number"
      ? `_FEATURE_ID_${extFeat.attribute}`
      : "_FEATURE_ID_0";
  const accIdx = prim.attributes?.[attrName];
  if (accIdx === undefined) {
    return indices;
  }
  const featureIds = readScalarAccessor(gltf, binView, accIdx, decodedCache);
  if (!featureIds) {
    return indices;
  }
  const srcIndices =
    indices || Array.from({ length: vertexCount }, (_, k) => k);
  const propTableIdx = extFeat?.propertyTable;
  const metaCache = new Map();
  const kept = [];
  for (let i = 0; i + 2 < srcIndices.length; i += 3) {
    const fid = Math.round(featureIds[srcIndices[i]] ?? -1);
    if (excludeSet && excludeSet.has(fid)) {
      continue;
    }
    if (filterFn) {
      let meta = metaCache.get(fid);
      if (!meta) {
        meta =
          typeof propTableIdx === "number"
            ? readFeatureMetadataRow(gltf, binView, propTableIdx, fid)
            : {};
        metaCache.set(fid, meta);
      }
      if (filterFn(fid, meta) === false) {
        continue;
      }
    }
    kept.push(srcIndices[i], srcIndices[i + 1], srcIndices[i + 2]);
  }
  return new Uint32Array(kept);
}

export function parseGlbTriangles(glbData, worldMatrix = null, options = {}) {
  const bytes =
    glbData instanceof Uint8Array ? glbData : new Uint8Array(glbData);
  if (bytes.byteLength < 20) {
    throw new Error("Invalid GLB buffer: too short.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== GLB_MAGIC) {
    throw new Error("Invalid GLB header magic.");
  }

  let offset = 12;
  let gltf = null;
  let binView = null;

  while (offset + 8 <= bytes.byteLength) {
    const chunkLen = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    offset += 8;
    if (offset + chunkLen > bytes.byteLength) {
      break;
    }
    if (chunkType === CHUNK_JSON) {
      const slice = bytes.subarray(offset, offset + chunkLen);
      const jsonText = new globalThis.TextDecoder("utf-8").decode(slice);
      gltf = JSON.parse(jsonText);
    } else if (chunkType === CHUNK_BIN) {
      binView = new DataView(bytes.buffer, bytes.byteOffset + offset, chunkLen);
    }
    offset += chunkLen;
  }

  if (!gltf || !binView) {
    throw new Error("GLB is missing JSON or BIN chunk.");
  }

  const rootMat = worldMatrix ? Float64Array.from(worldMatrix) : identityMat4();
  const decodedCache = new Map();
  const collected = [];
  let totalFloats = 0;

  function visitMesh(meshIndex, transform) {
    const mesh = gltf.meshes?.[meshIndex];
    if (!mesh || !Array.isArray(mesh.primitives)) {
      return;
    }
    for (let p = 0; p < mesh.primitives.length; p++) {
      const prim = mesh.primitives[p];
      if (isUnsupportedPrimitive(prim)) {
        continue;
      }
      const primMode = prim.mode ?? MODE_TRIANGLES;
      let positions = null;
      let rawIndices = null;
      if (prim.extensions?.KHR_draco_mesh_compression) {
        const dracoRes = decodeDracoPrimitiveSync(gltf, binView, prim);
        if (!dracoRes) {
          continue;
        }
        positions = dracoRes.positions;
        rawIndices = dracoRes.indices;
      } else {
        const posIdx = prim.attributes?.POSITION;
        if (posIdx === undefined) {
          continue;
        }
        positions = readAccessorPositions(gltf, binView, posIdx, decodedCache);
        if (!positions) {
          continue;
        }
        rawIndices =
          prim.indices !== undefined
            ? readAccessorIndices(gltf, binView, prim.indices, decodedCache)
            : null;
      }
      const vCount = Math.floor(positions.length / 3);
      const expanded = expandTriangleIndices(rawIndices, vCount, primMode);
      const indices = filterIndicesByFeature(
        gltf,
        binView,
        prim,
        expanded,
        vCount,
        options,
        decodedCache,
      );
      const extracted = extractTrianglesFromMeshData(
        positions,
        indices,
        transform,
      );
      if (extracted.triangleCount > 0) {
        collected.push(extracted.triangles);
        totalFloats += extracted.triangles.length;
      }
    }
  }

  function visitNode(nodeIndex, parentMat) {
    const node = gltf.nodes?.[nodeIndex];
    if (!node) {
      return;
    }
    const local = nodeLocalMatrix(node);
    const combined = mulMat4(parentMat, local, new Float64Array(16));
    if (node.mesh !== undefined) {
      visitMesh(node.mesh, combined);
    }
    if (Array.isArray(node.children)) {
      for (let i = 0; i < node.children.length; i++) {
        visitNode(node.children[i], combined);
      }
    }
  }

  const sceneIdx = gltf.scene ?? 0;
  const scene = gltf.scenes?.[sceneIdx];
  if (scene && Array.isArray(scene.nodes)) {
    for (let i = 0; i < scene.nodes.length; i++) {
      visitNode(scene.nodes[i], rootMat);
    }
  } else if (Array.isArray(gltf.nodes)) {
    for (let i = 0; i < gltf.nodes.length; i++) {
      visitNode(i, rootMat);
    }
  }

  const merged = new Float64Array(totalFloats);
  let cursor = 0;
  for (let i = 0; i < collected.length; i++) {
    merged.set(collected[i], cursor);
    cursor += collected[i].length;
  }

  const triCount = merged.length / 9;
  const bounds =
    triCount > 0
      ? computeTriangleBounds(merged)
      : { minimum: [0, 0, 0], maximum: [0, 0, 0] };

  return {
    triangles: merged,
    triangleCount: triCount,
    minimum: bounds.minimum,
    maximum: bounds.maximum,
  };
}

/**
 * Asynchronous counterpart of `parseGlbTriangles()` supporting
 * `KHR_draco_mesh_compression` WASM decoding in addition to standard,
 * quantized, and `EXT_meshopt_compression` GLB payloads.
 *
 * @param {ArrayBuffer|Uint8Array} glbData Binary GLB buffer.
 * @param {ArrayLike<number>|null} [worldMatrix=null] Optional 4x4 column-major matrix.
 * @returns {Promise<{triangles: Float64Array, triangleCount: number, minimum: number[], maximum: number[]}>}
 */
export async function parseGlbTrianglesAsync(
  glbData,
  worldMatrix = null,
  options = {},
) {
  const bytes =
    glbData instanceof Uint8Array ? glbData : new Uint8Array(glbData);
  if (bytes.byteLength < 20) {
    throw new Error("Invalid GLB buffer: too short.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== GLB_MAGIC) {
    throw new Error("Invalid GLB header magic.");
  }

  let offset = 12;
  let gltf = null;
  let binView = null;
  while (offset + 8 <= bytes.byteLength) {
    const chunkLen = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    offset += 8;
    if (offset + chunkLen > bytes.byteLength) {
      break;
    }
    if (chunkType === CHUNK_JSON) {
      const slice = bytes.subarray(offset, offset + chunkLen);
      gltf = JSON.parse(new globalThis.TextDecoder("utf-8").decode(slice));
    } else if (chunkType === CHUNK_BIN) {
      binView = new DataView(bytes.buffer, bytes.byteOffset + offset, chunkLen);
    }
    offset += chunkLen;
  }
  if (!gltf || !binView) {
    throw new Error("GLB is missing JSON or BIN chunk.");
  }

  const rootMat = worldMatrix ? Float64Array.from(worldMatrix) : identityMat4();
  const decodedCache = new Map();
  const collected = [];
  let totalFloats = 0;

  async function visitMeshAsync(meshIndex, transform) {
    const mesh = gltf.meshes?.[meshIndex];
    if (!mesh || !Array.isArray(mesh.primitives)) {
      return;
    }
    for (let p = 0; p < mesh.primitives.length; p++) {
      const prim = mesh.primitives[p];
      if (isUnsupportedPrimitive(prim)) {
        continue;
      }
      const primMode = prim.mode ?? MODE_TRIANGLES;
      let positions = null;
      let rawIndices = null;
      if (prim.extensions?.KHR_draco_mesh_compression) {
        const dracoRes = await decodeDracoPrimitiveAsync(gltf, binView, prim);
        if (!dracoRes) {
          continue;
        }
        positions = dracoRes.positions;
        rawIndices = dracoRes.indices;
      } else {
        const posIdx = prim.attributes?.POSITION;
        if (posIdx === undefined) {
          continue;
        }
        positions = readAccessorPositions(gltf, binView, posIdx, decodedCache);
        if (!positions) {
          continue;
        }
        rawIndices =
          prim.indices !== undefined
            ? readAccessorIndices(gltf, binView, prim.indices, decodedCache)
            : null;
      }
      const vCount = Math.floor(positions.length / 3);
      const expanded = expandTriangleIndices(rawIndices, vCount, primMode);
      const indices = filterIndicesByFeature(
        gltf,
        binView,
        prim,
        expanded,
        vCount,
        options,
        decodedCache,
      );
      const extracted = extractTrianglesFromMeshData(
        positions,
        indices,
        transform,
      );
      if (extracted.triangleCount > 0) {
        collected.push(extracted.triangles);
        totalFloats += extracted.triangles.length;
      }
    }
  }

  async function visitNodeAsync(nodeIndex, parentMat) {
    const node = gltf.nodes?.[nodeIndex];
    if (!node) {
      return;
    }
    const local = nodeLocalMatrix(node);
    const combined = mulMat4(parentMat, local, new Float64Array(16));
    if (node.mesh !== undefined) {
      await visitMeshAsync(node.mesh, combined);
    }
    if (Array.isArray(node.children)) {
      for (let i = 0; i < node.children.length; i++) {
        await visitNodeAsync(node.children[i], combined);
      }
    }
  }

  const sceneIdx = gltf.scene ?? 0;
  const scene = gltf.scenes?.[sceneIdx];
  if (scene && Array.isArray(scene.nodes)) {
    for (let i = 0; i < scene.nodes.length; i++) {
      await visitNodeAsync(scene.nodes[i], rootMat);
    }
  } else if (Array.isArray(gltf.nodes)) {
    for (let i = 0; i < gltf.nodes.length; i++) {
      await visitNodeAsync(i, rootMat);
    }
  }

  const merged = new Float64Array(totalFloats);
  let cursor = 0;
  for (let i = 0; i < collected.length; i++) {
    merged.set(collected[i], cursor);
    cursor += collected[i].length;
  }
  const triCount = merged.length / 9;
  const bounds =
    triCount > 0
      ? computeTriangleBounds(merged)
      : { minimum: [0, 0, 0], maximum: [0, 0, 0] };
  return {
    triangles: merged,
    triangleCount: triCount,
    minimum: bounds.minimum,
    maximum: bounds.maximum,
  };
}

/**
 * Construit un tampon GLB binaire minimal depuis `(positions, indices)`.
 * Utile pour les tests unitaires et e2e de modèles glTF concaves.
 *
 * @param {Float32Array} positions
 * @param {Uint16Array|Uint32Array} indices
 * @returns {Uint8Array}
 */
export function buildMinimalGlb(positions, indices) {
  const posBytes = new Uint8Array(
    positions.buffer,
    positions.byteOffset,
    positions.byteLength,
  );
  const idxBytes = new Uint8Array(
    indices.buffer,
    indices.byteOffset,
    indices.byteLength,
  );
  const idxComponentType =
    indices instanceof Uint32Array ? COMPONENT_UINT : COMPONENT_USHORT;

  const posPad = (4 - (posBytes.byteLength % 4)) % 4;
  const idxOffset = posBytes.byteLength + posPad;
  const idxPad = (4 - (idxBytes.byteLength % 4)) % 4;
  const binLen = idxOffset + idxBytes.byteLength + idxPad;

  const gltf = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [
      {
        primitives: [{ attributes: { POSITION: 0 }, indices: 1, mode: 4 }],
      },
    ],
    buffers: [{ byteLength: binLen }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posBytes.byteLength },
      { buffer: 0, byteOffset: idxOffset, byteLength: idxBytes.byteLength },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: COMPONENT_FLOAT,
        count: positions.length / 3,
        type: "VEC3",
      },
      {
        bufferView: 1,
        componentType: idxComponentType,
        count: indices.length,
        type: "SCALAR",
      },
    ],
  };

  const rawJson = new globalThis.TextEncoder().encode(JSON.stringify(gltf));
  const jsonPad = (4 - (rawJson.byteLength % 4)) % 4;
  const jsonLen = rawJson.byteLength + jsonPad;
  const totalLen = 12 + 8 + jsonLen + 8 + binLen;

  const out = new Uint8Array(totalLen);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, GLB_MAGIC, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);

  dv.setUint32(12, jsonLen, true);
  dv.setUint32(16, CHUNK_JSON, true);
  out.set(rawJson, 20);
  for (let i = 0; i < jsonPad; i++) {
    out[20 + rawJson.byteLength + i] = 0x20; // espace JSON padding
  }

  const binHeader = 20 + jsonLen;
  dv.setUint32(binHeader, binLen, true);
  dv.setUint32(binHeader + 4, CHUNK_BIN, true);
  out.set(posBytes, binHeader + 8);
  out.set(idxBytes, binHeader + 8 + idxOffset);
  return out;
}

/**
 * Transforme un maillage de triangles modèle-espace vers l'espace monde avec une
 * `Matrix4` Cesium (ou tableau 16 nombres).
 */
export function transformTrianglesToWorld(modelMesh, modelMatrix) {
  const { Matrix4 } = getCesium();
  const m = modelMatrix || Matrix4.IDENTITY;
  const src = modelMesh.triangles;
  const dst = new Float64Array(src.length);
  for (let i = 0; i < src.length; i += 3) {
    transformPoint(m, src[i], src[i + 1], src[i + 2], dst, i);
  }
  const bounds =
    dst.length > 0
      ? computeTriangleBounds(dst)
      : { minimum: [0, 0, 0], maximum: [0, 0, 0] };
  return {
    triangles: dst,
    triangleCount: dst.length / 9,
    minimum: bounds.minimum,
    maximum: bounds.maximum,
  };
}

/**
 * Cache asynchrone des triangles de modèles glTF par URI.
 */
export class GltfMeshCache {
  constructor() {
    this._meshes = new Map();
    this._inFlight = new Map();
    this._listeners = new Set();
  }

  set(uri, mesh) {
    this._meshes.set(uri, mesh);
    this._notify(uri, mesh);
  }

  get(uri) {
    return this._meshes.get(uri) || null;
  }

  has(uri) {
    return this._meshes.has(uri);
  }

  onLoaded(listener) {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _notify(uri, mesh) {
    this._listeners.forEach((fn) => {
      try {
        fn(uri, mesh);
      } catch {
        // Ne pas bloquer les autres abonnés.
      }
    });
  }

  request(uri, fetcher = null) {
    const fetchFn =
      typeof fetcher === "function"
        ? fetcher
        : typeof globalThis.fetch === "function"
          ? (url) => globalThis.fetch(url)
          : null;
    if (this._meshes.has(uri)) {
      return Promise.resolve(this._meshes.get(uri));
    }
    if (this._inFlight.has(uri)) {
      return this._inFlight.get(uri);
    }
    if (!fetchFn) {
      return Promise.resolve(null);
    }
    const promise = Promise.resolve()
      .then(() => fetchFn(uri))
      .then((res) => {
        if (!res || res.ok === false) {
          throw new Error(`Failed to fetch glTF resource: ${uri}`);
        }
        return res.arrayBuffer();
      })
      .then((buf) => {
        const mesh = parseGlbTriangles(buf);
        this._inFlight.delete(uri);
        this.set(uri, mesh);
        return mesh;
      })
      .catch(() => {
        this._inFlight.delete(uri);
        return null;
      });
    this._inFlight.set(uri, promise);
    return promise;
  }

  clear() {
    this._meshes.clear();
    this._inFlight.clear();
    this._listeners.clear();
  }
}
