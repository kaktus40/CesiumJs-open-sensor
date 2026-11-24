import {
  SIMULATION,
  buildingLocalCoordinates,
  generatePylons,
  normalizeDegrees,
  normalizePylonCount,
  segmentBuildingHitT,
  segmentIntersectsBox,
  segmentIntersectsBuilding,
  selectBuildingPlacement,
} from "../prototype/simulation.js";

describe("prototype simulation generation", function () {
  it("generates 100 pylons and 100 sensors inside the 100 km disc", function () {
    const pylons = generatePylons();

    expect(pylons.length).toBe(SIMULATION.pylonCount);

    let sensorCount = 0;
    for (const pylon of pylons) {
      expect(pylon.distance <= SIMULATION.discRadius + 1e-6).toBe(true);
      expect(pylon.sensors.length).toBe(SIMULATION.sensorsPerPylon);
      sensorCount += pylon.sensors.length;
    }

    expect(sensorCount).toBe(
      SIMULATION.pylonCount * SIMULATION.sensorsPerPylon,
    );

    const halfAngleDeg = (SIMULATION.sensorHalfAngleRad * 180) / Math.PI;
    expect(halfAngleDeg).toBeCloseTo(60, 12);
  });

  it("generates the requested number of pylons", function () {
    const pylons = generatePylons(SIMULATION.seed, 37);

    expect(pylons.length).toBe(37);
    expect(
      pylons.reduce((total, pylon) => total + pylon.sensors.length, 0),
    ).toBe(37 * SIMULATION.sensorsPerPylon);
  });

  it("normalizes requested pylon counts", function () {
    expect(normalizePylonCount(null)).toBe(SIMULATION.pylonCount);
    expect(normalizePylonCount("abc")).toBe(SIMULATION.pylonCount);
    expect(normalizePylonCount(0)).toBe(1);
    expect(normalizePylonCount(-12)).toBe(1);
    expect(normalizePylonCount(42.8)).toBe(42);
    expect(normalizePylonCount(SIMULATION.maxPylonCount + 1)).toBe(
      SIMULATION.maxPylonCount,
    );
  });

  it("aims each sensor at the disc center within ±10° and tilts +5° or -5°", function () {
    const pylons = generatePylons();

    for (const pylon of pylons) {
      expect(pylon.sensors.length).toBe(1);
      const sensor = pylon.sensors[0];
      const centerAzimuthDeg = normalizeDegrees(pylon.bearingDeg + 180.0);
      let delta = Math.abs(sensor.azimuthDeg - centerAzimuthDeg);
      if (delta > 180.0) {
        delta = 360.0 - delta;
      }

      expect(delta).toBeLessThanOrEqual(SIMULATION.sensorAimingToleranceDeg);
      expect(Math.abs(sensor.tiltDeg)).toBe(5);
    }
  });

  it("is deterministic for a fixed seed", function () {
    const first = generatePylons(42);
    const second = generatePylons(42);

    expect(first[0].east).toBe(second[0].east);
    expect(first[0].north).toBe(second[0].north);
    expect(first[0].sensors[0].azimuthDeg).toBe(
      second[0].sensors[0].azimuthDeg,
    );
    expect(first[0].sensors[0].tiltDeg).toBe(second[0].sensors[0].tiltDeg);
    expect(first[0].sensors[0].type).toBe(second[0].sensors[0].type);
  });

  it("migre un seul pylône témoin vers le type antenna", function () {
    const pylons = generatePylons();
    const types = pylons.map((pylon) => pylon.sensors[0].type);
    expect(types.filter((type) => type === "antenna").length).toBe(1);
    expect(types[0]).toBe("antenna");
    expect(types.slice(1).every((type) => type === "conic")).toBe(true);
    expect(SIMULATION.antennaVerticalHalfAngleRad).toBeCloseTo(
      (32.5 * Math.PI) / 180.0,
      12,
    );
    expect(SIMULATION.antennaSideLobeCount).toBe(1);
  });

  it("places a 150 km wall that blocks at least one pylon", function () {
    const pylons = generatePylons();
    const building = selectBuildingPlacement(pylons);

    expect(building.width).toBe(SIMULATION.buildingWidth);
    expect(building.width).toBe(150000);
    expect(building.height).toBe(SIMULATION.buildingHeight);
    expect(building.distance <= SIMULATION.discRadius).toBe(true);
    expect(building.blockedSensors > 0).toBe(true);

    const blocked = pylons.filter((pylon) => {
      if (pylon.distance > SIMULATION.sensorRadius - 1.0) {
        return false;
      }
      return segmentIntersectsBuilding(
        [pylon.east, pylon.north, SIMULATION.pylonHeight],
        [0, 0, SIMULATION.targetHeight * 0.5],
        building,
      );
    });

    expect(blocked.length > 0).toBe(true);
  });
});

describe("segmentIntersectsBuilding", function () {
  const wall = {
    east: 1200.0,
    north: 0.0,
    bearingDeg: 90.0,
    width: 150000.0,
    depth: 200.0,
    height: 500.0,
  };

  it("converts ENU coordinates into the tangent wall frame", function () {
    const local = buildingLocalCoordinates([1200.0, 5000.0, 10.0], wall);
    expect(local[0]).toBeCloseTo(-5000.0, 6);
    expect(local[1]).toBeCloseTo(0.0, 6);
    expect(local[2]).toBe(10.0);
  });

  it("detects a segment crossing the wall", function () {
    const intersects = segmentIntersectsBuilding(
      [5000.0, 0.0, 300.0],
      [0.0, 0.0, 5.0],
      wall,
    );
    expect(intersects).toBe(true);
  });

  it("rejects a segment parallel to the wall", function () {
    const intersects = segmentIntersectsBuilding(
      [0.0, 5000.0, 300.0],
      [0.0, 0.0, 5.0],
      wall,
    );
    expect(intersects).toBe(false);
  });

  it("rejects a segment beyond the end of the wall", function () {
    const intersects = segmentIntersectsBuilding(
      [1200.0, 80000.0, 300.0],
      [1200.0, 80000.0, 5.0],
      wall,
    );
    expect(intersects).toBe(false);
  });

  it("returns the entry parameter of the first hit", function () {
    const t = segmentBuildingHitT([5000.0, 0.0, 300.0], [0.0, 0.0, 5.0], wall);
    expect(t).not.toBeNull();
    expect(t).toBeCloseTo(0.74, 6);
  });

  it("returns null when the segment misses the wall", function () {
    const t = segmentBuildingHitT(
      [0.0, 5000.0, 300.0],
      [0.0, 5000.0, 5.0],
      wall,
    );
    expect(t).toBeNull();
  });
});

describe("segmentIntersectsBox", function () {
  it("detects a segment crossing a box", function () {
    const intersects = segmentIntersectsBox(
      [-10, 0, 1],
      [10, 0, 1],
      [0, 0, 1],
      [1, 1, 1],
    );
    expect(intersects).toBe(true);
  });

  it("rejects a segment that passes beside the box", function () {
    const intersects = segmentIntersectsBox(
      [-10, 5, 1],
      [10, 5, 1],
      [0, 0, 1],
      [1, 1, 1],
    );
    expect(intersects).toBe(false);
  });

  it("treats a segment starting inside the box as intersecting", function () {
    const intersects = segmentIntersectsBox(
      [0, 0, 0],
      [10, 10, 10],
      [0, 0, 0],
      [2, 2, 2],
    );
    expect(intersects).toBe(true);
  });
});
