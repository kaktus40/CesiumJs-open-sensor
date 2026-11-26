import {
  df64Add,
  df64Dot3,
  df64Mul,
  df64Sub,
  joinDf64,
  splitFloat64,
  splitVec3,
  toRtcLocal,
} from "../src/gpu/PrecisionRtcDf64.js";

describe("PrecisionRtcDf64", function () {
  it("preserves sub-millimeter precision on ECEF WGS84 coordinates (6.378e6 m)", function () {
    const a = 6378137.123456;
    const b = 6378000.000123;
    const exactDiff = a - b; // 137.123333 m

    // En float32 naïf, l'erreur dépasse 0,05 m !
    const naiveF32Diff = Math.fround(Math.fround(a) - Math.fround(b));
    expect(Math.abs(naiveF32Diff - exactDiff)).toBeGreaterThan(0.05);

    // En DF64, l'erreur est inférieure à 1e-5 m
    const da = splitFloat64(a);
    const db = splitFloat64(b);
    const diff = df64Sub(da, db);
    expect(Math.abs(joinDf64(diff.hi, diff.lo) - exactDiff)).toBeLessThan(1e-5);
  });

  it("maintains precision over 10 000 km orbital ranges", function () {
    const a = 10000123.456789;
    const b = 10000000.000111;
    const diff = df64Sub(splitFloat64(a), splitFloat64(b));
    expect(Math.abs(joinDf64(diff.hi, diff.lo) - (a - b))).toBeLessThan(1e-5);

    const sum = df64Add(splitFloat64(a), splitFloat64(0.000321));
    expect(Math.abs(joinDf64(sum.hi, sum.lo) - (a + 0.000321))).toBeLessThan(
      1e-5,
    );
  });

  it("computes accurate DF64 products and 3D dot products", function () {
    const x = 6378137.25;
    const invRadius = 1.0 / 6378137.0;
    const prod = df64Mul(splitFloat64(x), splitFloat64(invRadius));
    expect(Math.abs(joinDf64(prod.hi, prod.lo) - x * invRadius)).toBeLessThan(
      1e-11,
    );

    const v1 = { x: 4512345.678, y: 512345.432, z: 4487654.321 };
    const v2 = { x: 0.00015678, y: -0.00015678, z: 0.00015731 };
    const exactDot = v1.x * v2.x + v1.y * v2.y + v1.z * v2.z;
    const dot = df64Dot3(splitVec3(v1), splitVec3(v2));
    expect(Math.abs(joinDf64(dot.hi, dot.lo) - exactDot)).toBeLessThan(1e-9);
  });

  it("projects world ECEF points cleanly into RTC local float32 space", function () {
    const origin = { x: 4512345.6789, y: 512345.1234, z: 4487654.9876 };
    const target = {
      x: origin.x + 12345.678,
      y: origin.y - 4321.125,
      z: origin.z + 890.5,
    };
    const local = toRtcLocal(target, origin);
    expect(Math.abs(local[0] - 12345.678)).toBeLessThan(1e-3);
    expect(Math.abs(local[1] - -4321.125)).toBeLessThan(1e-3);
    expect(Math.abs(local[2] - 890.5)).toBeLessThan(1e-3);
  });
});
