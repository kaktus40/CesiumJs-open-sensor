import {
  createSensorPattern,
  createConicPattern,
  samplePattern,
} from "../src/core/SensorPattern.js";

describe("SensorPattern", function () {
  it("rejects malformed contours", function () {
    expect(function () {
      createSensorPattern([]);
    }).toThrow();
    expect(function () {
      createSensorPattern([[{ clock: 0, elevation: 0.1 }]]);
    }).toThrow();
    expect(function () {
      createSensorPattern([
        [
          { clock: 0, elevation: 0 },
          { clock: 1, elevation: 0.2 },
          { clock: 2, elevation: 0.2 },
        ],
      ]);
    }).toThrow();
  });

  it("detects the interior of a closed contour", function () {
    const pattern = createSensorPattern([
      [
        { clock: 0, elevation: 0.2 },
        { clock: 1, elevation: 0.2 },
        { clock: 1, elevation: 0.5 },
        { clock: 0, elevation: 0.5 },
      ],
    ]);
    expect(pattern.contains(0.5, 0.35)).toBe(true);
    expect(pattern.contains(1.5, 0.35)).toBe(false);
    expect(pattern.contains(0.5, 0.7)).toBe(false);
    expect(pattern.elevationMin).toBeCloseTo(0.2, 6);
    expect(pattern.elevationMax).toBeCloseTo(0.5, 6);
  });

  it("unions disjoint lobes", function () {
    const pattern = createSensorPattern([
      [
        { clock: 0, elevation: 0.2 },
        { clock: 0.4, elevation: 0.2 },
        { clock: 0.4, elevation: 0.4 },
        { clock: 0, elevation: 0.4 },
      ],
      [
        { clock: 2, elevation: 0.2 },
        { clock: 2.4, elevation: 0.2 },
        { clock: 2.4, elevation: 0.4 },
        { clock: 2, elevation: 0.4 },
      ],
    ]);
    expect(pattern.contains(0.2, 0.3)).toBe(true);
    expect(pattern.contains(2.2, 0.3)).toBe(true);
    expect(pattern.contains(1.2, 0.3)).toBe(false);
  });

  it("builds a conic band pattern", function () {
    const pattern = createConicPattern(0.3, 0.6);
    expect(pattern.contains(Math.PI, 0.45)).toBe(true);
    expect(pattern.contains(Math.PI, 0.1)).toBe(false);
    expect(pattern.elevationMin).toBeCloseTo(0.3, 6);
  });

  it("samples a grid with a mask restricted to the pattern", function () {
    const pattern = createSensorPattern([
      [
        { clock: 0, elevation: 0.2 },
        { clock: 1, elevation: 0.2 },
        { clock: 1, elevation: 0.5 },
        { clock: 0, elevation: 0.5 },
      ],
    ]);
    const grid = samplePattern(pattern, { clocks: 32, elevations: 16 });
    expect(grid.clocks.length).toBe(33);
    expect(grid.elevations.length).toBe(17);
    expect(grid.mask.length).toBe(32 * 16);
    expect(grid.count).toBe(32 * 16);

    const narrow = createSensorPattern([
      [
        { clock: 0, elevation: 0.2 },
        { clock: 0.1, elevation: 0.2 },
        { clock: 0.1, elevation: 0.21 },
        { clock: 0, elevation: 0.21 },
      ],
    ]);
    const sampled = samplePattern(narrow, { clocks: 32, elevations: 16 });
    expect(sampled.count).toBe(32 * 16);
  });
});
