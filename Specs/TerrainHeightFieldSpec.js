import {
  TERRAIN_HEIGHT_FIELD_DEFAULTS,
  createTerrainHeightField,
  encodeTerrainHeightField,
  sampleTerrainHeightField,
} from "../src/core/TerrainHeightField.js";

const rectangle = { west: 0.0, south: 0.0, east: 1.0, north: 1.0 };

function field(heights, size = 2) {
  return createTerrainHeightField({
    rectangle,
    width: size,
    height: size,
    heights,
  });
}

describe("TerrainHeightField", function () {
  it("expose la résolution par défaut du champ", function () {
    expect(TERRAIN_HEIGHT_FIELD_DEFAULTS.width).toBe(128);
    expect(TERRAIN_HEIGHT_FIELD_DEFAULTS.height).toBe(128);
  });

  it("mesure les bornes et compte les cellules échantillonnées", function () {
    const mask = field([400, 1200, NaN, 3200]);

    expect(mask.minimum).toBe(400);
    expect(mask.maximum).toBe(3200);
    expect(mask.sampledCount).toBe(3);
    expect(mask.heights.length).toBe(4);
    expect(Number.isNaN(mask.heights[2])).toBe(true);
  });

  it("interpole linéairement entre les nœuds", function () {
    const mask = field([0, 100, 0, 100]);

    expect(sampleTerrainHeightField(mask, 0.0, 0.0)).toBe(0);
    expect(sampleTerrainHeightField(mask, 1.0, 1.0)).toBe(100);
    expect(sampleTerrainHeightField(mask, 0.5, 0.0)).toBe(50);
    expect(sampleTerrainHeightField(mask, 0.5, 0.5)).toBe(50);
  });

  it("renvoie null hors du rectangle", function () {
    const mask = field([0, 100, 0, 100]);

    expect(sampleTerrainHeightField(mask, -0.1, 0.5)).toBe(null);
    expect(sampleTerrainHeightField(mask, 0.5, 1.1)).toBe(null);
  });

  it("n'invente pas d'altitude autour d'une cellule non chargée", function () {
    const mask = field([NaN, 100, 100, 100, 100, 100, 100, 100, 100], 3);

    expect(sampleTerrainHeightField(mask, 0.1, 0.1)).toBe(null);
    expect(sampleTerrainHeightField(mask, 0.9, 0.9)).toBe(100);
  });

  it("encode les hauteurs sur 8 bits entre minimum et maximum", function () {
    const mask = field([100, 200, 300, 400]);
    const encoded = encodeTerrainHeightField(mask);

    expect(encoded.width).toBe(2);
    expect(encoded.height).toBe(2);
    expect(encoded.data.length).toBe(4);
    expect(encoded.data[0]).toBe(0);
    expect(encoded.data[3]).toBe(255);
    expect(encoded.data[1]).toBe(Math.round((100 / 300) * 255));
  });

  it("refuse un champ incohérent", function () {
    expect(function () {
      createTerrainHeightField({
        rectangle,
        width: 2,
        height: 2,
        heights: [1, 2],
      });
    }).toThrow();
  });
});
