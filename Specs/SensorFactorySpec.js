import {
  Cartesian3,
  Color,
  ConstantProperty,
  JulianDate,
  Matrix4,
  Quaternion,
} from "cesium";
import { DetailedSensorGraphics } from "../src/dataSources/DetailedSensorGraphics.js";
import {
  createSensorFromGraphics,
  resolveSensorType,
  sensorModelMatrix,
  sensorSignature,
} from "../src/core/SensorFactory.js";
import { DetailedSensor } from "../src/core/DetailedSensor.js";
import {
  AntennaDetailedSensor,
  ConicDetailedSensor,
  OmniDetailedSensor,
  RectangularDetailedSensor,
} from "../src/core/SensorTypes.js";

const time = JulianDate.now();

function graphics(options) {
  return new DetailedSensorGraphics(
    Object.assign({ zMin: 0.0, zMax: 1000.0 }, options),
  );
}

describe("SensorFactory", function () {
  it("infers the sensor type from the declared properties", function () {
    expect(resolveSensorType(graphics({ outerHalfAngle: 0.3 }), time)).toBe(
      "conic",
    );
    expect(
      resolveSensorType(graphics({ xHalfAngle: 0.3, yHalfAngle: 0.2 }), time),
    ).toBe("rectangular");
    expect(
      resolveSensorType(
        graphics({
          contours: [
            [
              { clock: 0, elevation: 1 },
              { clock: 1, elevation: 1 },
              { clock: 1, elevation: 0.5 },
            ],
          ],
        }),
        time,
      ),
    ).toBe("detailed");
    expect(resolveSensorType(graphics({ type: "CONIC" }), time)).toBe("conic");
    expect(
      resolveSensorType(graphics({ horizontalHalfAngle: 0.8 }), time),
    ).toBe("antenna");
    expect(resolveSensorType(graphics({ verticalHalfAngle: 0.4 }), time)).toBe(
      "antenna",
    );
    expect(
      resolveSensorType(
        graphics({ type: "omni", verticalHalfAngle: 0.4 }),
        time,
      ),
    ).toBe("omni");
    expect(
      resolveSensorType(
        graphics({
          contours: [
            [
              { clock: 0, elevation: 1 },
              { clock: 1, elevation: 1 },
              { clock: 1, elevation: 0.5 },
            ],
          ],
          horizontalHalfAngle: 0.8,
        }),
        time,
      ),
    ).toBe("detailed");
    expect(
      resolveSensorType(
        graphics({
          xHalfAngle: 0.4,
          yHalfAngle: 0.2,
          horizontalHalfAngle: 0.8,
        }),
        time,
      ),
    ).toBe("rectangular");
  });

  it("rejects an unknown explicit type", function () {
    expect(function () {
      resolveSensorType(graphics({ type: "spherical" }), time);
    }).toThrow();
  });

  it("builds the entity model matrix from its position", function () {
    const position = new Cartesian3(10.0, 20.0, 30.0);
    const matrix = sensorModelMatrix(
      { position: new ConstantProperty(position) },
      time,
    );
    expect(Matrix4.getTranslation(matrix, new Cartesian3()).x).toBe(10);
    expect(Matrix4.getTranslation(matrix, new Cartesian3()).z).toBe(30);
  });

  it("conserve l'orientation quaternion de l'entité", function () {
    const orientation = Quaternion.fromAxisAngle(
      Cartesian3.UNIT_X,
      Math.PI / 2.0,
    );
    const matrix = sensorModelMatrix(
      {
        position: new ConstantProperty(new Cartesian3(10.0, 20.0, 30.0)),
        orientation: new ConstantProperty(orientation),
      },
      time,
    );
    const axis = Matrix4.getColumn(matrix, 2, new Cartesian3());
    expect(axis.x).toBeCloseTo(0.0, 10);
    expect(axis.y).toBeCloseTo(-1.0, 10);
    expect(axis.z).toBeCloseTo(0.0, 10);
  });

  it("creates each specialized sensor from graphics", function () {
    const conic = createSensorFromGraphics(
      graphics({ outerHalfAngle: 0.3, zMax: undefined, maximumRadius: 500.0 }),
      time,
    );
    expect(conic instanceof ConicDetailedSensor).toBe(true);
    expect(conic.zMax).toBe(500.0);
    expect(conic.bounds.radius).toBeGreaterThan(0);

    const rectangle = createSensorFromGraphics(
      graphics({ xHalfAngle: 0.4, yHalfAngle: 0.2 }),
      time,
    );
    expect(rectangle instanceof RectangularDetailedSensor).toBe(true);
    expect(rectangle.update(1000)).toBe(true);

    const detailed = createSensorFromGraphics(
      graphics({
        contours: [
          [
            { clock: 0.0, elevation: 0.4 },
            { clock: 2.0 * Math.PI, elevation: 0.4 },
            { clock: 2.0 * Math.PI, elevation: 0.9 },
            { clock: 0.0, elevation: 0.9 },
          ],
        ],
      }),
      time,
    );
    expect(detailed instanceof DetailedSensor).toBe(true);
    expect(detailed.pattern.elevationMin).toBeCloseTo(0.4, 6);
  });

  it("crée les senseurs antenna et omni depuis les graphiques", function () {
    const antenna = createSensorFromGraphics(
      graphics({
        type: "antenna",
        horizontalHalfAngle: 0.8,
        verticalHalfAngle: 0.4,
        sideLobeCount: 2,
        sideLobeRatio: 0.3,
        frontToBackRatio: 0.2,
        maximumRadius: 500.0,
        zMax: undefined,
      }),
      time,
    );
    expect(antenna instanceof AntennaDetailedSensor).toBe(true);
    expect(antenna.sideLobeCount).toBe(2);
    expect(antenna.zMax).toBe(500.0);
    expect(antenna.update(1000)).toBe(true);

    const omni = createSensorFromGraphics(
      graphics({ type: "omni", verticalHalfAngle: 0.3 }),
      time,
    );
    expect(omni instanceof OmniDetailedSensor).toBe(true);
    expect(omni.pattern.elevationMax).toBeCloseTo(0.3, 6);
    expect(omni.update(1000)).toBe(true);
  });

  it("transmet le liseré déclaratif au senseur", function () {
    const g = graphics({
      outerHalfAngle: 0.3,
      showIntersection: true,
      intersectionColor: Color.RED,
      intersectionWidth: 3.5,
    });
    const sensor = createSensorFromGraphics(g, time);
    expect(sensor.showIntersection).toBe(true);
    expect(sensor.intersectionWidth).toBe(3.5);
    expect(sensor.intersectionColor.red).toBe(1.0);

    const before = sensorSignature(g, time, undefined);
    g.intersectionWidth = 5.0;
    expect(sensorSignature(g, time, undefined)).not.toBe(before);
  });

  it("skips hidden sensors and incomplete contours", function () {
    expect(
      createSensorFromGraphics(
        graphics({ outerHalfAngle: 0.3, show: false }),
        time,
      ),
    ).toBeNull();
    expect(createSensorFromGraphics(graphics({}), time)).toBeNull();
    expect(createSensorFromGraphics(undefined, time)).toBeNull();
  });

  it("exposes a deterministic signature sensitive to inputs", function () {
    const g = graphics({ outerHalfAngle: 0.3 });
    const entity = { id: "s" };
    const before = sensorSignature(g, time, entity);
    expect(sensorSignature(g, time, entity)).toBe(before);
    g.zMax = 2000.0;
    expect(sensorSignature(g, time, entity)).not.toBe(before);
  });

  it("signe les paramètres de lobes et le type omni", function () {
    const entity = { id: "s" };
    const g = graphics({
      type: "antenna",
      horizontalHalfAngle: 0.8,
      verticalHalfAngle: 0.4,
      sideLobeCount: 1,
      sideLobeRatio: 0.35,
      frontToBackRatio: 0.25,
    });
    const before = sensorSignature(g, time, entity);
    expect(sensorSignature(g, time, entity)).toBe(before);
    g.sideLobeCount = 2;
    expect(sensorSignature(g, time, entity)).not.toBe(before);
    const avecDeuxLobes = sensorSignature(g, time, entity);
    g.verticalHalfAngle = 0.5;
    const avecVertical = sensorSignature(g, time, entity);
    expect(avecVertical).not.toBe(avecDeuxLobes);
    g.type = "omni";
    expect(sensorSignature(g, time, entity)).not.toBe(avecVertical);
  });
});
