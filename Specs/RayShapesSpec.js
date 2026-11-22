import { Cartesian3, Matrix3, Matrix4, Transforms } from "cesium";
import {
  segmentBox,
  segmentEllipsoid,
  segmentCylinder,
  segmentPlane,
  segmentOccluder,
  segmentIntersectsSphere,
  segmentTriangles,
  shapeContainsPoint,
} from "../src/core/RayShapes.js";

const baseOrigin = Cartesian3.fromDegrees(-75.0, 40.0, 1000.0);
const baseMatrix = Transforms.eastNorthUpToFixedFrame(baseOrigin);

function world(x, y, z) {
  return Matrix4.multiplyByPoint(
    baseMatrix,
    new Cartesian3(x, y, z),
    new Cartesian3(),
  );
}

function boxDescriptor(options = {}) {
  const matrix = options.matrix || baseMatrix;
  const minimum = options.minimum || new Cartesian3(-10, -10, -10);
  const maximum = options.maximum || new Cartesian3(10, 10, 10);
  const radius = Cartesian3.magnitude(maximum);
  return {
    kind: "box",
    inverseMatrix: Matrix4.inverse(matrix, new Matrix4()),
    minimum: minimum,
    maximum: maximum,
    boundingSphere: { center: baseOrigin, radius: radius },
  };
}

describe("RayShapes.segmentBox", function () {
  it("détecte un segment qui traverse la boîte", function () {
    const result = segmentBox(
      world(-100, 0, 0),
      world(100, 0, 0),
      boxDescriptor(),
    );
    expect(result.hit).toBe(true);
    expect(result.t).toBeGreaterThan(0.4);
    expect(result.t).toBeLessThan(0.5);
  });

  it("rejette un segment qui passe à côté", function () {
    const result = segmentBox(
      world(-100, 50, 0),
      world(100, 50, 0),
      boxDescriptor(),
    );
    expect(result.hit).toBe(false);
    expect(result.t).toBeNull();
  });

  it("suit l’orientation de la boîte", function () {
    const minimum = new Cartesian3(-20, -1, -1);
    const maximum = new Cartesian3(20, 1, 1);
    const start = world(5, -100, 0);
    const end = world(5, 100, 0);

    const aligned = segmentBox(start, end, boxDescriptor({ minimum, maximum }));
    expect(aligned.hit).toBe(true);

    const rotatedMatrix = Matrix4.multiply(
      baseMatrix,
      Matrix4.fromRotationTranslation(
        Matrix3.fromRotationZ(Math.PI * 0.5),
        Cartesian3.ZERO,
        new Matrix4(),
      ),
      new Matrix4(),
    );
    const rotated = segmentBox(
      start,
      end,
      boxDescriptor({ matrix: rotatedMatrix, minimum, maximum }),
    );
    expect(rotated.hit).toBe(false);
  });

  it("ne signale pas un segment dont l’extrémité est dans la boîte", function () {
    const descriptor = boxDescriptor();
    const result = segmentOccluder(
      world(-100, 0, 0),
      world(0, 0, 0),
      descriptor,
    );
    expect(result.hit).toBe(false);
    expect(shapeContainsPoint(world(0, 0, 0), descriptor)).toBe(true);
  });

  it("ignore un segment qui part de l’intérieur", function () {
    const descriptor = boxDescriptor();
    const result = segmentOccluder(
      world(0, 0, 0),
      world(100, 0, 0),
      descriptor,
    );
    expect(result.hit).toBe(false);
  });
});

describe("RayShapes.segmentEllipsoid", function () {
  const descriptor = {
    kind: "ellipsoid",
    inverseMatrix: Matrix4.inverse(baseMatrix, new Matrix4()),
    radii: new Cartesian3(10, 10, 10),
    boundingSphere: { center: baseOrigin, radius: 10 },
  };

  it("détecte la traversée", function () {
    const result = segmentEllipsoid(
      world(-100, 0, 0),
      world(100, 0, 0),
      descriptor,
    );
    expect(result.hit).toBe(true);
    expect(result.t).toBeCloseTo(0.45, 3);
  });

  it("rejette un segment qui rasa passé", function () {
    const result = segmentEllipsoid(
      world(-100, 20, 0),
      world(100, 20, 0),
      descriptor,
    );
    expect(result.hit).toBe(false);
  });

  it("ne signale rien si la cible est dans l’ellipsoïde", function () {
    const result = segmentOccluder(
      world(-100, 0, 0),
      world(0, 0, 0),
      descriptor,
    );
    expect(result.hit).toBe(false);
  });
});

describe("RayShapes.segmentCylinder", function () {
  const descriptor = {
    kind: "cylinder",
    inverseMatrix: Matrix4.inverse(baseMatrix, new Matrix4()),
    length: 20,
    topRadius: 10,
    bottomRadius: 10,
    boundingSphere: { center: baseOrigin, radius: Math.sqrt(200) },
  };

  it("détecte la traversée du fût", function () {
    const result = segmentCylinder(
      world(-100, 0, 0),
      world(100, 0, 0),
      descriptor,
    );
    expect(result.hit).toBe(true);
    expect(result.t).toBeCloseTo(0.45, 3);
  });

  it("ignore un segment au-dessus du bouchon", function () {
    const result = segmentCylinder(
      world(-100, 0, 50),
      world(100, 0, 50),
      descriptor,
    );
    expect(result.hit).toBe(false);
  });

  it("tient compte du cône tronqué", function () {
    const cone = Object.assign({}, descriptor, {
      topRadius: 0,
      bottomRadius: 10,
    });
    const result = segmentCylinder(world(-100, 0, 9), world(100, 0, 9), cone);
    expect(result.hit).toBe(true);
    // Le rayon vaut 9,5 m à z = 9 m, donc l’entrée est plus proche du centre.
    expect(result.t).toBeGreaterThan(0.45);
  });
});

describe("RayShapes.segmentPlane", function () {
  const descriptor = {
    kind: "plane",
    inverseMatrix: Matrix4.inverse(baseMatrix, new Matrix4()),
    boundingSphere: { center: baseOrigin, radius: Infinity },
  };

  it("détecte la traversée du côté positif vers le négatif", function () {
    const result = segmentPlane(
      world(0, 0, 100),
      world(0, 0, -100),
      descriptor,
    );
    expect(result.hit).toBe(true);
    expect(result.t).toBeCloseTo(0.5, 6);
  });

  it("ignore la traversée inverse", function () {
    const result = segmentPlane(
      world(0, 0, -100),
      world(0, 0, 100),
      descriptor,
    );
    expect(result.hit).toBe(false);
  });
});

describe("RayShapes.segmentTriangles", function () {
  function quad() {
    const a = world(0, -10, -10);
    const b = world(0, 10, -10);
    const c = world(0, 10, 10);
    const d = world(0, -10, 10);
    const values = [];
    const triangles = [
      [a, b, c],
      [a, c, d],
    ];
    for (const triangle of triangles) {
      for (const point of triangle) {
        values.push(point.x, point.y, point.z);
      }
    }
    return values;
  }

  it("détecte la traversée d’un triangle", function () {
    const result = segmentTriangles(
      world(-100, 0, 0),
      world(100, 0, 0),
      quad(),
    );
    expect(result.hit).toBe(true);
    expect(result.t).toBeCloseTo(0.5, 6);
  });

  it("rejette un segment hors du triangle", function () {
    const result = segmentTriangles(
      world(-100, 50, 0),
      world(100, 50, 0),
      quad(),
    );
    expect(result.hit).toBe(false);
  });

  it("ignore une géométrie vide", function () {
    const result = segmentTriangles(world(-100, 0, 0), world(100, 0, 0), []);
    expect(result.hit).toBe(false);
  });
});

describe("RayShapes.segmentIntersectsSphere", function () {
  it("accepte un segment qui approche la sphère", function () {
    expect(
      segmentIntersectsSphere(
        world(-100, 0, 0),
        world(100, 0, 0),
        baseOrigin,
        10,
      ),
    ).toBe(true);
  });

  it("rejette un segment éloigné", function () {
    expect(
      segmentIntersectsSphere(
        world(-100, 50, 0),
        world(100, 50, 0),
        baseOrigin,
        10,
      ),
    ).toBe(false);
  });

  it("accepte toujours une sphère de rayon infini", function () {
    expect(
      segmentIntersectsSphere(
        world(-100, 500, 0),
        world(100, 500, 0),
        baseOrigin,
        Infinity,
      ),
    ).toBe(true);
  });
});
