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

  describe("DetailedSensor.antenna", function () {
    const h = Math.PI / 3.0;
    const v = (32.5 * Math.PI) / 180.0;
    const ratio = 0.35;
    const sideWidth = h * ratio;
    const sideCenter = h + 1e-3 + sideWidth;
    const options = {
      horizontalHalfAngle: h,
      verticalHalfAngle: v,
      sideLobeCount: 1,
      sideLobeRatio: ratio,
      frontToBackRatio: 0.25,
    };

    it("construit le lobe principal, les lobes secondaires et le lobe arrière", function () {
      const sensor = DetailedSensor.antenna(baseOptions(options));
      expect(sensor instanceof DetailedSensor).toBe(true);
      expect(sensor.horizontalHalfAngle).toBeCloseTo(h, 6);
      expect(sensor.verticalHalfAngle).toBeCloseTo(v, 6);
      expect(sensor.sideLobeCount).toBe(1);
      expect(sensor.sideLobeRatio).toBe(ratio);
      expect(sensor.frontToBackRatio).toBe(0.25);
      // 4 contours bruts + 3 duplications pour le wrap négatif.
      expect(sensor.pattern.contours.length).toBe(6);
    });

    it("contient chaque lobe et rejette les directions entre les lobes", function () {
      const sensor = DetailedSensor.antenna(baseOptions(options));
      expect(sensor.pattern.contains(0.2, HALF_PI - v / 2.0)).toBe(true);
      expect(
        sensor.pattern.contains(sideCenter, HALF_PI - (v * ratio) / 2.0),
      ).toBe(true);
      expect(
        sensor.pattern.contains(-sideCenter, HALF_PI - (v * ratio) / 2.0),
      ).toBe(true);
      expect(
        sensor.pattern.contains(
          2.0 * Math.PI - sideCenter,
          HALF_PI - (v * ratio) / 2.0,
        ),
      ).toBe(true);
      expect(sensor.pattern.contains(Math.PI, HALF_PI - (v * 0.25) / 2.0)).toBe(
        true,
      );
      expect(
        sensor.pattern.contains(h + 5e-4, HALF_PI - (v * ratio) / 2.0),
      ).toBe(false);
      expect(sensor.pattern.contains(2.5, HALF_PI - v / 2.0)).toBe(false);
    });

    it("garde des contours disjoints et bornés sous le pôle", function () {
      const sensor = DetailedSensor.antenna(baseOptions(options));
      expect(sensor.pattern.elevationMin).toBeCloseTo(HALF_PI - v, 6);
      expect(sensor.pattern.elevationMax).toBeLessThan(HALF_PI);
      expect(sensor.pattern.clockMin).toBeCloseTo(-sideCenter - sideWidth, 6);
      expect(sensor.pattern.clockMax).toBeCloseTo(2.0 * Math.PI + h, 6);
      expect(sensor.pattern.contours[0].length).toBe(4);
      expect(sensor.pattern.contains(0.2, 0.5)).toBe(false);
    });

    it("donne la priorité au modelMatrix sur azimuth et tilt", function () {
      const translated = Matrix4.fromTranslation(
        new Cartesian3(10.0, 20.0, 30.0),
      );
      const sensor = DetailedSensor.antenna(
        baseOptions(
          Object.assign({}, options, {
            azimuth: 0.7,
            tilt: 1.0,
            modelMatrix: translated,
          }),
        ),
      );
      expect(Matrix4.equals(sensor.modelMatrix, translated)).toBe(true);
      expect(sensor.origin.x).toBeCloseTo(10.0, 8);

      const fallback = DetailedSensor.antenna(
        baseOptions(
          Object.assign({}, options, {
            azimuth: 0.4,
            tilt: 1.0,
            modelMatrix: undefined,
          }),
        ),
      );
      const axis = Matrix4.getColumn(fallback.modelMatrix, 2, new Cartesian3());
      expect(axis.x).toBeCloseTo(Math.cos(1.0) * Math.cos(0.4), 6);
      expect(axis.y).toBeCloseTo(Math.cos(1.0) * Math.sin(0.4), 6);
      expect(axis.z).toBeCloseTo(Math.sin(1.0), 6);
    });

    it("mappe maximumRadius et invalide le maillage avec l'état hérité", function () {
      const legacy = DetailedSensor.antenna(
        baseOptions(
          Object.assign({}, options, {
            maximumRadius: 500.0,
            zMax: undefined,
          }),
        ),
      );
      expect(legacy.zMax).toBe(500.0);
      expect(legacy.bounds.radius).toBeCloseTo(500.0 * Math.tan(v), 3);

      const sensor = DetailedSensor.antenna(baseOptions(options));
      expect(sensor.update(1000)).toBe(true);
      expect(sensor.getMesh().indices.length > 0).toBe(true);
      const version = sensor.getMeshVersion();
      sensor.lod = 0;
      expect(sensor.dirty).toBe(true);
      expect(sensor.update(1000)).toBe(true);
      expect(sensor.getMeshVersion()).toBeGreaterThan(version);
    });

    it("rejette les angles, compteurs, facteurs et bornes invalides", function () {
      expect(function () {
        DetailedSensor.antenna(
          baseOptions(Object.assign({}, options, { horizontalHalfAngle: 0.0 })),
        );
      }).toThrow();
      expect(function () {
        DetailedSensor.antenna(
          baseOptions(
            Object.assign({}, options, { verticalHalfAngle: HALF_PI }),
          ),
        );
      }).toThrow();
      expect(function () {
        DetailedSensor.antenna(
          baseOptions(Object.assign({}, options, { sideLobeCount: 1.5 })),
        );
      }).toThrow();
      expect(function () {
        DetailedSensor.antenna(
          baseOptions(Object.assign({}, options, { sideLobeRatio: 1.0 })),
        );
      }).toThrow();
      expect(function () {
        DetailedSensor.antenna(
          baseOptions(Object.assign({}, options, { frontToBackRatio: 0.0 })),
        );
      }).toThrow();
      expect(function () {
        DetailedSensor.antenna(
          baseOptions(Object.assign({}, options, { azimuth: NaN })),
        );
      }).toThrow();
      expect(function () {
        DetailedSensor.antenna({ horizontalHalfAngle: h });
      }).toThrow();
    });
  });

  describe("DetailedSensor.omni", function () {
    const v = Math.PI / 6.0;

    it("construit une bande azimuthale complète sous le plan local", function () {
      const sensor = DetailedSensor.omni(baseOptions({}));
      expect(sensor instanceof DetailedSensor).toBe(true);
      expect(sensor.verticalHalfAngle).toBeCloseTo(v, 6);
      expect(sensor.pattern.contours.length).toBe(1);
      expect(sensor.pattern.contours[0].length).toBe(4);
      expect(sensor.pattern.clockMin).toBe(0.0);
      expect(sensor.pattern.clockMax).toBeCloseTo(2.0 * Math.PI, 6);
      expect(sensor.pattern.elevationMin).toBeCloseTo(1e-6, 9);
      expect(sensor.pattern.elevationMax).toBeCloseTo(v, 6);
    });

    it("couvre tout l'azimut mais rejette les élévations hors bande", function () {
      const sensor = DetailedSensor.omni(baseOptions({ verticalHalfAngle: v }));
      expect(sensor.pattern.contains(0.5, 0.2)).toBe(true);
      expect(sensor.pattern.contains(5.9, 0.2)).toBe(true);
      expect(sensor.pattern.contains(Math.PI, v / 2.0)).toBe(true);
      expect(sensor.pattern.contains(0.5, 0.8)).toBe(false);
    });

    it("applique la même priorité de matrice et la passerelle de portée", function () {
      const translated = Matrix4.fromTranslation(new Cartesian3(1.0, 2.0, 3.0));
      const sensor = DetailedSensor.omni(
        baseOptions({
          modelMatrix: translated,
          azimuth: 0.8,
          tilt: 1.1,
        }),
      );
      expect(Matrix4.equals(sensor.modelMatrix, translated)).toBe(true);

      const legacy = DetailedSensor.omni(
        baseOptions({ maximumRadius: 500.0, zMax: undefined }),
      );
      expect(legacy.zMax).toBe(500.0);
      expect(legacy.bounds.radius).toBeCloseTo(
        500.0 / Math.tan(legacy.pattern.elevationMin),
        3,
      );
    });

    it("calcule un maillage et rejette les options invalides", function () {
      const sensor = DetailedSensor.omni(baseOptions({}));
      expect(sensor.update(1000)).toBe(true);
      expect(sensor.getMesh().indices.length > 0).toBe(true);

      expect(function () {
        DetailedSensor.omni(baseOptions({ verticalHalfAngle: 0.0 }));
      }).toThrow();
      expect(function () {
        DetailedSensor.omni(baseOptions({ verticalHalfAngle: HALF_PI }));
      }).toThrow();
      expect(function () {
        DetailedSensor.omni(baseOptions({ tilt: 0.0 }));
      }).toThrow();
      expect(function () {
        DetailedSensor.omni({});
      }).toThrow();
    });
  });
});
