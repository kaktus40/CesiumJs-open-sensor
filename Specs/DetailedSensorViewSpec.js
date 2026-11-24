import { Cartesian3, ConstantProperty, Matrix3, Matrix4 } from "cesium";
import { DetailedSensor } from "../src/core/DetailedSensor.js";
import { SensorManager } from "../src/core/SensorManager.js";

const HALF_PI = Math.PI / 2.0;

function makeSensor(options = {}) {
  return new DetailedSensor(
    Object.assign(
      {
        conic: { elevationMin: 0.2, elevationMax: HALF_PI - 1e-6 },
        zMin: 0.0,
        zMax: 1000.0,
        modelMatrix: Matrix4.IDENTITY,
        lod: 2,
      },
      options,
    ),
  );
}

function sphereDescriptor(id, center, radius) {
  return {
    id: id,
    kind: "ellipsoid",
    inverseMatrix: Matrix4.fromTranslation(
      new Cartesian3(-center.x, -center.y, -center.z),
    ),
    radii: new Cartesian3(radius, radius, radius),
    boundingSphere: { center: center, radius: radius },
  };
}

describe("DetailedSensor.viewOf", function () {
  it("returns a view for a point inside the angular pattern and z bounds", function () {
    const sensor = makeSensor();
    const view = sensor.viewOf(new Cartesian3(0.0, 0.0, 500.0));
    expect(view).not.toBeNull();
    expect(view.sensor).toBe(sensor);
    expect(view.inVolume).toBe(true);
    expect(view.occluded).toBe(false);
    expect(view.occludedBy).toBeNull();
    expect(view.distance).toBeCloseTo(1000.0, 3);
  });

  it("returns null for a hidden sensor", function () {
    const sensor = makeSensor({ show: false });
    expect(sensor.show).toBe(false);
    expect(sensor.viewOf(new Cartesian3(0.0, 0.0, 500.0))).toBeNull();
  });

  it("returns null outside the angular pattern", function () {
    const sensor = makeSensor();
    const elevation = 0.1; // sous élévationMin = 0.2
    const target = new Cartesian3(
      500.0 * Math.cos(elevation),
      0.0,
      500.0 * Math.sin(elevation),
    );
    expect(sensor.viewOf(target)).toBeNull();
  });

  it("returns null outside zMin / zMax", function () {
    const sensor = makeSensor({ zMax: 1000.0 });
    expect(sensor.viewOf(new Cartesian3(0.0, 0.0, 1200.0))).toBeNull();

    const elevated = makeSensor({ zMin: 100.0, zMax: 1000.0 });
    expect(elevated.viewOf(new Cartesian3(0.0, 0.0, 50.0))).toBeNull();
    expect(elevated.viewOf(new Cartesian3(0.0, 0.0, 500.0))).not.toBeNull();
  });

  it("reports the first entity occluder of V", function () {
    const sensor = makeSensor();
    sensor.setOccluders([
      sphereDescriptor("wall", new Cartesian3(0.0, 0.0, 400.0), 100.0),
    ]);
    const target = new Cartesian3(0.0, 0.0, 800.0);

    expect(sensor.viewOf(target)).toBeNull();
    const view = sensor.viewOf(target, { includeOccludedVolume: true });
    expect(view).not.toBeNull();
    expect(view.inVolume).toBe(true);
    expect(view.occluded).toBe(true);
    expect(view.occludedBy.kind).toBe("entity");
    expect(view.occludedBy.id).toBe("wall");
    expect(view.occludedBy.distance).toBeCloseTo(300.0, 3);
    expect(view.distance).toBeCloseTo(view.occludedBy.distance, 6);
  });

  it("does not truncate V before the first hit", function () {
    const sensor = makeSensor();
    sensor.setOccluders([
      sphereDescriptor("wall", new Cartesian3(0.0, 0.0, 400.0), 100.0),
    ]);
    const view = sensor.viewOf(new Cartesian3(0.0, 0.0, 200.0));
    expect(view).not.toBeNull();
    expect(view.occluded).toBe(false);
    expect(view.distance).toBeCloseTo(300.0, 3);
  });

  it("never treats the target as its own occluder", function () {
    const sensor = makeSensor();
    sensor.setOccluders([
      sphereDescriptor("wall", new Cartesian3(0.0, 0.0, 400.0), 100.0),
    ]);
    const target = {
      id: "wall",
      position: new ConstantProperty(new Cartesian3(0.0, 0.0, 800.0)),
    };
    const view = sensor.viewOf(target);
    expect(view).not.toBeNull();
    expect(view.occluded).toBe(false);
  });

  it("applies the ellipsoid flag from the manager", function () {
    const matrix = Matrix4.fromRotationTranslation(
      Matrix3.fromRotationX(Math.PI),
      new Cartesian3(0.0, 0.0, 300.0),
    );
    const sensor = makeSensor({ modelMatrix: matrix, zMax: 500.0 });
    const target = new Cartesian3(0.0, 0.0, 50.0);
    const inverseRadii = new Cartesian3(0.01, 0.01, 0.01);

    const active = sensor.viewOf(target, { inverseRadii });
    expect(active).toBeNull();
    const included = sensor.viewOf(target, {
      inverseRadii: inverseRadii,
      includeOccludedVolume: true,
    });
    expect(included.occludedBy.kind).toBe("ellipsoid");

    sensor.setOcclusionOptions({ ellipsoid: false });
    const disabled = sensor.viewOf(target, { inverseRadii });
    expect(disabled).not.toBeNull();
    expect(disabled.occluded).toBe(false);
  });

  it("reuses the candidate scan without recomputing the mesh", function () {
    const sensor = makeSensor();
    sensor.setOccluders([
      sphereDescriptor("wall", new Cartesian3(0.0, 0.0, 400.0), 100.0),
    ]);
    expect(sensor.getMesh().indices.length).toBe(0);
    sensor.viewOf(new Cartesian3(0.0, 0.0, 200.0));
    expect(sensor.getMesh().indices.length).toBe(0);
    expect(sensor._scan !== undefined).toBe(true);
    expect(sensor.update(1000)).toBe(true);
    expect(sensor.getMesh().indices.length > 0).toBe(true);
  });
});

describe("SensorManager occlusion flags", function () {
  it("transmits its global booleans to managed sensors", function () {
    const manager = new SensorManager({
      ellipsoid: false,
      terrain: true,
      tiles3D: false,
    });
    const matrix = Matrix4.fromRotationTranslation(
      Matrix3.fromRotationX(Math.PI),
      new Cartesian3(0.0, 0.0, 300.0),
    );
    const sensor = makeSensor({ modelMatrix: matrix, zMax: 500.0 });
    manager.addSensor(sensor);

    const inverseRadii = new Cartesian3(0.01, 0.01, 0.01);
    const view = sensor.viewOf(new Cartesian3(0.0, 0.0, 50.0), {
      inverseRadii: inverseRadii,
    });
    expect(view).not.toBeNull();
    expect(view.occluded).toBe(false);

    manager.setEllipsoidOcclusion(true);
    expect(
      sensor.viewOf(new Cartesian3(0.0, 0.0, 50.0), { inverseRadii }),
    ).toBeNull();
    manager.destroy();
  });
});

describe("SensorManager requêtes unifiées", function () {
  it("interroge plusieurs senseurs détaillés et trie les vues par distance", function () {
    const manager = new SensorManager();
    const proche = makeSensor({ id: "proche", zMax: 800.0 });
    const lointain = makeSensor({ id: "lointain", zMax: 1200.0 });
    const aveugle = makeSensor({ id: "aveugle", zMax: 400.0 });
    manager.addSensor(proche);
    manager.addSensor(lointain);
    manager.addSensor(aveugle);

    const target = new Cartesian3(0.0, 0.0, 500.0);
    const views = manager
      .getSensors()
      .map(function (sensor) {
        return sensor.viewOf(target);
      })
      .filter(function (view) {
        return view !== null;
      })
      .sort(function (a, b) {
        return a.distance - b.distance;
      });

    // `viewOf` porte directement la distance et l'appartenance à V : les vues
    // des senseurs visibles sont triables sans requête globale supplémentaire.
    expect(views.length).toBe(2);
    expect(views[0].sensor.id).toBe("proche");
    expect(views[0].distance).toBeCloseTo(800.0, 3);
    expect(views[0].inVolume).toBe(true);
    expect(views[1].sensor.id).toBe("lointain");
    expect(views[1].distance).toBeCloseTo(1200.0, 3);
    expect(views[1].inVolume).toBe(true);
    manager.destroy();
  });

  it("applique includeOccludedVolume aux vues des senseurs détaillés", function () {
    const manager = new SensorManager();
    const sensor = makeSensor();
    manager.addSensor(sensor);
    sensor.setOccluders([
      sphereDescriptor("wall", new Cartesian3(0.0, 0.0, 400.0), 100.0),
    ]);
    const target = new Cartesian3(0.0, 0.0, 800.0);

    expect(sensor.viewOf(target)).toBeNull();
    const views = manager
      .getSensors()
      .map(function (managed) {
        return managed.viewOf(target, { includeOccludedVolume: true });
      })
      .filter(function (view) {
        return view !== null;
      });
    expect(views.length).toBe(1);
    expect(views[0].inVolume).toBe(true);
    expect(views[0].occludedBy.id).toBe("wall");
    manager.destroy();
  });
});

describe("DetailedSensor.viewOf avec antenne et omni", function () {
  const h = Math.PI / 3.0;
  const v = (32.5 * Math.PI) / 180.0;
  const sideCenter = h + 1e-3 + h * 0.35;

  function targetAt(clock, elevation, distance) {
    return new Cartesian3(
      distance * Math.cos(elevation) * Math.cos(clock),
      distance * Math.cos(elevation) * Math.sin(clock),
      distance * Math.sin(elevation),
    );
  }

  function makeAntenna(extra = {}) {
    return DetailedSensor.antenna(
      Object.assign(
        {
          horizontalHalfAngle: h,
          verticalHalfAngle: v,
          zMin: 0.0,
          zMax: 1000.0,
          modelMatrix: Matrix4.IDENTITY,
          lod: 2,
        },
        extra,
      ),
    );
  }

  it("donne une vue dans chaque lobe d'une antenne", function () {
    const sensor = makeAntenna();
    const views = [
      sensor.viewOf(targetAt(0.2, HALF_PI - v / 2.0, 500.0)),
      sensor.viewOf(targetAt(sideCenter, HALF_PI - (v * 0.35) / 2.0, 500.0)),
      sensor.viewOf(
        targetAt(2.0 * Math.PI - sideCenter, HALF_PI - (v * 0.35) / 2.0, 500.0),
      ),
      sensor.viewOf(targetAt(Math.PI, HALF_PI - (v * 0.25) / 2.0, 500.0)),
    ];
    views.forEach(function (view) {
      expect(view).not.toBeNull();
      expect(view.sensor).toBe(sensor);
      expect(view.inVolume).toBe(true);
      expect(view.distance).toBeGreaterThan(0.0);
    });
  });

  it("rejette les directions entre lobes et hors des bornes Z", function () {
    const sensor = makeAntenna();
    expect(
      sensor.viewOf(targetAt(h + 5e-4, HALF_PI - (v * 0.35) / 2.0, 500.0)),
    ).toBeNull();
    expect(sensor.viewOf(targetAt(2.5, HALF_PI - v / 2.0, 500.0))).toBeNull();
    expect(sensor.viewOf(targetAt(0.2, HALF_PI - v / 2.0, 1200.0))).toBeNull();
  });

  it("donne une vue omnidirectionnelle sur tout l'azimut", function () {
    const sensor = DetailedSensor.omni({
      zMin: 0.0,
      zMax: 1000.0,
      modelMatrix: Matrix4.IDENTITY,
      lod: 2,
    });
    const proche = sensor.viewOf(targetAt(1.0, 0.25, 500.0));
    const oppose = sensor.viewOf(targetAt(5.9, 0.25, 500.0));
    expect(proche).not.toBeNull();
    expect(oppose).not.toBeNull();
    expect(proche.inVolume).toBe(true);
    expect(oppose.inVolume).toBe(true);
    expect(sensor.viewOf(targetAt(1.0, 0.8, 500.0))).toBeNull();
    expect(sensor.viewOf(new Cartesian3(100.0, 0.0, -50.0))).toBeNull();
  });
});
