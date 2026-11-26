import {
  ATLAS_TIER_SIZES,
  SensorVisibilityAtlas,
} from "../src/gpu/SensorVisibilityAtlas.js";

describe("SensorVisibilityAtlas (Méga-Atlas 2D RGBA8)", function () {
  it("allocates 500 sensors across mixed tiers without overlap and recycles macro-blocks", function () {
    const atlas = new SensorVisibilityAtlas({ size: 2048 });
    const pages = [];

    // 4 pages Tier 0 (256), 16 pages Tier 1 (128), 480 pages Tier 2 (64) = 500 senseurs
    for (let i = 0; i < 4; i++) {
      pages.push(atlas.allocate(`t0-${i}`, 0));
    }
    for (let i = 0; i < 16; i++) {
      pages.push(atlas.allocate(`t1-${i}`, 1));
    }
    for (let i = 0; i < 480; i++) {
      pages.push(atlas.allocate(`t2-${i}`, 2));
    }

    expect(atlas.pageCount).toBe(500);
    expect(atlas.dirtyCount).toBe(500);
    const stats = atlas.getStats();
    expect(stats.pagesByTier[0]).toBe(4);
    expect(stats.pagesByTier[1]).toBe(16);
    expect(stats.pagesByTier[2]).toBe(480);
    expect(stats.usedBlocks).toBe(4 + 4 + 30); // 38 macro-blocs sur 64

    // Vérifier qu'aucune paire de pages ne se chevauche
    for (let i = 0; i < pages.length; i++) {
      const a = pages[i];
      expect(a.width).toBe(ATLAS_TIER_SIZES[a.tier]);
      for (let j = i + 1; j < pages.length; j++) {
        const b = pages[j];
        const separated =
          a.x + a.width <= b.x ||
          b.x + b.width <= a.x ||
          a.y + a.height <= b.y ||
          b.y + b.height <= a.y;
        expect(separated).toBe(true);
      }
    }

    // Budget de pages dirty
    const batch = atlas.takeDirtyBatch(16);
    expect(batch.length).toBe(16);
    expect(atlas.dirtyCount).toBe(484);

    // Libération complète : tous les macro-blocs redeviennent libres
    for (let i = 0; i < pages.length; i++) {
      expect(atlas.release(pages[i].key)).toBe(true);
    }
    expect(atlas.pageCount).toBe(0);
    expect(atlas.getStats().freeBlocks).toBe(64);

    atlas.destroy();
    expect(atlas.isDestroyed()).toBe(true);
  });

  it("supports resizing tiers, uploading bytes, and maintaining a CPU mirror", function () {
    const fakeContext = {};
    const atlas = new SensorVisibilityAtlas({
      size: 512,
      context: fakeContext,
      keepCpuMirror: true,
    });
    expect(atlas.getCesiumTexture()).not.toBeNull();

    const p2 = atlas.allocate("s1", 2);
    expect(p2.width).toBe(64);
    const bytes = new Uint8Array(64 * 64 * 4);
    bytes.fill(123);
    atlas.uploadPageBytes("s1", bytes);
    expect(p2.version).toBe(1);
    expect(p2.cpuMirror[0]).toBe(123);
    expect(atlas.dirtyCount).toBe(0);

    const p0 = atlas.resize("s1", 0);
    expect(p0.width).toBe(256);
    expect(atlas.dirtyCount).toBe(1);

    const tex = atlas.getCesiumTexture();
    atlas.destroy();
    expect(tex.isDestroyed()).toBe(true);
  });
});
