import { Cartesian3, Color, Matrix4, Transforms } from "cesium";
import {
  clearModelBoundsCache,
  configureModelBounds,
  requestModelBounds,
} from "../src/core/GltfBounds.js";
import { OccluderRegistry } from "../src/core/OccluderRegistry.js";
import { entityToOccluder } from "../src/core/EntityOccluder.js";
import { segmentOccluder } from "../src/core/RayShapes.js";

const origin = Cartesian3.fromDegrees(-75.0, 40.0, 1000.0);
const matrix = Transforms.eastNorthUpToFixedFrame(origin);

function world(x, y, z) {
  return Matrix4.multiplyByPoint(
    matrix,
    new Cartesian3(x, y, z),
    new Cartesian3(),
  );
}

function makeEntity(id, graphics, options = {}) {
  const entity = {
    id: id,
    isShowing: options.isShowing !== false,
    computeModelMatrix: function () {
      return options.matrix || matrix;
    },
    definitionChanged: {
      listeners: [],
      addEventListener: function (listener) {
        this.listeners.push(listener);
        return function () {};
      },
      raiseEvent: function () {
        for (const listener of this.listeners) {
          listener(entity);
        }
      },
    },
  };
  Object.assign(entity, graphics);
  if (options.availability) {
    entity.availability = options.availability;
    entity.isAvailable = function () {
      return options.available !== false;
    };
  }
  return entity;
}

describe("entityToOccluder", function () {
  it("convertit une boîte en OBB", function () {
    const entity = makeEntity("wall", {
      box: { dimensions: new Cartesian3(20, 10, 10) },
    });
    const descriptor = entityToOccluder(entity);

    expect(descriptor.kind).toBe("box");
    expect(descriptor.minimum.x).toBe(-10);
    expect(descriptor.maximum.z).toBe(5);
    expect(descriptor.boundingSphere.radius).toBeCloseTo(
      Cartesian3.magnitude(new Cartesian3(10, 5, 5)),
      6,
    );
    expect(
      segmentOccluder(world(-100, 0, 0), world(100, 0, 0), descriptor).hit,
    ).toBe(true);
  });

  it("convertit un ellipsoïde", function () {
    const entity = makeEntity("dome", {
      ellipsoid: { radii: new Cartesian3(50, 40, 30) },
    });
    const descriptor = entityToOccluder(entity);

    expect(descriptor.kind).toBe("ellipsoid");
    expect(descriptor.boundingSphere.radius).toBe(50);
  });

  it("convertit un cylindre", function () {
    const entity = makeEntity("tower", {
      cylinder: {
        length: 20,
        topRadius: 5,
        bottomRadius: 5,
      },
    });
    const descriptor = entityToOccluder(entity);

    expect(descriptor.kind).toBe("cylinder");
    expect(descriptor.length).toBe(20);
    expect(descriptor.boundingSphere.radius).toBeCloseTo(Math.sqrt(125), 6);
  });

  it("convertit un plan", function () {
    const entity = makeEntity("floor", { plane: {} });
    const descriptor = entityToOccluder(entity);

    expect(descriptor.kind).toBe("plane");
    expect(descriptor.boundingSphere.radius).toBe(Infinity);
  });

  it("convertit un mur en triangles", function () {
    const entity = makeEntity("wall", {
      wall: {
        positions: [
          Cartesian3.fromDegrees(-75.0, 40.0, 0.0),
          Cartesian3.fromDegrees(-75.0, 40.01, 0.0),
        ],
        maximumHeights: [1000.0, 1000.0],
      },
    });
    const descriptor = entityToOccluder(entity);

    expect(descriptor.kind).toBe("triangles");
    expect(descriptor.triangles.length).toBe(18);
  });

  it("ignore les entités masquées, indisponibles ou sans pose", function () {
    const box = { box: { dimensions: new Cartesian3(10, 10, 10) } };
    const wall = {
      wall: {
        positions: [
          Cartesian3.fromDegrees(-75.0, 40.0, 0.0),
          Cartesian3.fromDegrees(-75.0, 40.01, 0.0),
        ],
        maximumHeights: [1000.0, 1000.0],
      },
    };
    expect(
      entityToOccluder(makeEntity("hidden", box, { isShowing: false })),
    ).toBeNull();
    expect(
      entityToOccluder(makeEntity("hidden-wall", wall, { isShowing: false })),
    ).toBeNull();
    expect(
      entityToOccluder(
        makeEntity("unavailable", box, {
          availability: {},
          available: false,
        }),
      ),
    ).toBeNull();

    const noPose = makeEntity("no-pose", box);
    noPose.computeModelMatrix = undefined;
    expect(entityToOccluder(noPose)).toBeNull();
  });

  it("ignore un graphisme masqué", function () {
    const entity = makeEntity("hidden-box", {
      box: { dimensions: new Cartesian3(10, 10, 10), show: false },
    });
    expect(entityToOccluder(entity)).toBeNull();
  });

  it("convertit un corridor extrudé en prisme", function () {
    const entity = makeEntity("corridor", {
      corridor: {
        positions: [
          Cartesian3.fromDegrees(-75.0, 40.0, 0.0),
          Cartesian3.fromDegrees(-75.0, 40.01, 0.0),
        ],
        width: 20.0,
        height: 0.0,
        extrudedHeight: 50.0,
      },
    });
    const descriptor = entityToOccluder(entity);

    expect(descriptor.kind).toBe("triangles");
    // Six quads par segment : fond, dessus et quatre flancs.
    expect(descriptor.triangles.length).toBe(6 * 6 * 3);

    const west = Cartesian3.fromDegrees(-75.001, 40.005, 25.0);
    const east = Cartesian3.fromDegrees(-74.999, 40.005, 25.0);
    expect(segmentOccluder(west, east, descriptor).hit).toBe(true);
  });

  it("convertit un corridor plat sans extrusion", function () {
    const entity = makeEntity("corridor-flat", {
      corridor: {
        positions: [
          Cartesian3.fromDegrees(-75.0, 40.0, 0.0),
          Cartesian3.fromDegrees(-75.0, 40.01, 0.0),
        ],
        width: 20.0,
        height: 10.0,
      },
    });
    const descriptor = entityToOccluder(entity);

    expect(descriptor.kind).toBe("triangles");
    expect(descriptor.triangles.length).toBe(18);

    const above = Cartesian3.fromDegrees(-75.0, 40.002, 500.0);
    const below = Cartesian3.fromDegrees(-75.0, 40.002, -10.0);
    expect(segmentOccluder(above, below, descriptor).hit).toBe(true);
  });

  it("convertit un polygone extrudé en nappe et flancs", function () {
    const entity = makeEntity("polygon", {
      polygon: {
        hierarchy: {
          positions: [
            Cartesian3.fromDegrees(-75.002, 40.002, 0.0),
            Cartesian3.fromDegrees(-74.998, 40.002, 0.0),
            Cartesian3.fromDegrees(-74.998, 39.998, 0.0),
            Cartesian3.fromDegrees(-75.002, 39.998, 0.0),
          ],
        },
        height: 0.0,
        extrudedHeight: 40.0,
      },
    });
    const descriptor = entityToOccluder(entity);

    expect(descriptor.kind).toBe("triangles");
    // Nappe et fond : deux triangles chacun, plus quatre flancs de deux.
    expect(descriptor.triangles.length).toBe(12 * 9);

    const west = Cartesian3.fromDegrees(-75.003, 40.0, 20.0);
    const east = Cartesian3.fromDegrees(-74.997, 40.0, 20.0);
    expect(segmentOccluder(west, east, descriptor).hit).toBe(true);
  });

  it("triangule un polygone concave (ear clipping)", function () {
    // U de 80 × 80 m, évidé de 40 × 60 m : l’éventail depuis le premier
    // sommet couvrirait l’évidement, pas l’ear clipping.
    const entity = makeEntity("polygon-concave", {
      polygon: {
        hierarchy: {
          positions: [
            world(0.0, 0.0, 0.0),
            world(80.0, 0.0, 0.0),
            world(80.0, 80.0, 0.0),
            world(60.0, 80.0, 0.0),
            world(60.0, 20.0, 0.0),
            world(20.0, 20.0, 0.0),
            world(20.0, 80.0, 0.0),
            world(0.0, 80.0, 0.0),
          ],
        },
        // `world()` est relatif à l’origine ENU, à 1000 m d’altitude.
        height: 1000.0,
      },
    });
    const descriptor = entityToOccluder(entity);

    expect(descriptor.kind).toBe("triangles");
    expect(descriptor.triangles.length).toBe(6 * 9);

    const notchTop = world(40.0, 50.0, 500.0);
    const notchBottom = world(40.0, 50.0, -10.0);
    expect(segmentOccluder(notchTop, notchBottom, descriptor).hit).toBe(false);

    const legTop = world(10.0, 50.0, 500.0);
    const legBottom = world(10.0, 50.0, -10.0);
    expect(segmentOccluder(legTop, legBottom, descriptor).hit).toBe(true);
  });

  it("convertit un polylineVolume en prisme par segment", function () {
    const entity = makeEntity("tube", {
      polylineVolume: {
        positions: [
          Cartesian3.fromDegrees(-75.0, 40.0, 100.0),
          Cartesian3.fromDegrees(-75.0, 40.01, 100.0),
        ],
        shape: [
          { x: -5.0, y: -5.0 },
          { x: 5.0, y: -5.0 },
          { x: 5.0, y: 5.0 },
          { x: -5.0, y: 5.0 },
        ],
      },
    });
    const descriptor = entityToOccluder(entity);

    expect(descriptor.kind).toBe("triangles");
    expect(descriptor.triangles.length).toBe(6 * 6 * 3);

    const west = Cartesian3.fromDegrees(-75.001, 40.005, 100.0);
    const east = Cartesian3.fromDegrees(-74.999, 40.005, 100.0);
    expect(segmentOccluder(west, east, descriptor).hit).toBe(true);
  });

  it("ignore les modèles et les volumes sans étendue", function () {
    expect(entityToOccluder(makeEntity("model", { model: {} }))).toBeNull();
    expect(
      entityToOccluder(
        makeEntity("corridor", {
          corridor: {
            positions: [
              Cartesian3.fromDegrees(-75.0, 40.0, 0.0),
              Cartesian3.fromDegrees(-75.0, 40.01, 0.0),
            ],
            width: 0.0,
          },
        }),
      ),
    ).toBeNull();
    expect(
      entityToOccluder(
        makeEntity("polygon", {
          polygon: {
            hierarchy: {
              positions: [
                Cartesian3.fromDegrees(-75.0, 40.0, 0.0),
                Cartesian3.fromDegrees(-74.9, 40.0, 0.0),
              ],
            },
          },
        }),
      ),
    ).toBeNull();
    expect(
      entityToOccluder(
        makeEntity("polylineVolume", {
          polylineVolume: {
            positions: [
              Cartesian3.fromDegrees(-75.0, 40.0, 10.0),
              Cartesian3.fromDegrees(-75.0, 40.01, 10.0),
            ],
            shape: [
              { x: 0.0, y: 0.0 },
              { x: 0.0, y: 0.0 },
              { x: 0.0, y: 0.0 },
            ],
          },
        }),
      ),
    ).toBeNull();
  });

  it("écarte une boîte aux dimensions invalides", function () {
    const entity = makeEntity("flat", {
      box: { dimensions: new Cartesian3(10, 0, 10) },
    });
    expect(entityToOccluder(entity)).toBeNull();
  });
});

describe("OccluderRegistry.getDescriptors", function () {
  function makeBoxEntity(id) {
    return {
      id: id,
      isShowing: true,
      computeModelMatrix: function () {
        return matrix;
      },
      box: {
        dimensions: new Cartesian3(20, 20, 20),
        material: { color: Color.WHITE },
      },
      definitionChanged: {
        listeners: [],
        addEventListener: function (listener) {
          this.listeners.push(listener);
          return function () {};
        },
        raiseEvent: function (entity) {
          for (const listener of this.listeners) {
            listener(entity);
          }
        },
      },
    };
  }

  it("met les descripteurs en cache par version", function () {
    const registry = new OccluderRegistry();
    const entity = makeBoxEntity("wall");
    registry.add(entity);

    const first = registry.getDescriptors();
    const second = registry.getDescriptors();
    expect(first.length).toBe(1);
    expect(first === second).toBe(true);

    entity.box.dimensions = new Cartesian3(100, 20, 20);
    entity.definitionChanged.raiseEvent(entity);
    const third = registry.getDescriptors();
    expect(third === first).toBe(false);
    expect(third[0].maximum.x).toBe(50);
  });

  it("omet les entités non affichées", function () {
    const registry = new OccluderRegistry();
    const entity = makeBoxEntity("wall");
    registry.add(entity);
    entity.isShowing = false;

    // La définition a changé sans passer par le registre : forcer une version.
    registry.remove(entity);
    registry.add(entity);
    expect(registry.getDescriptors().length).toBe(0);
  });
});

describe("entityToOccluder — modèles", function () {
  const gltf = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ min: [-1.0, -2.0, -3.0], max: [4.0, 5.0, 6.0] }],
  };

  function stubFetch() {
    const encoded = new globalThis.TextEncoder().encode(JSON.stringify(gltf));
    return function () {
      return Promise.resolve({
        ok: true,
        arrayBuffer: function () {
          return Promise.resolve(encoded.buffer);
        },
      });
    };
  }

  it("n'occulte pas avant le chargement des bornes", function () {
    clearModelBoundsCache();
    const entity = makeEntity("tower", { model: { uri: "tower.glb" } });
    expect(entityToOccluder(entity)).toBeNull();
    clearModelBoundsCache();
  });

  it("approche le modèle par la boîte englobante de son glTF", async function () {
    clearModelBoundsCache();
    configureModelBounds({
      baseUrl: "https://example.test/models/",
      fetch: stubFetch(),
    });
    const entity = makeEntity("tower", { model: { uri: "tower.glb" } });
    await requestModelBounds("tower.glb");

    const descriptor = entityToOccluder(entity);
    expect(descriptor.kind).toBe("box");
    // glTF Y haut -> Cesium Z haut : (x, y, z) -> (x, -z, y).
    expect(descriptor.minimum.x).toBe(-1);
    expect(descriptor.minimum.y).toBe(-6);
    expect(descriptor.minimum.z).toBe(-2);
    expect(descriptor.maximum.x).toBe(4);
    expect(descriptor.maximum.y).toBe(3);
    expect(descriptor.maximum.z).toBe(5);
    clearModelBoundsCache();
  });

  it("applique l'échelle et ignore un modèle translucide", async function () {
    clearModelBoundsCache();
    configureModelBounds({
      baseUrl: "https://example.test/models/",
      fetch: stubFetch(),
    });
    await requestModelBounds("scaled.glb");

    const scaled = entityToOccluder(
      makeEntity("scaled", { model: { uri: "scaled.glb", scale: 2.0 } }),
    );
    expect(scaled.maximum.x).toBe(8);
    expect(scaled.maximum.z).toBe(10);

    const translucent = entityToOccluder(
      makeEntity("ghost", {
        model: { uri: "scaled.glb", color: Color.WHITE.withAlpha(0.4) },
      }),
    );
    expect(translucent).toBeNull();
    clearModelBoundsCache();
  });

  it("invalide le registre quand les bornes arrivent", async function () {
    clearModelBoundsCache();
    configureModelBounds({
      baseUrl: "https://example.test/models/",
      fetch: stubFetch(),
    });
    const registry = new OccluderRegistry({ filter: () => true });
    registry.add(makeEntity("late", { model: { uri: "late.glb" } }));

    expect(registry.getDescriptors().length).toBe(0);
    const version = registry.version;

    await requestModelBounds("late.glb");

    expect(registry.version).toBeGreaterThan(version);
    expect(registry.getDescriptors().length).toBe(1);
    registry.destroy();
    clearModelBoundsCache();
  });
});
