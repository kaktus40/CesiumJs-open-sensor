import {
  Cartesian3,
  Color,
  ConstantPositionProperty,
  Event,
  Matrix4,
} from "cesium";
import { SensorManager } from "../src/core/SensorManager.js";
import { DetailedSensor } from "../src/core/DetailedSensor.js";

function makeSensor(id, translation) {
  return new DetailedSensor({
    id: id,
    conic: { elevationMin: 0.2, elevationMax: 1.0 },
    zMin: 0.0,
    zMax: 1000.0,
    modelMatrix: Matrix4.fromTranslation(translation || Cartesian3.ZERO),
    lod: 2,
  });
}

function makeEntity(id, center) {
  return {
    id: id,
    definitionChanged: new Event(),
    position: new ConstantPositionProperty(center || new Cartesian3(0, 0, 500)),
    box: {
      dimensions: new Cartesian3(100, 100, 100),
      material: { color: Color.WHITE },
    },
  };
}

function makeLabel(id) {
  return { id: id, definitionChanged: new Event(), label: {} };
}

function makeCollection(entities = []) {
  const collection = {
    values: entities.slice(),
    collectionChanged: new Event(),
  };
  collection.add = function (entity) {
    this.values.push(entity);
    this.collectionChanged.raiseEvent(this, [entity], [], []);
  };
  collection.remove = function (entity) {
    const index = this.values.indexOf(entity);
    if (index !== -1) {
      this.values.splice(index, 1);
    }
    this.collectionChanged.raiseEvent(this, [], [entity], []);
  };
  return collection;
}

function makeComputeDescriptor(options = {}) {
  const journal = { devicesDetruits: 0 };
  const device = {
    destroy() {
      journal.devicesDetruits++;
    },
  };
  const webgpuActif = options.webgpu !== false;
  return {
    journal,
    descripteur: {
      niveau: options.niveau || (webgpuActif ? "webgpu" : "webgl2"),
      webgpu: {
        disponible: webgpuActif,
        raison: null,
        info: null,
        adaptateur: null,
        device: webgpuActif ? device : null,
      },
      webgl2: {
        disponible: options.webgl2 !== false,
        raison: null,
        renderer: "ANGLE (Intel, Mesa Intel(R) Graphics)",
        timer: false,
      },
      ordre: ["webgpu", "webgl2", "cpu"],
    },
  };
}

describe("SensorManager", function () {
  it("refuses double ownership but allows a detached sensor to move", function () {
    const first = new SensorManager();
    const second = new SensorManager();
    const sensor = makeSensor("s");
    expect(first.addSensor(sensor)).toBe(true);
    expect(first.addSensor(sensor)).toBe(false);
    expect(function () {
      second.addSensor(sensor);
    }).toThrow();
    expect(first.removeSensor(sensor)).toBe(true);
    expect(second.addSensor(sensor)).toBe(true);
    first.destroy();
    second.destroy();
  });

  it("increments global versions when a flag changes", function () {
    const manager = new SensorManager();
    const sensor = makeSensor("s");
    manager.addSensor(sensor);
    sensor.update(1000);
    expect(sensor.dirty).toBe(false);
    const before = manager.version.terrain;
    expect(manager.setTerrainOcclusion(true)).toBe(true);
    expect(manager.version.terrain).toBe(before + 1);
    expect(sensor.dirty).toBe(true);
    expect(manager.setTerrainOcclusion(true)).toBe(false);
    expect(manager.getOcclusionOptions().tiles3D).toBe(false);
    manager.destroy();
  });

  it("tracks explicit occluders and per-sensor exclusions", function () {
    const manager = new SensorManager();
    const entity = makeEntity("occ", new Cartesian3(0, 0, 500));
    const sensor = makeSensor("s");
    manager.addSensor(sensor, { excludedEntities: [entity] });
    sensor.update(1000);
    const before = manager.version.entities;
    expect(manager.addOccluder(entity)).toBe(true);
    expect(manager.version.entities).toBe(before + 1);
    expect(sensor.dirty).toBe(true);
    manager.removeOccluder(entity);
    manager.destroy();
  });

  it("targets only sensors whose BDV touches a 3D Tiles region", function () {
    const manager = new SensorManager({ tiles3D: true });
    const near = makeSensor("near", Cartesian3.ZERO);
    const far = makeSensor("far", new Cartesian3(1e6, 0, 0));
    manager.addSensor(near);
    manager.addSensor(far);
    near.update(1000);
    far.update(1000);
    expect(near.dirty).toBe(false);
    expect(far.dirty).toBe(false);

    manager.notifyTiles3DChanged({
      center: new Cartesian3(0, 0, 500),
      radius: 100,
    });
    expect(near.dirty).toBe(true);
    expect(far.dirty).toBe(false);
    manager.destroy();
  });

  it("subscribes to Globe and tileset events", function () {
    const manager = new SensorManager({ terrain: true, tiles3D: true });
    const sensor = makeSensor("s");
    manager.addSensor(sensor);
    sensor.update(1000);

    const tileQueue = new Event();
    const providerChanged = new Event();
    const tileLoad = new Event();
    const globe = {
      tileLoadProgressEvent: tileQueue,
      terrainProviderChanged: providerChanged,
    };
    const tileset = { tileLoad: tileLoad, tileUnload: new Event() };
    manager.attachGlobe(globe);
    manager.attachTileset(tileset);

    const beforeTerrain = manager.version.terrain;
    tileQueue.raiseEvent(4);
    expect(manager.version.terrain).toBe(beforeTerrain);
    tileQueue.raiseEvent(0);
    expect(manager.version.terrain).toBe(beforeTerrain + 1);

    const beforeTiles = manager.version.tiles3D;
    tileLoad.raiseEvent({
      boundingSphere: { center: new Cartesian3(0, 0, 500), radius: 100 },
    });
    expect(manager.version.tiles3D).toBe(beforeTiles + 1);
    manager.destroy();
  });

  it("orders dirty sensors by camera distance within the budget", function () {
    const manager = new SensorManager();
    const close = makeSensor("close", new Cartesian3(100, 0, 0));
    const distant = makeSensor("distant", new Cartesian3(1e6, 0, 0));
    manager.addSensor(distant);
    manager.addSensor(close);
    manager.setCamera({ positionWC: new Cartesian3(0, 0, 0) });
    expect(manager.update(10000)).toBe(2);
    expect(close.getMesh().indices.length > 0).toBe(true);
    expect(distant.getMesh().indices.length > 0).toBe(true);
    manager.destroy();
  });

  it("suit une collection avec le filtre par défaut et invalide les senseurs", function () {
    const manager = new SensorManager();
    const sensor = makeSensor("s");
    manager.addSensor(sensor);
    sensor.update(1000);
    expect(sensor.dirty).toBe(false);

    const wall = makeEntity("wall");
    const carrier = {
      id: "carrier",
      definitionChanged: new Event(),
      detailedSensor: {},
    };
    const before = manager.version.entities;
    const collection = makeCollection([wall, makeLabel("label"), carrier]);

    expect(manager.attachEntityCollection(collection)).toBe(true);
    expect(manager.version.entities).toBeGreaterThan(before);
    expect(sensor.dirty).toBe(true);
    expect(manager._registry.getCount()).toBe(1);
    expect(manager._registry.has(wall)).toBe(true);
    manager.destroy();
  });

  it("ne retire qu'une collection et préserve les autres sources", function () {
    const manager = new SensorManager();
    const first = makeCollection([makeEntity("first")]);
    const second = makeCollection([makeEntity("second")]);
    const shared = makeEntity("shared");

    manager.attachEntityCollection(first);
    manager.attachEntityCollection(second);
    manager.addOccluder(shared);
    const withShared = makeCollection([shared, makeEntity("third")]);
    manager.attachEntityCollection(withShared);
    expect(manager._registry.getCount()).toBe(4);

    expect(manager.detachEntityCollection(withShared)).toBe(true);
    expect(manager._registry.has(shared)).toBe(true); // toujours explicite
    expect(manager._registry.has(withShared.values[1])).toBe(false);
    expect(manager._registry.has(first.values[0])).toBe(true);

    expect(manager.detachEntityCollection(first)).toBe(true);
    expect(manager._registry.has(first.values[0])).toBe(false);
    expect(manager._registry.has(second.values[0])).toBe(true);
    expect(manager.detachEntityCollection(second)).toBe(true);
    expect(manager._registry.has(shared)).toBe(true);
    manager.destroy();
  });

  it("réévalue les entités observées après attachement", function () {
    const manager = new SensorManager();
    const entity = {
      id: "later",
      definitionChanged: new Event(),
      position: new ConstantPositionProperty(new Cartesian3(0, 0, 500)),
    };
    const collection = makeCollection([entity]);
    manager.attachEntityCollection(collection);
    expect(manager._registry.has(entity)).toBe(false);

    entity.box = {
      dimensions: new Cartesian3(100, 100, 100),
      material: { color: Color.WHITE },
    };
    entity.definitionChanged.raiseEvent(entity, "box");
    expect(manager._registry.has(entity)).toBe(true);

    delete entity.box;
    entity.definitionChanged.raiseEvent(entity, "box");
    expect(manager._registry.has(entity)).toBe(false);

    collection.add(entity);
    expect(manager._registry.isDestroyed()).toBe(false);
    manager.destroy();
  });

  it("refuse une collision d’identifiants sans modifier le registre", function () {
    const manager = new SensorManager();
    const explicit = makeEntity("dup");
    const other = makeEntity("dup");
    manager.addOccluder(explicit);

    expect(() =>
      manager.attachEntityCollection(makeCollection([other])),
    ).toThrow(/identifiant/);
    expect(manager._registry.getCount()).toBe(1);
    expect(manager._registry.getOccluders()[0]).toBe(explicit);

    const first = makeCollection([makeEntity("dup-2")]);
    const second = makeCollection([makeEntity("dup-2")]);
    manager.attachEntityCollection(first);
    expect(() => manager.attachEntityCollection(second)).toThrow(/identifiant/);
    expect(manager._registry.getCount()).toBe(2);
    manager.detachEntityCollection(first);
    expect(manager._registry.getCount()).toBe(1);

    const inside = makeCollection([makeEntity("same"), makeEntity("same")]);
    expect(() => manager.attachEntityCollection(inside)).toThrow(/identifiant/);
    expect(manager._registry.getCount()).toBe(1);
    manager.destroy();
  });

  it("garde des abonnements indépendants entre managers", function () {
    const first = new SensorManager();
    const second = new SensorManager();
    const collection = makeCollection([makeEntity("wall")]);

    first.attachEntityCollection(collection);
    second.attachEntityCollection(collection);
    expect(first._registry.getCount()).toBe(1);
    expect(second._registry.getCount()).toBe(1);

    expect(first.detachEntityCollection(collection)).toBe(true);
    expect(first._registry.getCount()).toBe(0);
    expect(second._registry.getCount()).toBe(1);
    collection.add(makeEntity("late"));
    expect(first._registry.getCount()).toBe(0);
    expect(second._registry.getCount()).toBe(2);
    first.destroy();
    second.destroy();
  });

  it("applique occluderFilter sans toucher aux enregistrements explicites", function () {
    const manager = new SensorManager({
      occluderFilter: function (entity) {
        return entity.id === "keep";
      },
    });
    const keep = makeEntity("keep");
    const drop = makeEntity("drop");
    manager.attachEntityCollection(makeCollection([keep, drop]));
    expect(manager._registry.has(keep)).toBe(true);
    expect(manager._registry.has(drop)).toBe(false);

    manager.addOccluder(drop);
    expect(manager._registry.has(drop)).toBe(true);
    manager.destroy();
  });

  it("ignore les appels répétés et libère les abonnements à la destruction", function () {
    const manager = new SensorManager();
    const collection = makeCollection();
    expect(manager.attachEntityCollection(collection)).toBe(true);
    expect(manager.attachEntityCollection(collection)).toBe(false);
    expect(manager.detachEntityCollection(collection)).toBe(true);
    expect(manager.detachEntityCollection(collection)).toBe(false);
    expect(() => manager.attachEntityCollection({})).toThrow();

    manager.attachEntityCollection(collection);
    manager.destroy();
    collection.add(makeEntity("late"));
    expect(manager._registry.isDestroyed()).toBe(true);
    expect(manager._registry.getCount()).toBe(0);
  });

  it("replie tous les senseurs de WebGPU vers WebGL2 après un échec", async function () {
    const banc = makeComputeDescriptor();
    const manager = new SensorManager({
      _computeDetection: () => banc.descripteur,
    });
    const premier = makeSensor("premier");
    const second = makeSensor("second");
    manager.addSensor(premier);
    manager.addSensor(second);
    await manager._computeBackendReady;
    expect(manager._computeInstance.niveau).toBe("webgpu");
    const instanceWebgpu = manager._computeInstance;

    premier._computeFailure(instanceWebgpu);

    expect(manager._computeInstance.niveau).toBe("webgl2");
    expect(manager._computeBackend.niveau).toBe("webgl2");
    expect(manager._computeBackend.webgpu.device).toBeNull();
    expect(banc.journal.devicesDetruits).toBe(1);
    expect(premier._computeBackend).toBe(manager._computeInstance);
    expect(second._computeBackend).toBe(manager._computeInstance);
    expect(premier._computeCache).toBe(manager._computeCache);
    expect(second._computeCache).toBe(manager._computeCache);

    second._computeFailure(instanceWebgpu);
    expect(manager._computeInstance.niveau).toBe("webgl2");
    expect(banc.journal.devicesDetruits).toBe(1);
    manager.destroy();
  });

  it("replie de WebGL2 vers CPU et retire le signal aux senseurs", async function () {
    const banc = makeComputeDescriptor({ webgpu: false });
    const manager = new SensorManager({
      _computeDetection: () => banc.descripteur,
    });
    const senseur = makeSensor("s");
    manager.addSensor(senseur);
    await manager._computeBackendReady;
    expect(manager._computeInstance.niveau).toBe("webgl2");
    const instanceWebgl2 = manager._computeInstance;

    senseur._computeFailure(instanceWebgl2);

    expect(manager._computeInstance).toBeNull();
    expect(manager._computeNiveau).toBe("cpu");
    expect(manager._computeBackend.niveau).toBe("cpu");
    expect(senseur._computeBackend).toBe(undefined);
    expect(senseur._computeFailure).toBe(undefined);
    expect(senseur._computeCache).toBe(undefined);
    manager.destroy();
  });

  it("détruit le device WebGPU quand WebGL2 est retenu sans instance WebGPU", async function () {
    const banc = makeComputeDescriptor({ niveau: "webgl2" });
    const manager = new SensorManager({
      _computeDetection: () => banc.descripteur,
    });
    await manager._computeBackendReady;
    expect(manager._computeInstance.niveau).toBe("webgl2");
    expect(banc.journal.devicesDetruits).toBe(1);
    manager.destroy();
    expect(banc.journal.devicesDetruits).toBe(1);
  });

  it("libère le cache à la destruction du manager", async function () {
    const banc = makeComputeDescriptor();
    const manager = new SensorManager({
      _computeDetection: () => banc.descripteur,
    });
    const senseur = makeSensor("s");
    manager.addSensor(senseur);
    await manager._computeBackendReady;
    expect(senseur._computeCache).toBe(manager._computeCache);
    manager.destroy();
    expect(manager._computeCache.size()).toBe(0);
    expect(senseur._computeCache).toBe(undefined);
  });

  it("détruit un device acquis même si le niveau CPU est retenu", async function () {
    const banc = makeComputeDescriptor({ niveau: "cpu" });
    const manager = new SensorManager({
      _computeDetection: () => banc.descripteur,
    });
    await manager._computeBackendReady;
    expect(manager._computeInstance).toBeNull();
    expect(banc.journal.devicesDetruits).toBe(1);
    manager.destroy();
    expect(banc.journal.devicesDetruits).toBe(1);
  });
});
