import {
  GltfMeshCache,
  buildMinimalGlb,
  extractTrianglesFromMeshData,
  parseGlbTriangles,
} from "../src/core/GltfTriangles.js";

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
});
