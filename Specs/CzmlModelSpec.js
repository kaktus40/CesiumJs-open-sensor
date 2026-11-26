import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getCesium } from "../src/cesium.js";
import { DetailedSensorGraphics } from "../src/dataSources/DetailedSensorGraphics.js";
import { DetailedSensorVisualizer } from "../src/dataSources/DetailedSensorVisualizer.js";
import {
  getManagerOptions,
  initialize,
  processDetailedSensor,
  processSensorManager,
  reset,
} from "../src/dataSources/czml.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("Lot L7 — Intégration CZML (openSensor_sensor, openSensor_model, openSensor_manager)", () => {
  it("processes openSensor_sensor (single & array), openSensor_model, openSensor_manager, and time-dynamic properties", async () => {
    const { CzmlDataSource, JulianDate } = getCesium();
    reset();
    initialize();
    // Idempotence : un second appel ne duplique pas les updaters
    const countBefore = CzmlDataSource.updaters.length;
    initialize();
    assert.equal(CzmlDataSource.updaters.length, countBefore);
    assert.ok(CzmlDataSource.updaters.includes(processDetailedSensor));
    assert.ok(CzmlDataSource.updaters.includes(processSensorManager));

    const czml = [
      {
        id: "document",
        version: "1.0",
      },
      {
        id: "openSensor-manager",
        openSensor_manager: {
          ellipsoid: false,
          terrain: true,
          tiles3D: true,
          renderMode: "heatmap",
          heatmapMax: 8,
        },
      },
      {
        id: "sat-single",
        position: { cartographicDegrees: [6.0, 45.0, 500000] },
        openSensor_sensor: {
          id: "cone-1",
          type: "conic",
          outerHalfAngle: 0.4,
          zMin: 10,
          zMax: 800000,
          attenuationRadius: 12000,
          show: [
            {
              interval: "2026-01-01T00:00:00Z/2026-01-01T00:10:00Z",
              boolean: true,
            },
            {
              interval: "2026-01-01T00:10:00Z/2026-01-01T00:20:00Z",
              boolean: false,
            },
          ],
          color: { rgba: [0, 200, 255, 128] },
        },
      },
      {
        id: "sat-alias-array",
        position: { cartographicDegrees: [6.5, 45.2, 500000] },
        openSensor_model: [
          {
            id: "rect-a",
            type: "rectangular",
            xHalfAngle: 0.3,
            yHalfAngle: 0.2,
            zMax: 600000,
          },
          {
            id: "omni-b",
            type: "omni",
            verticalHalfAngle: 0.5,
            zMax: 400000,
          },
        ],
      },
    ];

    const ds = await CzmlDataSource.load(czml);
    const mgrOpts = getManagerOptions(ds.entities);
    assert.equal(mgrOpts.ellipsoid, false);
    assert.equal(mgrOpts.renderMode, "heatmap");
    assert.equal(mgrOpts.heatmapMax, 8);

    const e1 = ds.entities.getById("sat-single");
    assert.ok(e1.detailedSensor instanceof DetailedSensorGraphics);

    const e2 = ds.entities.getById("sat-alias-array");
    assert.ok(Array.isArray(e2.detailedSensor));
    assert.equal(e2.detailedSensor.length, 2);

    const viz = new DetailedSensorVisualizer(null, ds.entities, {
      getManagerOptions: () => getManagerOptions(ds.entities),
    });
    const t0 = JulianDate.fromIso8601("2026-01-01T00:05:00Z");
    const t1 = JulianDate.fromIso8601("2026-01-01T00:15:00Z");

    viz.update(t0);
    assert.equal(viz.getSensors().length, 3);
    const s1 = viz.getSensorForEntity(e1);
    assert.equal(s1.show, true);
    assert.equal(s1.attenuationRadius, 12000);
    assert.equal(viz.getManager().ellipsoidOcclusion, false);

    // Changement temporel de `show` : mise à jour en place sans recréation
    viz.update(t1);
    assert.equal(viz.createdSensorCount, 3);
    assert.equal(s1.show, false);

    viz.destroy();
    reset();
  });

  it("loads the real Specs/fixtures/benchmark-500.czml fixture cleanly with all 500 sensors", async () => {
    const { CzmlDataSource, JulianDate } = getCesium();
    reset();
    initialize();

    const czmlPath = path.join(ROOT, "Specs/fixtures/benchmark-500.czml");
    const raw = JSON.parse(fs.readFileSync(czmlPath, "utf8"));
    const ds = await CzmlDataSource.load(raw);

    const viz = new DetailedSensorVisualizer(null, ds.entities, {
      atlasSize: 2048,
    });
    const t0 = JulianDate.fromIso8601("2026-01-01T00:00:00Z");
    const t1 = JulianDate.fromIso8601("2026-01-01T00:00:15Z");

    viz.update(t0);
    const sensors = viz.getSensors();
    assert.equal(sensors.length, 500);
    assert.equal(viz.createdSensorCount, 500);

    // Avance temporelle : les 500 satellites se déplacent en place (zéro recréation)
    viz.update(t1);
    assert.equal(viz.createdSensorCount, 500);
    assert.equal(viz.updatedInPlaceCount, 500);

    viz.destroy();
    reset();
  });
});
