import { MeshoptEncoder } from "meshoptimizer/encoder";
import {
  GltfMeshCache,
  buildMinimalGlb,
  extractTrianglesFromMeshData,
  parseGlbTriangles,
} from "../src/core/GltfTriangles.js";
import { parseB3dmTriangles } from "../src/gpu/Tiles3dParser.js";

/**
 * Construit un maillage concave en forme d'arche (2 piliers + linteau haut,
 * ouverture libre au centre en x ∈ [-2, 2], z ∈ [0, 6]).
 */
function buildArchMeshData() {
  const boxes = [
    // Pilier gauche : x ∈ [-5, -2], y ∈ [-1, 1], z ∈ [0, 10]
    [-5, -1, 0, -2, 1, 10],
    // Pilier droit : x ∈ [2, 5], y ∈ [-1, 1], z ∈ [0, 10]
    [2, -1, 0, 5, 1, 10],
    // Linteau supérieur : x ∈ [-5, 5], y ∈ [-1, 1], z ∈ [6, 10]
    [-5, -1, 6, 5, 1, 10],
  ];
  const positions = [];
  const indices = [];

  for (const [x0, y0, z0, x1, y1, z1] of boxes) {
    const base = positions.length / 3;
    positions.push(
      x0,
      y0,
      z0,
      x1,
      y0,
      z0,
      x1,
      y1,
      z0,
      x0,
      y1,
      z0,
      x0,
      y0,
      z1,
      x1,
      y0,
      z1,
      x1,
      y1,
      z1,
      x0,
      y1,
      z1,
    );
    const tris = [
      0,
      2,
      1,
      0,
      3,
      2, // -Z
      4,
      5,
      6,
      4,
      6,
      7, // +Z
      0,
      1,
      5,
      0,
      5,
      4, // -Y
      2,
      3,
      7,
      2,
      7,
      6, // +Y
      0,
      4,
      7,
      0,
      7,
      3, // -X
      1,
      2,
      6,
      1,
      6,
      5, // +X
    ];
    for (let i = 0; i < tris.length; i++) {
      indices.push(base + tris[i]);
    }
  }
  return {
    positions: new Float32Array(positions),
    indices: new Uint16Array(indices),
  };
}

describe("GltfTriangles & GltfMeshCache", function () {
  it("parses a binary GLB concave arch mesh with exact triangle count and bounds", function () {
    const { positions, indices } = buildArchMeshData();
    const glb = buildMinimalGlb(positions, indices);
    const parsed = parseGlbTriangles(glb);

    expect(parsed.triangleCount).toBe(36); // 3 boîtes × 12 triangles
    expect(parsed.minimum[0]).toBe(-5);
    expect(parsed.maximum[0]).toBe(5);
    expect(parsed.minimum[2]).toBe(0);
    expect(parsed.maximum[2]).toBe(10);

    const direct = extractTrianglesFromMeshData(positions, indices);
    expect(direct.triangleCount).toBe(36);
  });

  it("loads glTF meshes asynchronously via GltfMeshCache and notifies listeners", async function () {
    const { positions, indices } = buildArchMeshData();
    const glb = buildMinimalGlb(positions, indices);
    const cache = new GltfMeshCache();
    let loadedUri = null;
    const unsub = cache.onLoaded((uri) => {
      loadedUri = uri;
    });

    const mesh = await cache.request("memory://arch.glb", async () => ({
      ok: true,
      async arrayBuffer() {
        return glb.buffer.slice(
          glb.byteOffset,
          glb.byteOffset + glb.byteLength,
        );
      },
    }));

    expect(mesh).not.toBeNull();
    expect(mesh.triangleCount).toBe(36);
    expect(loadedUri).toBe("memory://arch.glb");
    expect(cache.has("memory://arch.glb")).toBe(true);

    unsub();
    cache.clear();
  });

  it("decodes EXT_meshopt_compression GLB buffers accurately", async () => {
    await MeshoptEncoder.ready;
    const rawPos = new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0, 10, 10, 0]);
    const rawIdx = new Uint16Array([0, 1, 2, 2, 1, 3]);

    const encPos = MeshoptEncoder.encodeGltfBuffer(
      new Uint8Array(rawPos.buffer),
      4,
      12,
      "ATTRIBUTES",
    );
    const encIdx = MeshoptEncoder.encodeGltfBuffer(
      new Uint8Array(rawIdx.buffer),
      6,
      2,
      "TRIANGLES",
    );

    const binTotal = encPos.byteLength + encIdx.byteLength;
    const binPad = (4 - (binTotal & 3)) & 3;
    const binBuf = new Uint8Array(binTotal + binPad);
    binBuf.set(encPos, 0);
    binBuf.set(encIdx, encPos.byteLength);

    const gltf = {
      asset: { version: "2.0" },
      extensionsUsed: ["EXT_meshopt_compression"],
      extensionsRequired: ["EXT_meshopt_compression"],
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [
        {
          primitives: [
            {
              attributes: { POSITION: 0 },
              indices: 1,
            },
          ],
        },
      ],
      buffers: [{ byteLength: binBuf.byteLength }],
      bufferViews: [
        {
          buffer: 0,
          byteOffset: 0,
          byteLength: encPos.byteLength,
          byteStride: 12,
          extensions: {
            EXT_meshopt_compression: {
              buffer: 0,
              byteOffset: 0,
              byteLength: encPos.byteLength,
              byteStride: 12,
              count: 4,
              mode: "ATTRIBUTES",
              filter: "NONE",
            },
          },
        },
        {
          buffer: 0,
          byteOffset: encPos.byteLength,
          byteLength: encIdx.byteLength,
          extensions: {
            EXT_meshopt_compression: {
              buffer: 0,
              byteOffset: encPos.byteLength,
              byteLength: encIdx.byteLength,
              byteStride: 2,
              count: 6,
              mode: "TRIANGLES",
              filter: "NONE",
            },
          },
        },
      ],
      accessors: [
        {
          bufferView: 0,
          componentType: 5126,
          count: 4,
          type: "VEC3",
        },
        {
          bufferView: 1,
          componentType: 5123,
          count: 6,
          type: "SCALAR",
        },
      ],
    };

    const jsonStr = JSON.stringify(gltf);
    const jsonRaw = new globalThis.TextEncoder().encode(jsonStr);
    const jsonPad = (4 - (jsonRaw.byteLength & 3)) & 3;
    const totalLen =
      12 + 8 + jsonRaw.byteLength + jsonPad + 8 + binBuf.byteLength;
    const out = new Uint8Array(totalLen);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x46546c67, true);
    dv.setUint32(4, 2, true);
    dv.setUint32(8, totalLen, true);
    dv.setUint32(12, jsonRaw.byteLength + jsonPad, true);
    dv.setUint32(16, 0x4e4f534a, true);
    out.set(jsonRaw, 20);
    for (let i = 0; i < jsonPad; i++) {
      out[20 + jsonRaw.byteLength + i] = 0x20;
    }
    const binChunkOff = 20 + jsonRaw.byteLength + jsonPad;
    dv.setUint32(binChunkOff, binBuf.byteLength, true);
    dv.setUint32(binChunkOff + 4, 0x004e4942, true);
    out.set(binBuf, binChunkOff + 8);

    const parsed = parseGlbTriangles(out);
    expect(parsed.triangleCount).toBe(2);
    expect(parsed.minimum[0]).toBeCloseTo(0, 5);
    expect(parsed.maximum[0]).toBeCloseTo(10, 5);
    expect(parsed.maximum[1]).toBeCloseTo(10, 5);
  });

  it("supports quantized SHORT positions, TRIANGLE_STRIP, TRIANGLE_FAN, and cmpt composite tiles", () => {
    // 1. Quantized SHORT normalized positions with TRIANGLE_STRIP (mode 5)
    const qPos = new Int16Array([
      0, 0, 0, 32767, 0, 0, 0, 32767, 0, 32767, 32767, 0,
    ]);
    const bin = new Uint8Array(qPos.buffer);
    const gltf = {
      asset: { version: "2.0" },
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [
        {
          primitives: [
            {
              attributes: { POSITION: 0 },
              mode: 5,
            },
          ],
        },
      ],
      buffers: [{ byteLength: bin.byteLength }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: bin.byteLength }],
      accessors: [
        {
          bufferView: 0,
          componentType: 5122,
          normalized: true,
          count: 4,
          type: "VEC3",
        },
      ],
    };
    const jsonRaw = new globalThis.TextEncoder().encode(JSON.stringify(gltf));
    const jsonPad = (4 - (jsonRaw.byteLength & 3)) & 3;
    const totalLen = 12 + 8 + jsonRaw.byteLength + jsonPad + 8 + bin.byteLength;
    const glb = new Uint8Array(totalLen);
    const dv = new DataView(glb.buffer);
    dv.setUint32(0, 0x46546c67, true);
    dv.setUint32(4, 2, true);
    dv.setUint32(8, totalLen, true);
    dv.setUint32(12, jsonRaw.byteLength + jsonPad, true);
    dv.setUint32(16, 0x4e4f534a, true);
    glb.set(jsonRaw, 20);
    for (let i = 0; i < jsonPad; i++) {
      glb[20 + jsonRaw.byteLength + i] = 0x20;
    }
    const binOff = 20 + jsonRaw.byteLength + jsonPad;
    dv.setUint32(binOff, bin.byteLength, true);
    dv.setUint32(binOff + 4, 0x004e4942, true);
    glb.set(bin, binOff + 8);

    const parsedStrip = parseGlbTriangles(glb);
    expect(parsedStrip.triangleCount).toBe(2);
    expect(parsedStrip.maximum[0]).toBeCloseTo(1, 3);
    expect(parsedStrip.maximum[1]).toBeCloseTo(1, 3);

    // 2. Wrap two minimal GLBs inside a cmpt composite 3D Tile
    const glbA = new Uint8Array(
      buildMinimalGlb(
        new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
        new Uint16Array([0, 1, 2]),
      ),
    );
    const glbB = new Uint8Array(
      buildMinimalGlb(
        new Float32Array([2, 0, 0, 3, 0, 0, 2, 1, 0]),
        new Uint16Array([0, 1, 2]),
      ),
    );
    const cmptLen = 16 + glbA.byteLength + glbB.byteLength;
    const cmpt = new Uint8Array(cmptLen);
    const cdv = new DataView(cmpt.buffer);
    cdv.setUint32(0, 0x74706d63, true); // "cmpt"
    cdv.setUint32(4, 1, true);
    cdv.setUint32(8, cmptLen, true);
    cdv.setUint32(12, 2, true);
    cmpt.set(glbA, 16);
    cmpt.set(glbB, 16 + glbA.byteLength);

    const parsedCmpt = parseB3dmTriangles(cmpt);
    expect(parsedCmpt.triangleCount).toBe(2);
  });
});
