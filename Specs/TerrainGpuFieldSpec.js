import { getCesium } from "../src/cesium.js";
import { DetailedSensor } from "../src/core/DetailedSensor.js";
import { OccluderRegistry } from "../src/core/OccluderRegistry.js";
import { SensorManager } from "../src/core/SensorManager.js";
import { OCCLUDED_KIND, decodeAtlasTexel } from "../src/gpu/AtlasEncoding.js";
import { EntityOcclusionRunner } from "../src/gpu/EntityOcclusionRunner.js";
import { buildLbvh } from "../src/gpu/LbvhBuilder.js";
import { SensorVisibilityAtlas } from "../src/gpu/SensorVisibilityAtlas.js";
import {
  TERRAIN_UNKNOWN_HEIGHT,
  TERRAIN_UNKNOWN_THRESHOLD,
  TerrainGpuField,
  bakeTerrainFromGlobe,
  buildTerrainMaxPyramidCpu,
} from "../src/gpu/TerrainGpuField.js";
import { TerrainOcclusionRunner } from "../src/gpu/TerrainOcclusionRunner.js";

function createRidgeField() {
  const { Math: CesiumMath } = getCesium();
  // Rectangle ~14 km × 14 km dans les Alpes autour de (6.35°E, 44.95°N)
  const west = CesiumMath.toRadians(6.25);
  const east = CesiumMath.toRadians(6.45);
  const south = CesiumMath.toRadians(44.88);
  const north = CesiumMath.toRadians(45.02);
  const width = 64;
  const height = 64;
  const heights = new Float32Array(width * height);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // Zone Ouest (x < 16) non échantillonnée -> NaN (ne doit jamais bloquer)
      if (x < 16) {
        heights[y * width + x] = Number.NaN;
        continue;
      }
      // Crête étroite orientée Nord-Sud à x = 44 (environ 3 km à l'Est du centre x=32)
      const dx = Math.abs(x - 44);
      const ridge = dx <= 2 ? 3200.0 - dx * 350.0 : 1200.0;
      heights[y * width + x] = ridge;
    }
  }

  return new TerrainGpuField({
    rectangle: { west, south, east, north },
    width,
    height,
    heights,
  });
}

describe("TerrainGpuField (Max-Pyramid Hi-Z) & TerrainOcclusionRunner", function () {
  it("builds a strictly conservative Max-Pyramid without inventing unsampled heights", function () {
    const level0 = new Float32Array([
      100,
      Number.NaN,
      TERRAIN_UNKNOWN_HEIGHT,
      TERRAIN_UNKNOWN_HEIGHT,
      250,
      180,
      TERRAIN_UNKNOWN_HEIGHT,
      TERRAIN_UNKNOWN_HEIGHT,
      50,
      80,
      900,
      400,
      10,
      20,
      300,
      1200,
    ]);
    for (let i = 0; i < level0.length; i++) {
      if (!Number.isFinite(level0[i])) level0[i] = TERRAIN_UNKNOWN_HEIGHT;
    }
    const levels = buildTerrainMaxPyramidCpu(level0, 4, 4);
    expect(levels.length).toBe(3); // 4x4, 2x2, 1x1
    // Quadrant haut-gauche : max(100, 250, 180) = 250
    expect(levels[1].data[0]).toBe(250);
    // Quadrant haut-droit : tous inconnus -> reste inconnu
    expect(levels[1].data[1]).toBeLessThan(TERRAIN_UNKNOWN_THRESHOLD);
    // Quadrant bas-droit : max(900, 400, 300, 1200) = 1200
    expect(levels[1].data[3]).toBe(1200);
    // Racine 1x1 : 1200
    expect(levels[2].data[0]).toBe(1200);
  });

  it("detects thin mountain ridge conservatively, clears above it, and ignores unsampled NaN zones", function () {
    const { Cartesian3, Matrix4, Transforms } = getCesium();
    const field = createRidgeField();

    // Pylône au centre du rectangle (6.35°E, 44.95°N) à 2 000 m d'altitude
    const origin = Cartesian3.fromDegrees(6.35, 44.95, 2000.0);
    const enu = Transforms.eastNorthUpToFixedFrame(origin);
    const east = Matrix4.getColumn(enu, 0, new Cartesian3());
    const up = Matrix4.getColumn(enu, 2, new Cartesian3());

    // 1. Faisceau horizontal vers l'Est (+east) : doit frapper la crête à 3 200 m (~2.5-3.5 km)
    const hitRidge = field.raycastCpu(origin, east, 12000.0);
    expect(hitRidge.hit).toBe(true);
    expect(hitRidge.kind).toBe(OCCLUDED_KIND.TERRAIN);
    expect(hitRidge.distance).toBeGreaterThan(1500.0);
    expect(hitRidge.distance).toBeLessThan(4500.0);

    // 2. Faisceau montant à +30° vers l'Est : passe largement au-dessus de la crête (3 200 m)
    const dirHigh = new Cartesian3(
      east.x * Math.cos(0.52) + up.x * Math.sin(0.52),
      east.y * Math.cos(0.52) + up.y * Math.sin(0.52),
      east.z * Math.cos(0.52) + up.z * Math.sin(0.52),
    );
    Cartesian3.normalize(dirHigh, dirHigh);
    const missHigh = field.raycastCpu(origin, dirHigh, 12000.0);
    expect(missHigh.hit).toBe(false);

    // 3. Faisceau vers l'Ouest (-east) dans la zone NaN : aucune occlusion fantôme
    const westDir = Cartesian3.negate(east, new Cartesian3());
    const missWest = field.raycastCpu(origin, westDir, 12000.0);
    expect(missWest.hit).toBe(false);

    field.destroy();
    expect(field.isDestroyed()).toBe(true);
  });

  it("bakes from Globe preserving undefined cells and attaches/detaches Globe events", function () {
    const { Event, Math: CesiumMath } = getCesium();
    const tileLoadProgressEvent = new Event();
    const terrainProviderChanged = new Event();
    const fakeGlobe = {
      tileLoadProgressEvent,
      terrainProviderChanged,
      getHeight(carto) {
        return carto.longitude > CesiumMath.toRadians(6.35)
          ? 1500.0
          : undefined;
      },
    };
    const rect = {
      west: CesiumMath.toRadians(6.3),
      east: CesiumMath.toRadians(6.4),
      south: CesiumMath.toRadians(44.9),
      north: CesiumMath.toRadians(45.0),
    };
    const field = bakeTerrainFromGlobe(fakeGlobe, rect, {
      width: 8,
      height: 8,
    });
    expect(field.sampledCount).toBe(32); // exactement la moitié Est
    expect(field.maxHeight).toBe(1500.0);

    let notifications = 0;
    const detach = field.attachGlobe(fakeGlobe, () => {
      notifications++;
    });
    tileLoadProgressEvent.raiseEvent(3); // file non vide -> pas d'invalidation
    expect(notifications).toBe(0);
    tileLoadProgressEvent.raiseEvent(0); // file vide -> invalidation
    expect(notifications).toBe(1);
    terrainProviderChanged.raiseEvent();
    expect(notifications).toBe(2);

    detach();
    tileLoadProgressEvent.raiseEvent(0);
    expect(notifications).toBe(2);

    field.destroy();
  });

  it("merges terrain hits by min(t) with existing L2 entity hits without losing closer entities", async function () {
    const { Cartesian3, Matrix4, Transforms } = getCesium();
    const field = createRidgeField();

    // Pylône au centre à 2 000 m, pointant vers l'Est (+Z local = Est)
    const origin = Cartesian3.fromDegrees(6.35, 44.95, 2000.0);
    const enu = Transforms.eastNorthUpToFixedFrame(origin);
    const east = Matrix4.getColumn(enu, 0, new Cartesian3());
    const north = Matrix4.getColumn(enu, 1, new Cartesian3());
    const up = Matrix4.getColumn(enu, 2, new Cartesian3());

    // Repère local : +X = north, +Y = up, +Z = east
    const sensorMat = new Matrix4(
      north.x,
      up.x,
      east.x,
      origin.x,
      north.y,
      up.y,
      east.y,
      origin.y,
      north.z,
      up.z,
      east.z,
      origin.z,
      0,
      0,
      0,
      1,
    );

    const sensor = DetailedSensor.conic({
      id: "east-radar",
      modelMatrix: sensorMat,
      outerHalfAngle: 0.35,
      zMax: 8000.0,
      lod: 2, // 64×64
    });

    // Entité boîte placée à 800 m à l'Est (plus proche que la crête à ~3 km !)
    const boxPos = Cartesian3.add(
      origin,
      Cartesian3.multiplyByScalar(east, 800.0, new Cartesian3()),
      new Cartesian3(),
    );
    const registry = new OccluderRegistry();
    registry.add({
      id: "near-wall",
      position: boxPos,
      box: { dimensions: new Cartesian3(200, 200, 200) },
    });

    const atlas = new SensorVisibilityAtlas({ size: 512, keepCpuMirror: true });
    const entityRunner = new EntityOcclusionRunner({ atlas });
    entityRunner.setLbvh(buildLbvh(registry.extractPrimitives(), origin));
    await entityRunner.computeSensorPage(sensor, {
      ellipsoid: false,
      forceBackend: "cpu",
    });

    const terrainRunner = new TerrainOcclusionRunner({ atlas });
    terrainRunner.setTerrainField(field);
    await terrainRunner.computeSensorPage(sensor, {
      mergeExisting: true,
      forceBackend: "cpu",
    });

    const mirror = atlas.getPage(sensor).cpuMirror;
    const maxD = sensor.bounds.maxDistance;
    let entityCount = 0;
    let terrainCount = 0;
    for (let i = 0; i < 64 * 64; i++) {
      const o = i * 4;
      const d = decodeAtlasTexel(
        mirror[o],
        mirror[o + 1],
        mirror[o + 2],
        mirror[o + 3],
        maxD,
      );
      if (d.occludedKind === OCCLUDED_KIND.ENTITY) entityCount++;
      if (d.occludedKind === OCCLUDED_KIND.TERRAIN) terrainCount++;
    }
    // L'entité proche est préservée ET la crête autour est détectée en terrain
    expect(entityCount).toBeGreaterThan(20);
    expect(terrainCount).toBeGreaterThan(20);

    terrainRunner.destroy();
    entityRunner.destroy();
    atlas.destroy();
    sensor.destroy();
    registry.destroy();
    field.destroy();
  });

  it("rejects absurd pre-load globe heights and keeps attachGlobe active across multiple rebakes", () => {
    const { Event, Math: CesiumMath } = getCesium();
    const rect = {
      west: CesiumMath.toRadians(6.25),
      east: CesiumMath.toRadians(6.45),
      south: CesiumMath.toRadians(44.88),
      north: CesiumMath.toRadians(45.02),
    };

    let currentHeight = -2103888.25; // Hauteur aberrante pré-chargement tuiles
    const tileLoadProgressEvent = new Event();
    const terrainProviderChanged = new Event();
    const fakeGlobe = {
      getHeight() {
        return currentHeight;
      },
      tileLoadProgressEvent,
      terrainProviderChanged,
    };

    const manager = new SensorManager(null, { atlasSize: 256 });
    manager.attachGlobe(fakeGlobe, rect, { width: 8, height: 8 });
    // Les valeurs aberrantes < -12 000 m sont ignorées (sampledCount === 0)
    expect(manager.terrainField.sampledCount).toBe(0);

    // 1er chargement réel de tuiles
    currentHeight = 1450.0;
    tileLoadProgressEvent.raiseEvent(0);
    expect(manager.terrainField.sampledCount).toBe(64);
    expect(manager.terrainField.maxHeight).toBe(1450.0);

    // 2e chargement (LOD plus fin) : l'abonnement attachGlobe doit rester actif !
    currentHeight = 2320.0;
    tileLoadProgressEvent.raiseEvent(0);
    expect(manager.terrainField.sampledCount).toBe(64);
    expect(manager.terrainField.maxHeight).toBe(2320.0);

    manager.destroy();
  });
});
