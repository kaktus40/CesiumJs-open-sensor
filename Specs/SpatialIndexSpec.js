import { Cartesian3 } from "cesium";
import {
  createSpatialHashGrid,
  createAabbTree,
} from "../src/core/SpatialIndex.js";

function box(x, z, size) {
  return {
    minimum: new Cartesian3(x - size, -size, z - size),
    maximum: new Cartesian3(x + size, size, z + size),
  };
}

describe("SpatialIndex.grid", function () {
  it("inserts, queries and removes items", function () {
    const grid = createSpatialHashGrid({ cellSize: 100 });
    const a = box(0, 0, 10);
    const b = box(500, 0, 10);
    grid.insert("a", a.minimum, a.maximum);
    grid.insert("b", b.minimum, b.maximum);
    expect(grid.size).toBe(2);

    let result = grid.query(a.minimum, a.maximum);
    expect(result.length).toBe(1);
    expect(result[0]).toBe("a");

    grid.remove("a");
    expect(grid.size).toBe(1);
    result = grid.query(a.minimum, a.maximum);
    expect(result.length).toBe(0);
  });

  it("keeps oversized items in every query", function () {
    const grid = createSpatialHashGrid({ cellSize: 10 });
    const huge = box(0, 0, 500);
    grid.insert("huge", huge.minimum, huge.maximum);
    const tiny = box(0, 0, 1);
    const found = grid.query(tiny.minimum, tiny.maximum);
    expect(found.length).toBe(1);
    expect(found[0]).toBe("huge");
  });
});

describe("SpatialIndex.tree", function () {
  const entries = [0, 100, 200, 300, 400, 500, 600, 700, 800].map(function (z) {
    const bounds = box(0, z, 2);
    return { item: z, minimum: bounds.minimum, maximum: bounds.maximum };
  });

  it("returns the same items as a brute-force query", function () {
    const tree = createAabbTree(entries);
    const minimum = new Cartesian3(-5, -5, 195);
    const maximum = new Cartesian3(5, 5, 505);
    const found = tree.query(minimum, maximum);
    expect(found.length).toBe(4);
    expect(found.indexOf(200) >= 0).toBe(true);
    expect(found.indexOf(800) >= 0).toBe(false);
  });

  it("visits ray hits from near to far and honours early abort", function () {
    const tree = createAabbTree(entries);
    const visited = [];
    tree.raycast(Cartesian3.ZERO, Cartesian3.UNIT_Z, 1000, function (item) {
      visited.push(item);
      if (visited.length === 2) {
        return false;
      }
    });
    expect(visited.length).toBe(2);
    expect(visited[0]).toBe(0);
    expect(visited[1]).toBe(100);
  });

  it("returns null for an empty set", function () {
    expect(createAabbTree([])).toBeNull();
  });
});
