import { Cartesian3, Cartesian4, Matrix4 } from "cesium";
import {
  createOccluderUniformArrays,
  packShaderOccluders,
  selectShaderOccluders,
  SHADER_OCCLUDER_CAPACITY,
} from "../src/core/ShaderOccluderSet.js";

const apex = Cartesian3.fromDegrees(-75.0, 40.0, 300.0);

function boxDescriptor(center, halfSize) {
  return {
    id: "wall",
    kind: "box",
    inverseMatrix: Matrix4.inverse(
      Matrix4.fromTranslation(center),
      new Matrix4(),
    ),
    minimum: new Cartesian3(-halfSize, -halfSize, -halfSize),
    maximum: new Cartesian3(halfSize, halfSize, halfSize),
    boundingSphere: {
      center,
      radius: halfSize * Math.sqrt(3.0),
    },
  };
}

function offset(dx, dy, dz) {
  return Cartesian3.add(apex, new Cartesian3(dx, dy, dz), new Cartesian3());
}

describe("selectShaderOccluders", function () {
  it("retient les occluders dans l'ordre d'encodage", function () {
    const near = boxDescriptor(offset(500.0, 0.0, 0.0), 50.0);
    const far = boxDescriptor(offset(5000.0, 0.0, 0.0), 50.0);
    near.id = "near";
    far.id = "far";

    const selected = selectShaderOccluders([far, near], apex, 25000.0);
    expect(selected.length).toBe(2);
    expect(selected[0].id).toBe("near");
    expect(selected[1].id).toBe("far");
  });

  it("applique le même plafond que le lot d'uniformes", function () {
    const descriptors = [];
    for (let i = 1; i <= SHADER_OCCLUDER_CAPACITY + 3; i++) {
      descriptors.push(boxDescriptor(offset(i * 100.0, 0.0, 0.0), 10.0));
    }

    const selected = selectShaderOccluders(descriptors, apex, 25000.0, {
      maxOccluders: 3,
    });
    expect(selected.length).toBe(3);

    // Sans plafond, on compte tous les candidats : c'est ce qui distingue la
    // bascule automatique (plus de candidats que d'emplacements).
    const all = selectShaderOccluders(descriptors, apex, 25000.0, {
      maxOccluders: Number.MAX_SAFE_INTEGER,
      capacity: Number.MAX_SAFE_INTEGER,
    });
    expect(all.length).toBe(SHADER_OCCLUDER_CAPACITY + 3);
    expect(all[0]).toBe(selected[0]);
  });
});

describe("packShaderOccluders", function () {
  it("packs a box occluder into the apex-local frame", function () {
    const arrays = createOccluderUniformArrays(4);
    const center = offset(1000.0, 0.0, 0.0);

    const count = packShaderOccluders(
      [boxDescriptor(center, 50.0)],
      apex,
      25000.0,
      arrays,
    );

    expect(count).toBe(1);
    expect(arrays.count).toBe(1);
    expect(arrays.params[0].w).toBe(0);
    expect(arrays.minimum[0].x).toBe(-50.0);
    expect(arrays.maximum[0].z).toBe(50.0);
    // L'origine locale est l'apex exprimé dans le repère de l'occluder.
    expect(Math.abs(arrays.originLocal[0].x + 1000.0) < 1e-6).toBe(true);
  });

  it("culls occluders outside the cone sphere", function () {
    const arrays = createOccluderUniformArrays(4);
    const far = offset(100000.0, 0.0, 0.0);

    const count = packShaderOccluders(
      [boxDescriptor(far, 50.0)],
      apex,
      25000.0,
      arrays,
    );

    expect(count).toBe(0);
    expect(arrays.params[0].w).toBe(-1.0);
  });

  it("ignores kinds the shader cannot test", function () {
    const arrays = createOccluderUniformArrays(4);
    const triangles = {
      id: "corridor",
      kind: "triangles",
      inverseMatrix: Matrix4.IDENTITY,
      triangles: [0, 0, 0, 1, 0, 0, 0, 1, 0],
      boundingSphere: { center: offset(500.0, 0.0, 0.0), radius: 500.0 },
    };
    const model = {
      id: "model",
      kind: "model",
      inverseMatrix: Matrix4.IDENTITY,
    };

    const count = packShaderOccluders(
      [triangles, model],
      apex,
      25000.0,
      arrays,
    );

    expect(count).toBe(0);
  });

  it("keeps the nearest occluders when the cap is reached", function () {
    const arrays = createOccluderUniformArrays(2);
    const near = boxDescriptor(offset(1000.0, 0.0, 0.0), 50.0);
    const far = boxDescriptor(offset(5000.0, 0.0, 0.0), 50.0);

    const count = packShaderOccluders([far, near], apex, 25000.0, arrays);

    expect(count).toBe(2);
    expect(Math.abs(arrays.originLocal[0].x + 1000.0) < 1e-6).toBe(true);
    expect(Math.abs(arrays.originLocal[1].x + 5000.0) < 1e-6).toBe(true);
  });

  it("respects maxOccluders below the capacity", function () {
    const arrays = createOccluderUniformArrays(SHADER_OCCLUDER_CAPACITY);
    const descriptors = [];
    for (let i = 0; i < 5; i++) {
      descriptors.push(
        boxDescriptor(offset(500.0 + i * 100.0, 0.0, 0.0), 20.0),
      );
    }

    const count = packShaderOccluders(descriptors, apex, 25000.0, arrays, {
      maxOccluders: 3,
    });

    expect(count).toBe(3);
    expect(arrays.count).toBe(3);
    expect(arrays.params[3].w).toBe(-1.0);
  });

  it("encodes cylinder and ellipsoid parameters", function () {
    const arrays = createOccluderUniformArrays(2);
    const center = offset(800.0, 0.0, 0.0);
    const inverse = Matrix4.inverse(
      Matrix4.fromTranslation(center),
      new Matrix4(),
    );
    const cylinder = {
      id: "mast",
      kind: "cylinder",
      inverseMatrix: inverse,
      length: 40.0,
      topRadius: 2.0,
      bottomRadius: 5.0,
      boundingSphere: { center, radius: 20.0 },
    };
    const ellipsoid = {
      id: "dome",
      kind: "ellipsoid",
      inverseMatrix: inverse,
      radii: new Cartesian3(30.0, 40.0, 50.0),
      boundingSphere: { center, radius: 50.0 },
    };

    const count = packShaderOccluders(
      [cylinder, ellipsoid],
      apex,
      25000.0,
      arrays,
    );

    expect(count).toBe(2);
    expect(arrays.params[0].w).toBe(1);
    expect(arrays.params[0].x).toBe(2.0);
    expect(arrays.params[0].y).toBe(5.0);
    expect(arrays.params[0].z).toBe(40.0);
    expect(arrays.params[1].w).toBe(2);
    expect(arrays.params[1].z).toBe(50.0);
    expect(
      Cartesian4.equals(arrays.params[1], new Cartesian4(30.0, 40.0, 50.0, 2)),
    ).toBe(true);
  });

  it("is a no-op without descriptors", function () {
    const arrays = createOccluderUniformArrays(2);

    expect(packShaderOccluders(null, apex, 25000.0, arrays)).toBe(0);
    expect(packShaderOccluders([], apex, 25000.0, arrays)).toBe(0);
    expect(arrays.count).toBe(0);
  });
});
