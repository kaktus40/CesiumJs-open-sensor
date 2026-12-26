import assert from "node:assert/strict";
import { getCesium } from "../src/cesium.js";
import { DetailedSensorGraphics } from "../src/dataSources/DetailedSensorGraphics.js";
import { DetailedSensorVisualizer } from "../src/dataSources/DetailedSensorVisualizer.js";

function createFakeEntityCollection(entities = []) {
  const { Event } = getCesium();
  const collectionChanged = new Event();
  const values = entities.slice();
  return {
    values,
    collectionChanged,
    add(entity) {
      values.push(entity);
      collectionChanged.raiseEvent(this, [entity], [], []);
      return entity;
    },
    remove(entity) {
      const idx = values.indexOf(entity);
      if (idx >= 0) {
        values.splice(idx, 1);
        collectionChanged.raiseEvent(this, [], [entity], []);
      }
    },
  };
}

describe("Lot L7 — DetailedSensorVisualizer (in-place updates, multi-manager & ID collisions)", () => {
  it("updates moving entities in place with zero DetailedSensor recreation and cleans up on removal", () => {
    const { Cartesian3, Color, ConstantPositionProperty, JulianDate } =
      getCesium();

    const posProp = new ConstantPositionProperty(
      Cartesian3.fromDegrees(6.0, 45.0, 1000.0),
    );
    const entity = {
      id: "drone-1",
      isShowing: true,
      position: posProp,
      detailedSensor: new DetailedSensorGraphics({
        id: "front-cone",
        type: "conic",
        outerHalfAngle: 0.4,
        zMax: 5000.0,
        color: Color.CYAN.withAlpha(0.3),
        lod: 2,
      }),
    };

    const collection = createFakeEntityCollection([entity]);
    const viz = new DetailedSensorVisualizer(null, collection, {
      atlasSize: 512,
    });
    const now = JulianDate.now();

    viz.update(now);
    assert.equal(viz.createdSensorCount, 1);
    const sensor = viz.getSensorForEntity(entity);
    assert.ok(sensor !== null);
    const initialOriginX = sensor.origin.x;

    // Déplacements successifs + changement couleur/LOD : zéro recréation !
    for (let step = 1; step <= 4; step++) {
      posProp.setValue(
        Cartesian3.fromDegrees(6.0 + step * 0.01, 45.0, 1000.0 + step * 50),
      );
      entity.detailedSensor.color = Color.YELLOW.withAlpha(0.4);
      if (step === 3) {
        entity.detailedSensor.lod = 1;
      }
      viz.update(now);
    }

    assert.equal(viz.createdSensorCount, 1);
    assert.equal(viz.updatedInPlaceCount, 4);
    assert.equal(viz.getSensorForEntity(entity), sensor);
    assert.notEqual(sensor.origin.x, initialOriginX);
    assert.equal(sensor.lod, 1);

    // Suppression de l'entité : retrait immédiat et libération de la page d'atlas
    collection.remove(entity);
    assert.equal(viz.getSensors().length, 0);
    assert.equal(sensor.isDestroyed(), true);

    viz.destroy();
    assert.equal(viz.isDestroyed(), true);
  });

  it("routes sensors to distinct managers by managerId and rejects duplicate explicit IDs", () => {
    const { Cartesian3, ConstantPositionProperty, JulianDate } = getCesium();
    const now = JulianDate.now();

    const eA = {
      id: "e-a",
      isShowing: true,
      position: new ConstantPositionProperty(
        Cartesian3.fromDegrees(6.0, 45.0, 500),
      ),
      detailedSensor: new DetailedSensorGraphics({
        id: "s1",
        managerId: "alpha",
        type: "conic",
        outerHalfAngle: 0.3,
        zMax: 1000,
      }),
    };
    const eB = {
      id: "e-b",
      isShowing: true,
      position: new ConstantPositionProperty(
        Cartesian3.fromDegrees(6.1, 45.0, 500),
      ),
      detailedSensor: new DetailedSensorGraphics({
        id: "s1",
        managerId: "beta",
        type: "omni",
        verticalHalfAngle: 0.5,
        zMax: 1000,
      }),
    };

    const collection = createFakeEntityCollection([eA, eB]);
    const viz = new DetailedSensorVisualizer(null, collection, {
      atlasSize: 512,
    });
    viz.update(now);

    assert.equal(viz.getManagers().length, 2);
    assert.equal(viz.getManager("alpha").count, 1);
    assert.equal(viz.getManager("beta").count, 1);

    // Collision d'ID sur une même entité : rejet explicite
    const eDup = {
      id: "e-dup",
      isShowing: true,
      position: new ConstantPositionProperty(
        Cartesian3.fromDegrees(6.2, 45.0, 500),
      ),
      detailedSensor: [
        new DetailedSensorGraphics({
          id: "dup-id",
          type: "conic",
          outerHalfAngle: 0.3,
          zMax: 1000,
        }),
        new DetailedSensorGraphics({
          id: "dup-id",
          type: "conic",
          outerHalfAngle: 0.4,
          zMax: 1000,
        }),
      ],
    };
    collection.add(eDup);
    assert.throws(() => viz.update(now), /Duplicate sensor id/);

    viz.destroy();
  });

  it("forwards and updates angularFalloff and gainLut in place", () => {
    const { Cartesian3, ConstantPositionProperty, JulianDate } = getCesium();
    const now = JulianDate.now();
    const entity = {
      id: "lut-entity",
      isShowing: true,
      position: new ConstantPositionProperty(
        Cartesian3.fromDegrees(6.0, 45.0, 500),
      ),
      detailedSensor: new DetailedSensorGraphics({
        id: "lut-sensor",
        type: "conic",
        outerHalfAngle: 0.4,
        zMax: 5000,
        angularFalloff: 1.5,
        gainLut: {
          horizontal: [1.0, 0.5],
          vertical: [1.0, 0.5],
          mode: "linear",
        },
      }),
    };

    const collection = createFakeEntityCollection([entity]);
    const viz = new DetailedSensorVisualizer(null, collection, {
      atlasSize: 512,
    });
    viz.update(now);

    const sensor = viz.getSensorForEntity(entity);
    assert.ok(sensor !== null);
    assert.equal(sensor.angularFalloff, 1.5);
    assert.ok(sensor.gainLut !== null);
    assert.equal(sensor.gainLut.mode, "linear");

    entity.detailedSensor.angularFalloff = 2.25;
    entity.detailedSensor.gainLut = {
      horizontal: [0, -3],
      vertical: [0, -6],
      mode: "db",
    };
    viz.update(now);

    assert.equal(viz.createdSensorCount, 1);
    assert.equal(sensor.angularFalloff, 2.25);
    assert.equal(sensor.gainLut.mode, "db");

    entity.detailedSensor.gainLut = null;
    viz.update(now);
    assert.equal(sensor.gainLut, null);

    viz.destroy();
  });
});
