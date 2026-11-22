import { Cartesian3, Math as CesiumMath, Matrix4 } from "cesium";
import { DetailedSensor } from "../src/core/DetailedSensor.js";

const HALF_PI = CesiumMath.PI_OVER_TWO;

function baseOptions(extra) {
  return Object.assign(
    {
      zMin: 0.0,
      zMax: 1000.0,
      modelMatrix: Matrix4.IDENTITY,
      lod: 2,
    },
    extra,
  );
}

describe("fabriques conique et rectangulaire de DetailedSensor", function () {
  describe("DetailedSensor.conic", function () {
    it("construit un senseur détaillé au motif circulaire", function () {
      const sensor = DetailedSensor.conic(baseOptions({ outerHalfAngle: 0.3 }));
      expect(sensor instanceof DetailedSensor).toBe(true);
      expect(typeof sensor.update).toBe("function");
      expect(sensor.outerHalfAngle).toBe(0.3);
      expect(sensor.innerHalfAngle).toBe(0.0);
    });

    it("convertit les demi-angles depuis +Z en élévations", function () {
      const sensor = DetailedSensor.conic(
        baseOptions({ outerHalfAngle: 0.3, innerHalfAngle: 0.1 }),
      );
      expect(sensor.pattern.elevationMin).toBeCloseTo(HALF_PI - 0.3, 6);
      expect(sensor.pattern.elevationMax).toBeCloseTo(HALF_PI - 0.1, 6);
      expect(sensor.pattern.clockMin).toBe(0.0);
      expect(sensor.pattern.clockMax).toBeCloseTo(2.0 * Math.PI, 6);
      expect(sensor.pattern.contains(0.7, HALF_PI - 0.2)).toBe(true);
      expect(sensor.pattern.contains(0.7, HALF_PI - 0.05)).toBe(false);
    });

    it("conserve un cône plein sous l'axe", function () {
      const sensor = DetailedSensor.conic(baseOptions({ outerHalfAngle: 0.3 }));
      expect(sensor.pattern.elevationMax).toBeLessThan(HALF_PI);
      expect(sensor.pattern.elevationMax).toBeGreaterThan(HALF_PI - 1e-4);
      expect(sensor.pattern.contains(1.0, HALF_PI - 0.15)).toBe(true);
    });

    it("mappe maximumRadius sur zMax et en déduit le rayon de la BDV", function () {
      const legacy = DetailedSensor.conic(
        baseOptions({
          outerHalfAngle: 0.3,
          maximumRadius: 500.0,
          zMax: undefined,
        }),
      );
      expect(legacy.zMax).toBe(500.0);
      expect(legacy.bounds.radius).toBeCloseTo(500.0 * Math.tan(0.3), 3);

      const explicit = DetailedSensor.conic(
        baseOptions({ outerHalfAngle: 0.3, maximumRadius: 500.0 }),
      );
      expect(explicit.zMax).toBe(1000.0);
    });

    it("calcule un maillage et l'invalide par l'état hérité", function () {
      const sensor = DetailedSensor.conic(baseOptions({ outerHalfAngle: 0.3 }));
      expect(sensor.update(1000)).toBe(true);
      expect(sensor.getMesh().indices.length > 0).toBe(true);
      const version = sensor.getMeshVersion();
      sensor.lod = 0;
      expect(sensor.dirty).toBe(true);
      expect(sensor.update(1000)).toBe(true);
      expect(sensor.getMeshVersion()).toBeGreaterThan(version);
    });
  });

  describe("DetailedSensor.rectangular", function () {
    const options = { xHalfAngle: 0.4, yHalfAngle: 0.2 };

    it("construit un senseur détaillé au motif pyramidal", function () {
      const sensor = DetailedSensor.rectangular(baseOptions(options));
      expect(sensor instanceof DetailedSensor).toBe(true);
      expect(typeof sensor.update).toBe("function");
      expect(sensor.xHalfAngle).toBe(0.4);
      expect(sensor.yHalfAngle).toBe(0.2);
    });

    it("forme une bande azimuthale fermée sans couture à 2π", function () {
      const sensor = DetailedSensor.rectangular(baseOptions(options));
      const contour = sensor.pattern.contours[0];
      expect(contour.length).toBeGreaterThan(4 * 16 * 2);
      expect(sensor.pattern.clockMin).toBe(0.0);
      expect(sensor.pattern.clockMax).toBeCloseTo(2.0 * Math.PI, 6);
      expect(sensor.pattern.elevationMax).toBeLessThan(HALF_PI);
      const cornerElevation = Math.atan2(
        1.0,
        Math.hypot(Math.tan(0.4), Math.tan(0.2)),
      );
      expect(sensor.pattern.elevationMin).toBeCloseTo(cornerElevation, 6);
      expect(contour[0].elevation).toBeCloseTo(HALF_PI - 0.4, 6);
      expect(contour[contour.length - 1].clock).toBe(0.0);
      expect(contour[contour.length - 1].elevation).toBeLessThan(HALF_PI);
    });

    it("contient les directions de la pyramide et rejette les autres", function () {
      const sensor = DetailedSensor.rectangular(baseOptions(options));
      expect(sensor.pattern.contains(0.0, HALF_PI - 0.2)).toBe(true);
      expect(sensor.pattern.contains(0.0, HALF_PI - 0.5)).toBe(false);
      expect(sensor.pattern.contains(HALF_PI / 2.0, HALF_PI - 0.1)).toBe(true);
      expect(sensor.pattern.contains(HALF_PI / 2.0, HALF_PI - 0.3)).toBe(false);
    });

    it("dérive le rayon de la BDV de la plus petite élévation", function () {
      const sensor = DetailedSensor.rectangular(baseOptions(options));
      const expected = 1000.0 / Math.tan(sensor.pattern.elevationMin);
      expect(sensor.bounds.radius).toBeCloseTo(expected, 3);
    });

    it("calcule un maillage à la résolution angulaire demandée", function () {
      const sensor = DetailedSensor.rectangular(
        baseOptions({ xHalfAngle: 0.4, yHalfAngle: 0.2, samplesPerSide: 8 }),
      );
      expect(sensor.pattern.contours[0].length).toBeGreaterThan(4 * 8 * 2);
      expect(sensor.update(1000)).toBe(true);
      expect(sensor.getMesh().indices.length > 0).toBe(true);
    });
  });

  describe("options communes et validation", function () {
    it("propagent les options du senseur de base", function () {
      const modelMatrix = Matrix4.fromTranslation(
        new Cartesian3(100.0, 200.0, 300.0),
      );
      const options = baseOptions({
        outerHalfAngle: 0.3,
        id: "radar",
        zMin: 10.0,
        zMax: 2000.0,
        showVolume: false,
        showIntersection: true,
      });
      options.modelMatrix = modelMatrix;
      const sensor = DetailedSensor.conic(options);
      expect(sensor.id).toBe("radar");
      expect(sensor.zMin).toBe(10.0);
      expect(sensor.zMax).toBe(2000.0);
      expect(sensor.showVolume).toBe(false);
      expect(sensor.showIntersection).toBe(true);
      expect(Matrix4.equals(sensor.modelMatrix, modelMatrix)).toBe(true);
    });

    it("rejettent les angles, résolutions et bornes invalides", function () {
      expect(function () {
        DetailedSensor.conic(baseOptions({}));
      }).toThrow();
      expect(function () {
        DetailedSensor.conic(baseOptions({ outerHalfAngle: 0.0 }));
      }).toThrow();
      expect(function () {
        DetailedSensor.conic(baseOptions({ outerHalfAngle: HALF_PI }));
      }).toThrow();
      expect(function () {
        DetailedSensor.conic(
          baseOptions({ outerHalfAngle: 0.3, innerHalfAngle: 0.3 }),
        );
      }).toThrow();
      expect(function () {
        DetailedSensor.conic(
          baseOptions({ outerHalfAngle: 0.3, innerHalfAngle: -0.1 }),
        );
      }).toThrow();
      expect(function () {
        DetailedSensor.conic({ outerHalfAngle: 0.3, zMin: 0.0 });
      }).toThrow();
      expect(function () {
        DetailedSensor.rectangular(baseOptions({ xHalfAngle: 0.4 }));
      }).toThrow();
      expect(function () {
        DetailedSensor.rectangular(
          baseOptions({ xHalfAngle: 0.0, yHalfAngle: 0.2 }),
        );
      }).toThrow();
      expect(function () {
        DetailedSensor.rectangular(
          baseOptions({ xHalfAngle: HALF_PI, yHalfAngle: 0.2 }),
        );
      }).toThrow();
      expect(function () {
        DetailedSensor.rectangular(
          baseOptions({ xHalfAngle: 0.4, yHalfAngle: 0.2, samplesPerSide: 1 }),
        );
      }).toThrow();
      expect(function () {
        DetailedSensor.rectangular({ xHalfAngle: 0.4, yHalfAngle: 0.2 });
      }).toThrow();
    });
  });
});
