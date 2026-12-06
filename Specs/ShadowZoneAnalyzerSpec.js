import {
  DetailedSensor,
  OCCLUDED_KIND,
  SHADOW_HEIGHT_REFERENCE,
  SHADOW_REASON,
  SensorManager,
  TerrainGpuField,
  getCesium,
} from "../src/index.js";

function poseLookingDirection(origin, targetPoint) {
  const { Cartesian3, Matrix4 } = getCesium();
  const dir = Cartesian3.normalize(
    Cartesian3.subtract(targetPoint, origin, new Cartesian3()),
    new Cartesian3(),
  );
  const ref =
    Math.abs(dir.z) < 0.9 ? new Cartesian3(0, 0, 1) : new Cartesian3(1, 0, 0);
  const right = Cartesian3.normalize(
    Cartesian3.cross(ref, dir, new Cartesian3()),
    new Cartesian3(),
  );
  const up = Cartesian3.cross(dir, right, new Cartesian3());
  return new Matrix4(
    right.x,
    up.x,
    dir.x,
    origin.x,
    right.y,
    up.y,
    dir.y,
    origin.y,
    right.z,
    up.z,
    dir.z,
    origin.z,
    0,
    0,
    0,
    1,
  );
}

describe("ShadowZoneAnalyzer — SensorManager.analyzeShadowZones()", () => {
  it("classifies 100% of a polygon as OUT_OF_RANGE shadow when no sensor is registered", async () => {
    const manager = new SensorManager(null, {
      backend: "cpu",
      ellipsoidOcclusion: false,
    });
    const polygon = [
      [6.2, 44.88],
      [6.24, 44.88],
      [6.24, 44.92],
      [6.2, 44.92],
    ];
    const res = await manager.analyzeShadowZones(polygon, {
      height: 25,
      gridWidth: 16,
      gridHeight: 16,
    });

    expect(res.height).toBe(25);
    expect(res.heightReference).toBe(
      SHADOW_HEIGHT_REFERENCE.RELATIVE_TO_GROUND,
    );
    expect(res.summary.totalCells).toBe(256);
    expect(res.summary.visibleCells).toBe(0);
    expect(res.summary.shadowCells).toBe(256);
    expect(res.summary.outOfRangeCells).toBe(256);
    expect(res.summary.occludedCells).toBe(0);
    expect(res.summary.shadowRatio).toBeCloseTo(1.0, 5);
    expect(res.shadowZones.length).toBe(1);
    expect(res.shadowZones[0].dominantOccludedBy).toBe("out_of_range");
    expect(res.shadowZones[0].positions.length).toBe(4);
    expect(res.shadowZones[0].areaM2).toBeGreaterThan(1e6);

    manager.destroy();
  });

  it("detects terrain-occluded shadow zones behind a mountain ridge and clears them when height increases", async () => {
    const { Cartesian3, Math: CesiumMath, Rectangle } = getCesium();
    const manager = new SensorManager(null, {
      backend: "cpu",
      ellipsoidOcclusion: false,
    });

    // Champ de relief 64×64 avec une crête nord-sud haute de 1 200 m au centre (lon = 6.22°)
    const rect = Rectangle.fromDegrees(6.18, 44.86, 6.26, 44.94);
    const W = 64;
    const H = 64;
    const heights = new Float32Array(W * H);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const u = (x + 0.5) / W;
        const distFromRidge = Math.abs(u - 0.5);
        heights[y * W + x] = distFromRidge < 0.08 ? 1200.0 : 200.0;
      }
    }
    const terrain = new TerrainGpuField({
      rectangle: rect,
      width: W,
      height: H,
      heights,
    });
    manager.setTerrainField(terrain);

    // Senseur placé à l'ouest de la crête (lon = 6.19°, alt = 800 m) visant l'est (6.25°)
    const sensorOrigin = Cartesian3.fromDegrees(6.19, 44.9, 800.0);
    const lookTarget = Cartesian3.fromDegrees(6.25, 44.9, 500.0);
    const sensor = DetailedSensor.conic({
      id: "ridge-radar",
      modelMatrix: poseLookingDirection(sensorOrigin, lookTarget),
      outerHalfAngle: CesiumMath.toRadians(50),
      zMax: 8000,
      lod: 1,
    });
    manager.add(sensor);

    // Polygone couvrant les deux versants de la crête (ouest visible, est à l'ombre du relief)
    const zonePoly = Cartesian3.fromDegreesArray([
      6.2, 44.89, 6.245, 44.89, 6.245, 44.91, 6.2, 44.91,
    ]);

    const lowAlt = await manager.analyzeShadowZones(zonePoly, {
      height: 50, // 250 m absolu dans la vallée est -> masqué par la crête à 1 200 m
      gridWidth: 24,
      gridHeight: 16,
    });

    expect(lowAlt.summary.visibleCells).toBeGreaterThan(20);
    expect(lowAlt.summary.occludedCells).toBeGreaterThan(20);
    expect(lowAlt.summary.occludedByBreakdown.terrain).toBeGreaterThan(20);
    expect(lowAlt.shadowZones.length).toBeGreaterThan(0);

    const terrainShadow = lowAlt.shadowZones.find(
      (z) => z.dominantOccludedKind === OCCLUDED_KIND.TERRAIN,
    );
    expect(terrainShadow).not.toBe(undefined);
    expect(terrainShadow.dominantOccludedBy).toBe("terrain");
    expect(terrainShadow.positions.length).toBeGreaterThan(3);

    // En montant la hauteur d'analyse à 1 400 m au-dessus du sol (au-dessus de la crête),
    // la zone d'ombre due au relief doit disparaître drastiquement.
    const highAlt = await manager.analyzeShadowZones(zonePoly, {
      height: 1400,
      gridWidth: 24,
      gridHeight: 16,
    });

    expect(highAlt.summary.occludedCells).toBeLessThan(
      lowAlt.summary.occludedCells,
    );
    expect(highAlt.summary.coverageRatio).toBeGreaterThan(
      lowAlt.summary.coverageRatio,
    );

    manager.destroy();
  });

  it("detects entity wall occlusion and supports PolygonHierarchy with holes & minCoverage", async () => {
    const {
      Cartesian3,
      Math: CesiumMath,
      Matrix3,
      Matrix4,
      Transforms,
    } = getCesium();
    const manager = new SensorManager(null, {
      backend: "cpu",
      ellipsoidOcclusion: false,
    });

    // Senseur à la verticale (2 000 m) visant vers le sol
    const center = Cartesian3.fromDegrees(6.22, 44.9, 2000.0);
    const enu = Transforms.eastNorthUpToFixedFrame(center);
    const pointDown = Matrix4.fromRotationTranslation(
      Matrix3.fromRotationX(Math.PI),
    );
    const s1 = DetailedSensor.conic({
      id: "top-1",
      modelMatrix: Matrix4.multiply(enu, pointDown, new Matrix4()),
      outerHalfAngle: CesiumMath.toRadians(60),
      zMax: 4000,
      lod: 1,
    });
    manager.add(s1);

    // Mur horizontal suspendu à 1 000 m bloquant le centre du polygone
    const wall = {
      id: "roof-occluder",
      position: Cartesian3.fromDegrees(6.22, 44.9, 1000.0),
      box: {
        dimensions: new Cartesian3(600, 600, 40),
      },
    };
    manager.addOccluder(wall);

    // Polygone avec un trou au nord-est (structure compatible Cesium.PolygonHierarchy)
    const hierarchy = {
      positions: Cartesian3.fromDegreesArray([
        6.21, 44.892, 6.23, 44.892, 6.23, 44.908, 6.21, 44.908,
      ]),
      holes: [
        {
          positions: Cartesian3.fromDegreesArray([
            6.224, 44.902, 6.228, 44.902, 6.228, 44.906, 6.224, 44.906,
          ]),
        },
      ],
    };

    const res = await manager.analyzeShadowZones(hierarchy, {
      height: 10,
      gridWidth: 24,
      gridHeight: 24,
    });

    expect(res.summary.totalCells).toBeLessThan(24 * 24);
    expect(res.summary.visibleCells).toBeGreaterThan(50);
    expect(res.summary.occludedCells).toBeGreaterThan(5);
    expect(res.summary.occludedByBreakdown.entity).toBeGreaterThan(5);

    const entityZone = res.shadowZones.find(
      (z) => z.dominantOccludedKind === OCCLUDED_KIND.ENTITY,
    );
    expect(entityZone).not.toBe(undefined);
    expect(entityZone.dominantOccludedBy).toBe("entity");

    // Vérifie minCoverage = 2 avec un seul senseur -> 100% ombre sur toutes les cellules intérieures
    const minCov2 = await manager.analyzeShadowZones(hierarchy, {
      height: 10,
      gridWidth: 16,
      gridHeight: 16,
      minCoverage: 2,
    });
    expect(minCov2.summary.visibleCells).toBe(0);
    expect(minCov2.summary.shadowRatio).toBeCloseTo(1.0, 5);
    let insideVisible = 0;
    for (let i = 0; i < minCov2.grid.insideMask.length; i++) {
      if (
        minCov2.grid.insideMask[i] === 1 &&
        minCov2.grid.shadowReason[i] === SHADOW_REASON.VISIBLE
      ) {
        insideVisible++;
      }
    }
    expect(insideVisible).toBe(0);

    manager.destroy();
  });

  it("extracts inner visible holes inside a surrounding shadow ring", async () => {
    const {
      Cartesian3,
      Math: CesiumMath,
      Matrix3,
      Matrix4,
      Transforms,
    } = getCesium();
    const manager = new SensorManager(null, {
      backend: "cpu",
      ellipsoidOcclusion: false,
    });

    // Petit cône éclairant uniquement le centre d'un grand polygone -> anneau d'ombre percé d'un trou visible
    const center = Cartesian3.fromDegrees(6.22, 44.9, 1000.0);
    const enu = Transforms.eastNorthUpToFixedFrame(center);
    const pointDown = Matrix4.fromRotationTranslation(
      Matrix3.fromRotationX(Math.PI),
    );
    const spot = DetailedSensor.conic({
      id: "center-spot",
      modelMatrix: Matrix4.multiply(enu, pointDown, new Matrix4()),
      outerHalfAngle: CesiumMath.toRadians(22),
      zMax: 1500,
      lod: 1,
    });
    manager.add(spot);

    const bigPoly = [
      [6.205, 44.89],
      [6.235, 44.89],
      [6.235, 44.91],
      [6.205, 44.91],
    ];
    const res = await manager.analyzeShadowZones(bigPoly, {
      height: 10,
      gridWidth: 24,
      gridHeight: 24,
    });

    expect(res.summary.visibleCells).toBeGreaterThan(5);
    expect(res.summary.shadowCells).toBeGreaterThan(100);
    expect(res.summary.occludedAreaM2 >= 0).toBe(true);
    expect(res.summary.outOfRangeAreaM2).toBeGreaterThan(0);
    expect(res.shadowZones.length).toBe(1);
    expect(res.shadowZones[0].holes.length).toBe(1);
    expect(res.shadowZones[0].holes[0].length).toBeGreaterThan(3);

    manager.destroy();
  });
});
