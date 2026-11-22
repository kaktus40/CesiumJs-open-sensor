import { Cartesian3, Matrix4 } from "cesium";
import {
  computeSensorBounds,
  cylinderIntersectsSphere,
  cylinderIntersectsObb,
  cylinderIntersectsAabb,
  descriptorToLocal,
  filterCandidates,
  rayAabb,
} from "../src/core/SensorBounds.js";
import { createConicPattern } from "../src/core/SensorPattern.js";
import { segmentOccluder } from "../src/core/RayShapes.js";

describe("SensorBounds", function () {
  const pattern = createConicPattern(0.25, 1.0);

  it("derives the cylinder radius from the minimum elevation", function () {
    const bounds = computeSensorBounds(pattern, 100.0, 1000.0);
    const expected = 1000.0 / Math.tan(0.25);
    expect(bounds.radius).toBeCloseTo(expected, 3);
    expect(bounds.zMin).toBe(100.0);
    expect(bounds.zMax).toBe(1000.0);
    expect(bounds.centerZ).toBe(550.0);
    expect(bounds.halfHeight).toBe(450.0);
  });

  it("caps the radius and flags the cap", function () {
    const bounds = computeSensorBounds(pattern, 0.0, 1000.0, 500.0);
    expect(bounds.radius).toBe(500.0);
    expect(bounds.maximumRadiusReached).toBe(true);
  });

  it("rejects invalid bounds", function () {
    expect(function () {
      computeSensorBounds(pattern, -1, 100);
    }).toThrow();
    expect(function () {
      computeSensorBounds(pattern, 100, 100);
    }).toThrow();
    expect(function () {
      computeSensorBounds(pattern, 0, 100, 0);
    }).toThrow();
  });

  it("tests cylinder/sphere intersection", function () {
    const bounds = computeSensorBounds(pattern, 0.0, 1000.0, 1000.0);
    expect(
      cylinderIntersectsSphere(bounds, new Cartesian3(0, 0, 500), 10),
    ).toBe(true);
    expect(
      cylinderIntersectsSphere(bounds, new Cartesian3(5000, 0, 500), 10),
    ).toBe(false);
    expect(
      cylinderIntersectsSphere(bounds, new Cartesian3(0, 0, 5000), 10),
    ).toBe(false);
  });

  it("tests cylinder/AABB intersection", function () {
    const bounds = computeSensorBounds(pattern, 0.0, 1000.0, 1000.0);
    expect(
      cylinderIntersectsAabb(
        bounds,
        new Cartesian3(-10, -10, 400),
        new Cartesian3(10, 10, 600),
      ),
    ).toBe(true);
    expect(
      cylinderIntersectsAabb(
        bounds,
        new Cartesian3(-10, -10, 2000),
        new Cartesian3(10, 10, 2100),
      ),
    ).toBe(false);
  });

  it("tests cylinder/OBB intersection with a rotated box", function () {
    const bounds = computeSensorBounds(pattern, 0.0, 1000.0, 1000.0);
    const axes = [
      [Math.SQRT1_2, Math.SQRT1_2, 0],
      [-Math.SQRT1_2, Math.SQRT1_2, 0],
      [0, 0, 1],
    ];
    expect(
      cylinderIntersectsObb(
        bounds,
        new Cartesian3(0, 0, 500),
        axes,
        [10, 10, 50],
      ),
    ).toBe(true);
    expect(
      cylinderIntersectsObb(
        bounds,
        new Cartesian3(3000, 0, 500),
        axes,
        [10, 10, 50],
      ),
    ).toBe(false);
  });

  it("computes ray/AABB intervals", function () {
    const hit = rayAabb(
      Cartesian3.ZERO,
      Cartesian3.UNIT_Z,
      new Cartesian3(-1, -1, 5),
      new Cartesian3(1, 1, 10),
      100,
    );
    expect(hit.near).toBeCloseTo(5, 6);
    expect(hit.far).toBeCloseTo(10, 6);
    expect(
      rayAabb(
        Cartesian3.ZERO,
        Cartesian3.UNIT_Z,
        new Cartesian3(5, 5, 5),
        new Cartesian3(10, 10, 10),
        100,
      ),
    ).toBeNull();
  });

  it("converts descriptors to the sensor frame and filters them", function () {
    const descriptor = {
      id: "occ",
      kind: "ellipsoid",
      inverseMatrix: Matrix4.fromTranslation(new Cartesian3(0, 0, -500)),
      radii: new Cartesian3(50, 50, 50),
      boundingSphere: { center: new Cartesian3(0, 0, 500), radius: 50 },
    };
    const local = descriptorToLocal(
      descriptor,
      Matrix4.IDENTITY,
      Matrix4.IDENTITY,
    );
    expect(local.center.z).toBeCloseTo(500, 6);
    const bounds = computeSensorBounds(pattern, 0.0, 1000.0, 2000.0);
    const candidates = filterCandidates(bounds, [local]);
    expect(candidates.length).toBe(1);
  });

  it("convertit les triangles du mur dans le repère du senseur", function () {
    const descriptor = {
      id: "mur",
      kind: "triangles",
      inverseMatrix: Matrix4.IDENTITY,
      triangles: [-10, -10, 1000, 10, -10, 1000, 0, 10, 1000],
      boundingSphere: { center: new Cartesian3(0, 0, 1000), radius: 20 },
    };
    const local = descriptorToLocal(
      descriptor,
      Matrix4.IDENTITY,
      Matrix4.fromTranslation(new Cartesian3(0, 0, -500)),
    );
    expect(local.descriptor.triangles[2]).toBeCloseTo(500, 6);
    const hit = segmentOccluder(
      Cartesian3.ZERO,
      new Cartesian3(0, 0, 1000),
      local.descriptor,
    );
    expect(hit.hit).toBe(true);
  });
});
