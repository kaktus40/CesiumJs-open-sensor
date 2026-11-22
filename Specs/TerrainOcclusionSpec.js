import { Cartesian3, Matrix3, Matrix4 } from "cesium";
import {
  buildTerrainHorizonMap,
  createMaxPyramid,
  createTerrainFirstHitSampler,
  createTerrainSampler,
  encodeTerrainHorizonTexture,
  TERRAIN_HORIZON_ENCODING,
} from "../src/core/TerrainOcclusion.js";
import { createTerrainHeightField } from "../src/core/TerrainHeightField.js";
import { DetailedSensor } from "../src/core/DetailedSensor.js";

const R = 1000.0;
const rectangle = { west: -0.1, south: -0.1, east: 0.1, north: 0.1 };
const origin = new Cartesian3(0.0, 0.0, 0.0);

function field(heights, width, height) {
  return createTerrainHeightField({ rectangle, width, height, heights });
}

// Repère plan : longitude → X, latitude → Y, hauteur → Z. Il rend les tests
// indépendants de la curvature ellipsoïdale.
function cartographicToCartesian(longitude, latitude, height) {
  return new Cartesian3(longitude * R, latitude * R, height);
}

function horizonMap(heights, width, height, options) {
  const pyramid = createMaxPyramid(field(heights, width, height));
  return buildTerrainHorizonMap(
    pyramid,
    origin,
    Object.assign(
      {
        azimuthCount: 64,
        maximumRadius: 2000.0,
        cartographicToCartesian,
      },
      options,
    ),
  );
}

describe("TerrainOcclusion", function () {
  it("construit une max-pyramid conservatrice et propage les cellules inconnues", function () {
    const pyramid = createMaxPyramid(field([0, 100, 200, 300], 2, 2));

    expect(pyramid.levels.length).toBe(2);
    expect(pyramid.levels[0].heights[3]).toBe(300);
    expect(pyramid.levels[1].width).toBe(1);
    expect(pyramid.levels[1].heights[0]).toBe(300);

    const partial = createMaxPyramid(field([NaN, 100, 200, NaN], 2, 2));
    expect(partial.levels[1].heights[0]).toBe(200);

    const unknown = createMaxPyramid(field([NaN, NaN, NaN, NaN], 2, 2));
    expect(Number.isNaN(unknown.levels[1].heights[0])).toBe(true);
  });

  it("calcule une horizon map par azimut sans traverser tout le champ", function () {
    // Crête à longitude 0.1, latitude 0 : azimut 0, élévation π/4. Les
    // cellules plates de la même ligne sont éliminées par la max-pyramid.
    const flat = createTerrainHeightField({
      rectangle: { west: -0.1, south: 0.0, east: 0.1, north: 0.0 },
      width: 3,
      height: 2,
      heights: [0, 0, 100, 0, 0, 0],
    });
    const map = buildTerrainHorizonMap(createMaxPyramid(flat), origin, {
      azimuthCount: 64,
      maximumRadius: 2000.0,
      cartographicToCartesian,
    });

    expect(map.elevations[0]).toBeCloseTo(Math.PI / 4, 2);
    expect(map.distances[0]).toBeCloseTo(Math.hypot(100, 100), -1);
    expect(map.elevations[32]).toBeLessThan(0.2);
    expect(map.skippedCells).toBeGreaterThan(0);
  });

  it("bloque un rayon sous l'horizon et laisse passer un rayon au-dessus", function () {
    const map = horizonMap([0, 0, 0, 100, 0, 0], 2, 3);
    const sampler = createTerrainFirstHitSampler(map);

    const low = sampler(origin, new Cartesian3(1.0, 0.0, 0.2), 2000.0);
    expect(low).not.toBeNull();
    expect(low).toBeGreaterThan(0.0);

    expect(sampler(origin, new Cartesian3(1.0, 0.0, 5.0), 2000.0)).toBeNull();
    expect(sampler(origin, new Cartesian3(-1.0, 0.0, 0.2), 2000.0)).toBeNull();
    expect(
      sampler(
        new Cartesian3(5.0, 0.0, 0.0),
        new Cartesian3(1.0, 0.0, 0.2),
        2000.0,
      ),
    ).toBeNull();
  });

  it("construit un sampler directement depuis un champ", function () {
    const sampler = createTerrainSampler(
      field([0, 0, 0, 100, 0, 0], 2, 3),
      origin,
      {
        azimuthCount: 64,
        maximumRadius: 2000.0,
        cartographicToCartesian,
      },
    );

    expect(sampler.pyramid.levels.length).toBeGreaterThan(1);
    expect(sampler.map.azimuthCount).toBe(64);
    expect(
      sampler(origin, new Cartesian3(1.0, 0.0, 0.2), 2000.0),
    ).not.toBeNull();
  });

  it("encode l'horizon map sur une texture 1D pour le shader", function () {
    const map = horizonMap([0, 0, 0, 100, 0, 0], 2, 3);
    const encoded = encodeTerrainHorizonTexture(map);

    expect(encoded.width).toBe(map.azimuthCount);
    expect(encoded.height).toBe(1);
    expect(encoded.data.length).toBe(map.azimuthCount * 4);
    expect(encoded.maximumRadius).toBeCloseTo(2000.0, 6);

    const offset = 0;
    expect(encoded.data[offset + 3]).toBe(255);
    if (encoded.data[offset] < TERRAIN_HORIZON_ENCODING.minimum) {
      throw new Error("horizon valide attendu dans le premier secteur");
    }
    expect(encoded.data[offset + 1]).toBeGreaterThan(0);

    let invalid = 0;
    for (let i = 0; i < map.azimuthCount; i++) {
      if (!Number.isFinite(map.elevations[i])) {
        expect(encoded.data[i * 4 + 3]).toBe(0);
        invalid++;
      }
    }
    expect(map.azimuthCount - invalid).toBeGreaterThan(0);
  });

  it("injecte le sampler terrain courant dans un senseur détaillé", function () {
    // L'axe local Z du senseur pointe vers +X : la crête du champ plan est
    // alors vue sous une élévation plus basse que la cible haute.
    const matrix = Matrix4.fromRotationTranslation(
      Matrix3.fromRotationY(Math.PI / 2.0),
      origin,
    );
    const sampler = createTerrainSampler(
      field([0, 0, 0, 100, 0, 0], 2, 3),
      origin,
      {
        azimuthCount: 64,
        maximumRadius: 2000.0,
        modelMatrix: matrix,
        cartographicToCartesian,
      },
    );
    const sensor = new DetailedSensor({
      conic: { elevationMin: 0.01, elevationMax: 1.5 },
      zMin: 0.0,
      zMax: 1000.0,
      modelMatrix: matrix,
      lod: 2,
    });
    sensor.setTerrainSampler(sampler);
    sensor.setOcclusionOptions({ terrain: true });

    const options = { includeOccludedVolume: true };
    const bas = sensor.viewOf(new Cartesian3(100.0, 0.0, 300.0), options);
    expect(bas).not.toBeNull();
    expect(bas.occluded).toBe(true);
    expect(bas.occludedBy.kind).toBe("terrain");

    const haut = sensor.viewOf(new Cartesian3(500.0, 0.0, 100.0), options);
    expect(haut).not.toBeNull();
    expect(haut.occluded).toBe(false);
  });

  it("partage le premier hit terrain entre viewOf et le maillage", function () {
    const sensor = new DetailedSensor({
      conic: { elevationMin: 0.01, elevationMax: 1.5 },
      zMin: 0.0,
      zMax: 1000.0,
      modelMatrix: Matrix4.IDENTITY,
      lod: 2,
    });
    sensor.setOcclusionOptions({ terrain: true });
    sensor.setTerrainSampler(function (apex, direction) {
      return direction.z > 0.5 ? null : 100.0;
    });

    const low = sensor.viewOf(new Cartesian3(100.0, 0.0, 20.0), {
      includeOccludedVolume: true,
    });
    expect(low.occluded).toBe(true);
    expect(low.occludedBy.kind).toBe("terrain");

    const high = sensor.viewOf(new Cartesian3(100.0, 0.0, 500.0), {
      includeOccludedVolume: true,
    });
    expect(high.occluded).toBe(false);

    const meshSensor = new DetailedSensor({
      conic: { elevationMin: 0.01, elevationMax: 1.5 },
      zMin: 0.0,
      zMax: 1000.0,
      modelMatrix: Matrix4.IDENTITY,
      lod: 2,
    });
    meshSensor.setOcclusionOptions({ terrain: true });
    meshSensor.setTerrainSampler(function () {
      return 100.0;
    });
    meshSensor.update(1000.0);
    const mesh = meshSensor.getMesh();
    let maximum = 0.0;
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const x = mesh.positions[i];
      const y = mesh.positions[i + 1];
      const z = mesh.positions[i + 2];
      maximum = Math.max(maximum, Math.hypot(x, y, z));
    }
    expect(maximum).toBeLessThanOrEqual(100.001);
  });

  it("invalide le cache quand le sampler change et respecte le booléen terrain", function () {
    const sensor = new DetailedSensor({
      conic: { elevationMin: 0.01, elevationMax: 1.5 },
      zMin: 0.0,
      zMax: 1000.0,
      modelMatrix: Matrix4.IDENTITY,
      lod: 2,
    });
    const sampler = function () {
      return 50.0;
    };

    const target = new Cartesian3(100.0, 0.0, 20.0);
    const options = { includeOccludedVolume: true };
    sensor.setTerrainSampler(sampler);
    expect(sensor.viewOf(target, options).occluded).toBe(false);

    sensor.setOcclusionOptions({ terrain: true });
    sensor.update(1000.0);
    const version = sensor.version;
    expect(sensor.viewOf(target, options).occluded).toBe(true);

    sensor.setTerrainSampler(function () {
      return null;
    });
    expect(sensor.dirty).toBe(true);
    expect(sensor.version).toBeGreaterThan(version);
    expect(sensor.viewOf(target, options).occluded).toBe(false);
  });
});
