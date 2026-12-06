import { getCesium } from "../src/cesium.js";
import {
  ATLAS_PROJECTION,
  DetailedSensor,
  SENSOR_TYPE,
} from "../src/core/DetailedSensor.js";
import { cylinderIntersectsSphere } from "../src/core/SensorBounds.js";
import { createSensorPattern } from "../src/core/SensorPattern.js";

describe("DetailedSensor (5 formes) & SensorBounds", function () {
  it("constructs all 5 sensor families with proper bounds and projection", function () {
    const conic = DetailedSensor.conic({
      id: "c1",
      outerHalfAngle: 0.35,
      innerHalfAngle: 0.05,
      zMax: 10000.0,
    });
    expect(conic.type).toBe(SENSOR_TYPE.CONIC);
    expect(conic.projection).toBe(ATLAS_PROJECTION.ANGULAR);
    expect(conic.bounds.radius).toBeGreaterThan(3000.0);

    const rect = DetailedSensor.rectangular({
      id: "r1",
      xHalfAngle: 0.3,
      yHalfAngle: 0.2,
      zMax: 12000.0,
    });
    expect(rect.type).toBe(SENSOR_TYPE.RECTANGULAR);
    expect(rect.bounds.radius).toBeGreaterThan(3500.0);

    const antenna = DetailedSensor.antenna({
      id: "a1",
      horizontalHalfAngle: Math.PI / 4,
      verticalHalfAngle: 0.4,
      sideLobeCount: 1,
      sideLobeRatio: 0.35,
      frontToBackRatio: 0.25,
      zMax: 25000.0,
      attenuationRadius: 12000.0,
    });
    expect(antenna.type).toBe(SENSOR_TYPE.ANTENNA);
    expect(antenna.attenuationRadius).toBe(12000.0);
    // Lobe principal (clock=0) et lobe arrière (clock=π) dans le motif
    expect(antenna.pattern.contains(0.0, Math.PI / 2 - 0.1)).toBe(true);
    expect(antenna.pattern.contains(Math.PI, Math.PI / 2 - 0.05)).toBe(true);

    const omni = DetailedSensor.omni({
      id: "o1",
      verticalHalfAngle: Math.PI / 6,
      zMax: 20000.0,
    });
    expect(omni.type).toBe(SENSOR_TYPE.OMNI);
    expect(omni.projection).toBe(ATLAS_PROJECTION.OCTAHEDRAL);
    expect(omni.bounds.radius).toBe(20000.0);
    expect(omni.bounds.maxDistance).toBeLessThan(30000.0);
    expect(omni.pattern.contains(1.23, 0.2)).toBe(true);
    expect(omni.pattern.contains(1.23, 1.0)).toBe(false);

    const arbitrary = new DetailedSensor({
      id: "p1",
      pattern: createSensorPattern([
        [
          { clock: 0.0, elevation: 0.3 },
          { clock: 1.5, elevation: 0.3 },
          { clock: 1.5, elevation: 1.2 },
          { clock: 0.0, elevation: 1.2 },
        ],
      ]),
      zMax: 5000.0,
    });
    expect(arbitrary.type).toBe(SENSOR_TYPE.ARBITRARY);
    expect(arbitrary.pattern.contains(0.75, 0.75)).toBe(true);
    expect(arbitrary.pattern.contains(2.5, 0.75)).toBe(false);

    for (const s of [conic, rect, antenna, omni, arbitrary]) {
      s.destroy();
      expect(s.isDestroyed()).toBe(true);
    }
  });

  it("rejects invalid angles, bounds, and LOD tiers", function () {
    expect(() =>
      DetailedSensor.conic({ outerHalfAngle: Math.PI / 2, zMax: 1000 }),
    ).toThrow();
    expect(() =>
      DetailedSensor.conic({
        outerHalfAngle: 0.3,
        innerHalfAngle: 0.3,
        zMax: 1000,
      }),
    ).toThrow();
    expect(() =>
      DetailedSensor.rectangular({ xHalfAngle: 0.2, yHalfAngle: 0.2 }),
    ).toThrow();
    expect(() =>
      DetailedSensor.omni({ verticalHalfAngle: 0.0, zMax: 1000 }),
    ).toThrow();
    expect(() =>
      DetailedSensor.conic({ outerHalfAngle: 0.3, zMax: 1000, lod: 5 }),
    ).toThrow();
  });

  it("updates modelMatrix in place and tracks version/dirty without recreation", function () {
    const { Cartesian3, Matrix4 } = getCesium();
    const sensor = DetailedSensor.conic({ outerHalfAngle: 0.3, zMax: 5000 });
    sensor.clearDirty();
    const v0 = sensor.version;
    expect(sensor.dirty).toBe(false);

    const nextMatrix = Matrix4.fromTranslation(
      new Cartesian3(1000.0, 2000.0, 3000.0),
    );
    sensor.setModelMatrix(nextMatrix);
    expect(sensor.dirty).toBe(true);
    expect(sensor.version).toBe(v0 + 1);
    expect(sensor.origin.x).toBe(1000.0);
    expect(sensor.origin.y).toBe(2000.0);
    expect(sensor.origin.z).toBe(3000.0);

    // Même matrice : pas d'invalidation inutile
    sensor.clearDirty();
    sensor.setModelMatrix(nextMatrix);
    expect(sensor.dirty).toBe(false);
    sensor.destroy();
  });

  it("rasterizes pattern masks for both angular and octahedral projections and tests BDV", function () {
    const omni = DetailedSensor.omni({
      verticalHalfAngle: Math.PI / 4,
      zMax: 1000.0,
    });
    const octMask = omni.pattern.rasterizeMask(32, 32, "octahedral");
    let insideCount = 0;
    for (let i = 0; i < octMask.length; i++) {
      insideCount += octMask[i];
    }
    expect(insideCount).toBeGreaterThan(50);
    expect(insideCount).toBeLessThan(octMask.length);

    const conic = DetailedSensor.conic({ outerHalfAngle: 0.4, zMax: 1000.0 });
    expect(
      cylinderIntersectsSphere(conic.bounds, { x: 0, y: 0, z: 500 }, 10),
    ).toBe(true);
    expect(
      cylinderIntersectsSphere(conic.bounds, { x: 0, y: 0, z: 1500 }, 10),
    ).toBe(false);
    expect(
      cylinderIntersectsSphere(
        conic.bounds,
        { x: conic.bounds.radius + 100, y: 0, z: 500 },
        10,
      ),
    ).toBe(false);

    omni.destroy();
    conic.destroy();
  });

  it("constructs all 6 extended RF antenna factories (beamforming 5G, parabolic FH, bidirectional, yagi, cardioid, fromRadiationPattern)", function () {
    const { Cartesian3 } = getCesium();
    const deg = (d) => (d * Math.PI) / 180.0;

    // 1. Antenne 5G beamforming — gabarit balayant les orientations maximales asymétriques
    const bf = DetailedSensor.beamforming({
      id: "bf-5g",
      maxHorizontalScan: deg(60),
      maxVerticalScanUp: deg(10),
      maxVerticalScanDown: deg(20),
      beamHorizontalHalfAngle: deg(6),
      beamVerticalHalfAngle: deg(4),
      frontToBackRatio: 0.15,
      zMax: 15000,
    });
    expect(bf.type).toBe(SENSOR_TYPE.BEAMFORMING);
    expect(bf.projection).toBe(ATLAS_PROJECTION.ANGULAR);
    expect(bf.effectiveHorizontalHalfAngle).toBeCloseTo(deg(66), 4);
    expect(bf.effectiveVerticalHalfAngle).toBeCloseTo(deg(19), 4);
    expect(bf.effectiveTilt).toBeLessThan(bf.tilt); // dépointage bas > haut
    expect(bf.pattern.contains(deg(62), Math.PI / 2 - deg(5))).toBe(true);
    expect(bf.pattern.contains(deg(80), Math.PI / 2 - deg(5))).toBe(false);
    expect(bf.pattern.contains(Math.PI, Math.PI / 2 - deg(1))).toBe(true);

    // 2. Parabole / Faisceau Hertzien (FH) en mode point-à-point (origin -> target)
    const siteA = Cartesian3.fromDegrees(6.0, 45.0, 1200.0);
    const siteB = Cartesian3.fromDegrees(6.1, 45.0, 1500.0);
    const fh = DetailedSensor.parabolic({
      id: "fh-link",
      origin: siteA,
      target: siteB,
      beamHalfAngle: deg(1.5),
      sideLobeHalfAngle: deg(5),
    });
    expect(fh.type).toBe(SENSOR_TYPE.PARABOLIC);
    expect(fh.projection).toBe(ATLAS_PROJECTION.ANGULAR);
    expect(fh.linkDistance).toBeGreaterThan(7000);
    expect(fh.zMax).toBeCloseTo(fh.linkDistance, 2);
    expect(fh.pattern.contains(0.0, Math.PI / 2 - deg(1.0))).toBe(true);
    expect(fh.pattern.contains(0.0, Math.PI / 2 - deg(3.5))).toBe(true); // anneau secondaire
    expect(fh.pattern.contains(0.0, Math.PI / 2 - deg(10.0))).toBe(false);

    // Mode parabole satellite visant vers le ciel (tilt positif ou horizontal = 0)
    const sat = DetailedSensor.parabolic({
      id: "sat-up",
      azimuth: deg(180),
      tilt: deg(35),
      beamHalfAngle: deg(1.0),
      zMax: 50000,
    });
    expect(sat.tilt).toBeCloseTo(deg(35), 4);
    const horiz = DetailedSensor.parabolic({
      id: "fh-horiz",
      tilt: 0.0,
      zMax: 10000,
    });
    expect(horiz.tilt).toBe(0.0);

    // 3. Antenne bi-directionnelle (dos-à-dos 180°, projection octaédrique)
    const bi = DetailedSensor.bidirectional({
      id: "tunnel-bi",
      horizontalHalfAngle: deg(30),
      verticalHalfAngle: deg(20),
      lobeSeparation: Math.PI,
      zMax: 4000,
    });
    expect(bi.type).toBe(SENSOR_TYPE.BIDIRECTIONAL);
    expect(bi.projection).toBe(ATLAS_PROJECTION.OCTAHEDRAL);
    expect(bi.pattern.contains(0.0, deg(10))).toBe(true);
    expect(bi.pattern.contains(Math.PI, deg(10))).toBe(true);
    expect(bi.pattern.contains(Math.PI / 2, deg(10))).toBe(false);

    // 4. Antenne Yagi
    const yagi = DetailedSensor.yagi({
      id: "pmr-yagi",
      zMax: 12000,
    });
    expect(yagi.type).toBe(SENSOR_TYPE.YAGI);
    expect(yagi.sideLobeCount).toBe(2);
    expect(yagi.pattern.contains(0.0, Math.PI / 2 - deg(10))).toBe(true);
    expect(yagi.pattern.contains(Math.PI, Math.PI / 2 - deg(2))).toBe(true);

    // 5. Antenne cardioïde large (> 180° -> octaédrique avec encoche arrière)
    const card = DetailedSensor.cardioid({
      id: "fm-cardioid",
      horizontalHalfAngle: deg(130),
      verticalHalfAngle: deg(25),
      zMax: 30000,
    });
    expect(card.type).toBe(SENSOR_TYPE.CARDIOID);
    expect(card.projection).toBe(ATLAS_PROJECTION.OCTAHEDRAL);
    expect(card.pattern.contains(0.0, deg(15))).toBe(true);
    expect(card.pattern.contains(deg(110), deg(5))).toBe(true);
    expect(card.pattern.contains(Math.PI, deg(10))).toBe(false); // encoche arrière

    // 6. Diagramme constructeur mesuré H + V (ex. table MSI à 360° avec 2 lobes)
    const hTable = [];
    for (let a = 0; a < 360; a += 10) {
      const inMain = a <= 30 || a >= 330;
      const inOpp = a >= 160 && a <= 200;
      hTable.push({
        angle: deg(a),
        attenuationDb: inMain ? -1.0 : inOpp ? -2.0 : -18.0,
      });
    }
    const vTable = [
      { angle: deg(-20), attenuationDb: -12.0 },
      { angle: deg(-10), attenuationDb: -2.0 },
      { angle: 0.0, attenuationDb: 0.0 },
      { angle: deg(10), attenuationDb: -2.0 },
      { angle: deg(20), attenuationDb: -12.0 },
    ];
    const msi = DetailedSensor.fromRadiationPattern({
      id: "msi-dual",
      horizontalPattern: hTable,
      verticalPattern: vTable,
      cutoffDb: -3.0,
      zMax: 18000,
    });
    expect(msi.type).toBe(SENSOR_TYPE.RADIATION_PATTERN);
    expect(msi.projection).toBe(ATLAS_PROJECTION.OCTAHEDRAL);
    expect(msi.pattern.contains(0.0, deg(5))).toBe(true);
    expect(msi.pattern.contains(Math.PI, deg(5))).toBe(true);
    expect(msi.pattern.contains(Math.PI / 2, deg(5))).toBe(false);

    // 7. Projection explicite exposée sur le constructeur générique
    const customOct = new DetailedSensor({
      id: "custom-oct",
      pattern: createSensorPattern([
        [
          { clock: 0.0, elevation: 0.05 },
          { clock: 2.0, elevation: 0.05 },
          { clock: 2.0, elevation: 0.5 },
          { clock: 0.0, elevation: 0.5 },
        ],
      ]),
      projection: ATLAS_PROJECTION.OCTAHEDRAL,
      zMax: 5000,
    });
    expect(customOct.projection).toBe(ATLAS_PROJECTION.OCTAHEDRAL);
    expect(
      () =>
        new DetailedSensor({
          pattern: customOct.pattern,
          projection: "cylindrical",
          zMax: 5000,
        }),
    ).toThrow();

    for (const s of [bf, fh, sat, horiz, bi, yagi, card, msi, customOct]) {
      s.destroy();
      expect(s.isDestroyed()).toBe(true);
    }
  });

  it("constructs conic wedge, elliptical, fanBeam/sar, torus, lidar, and dome sensors", function () {
    const wedge = DetailedSensor.conic({
      id: "wedge",
      outerHalfAngle: Math.PI / 4,
      minimumClockAngle: 0.2,
      maximumClockAngle: 1.4,
      zMax: 5000,
    });
    expect(wedge.type).toBe(SENSOR_TYPE.CONIC);
    expect(wedge.pattern.contains(0.8, Math.PI / 3)).toBe(true);
    expect(wedge.pattern.contains(2.5, Math.PI / 3)).toBe(false);

    const elliptical = DetailedSensor.elliptical({
      id: "ellip",
      xHalfAngle: 0.5,
      yHalfAngle: 0.2,
      zMax: 4000,
    });
    expect(elliptical.type).toBe(SENSOR_TYPE.ELLIPTICAL);
    expect(elliptical.pattern.contains(0.0, Math.PI / 2 - 0.4)).toBe(true);
    expect(elliptical.pattern.contains(Math.PI / 2, Math.PI / 2 - 0.4)).toBe(
      false,
    );

    const sar = DetailedSensor.sar({
      id: "sar-1",
      horizontalHalfAngle: 0.05,
      verticalHalfAngle: 0.6,
      innerVerticalHalfAngle: 0.2,
      zMax: 8000,
    });
    expect(sar.type).toBe(SENSOR_TYPE.FAN_BEAM);
    expect(sar.pattern.contains(0.0, Math.PI / 2 - 0.4)).toBe(true);
    expect(sar.pattern.contains(0.0, Math.PI / 2 - 0.05)).toBe(false);

    const torus = DetailedSensor.torus({
      id: "torus-1",
      verticalHalfAngle: 0.25,
      zMax: 3000,
    });
    expect(torus.type).toBe(SENSOR_TYPE.TORUS);
    expect(torus.projection).toBe(ATLAS_PROJECTION.OCTAHEDRAL);
    expect(torus.pattern.contains(1.0, 0.0)).toBe(true);
    expect(torus.pattern.contains(1.0, -0.15)).toBe(true);
    expect(torus.pattern.contains(1.0, 0.5)).toBe(false);
    const torusMask = torus.pattern.rasterizeMask(
      32,
      32,
      ATLAS_PROJECTION.OCTAHEDRAL,
    );
    expect(torusMask.some((v) => v === 1)).toBe(true);

    const lidar = DetailedSensor.lidar({
      id: "lidar-1",
      lowerHalfAngle: 0.26,
      upperHalfAngle: 0.26,
      zMax: 200,
    });
    expect(lidar.type).toBe(SENSOR_TYPE.LIDAR);
    expect(lidar.pattern.contains(0.0, -0.2)).toBe(true);

    const dome = DetailedSensor.dome({
      id: "dome-1",
      outerHalfAngle: Math.PI,
      zMax: 1000,
    });
    expect(dome.type).toBe(SENSOR_TYPE.DOME);
    expect(dome.projection).toBe(ATLAS_PROJECTION.OCTAHEDRAL);
    expect(dome.bounds.minimum.z).toBeLessThan(0);

    for (const s of [wedge, elliptical, sar, torus, lidar, dome]) {
      s.destroy();
    }

    const pair = DetailedSensor.scanningPair({
      id: "radar-pair",
      zMax: 2500,
    });
    expect(pair.fieldOfRegard.type).toBe(SENSOR_TYPE.TORUS);
    expect(pair.fieldOfView.type).toBe(SENSOR_TYPE.RECTANGULAR);
    const prevVer = pair.fieldOfView._version;
    pair.updateScan(0.75, 0.1);
    expect(pair.fieldOfView._version).toBeGreaterThan(prevVer);
    pair.destroy();
    expect(pair.fieldOfRegard.isDestroyed()).toBe(true);
    expect(pair.fieldOfView.isDestroyed()).toBe(true);
  });
});
