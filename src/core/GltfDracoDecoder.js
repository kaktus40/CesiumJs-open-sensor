/**
 * Pluggable `KHR_draco_mesh_compression` decoder for glTF 2.0 and 3D Tiles.
 *
 * Supports:
 * - An explicitly registered decoder via `registerDracoDecoder(fn)`;
 * - `globalThis.DracoDecoderModule` in browser environments;
 * - Lazy `draco3d` WASM module loading in Node.js for tests and CLI tooling.
 *
 * @module core/GltfDracoDecoder
 */

let customDecoderFn = null;
let cachedDracoModule = null;
let dracoInitPromise = null;

/**
 * Registers a custom Draco primitive decoder function.
 *
 * @param {Function|null} decoderFn Function `(bytes, dracoExt, prim) => { positions, indices } | Promise<...>`.
 */
export function registerDracoDecoder(decoderFn) {
  customDecoderFn = typeof decoderFn === "function" ? decoderFn : null;
}

/**
 * Returns the cached Draco WASM module if already initialized.
 *
 * @returns {object|null}
 */
export function getCachedDracoModule() {
  return cachedDracoModule;
}

/**
 * Lazily initializes and caches the Draco WASM decoder module.
 *
 * @returns {Promise<object|null>}
 */
export async function ensureDracoModule() {
  if (cachedDracoModule) {
    return cachedDracoModule;
  }
  if (dracoInitPromise) {
    return dracoInitPromise;
  }
  dracoInitPromise = (async () => {
    try {
      if (typeof globalThis.DracoDecoderModule === "function") {
        cachedDracoModule = await globalThis.DracoDecoderModule();
        return cachedDracoModule;
      }
      if (typeof process !== "undefined" && process.versions?.node) {
        const { createRequire } = await import("node:module");
        const req = createRequire(import.meta.url);
        const draco3d = req("draco3d");
        if (typeof draco3d?.createDecoderModule === "function") {
          cachedDracoModule = await draco3d.createDecoderModule({});
          return cachedDracoModule;
        }
      }
    } catch {
      cachedDracoModule = null;
    }
    return null;
  })();
  return dracoInitPromise;
}

function decodeWithDracoModule(draco, compressedBytes, dracoExt) {
  const decoder = new draco.Decoder();
  const buffer = new draco.DecoderBuffer();
  let mesh = null;
  try {
    const int8 = new Int8Array(
      compressedBytes.buffer,
      compressedBytes.byteOffset,
      compressedBytes.byteLength,
    );
    buffer.Init(int8, int8.byteLength);
    const geomType = decoder.GetEncodedGeometryType(buffer);
    if (geomType !== draco.TRIANGULAR_MESH) {
      return null;
    }
    mesh = new draco.Mesh();
    const status = decoder.DecodeBufferToMesh(buffer, mesh);
    if (!status.ok()) {
      return null;
    }

    const posUniqueId = dracoExt.attributes?.POSITION;
    const attr =
      posUniqueId !== undefined
        ? decoder.GetAttributeByUniqueId(mesh, posUniqueId)
        : decoder.GetAttribute(mesh, draco.POSITION);
    if (!attr || attr.num_components() < 3) {
      return null;
    }

    const numPoints = mesh.num_points();
    const numFaces = mesh.num_faces();
    const posArr = new draco.DracoFloat32Array();
    let positions;
    try {
      decoder.GetAttributeFloatForAllPoints(mesh, attr, posArr);
      positions = new Float32Array(numPoints * 3);
      for (let i = 0; i < numPoints * 3; i++) {
        positions[i] = posArr.GetValue(i);
      }
    } finally {
      draco.destroy(posArr);
    }

    const indices = new Uint32Array(numFaces * 3);
    const face = new draco.DracoInt32Array();
    try {
      for (let f = 0; f < numFaces; f++) {
        decoder.GetFaceFromMesh(mesh, f, face);
        indices[f * 3] = face.GetValue(0);
        indices[f * 3 + 1] = face.GetValue(1);
        indices[f * 3 + 2] = face.GetValue(2);
      }
    } finally {
      draco.destroy(face);
    }

    return { positions, indices };
  } finally {
    if (mesh) {
      draco.destroy(mesh);
    }
    draco.destroy(buffer);
    draco.destroy(decoder);
  }
}

function sliceCompressedBuffer(gltf, binView, dracoExt) {
  const bv = gltf.bufferViews?.[dracoExt?.bufferView];
  if (!bv || !binView) {
    return null;
  }
  const offset = bv.byteOffset || 0;
  const len = bv.byteLength || 0;
  if (offset + len > binView.byteLength) {
    return null;
  }
  return new Uint8Array(binView.buffer, binView.byteOffset + offset, len);
}

/**
 * Synchronously decodes a `KHR_draco_mesh_compression` primitive when a
 * synchronous decoder or pre-warmed Draco module is available.
 *
 * @param {object} gltf Parsed glTF JSON.
 * @param {DataView} binView GLB binary chunk `DataView`.
 * @param {object} prim glTF primitive object.
 * @returns {{ positions: Float32Array, indices: Uint32Array|null }|null}
 */
export function decodeDracoPrimitiveSync(gltf, binView, prim) {
  const dracoExt = prim?.extensions?.KHR_draco_mesh_compression;
  if (!dracoExt) {
    return null;
  }
  const bytes = sliceCompressedBuffer(gltf, binView, dracoExt);
  if (!bytes) {
    return null;
  }
  if (customDecoderFn) {
    const res = customDecoderFn(bytes, dracoExt, prim);
    return res && typeof res.then !== "function" ? res : null;
  }
  if (cachedDracoModule) {
    return decodeWithDracoModule(cachedDracoModule, bytes, dracoExt);
  }
  return null;
}

/**
 * Asynchronously decodes a `KHR_draco_mesh_compression` primitive.
 *
 * @param {object} gltf Parsed glTF JSON.
 * @param {DataView} binView GLB binary chunk `DataView`.
 * @param {object} prim glTF primitive object.
 * @returns {Promise<{ positions: Float32Array, indices: Uint32Array|null }|null>}
 */
export async function decodeDracoPrimitiveAsync(gltf, binView, prim) {
  const dracoExt = prim?.extensions?.KHR_draco_mesh_compression;
  if (!dracoExt) {
    return null;
  }
  const bytes = sliceCompressedBuffer(gltf, binView, dracoExt);
  if (!bytes) {
    return null;
  }
  if (customDecoderFn) {
    return await customDecoderFn(bytes, dracoExt, prim);
  }
  const draco = await ensureDracoModule();
  if (!draco) {
    return null;
  }
  return decodeWithDracoModule(draco, bytes, dracoExt);
}
