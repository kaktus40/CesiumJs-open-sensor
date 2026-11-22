import { Cartesian3, Matrix4 } from "cesium";
import { segmentOccluderExcludingTangent } from "../src/core/RayTangency.js";

describe("RayTangency", function () {
  const descriptor = {
    id: "sphere",
    kind: "ellipsoid",
    inverseMatrix: Matrix4.fromTranslation(new Cartesian3(0, 0, -500)),
    radii: new Cartesian3(100, 100, 100),
    boundingSphere: { center: new Cartesian3(0, 0, 500), radius: 100 },
  };

  it("keeps a secant hit through the centre", function () {
    const result = segmentOccluderExcludingTangent(
      Cartesian3.ZERO,
      new Cartesian3(0, 0, 1000),
      descriptor,
      1e-3,
    );
    expect(result.hit).toBe(true);
    expect(result.t * 1000).toBeGreaterThan(350);
    expect(result.t * 1000).toBeLessThan(450);
  });

  it("rejects a near-tangent hit when the tolerance is widened", function () {
    // Direction passant à ~99 unités du centre (rayon 100) : le hit de base
    // existe, mais la perturbation latérale le fait sortir d'un côté.
    const target = new Cartesian3(198.0, 0.0, 980.198);
    const base = segmentOccluderExcludingTangent(
      Cartesian3.ZERO,
      target,
      descriptor,
      0.0,
    );
    expect(base.hit).toBe(true);

    const filtered = segmentOccluderExcludingTangent(
      Cartesian3.ZERO,
      target,
      descriptor,
      0.05,
    );
    expect(filtered.hit).toBe(false);
  });

  it("is a no-op on a miss", function () {
    const result = segmentOccluderExcludingTangent(
      Cartesian3.ZERO,
      new Cartesian3(5000, 0, 1000),
      descriptor,
      1e-3,
    );
    expect(result.hit).toBe(false);
  });
});
