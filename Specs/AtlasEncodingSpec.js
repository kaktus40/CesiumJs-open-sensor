import {
  ATLAS_MAX_DISTANCE_INT,
  OCCLUDED_KIND,
  decodeAtlasTexel,
  encodeAtlasTexel,
} from "../src/gpu/AtlasEncoding.js";

describe("AtlasEncoding (RGBA8 24-bit distance + 8-bit flags)", function () {
  it("achieves sub-6mm precision over 100 km range", function () {
    const maxDistance = 100000.0;
    const samples = [0.0, 0.01, 137.123333, 12345.6789, 54321.9876, 100000.0];
    const bytes = new Uint8Array(4);

    for (let i = 0; i < samples.length; i++) {
      const d = samples[i];
      encodeAtlasTexel(
        d,
        maxDistance,
        {
          valid: true,
          inPattern: true,
          occludedKind: OCCLUDED_KIND.TERRAIN,
        },
        bytes,
        0,
      );
      const decoded = decodeAtlasTexel(
        bytes[0],
        bytes[1],
        bytes[2],
        bytes[3],
        maxDistance,
      );
      expect(Math.abs(decoded.distance - d)).toBeLessThan(0.006);
      expect(decoded.valid).toBe(true);
      expect(decoded.inPattern).toBe(true);
      expect(decoded.occludedKind).toBe(OCCLUDED_KIND.TERRAIN);
    }
  });

  it("round-trips every occludedKind and boolean flag combination", function () {
    const kinds = Object.values(OCCLUDED_KIND);
    const bytes = new Uint8Array(4);

    for (const valid of [false, true]) {
      for (const inPattern of [false, true]) {
        for (const occludedKind of kinds) {
          encodeAtlasTexel(
            4200.5,
            10000.0,
            { valid, inPattern, occludedKind },
            bytes,
            0,
          );
          const decoded = decodeAtlasTexel(
            bytes[0],
            bytes[1],
            bytes[2],
            bytes[3],
            10000.0,
          );
          expect(decoded.valid).toBe(valid);
          expect(decoded.inPattern).toBe(inPattern);
          expect(decoded.occludedKind).toBe(occludedKind);
        }
      }
    }
  });

  it("clamps out-of-range and non-finite distances cleanly", function () {
    const outInf = encodeAtlasTexel(Infinity, 5000.0);
    const decInf = decodeAtlasTexel(
      outInf[0],
      outInf[1],
      outInf[2],
      outInf[3],
      5000.0,
    );
    expect(decInf.normalizedDistance).toBe(1.0);
    expect(decInf.distance).toBe(5000.0);

    const outNeg = encodeAtlasTexel(-50.0, 5000.0);
    const decNeg = decodeAtlasTexel(
      outNeg[0],
      outNeg[1],
      outNeg[2],
      outNeg[3],
      5000.0,
    );
    expect(decNeg.distance).toBe(0.0);
    expect(ATLAS_MAX_DISTANCE_INT).toBe(16777215);
  });
});
