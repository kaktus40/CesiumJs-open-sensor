import { getCesium } from "../src/cesium.js";

const Cesium = getCesium();
const { Cartesian3, Ellipsoid, Math: CesiumMath, Matrix4, Transforms } = Cesium;

import { buildSensorTrace } from "../src/core/SensorTrace.js";

describe("buildSensorTrace", function () {
  // Équateur, méridien de Greenwich : l'est local est +Y en ECEF.
  const origin = Cartesian3.fromDegrees(0.0, 0.0, 300.0);
  const axis = new Cartesian3(0.0, 1.0, 0.0);
  const baseOptions = {
    origin,
    axis,
    outerHalfAngle: CesiumMath.toRadians(30.0),
    maximumRadius: 20000.0,
  };

  function eastOffset(point) {
    return Cartesian3.dot(
      Cartesian3.subtract(point, origin, new Cartesian3()),
      axis,
    );
  }

  function countPoints(polylines) {
    let count = 0;
    for (const polyline of polylines) {
      count += polyline.length;
    }
    return count;
  }

  it("trace l'intersection du cône avec l'ellipsoïde", function () {
    const trace = buildSensorTrace({ ...baseOptions, occluders: [] });

    expect(trace.ground.length).toBeGreaterThan(0);
    expect(trace.occluders.length).toBe(0);

    for (const polyline of trace.ground) {
      expect(polyline.length).toBeGreaterThan(1);
      for (const point of polyline) {
        const cartographic = Ellipsoid.WGS84.cartesianToCartographic(point);
        expect(cartographic.height).toBeGreaterThan(0.0);
        expect(cartographic.height).toBeLessThan(5.0);
        expect(eastOffset(point)).toBeGreaterThan(0.0);
        expect(eastOffset(point)).toBeLessThan(20001.0);
      }
    }

    expect(countPoints(trace.ground)).toBeGreaterThan(16);
  });

  it("coupe la trace au sol et reporte la trace sur le mur", function () {
    const normal = Ellipsoid.WGS84.geodeticSurfaceNormal(
      origin,
      new Cartesian3(),
    );
    // Mur de 500 m de haut posé au sol : centre à 250 m, senseur à 300 m.
    const center = Cartesian3.add(
      origin,
      Cartesian3.add(
        Cartesian3.multiplyByScalar(axis, 5000.0, new Cartesian3()),
        Cartesian3.multiplyByScalar(normal, -50.0, new Cartesian3()),
        new Cartesian3(),
      ),
      new Cartesian3(),
    );
    const matrix = Transforms.eastNorthUpToFixedFrame(center);
    const inverseMatrix = Matrix4.inverseTransformation(matrix, new Matrix4());
    const wall = {
      kind: "box",
      id: "wall",
      inverseMatrix,
      minimum: new Cartesian3(-100.0, -20000.0, -250.0),
      maximum: new Cartesian3(100.0, 20000.0, 250.0),
      boundingSphere: { center, radius: 20100.0 },
    };

    const open = buildSensorTrace({ ...baseOptions, occluders: [] });
    const clipped = buildSensorTrace({ ...baseOptions, occluders: [wall] });

    const openPoints = countPoints(open.ground);
    const clippedPoints = countPoints(clipped.ground);
    expect(clippedPoints).toBeGreaterThan(0);
    expect(clippedPoints).toBeLessThan(openPoints);

    // Toute la trace restante est en deçà du mur.
    for (const polyline of clipped.ground) {
      for (const point of polyline) {
        expect(eastOffset(point)).toBeLessThan(5000.0);
      }
    }

    // Le mur porte la trace du cône.
    expect(clipped.occluders.length).toBe(1);
    expect(clipped.occluders[0].id).toBe("wall");
    const polylines = clipped.occluders[0].polylines;
    expect(polylines.length).toBeGreaterThan(0);

    const local = new Cartesian3();
    for (const polyline of polylines) {
      for (const point of polyline) {
        Matrix4.multiplyByPoint(inverseMatrix, point, local);
        expect(Math.abs(local.x)).toBeLessThan(102.0);
        expect(Math.abs(local.y)).toBeLessThan(20001.0);
        expect(Math.abs(local.z)).toBeLessThan(252.0);
      }
    }
  });
});
