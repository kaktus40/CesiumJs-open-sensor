import { Color, Event } from "cesium";
import {
  OccluderRegistry,
  isOccluderEntity,
} from "../src/core/OccluderRegistry.js";

const opaqueBox = { material: { color: Color.WHITE } };
const translucentBox = { material: { color: Color.WHITE.withAlpha(0.4) } };

function makeEntity(id, options = {}) {
  const entity = {
    id: id,
    definitionChanged: new Event(),
    isShowing: options.show !== false,
  };
  if (options.box) {
    entity.box = options.box;
  }
  if (options.point) {
    entity.point = options.point;
  }
  if (options.label) {
    entity.label = options.label;
  }
  if (options.polyline) {
    entity.polyline = options.polyline;
  }
  if (options.model) {
    entity.model = options.model;
  }
  if (options.detailedSensor) {
    entity.detailedSensor = options.detailedSensor;
  }
  return entity;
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

describe("isOccluderEntity", function () {
  it("retient les graphismes volumiques opaques", function () {
    expect(isOccluderEntity(makeEntity("box", { box: opaqueBox }))).toBe(true);
    expect(
      isOccluderEntity(
        makeEntity("cyl", { box: { material: { color: Color.RED } } }),
      ),
    ).toBe(true);
  });

  it("ignore les graphismes sans volume", function () {
    expect(isOccluderEntity(makeEntity("point", { point: {} }))).toBe(false);
    expect(isOccluderEntity(makeEntity("label", { label: {} }))).toBe(false);
    expect(isOccluderEntity(makeEntity("line", { polyline: {} }))).toBe(false);
    expect(isOccluderEntity(makeEntity("empty"))).toBe(false);
  });

  it("traite un modèle comme un occluder, sauf si models: false", function () {
    const model = makeEntity("model", { model: { uri: "tower.glb" } });
    expect(isOccluderEntity(model)).toBe(true);
    expect(isOccluderEntity(model, { models: false })).toBe(false);
  });

  it("ignore l’entité qui porte un senseur détaillé", function () {
    expect(
      isOccluderEntity(
        makeEntity("pylon", { box: opaqueBox, detailedSensor: {} }),
      ),
    ).toBe(false);
  });

  it("ignore les entités translucides", function () {
    expect(isOccluderEntity(makeEntity("glass", { box: translucentBox }))).toBe(
      false,
    );
  });

  it("ignore les contours sans volume rempli", function () {
    const outlineBox = { material: { color: Color.WHITE }, fill: false };
    expect(isOccluderEntity(makeEntity("outline", { box: outlineBox }))).toBe(
      false,
    );
  });
});

describe("OccluderRegistry", function () {
  it("enregistre les occluders d’une collection suivie", function () {
    const box = makeEntity("wall", { box: opaqueBox });
    const label = makeEntity("label", { label: {} });
    const registry = new OccluderRegistry();
    registry.addCollection(makeCollection([box, label]));

    expect(registry.getCount()).toBe(1);
    expect(registry.has(box)).toBe(true);
    expect(registry.has(label)).toBe(false);
    expect(registry.getOccluders()[0]).toBe(box);
  });

  it("suit les ajouts et retraits de la collection", function () {
    const collection = makeCollection();
    const registry = new OccluderRegistry();
    registry.addCollection(collection);

    const box = makeEntity("wall", { box: opaqueBox });
    collection.add(box);
    expect(registry.getCount()).toBe(1);

    collection.remove(box);
    expect(registry.getCount()).toBe(0);
  });

  it("réévalue une entité quand sa définition change", function () {
    const entity = makeEntity("building", { point: {} });
    const collection = makeCollection([entity]);
    const registry = new OccluderRegistry();
    registry.addCollection(collection);
    expect(registry.getCount()).toBe(0);

    entity.box = opaqueBox;
    entity.definitionChanged.raiseEvent(entity, "box");
    expect(registry.has(entity)).toBe(true);

    delete entity.box;
    entity.definitionChanged.raiseEvent(entity, "box");
    expect(registry.has(entity)).toBe(false);
  });

  it("émet changed et incrémente version", function () {
    const registry = new OccluderRegistry();
    let events = 0;
    registry.changed.addEventListener(function () {
      events++;
    });

    const box = makeEntity("wall", { box: opaqueBox });
    const version = registry.version;
    registry.add(box);
    expect(registry.version).toBeGreaterThan(version);
    expect(events).toBe(1);
  });

  it("add explicite outre-passe le filtre par défaut", function () {
    const registry = new OccluderRegistry();
    const point = makeEntity("marker", { point: {} });
    expect(registry.add(point)).toBe(true);
    expect(registry.getCount()).toBe(1);
  });

  it("ignore une collection déjà suivie", function () {
    const collection = makeCollection();
    const registry = new OccluderRegistry();
    expect(registry.addCollection(collection)).toBe(true);
    expect(registry.addCollection(collection)).toBe(false);
  });

  it("removeCollection retire les entités de cette collection", function () {
    const collection = makeCollection([makeEntity("wall", { box: opaqueBox })]);
    const registry = new OccluderRegistry();
    const explicit = makeEntity("explicit", { point: {} });

    registry.addCollection(collection);
    registry.add(explicit);
    expect(registry.getCount()).toBe(2);

    expect(registry.removeCollection(collection)).toBe(true);
    expect(registry.getCount()).toBe(1);
    expect(registry.has(explicit)).toBe(true);
  });

  it("applique un filtre personnalisé", function () {
    const collection = makeCollection([
      makeEntity("keep", { box: opaqueBox }),
      makeEntity("drop", { box: opaqueBox }),
    ]);
    const registry = new OccluderRegistry({
      filter: function (entity) {
        return entity.id === "keep";
      },
    });
    registry.addCollection(collection);

    expect(registry.getCount()).toBe(1);
    expect(registry.has(collection.values[0])).toBe(true);
  });

  it("mémorise l’instant d’évaluation", function () {
    const registry = new OccluderRegistry();
    const time = { secondsOfDay: 42 };
    registry.update(time);
    expect(registry.getTime()).toBe(time);
  });

  it("libère les abonnements à la destruction", function () {
    const collection = makeCollection();
    const registry = new OccluderRegistry();
    registry.addCollection(collection);
    registry.add(makeEntity("explicit", { point: {} }));

    registry.destroy();
    expect(registry.isDestroyed()).toBe(true);
    expect(registry.getCount()).toBe(0);

    collection.add(makeEntity("late", { box: opaqueBox }));
    expect(registry.getCount()).toBe(0);
  });
});
