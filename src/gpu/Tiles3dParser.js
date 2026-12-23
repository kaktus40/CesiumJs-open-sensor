/**
 * Parseur binaire `b3dm` / `glb`, extraction OBB de repli et utilitaires
 * de détection CesiumJS 3D Tiles pour `Tiles3DOcclusionGpu`.
 *
 * @module gpu/Tiles3dParser
 */

import {
  parseGlbTriangles,
  parseGlbTrianglesAsync,
} from "../core/GltfTriangles.js";

const B3DM_MAGIC = 0x6d643362; // "b3dm"
const CMPT_MAGIC = 0x74706d63; // "cmpt"
const GLB_MAGIC = 0x46546c67; // "glTF"
const PNTS_MAGIC = 0x73746e70; // "pnts"
const LEGACY_HEADER_THRESHOLD = 570425344; // 0x22000000

export const MAT_IDENTITY = new Float64Array([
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
  return MAT_Y_UP_TO_Z_UP;
}

function translationMatrix(vec3) {
  const m = new Float64Array(MAT_IDENTITY);
  m[12] = vec3[0];
  m[13] = vec3[1];
  m[14] = vec3[2];
  return m;
}

export function matricesEqual(a, b) {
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

function emitBoxTriangles(out, idx, x0, y0, z0, x1, y1, z1, mat) {
  const tx = (x, y, z) => mat[0] * x + mat[4] * y + mat[8] * z + mat[12];
  const ty = (x, y, z) => mat[1] * x + mat[5] * y + mat[9] * z + mat[13];
  const tz = (x, y, z) => mat[2] * x + mat[6] * y + mat[10] * z + mat[14];
  const corners = [
    [tx(x0, y0, z0), ty(x0, y0, z0), tz(x0, y0, z0)],
    [tx(x1, y0, z0), ty(x1, y0, z0), tz(x1, y0, z0)],
    [tx(x1, y1, z0), ty(x1, y1, z0), tz(x1, y1, z0)],
    [tx(x0, y1, z0), ty(x0, y1, z0), tz(x0, y1, z0)],
    [tx(x0, y0, z1), ty(x0, y0, z1), tz(x0, y0, z1)],
    [tx(x1, y0, z1), ty(x1, y0, z1), tz(x1, y0, z1)],
    [tx(x1, y1, z1), ty(x1, y1, z1), tz(x1, y1, z1)],
    [tx(x0, y1, z1), ty(x0, y1, z1), tz(x0, y1, z1)],
  ];
  const tris = [
    [0, 2, 1],
    [0, 3, 2],
    [4, 5, 6],
    [4, 6, 7],
    [0, 1, 5],
    [0, 5, 4],
    [1, 2, 6],
    [1, 6, 5],
    [2, 3, 7],
    [2, 7, 6],
    [3, 0, 4],
    [3, 4, 7],
  ];
  let p = idx;
  for (let t = 0; t < 12; t++) {
    const [a, b, c] = tris[t];
    out[p++] = corners[a][0];
    out[p++] = corners[a][1];
    out[p++] = corners[a][2];
    out[p++] = corners[b][0];
    out[p++] = corners[b][1];
    out[p++] = corners[b][2];
    out[p++] = corners[c][0];
    out[p++] = corners[c][1];
    out[p++] = corners[c][2];
  }
  return p;
}

/**
 * Parses a 3D Tiles `pnts` (Point Cloud) binary buffer into voxelized LBVH
 * box triangles (`POSITION` or `POSITION_QUANTIZED` + `RTC_CENTER`).
 *
 * @param {Uint8Array} bytes
 * @param {object} [options]
 * @param {number} [options.voxelSizeM=1.0] Voxel cell size in meters.
 * @param {number} [options.maxVoxels=12000] Maximum emitted voxels per tile.
 * @param {ArrayLike<number>} [options.tileTransform]
 * @returns {object}
 */
export function parsePntsTriangles(bytes, options = {}) {
  if (bytes.byteLength < 28) {
    throw new Error("Invalid pnts header: too short.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ftJsonLen = view.getUint32(12, true);
  const ftBinLen = view.getUint32(16, true);
  let offset = 28;
  const ftJson =
    ftJsonLen > 0 ? decodeJson(bytes.subarray(offset, offset + ftJsonLen)) : {};
  offset += ftJsonLen;
  const ftBin = bytes.subarray(offset, offset + ftBinLen);
  const binView = new DataView(
    ftBin.buffer,
    ftBin.byteOffset,
    ftBin.byteLength,
  );

  const count = Math.max(0, Math.floor(ftJson.POINTS_LENGTH || 0));
  const rtcCenter = readRtcCenter(ftJson, ftBin);
  const voxelSizeM =
    Number.isFinite(options.voxelSizeM) && Number(options.voxelSizeM) > 0.05
      ? Number(options.voxelSizeM)
      : 1.0;
  const maxVoxels =
    Number.isFinite(options.maxVoxels) && Number(options.maxVoxels) > 0
      ? Math.floor(options.maxVoxels)
      : 12000;

  let localMat = MAT_IDENTITY;
  if (rtcCenter) {
    localMat = translationMatrix(rtcCenter);
  }
  const finalMat = options.tileTransform
    ? mulMat4(Float64Array.from(options.tileTransform), localMat)
    : localMat;

  const voxels = new Map();
  const invVoxel = 1.0 / voxelSizeM;
  if (
    count > 0 &&
    ftJson.POSITION &&
    typeof ftJson.POSITION.byteOffset === "number"
  ) {
    const base = ftJson.POSITION.byteOffset;
    for (let i = 0; i < count && voxels.size < maxVoxels; i++) {
      const off = base + i * 12;
      if (off + 12 > ftBin.byteLength) break;
      const x = binView.getFloat32(off, true);
      const y = binView.getFloat32(off + 4, true);
      const z = binView.getFloat32(off + 8, true);
      const ix = Math.floor(x * invVoxel);
      const iy = Math.floor(y * invVoxel);
      const iz = Math.floor(z * invVoxel);
      const key = `${ix},${iy},${iz}`;
      if (!voxels.has(key)) {
        voxels.set(key, [ix, iy, iz]);
      }
    }
  } else if (
    count > 0 &&
    ftJson.POSITION_QUANTIZED &&
    typeof ftJson.POSITION_QUANTIZED.byteOffset === "number"
  ) {
    const base = ftJson.POSITION_QUANTIZED.byteOffset;
    const qOff = ftJson.QUANTIZED_VOLUME_OFFSET || [0, 0, 0];
    const qScale = ftJson.QUANTIZED_VOLUME_SCALE || [1, 1, 1];
    for (let i = 0; i < count && voxels.size < maxVoxels; i++) {
      const off = base + i * 6;
      if (off + 6 > ftBin.byteLength) break;
      const qx = binView.getUint16(off, true) / 65535.0;
      const qy = binView.getUint16(off + 2, true) / 65535.0;
      const qz = binView.getUint16(off + 4, true) / 65535.0;
      const x = qOff[0] + qx * qScale[0];
      const y = qOff[1] + qy * qScale[1];
      const z = qOff[2] + qz * qScale[2];
      const ix = Math.floor(x * invVoxel);
      const iy = Math.floor(y * invVoxel);
      const iz = Math.floor(z * invVoxel);
      const key = `${ix},${iy},${iz}`;
      if (!voxels.has(key)) {
        voxels.set(key, [ix, iy, iz]);
      }
    }
  }

  const triangleCount = voxels.size * 12;
  const triangles = new Float64Array(triangleCount * 9);
  let cursor = 0;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (const [ix, iy, iz] of voxels.values()) {
    const x0 = ix * voxelSizeM;
    const y0 = iy * voxelSizeM;
    const z0 = iz * voxelSizeM;
    cursor = emitBoxTriangles(
      triangles,
      cursor,
      x0,
      y0,
      z0,
      x0 + voxelSizeM,
      y0 + voxelSizeM,
      z0 + voxelSizeM,
      finalMat,
    );
  }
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
    triangles,
    triangleCount,
    minimum: triangleCount > 0 ? [minX, minY, minZ] : [0, 0, 0],
    maximum: triangleCount > 0 ? [maxX, maxY, maxZ] : [0, 0, 0],
    rtcCenter,
    batchLength: count,
    voxelCount: voxels.size,
  };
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

  if (magic === PNTS_MAGIC) {
    return parsePntsTriangles(bytes, options);
  }

  if (magic === CMPT_MAGIC) {
    if (bytes.byteLength < 16) {
      throw new Error("Invalid cmpt header: too short.");
    }
    const tilesLength = view.getUint32(12, true);
    let cursor = 16;
    const chunks = [];
    let totalFloats = 0;
    let totalTris = 0;
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    for (let i = 0; i < tilesLength && cursor + 12 <= bytes.byteLength; i++) {
      const innerView = new DataView(
        bytes.buffer,
        bytes.byteOffset + cursor,
        bytes.byteLength - cursor,
      );
      const innerLen = Math.min(
        innerView.getUint32(8, true),
        bytes.byteLength - cursor,
      );
      if (innerLen < 12) {
        break;
      }
      const subSlice = bytes.subarray(cursor, cursor + innerLen);
      const subRes = parseB3dmTriangles(subSlice, options);
      if (subRes.triangleCount > 0) {
        chunks.push(subRes.triangles);
        totalFloats += subRes.triangles.length;
        totalTris += subRes.triangleCount;
        minX = Math.min(minX, subRes.minimum[0]);
        minY = Math.min(minY, subRes.minimum[1]);
        minZ = Math.min(minZ, subRes.minimum[2]);
        maxX = Math.max(maxX, subRes.maximum[0]);
        maxY = Math.max(maxY, subRes.maximum[1]);
        maxZ = Math.max(maxZ, subRes.maximum[2]);
      }
      cursor += innerLen;
    }

    const merged = new Float64Array(totalFloats);
    let writeOffset = 0;
    for (const c of chunks) {
      merged.set(c, writeOffset);
      writeOffset += c.length;
    }
    return {
      triangles: merged,
      triangleCount: totalTris,
      minimum: totalTris > 0 ? [minX, minY, minZ] : [0, 0, 0],
      maximum: totalTris > 0 ? [maxX, maxY, maxZ] : [0, 0, 0],
      rtcCenter: null,
      batchLength: 0,
    };
  }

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

  const parsed = parseGlbTriangles(glbBytes, finalMat, {
    excludeFeatureIds: options.excludeFeatureIds,
    featureFilter: options.featureFilter,
  });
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
 * Asynchronous counterpart of `parseB3dmTriangles()` supporting Draco-compressed
 * `KHR_draco_mesh_compression` payloads inside `b3dm`, `glb`, and `cmpt` tiles.
 *
 * @param {ArrayBuffer|Uint8Array} data Binary 3D Tile payload.
 * @param {object} [options] Forwarded to `parseB3dmTriangles`.
 * @returns {Promise<object>}
 */
export async function parseB3dmTrianglesAsync(data, options = {}) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.byteLength < 12) {
    throw new Error("Invalid 3D Tile buffer: too short.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);

  if (magic === PNTS_MAGIC) {
    return parsePntsTriangles(bytes, options);
  }

  if (magic === CMPT_MAGIC) {
    if (bytes.byteLength < 16) {
      throw new Error("Invalid cmpt header: too short.");
    }
    const tilesLength = view.getUint32(12, true);
    let cursor = 16;
    const chunks = [];
    let totalFloats = 0;
    let totalTris = 0;
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    for (let i = 0; i < tilesLength && cursor + 12 <= bytes.byteLength; i++) {
      const innerView = new DataView(
        bytes.buffer,
        bytes.byteOffset + cursor,
        bytes.byteLength - cursor,
      );
      const innerLen = Math.min(
        innerView.getUint32(8, true),
        bytes.byteLength - cursor,
      );
      if (innerLen < 12) {
        break;
      }
      const subRes = await parseB3dmTrianglesAsync(
        bytes.subarray(cursor, cursor + innerLen),
        options,
      );
      if (subRes.triangleCount > 0) {
        chunks.push(subRes.triangles);
        totalFloats += subRes.triangles.length;
        totalTris += subRes.triangleCount;
        minX = Math.min(minX, subRes.minimum[0]);
        minY = Math.min(minY, subRes.minimum[1]);
        minZ = Math.min(minZ, subRes.minimum[2]);
        maxX = Math.max(maxX, subRes.maximum[0]);
        maxY = Math.max(maxY, subRes.maximum[1]);
        maxZ = Math.max(maxZ, subRes.maximum[2]);
      }
      cursor += innerLen;
    }

    const merged = new Float64Array(totalFloats);
    let writeOffset = 0;
    for (const c of chunks) {
      merged.set(c, writeOffset);
      writeOffset += c.length;
    }
    return {
      triangles: merged,
      triangleCount: totalTris,
      minimum: totalTris > 0 ? [minX, minY, minZ] : [0, 0, 0],
      maximum: totalTris > 0 ? [maxX, maxY, maxZ] : [0, 0, 0],
      rtcCenter: null,
      batchLength: 0,
    };
  }

  let glbBytes;
  let rtcCenter = null;
  let batchLength = 0;

  if (magic === GLB_MAGIC) {
    glbBytes = bytes;
  } else if (magic === B3DM_MAGIC) {
    if (bytes.byteLength < 28) {
      throw new Error("Invalid b3dm header: too short.");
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
    offset += ftBinLen + btJsonLen + btBinLen;
    if (typeof featureTableJson.BATCH_LENGTH === "number") {
      batchLength = featureTableJson.BATCH_LENGTH;
    }
    rtcCenter = readRtcCenter(featureTableJson, featureTableBinary);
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

  const parsed = await parseGlbTrianglesAsync(glbBytes, finalMat, {
    excludeFeatureIds: options.excludeFeatureIds,
    featureFilter: options.featureFilter,
  });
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
    [4, 5, 6, 7],
    [3, 2, 1, 0],
    [0, 1, 5, 4],
    [2, 3, 7, 6],
    [1, 2, 6, 5],
    [3, 0, 4, 7],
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

export function resolveTilesetUpAxis(tileset) {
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

export function collectTileContentUrls(tile) {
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

export function isMeshPayloadUrl(url) {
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
