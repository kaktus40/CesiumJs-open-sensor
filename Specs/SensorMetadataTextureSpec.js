import { getCesium } from "../src/cesium.js";
import { DetailedSensor } from "../src/core/DetailedSensor.js";
import {
  METADATA_FLAG_OCTAHEDRAL,
  METADATA_FLAG_SHOW,
  METADATA_FLAG_SHOW_INTERSECTION,
  METADATA_FLAG_SHOW_VOLUME,
  SENSOR_METADATA_FLOATS,
  SensorMetadataTexture,
} from "../src/gpu/SensorMetadataTexture.js";
import { joinDf64 } from "../src/gpu/PrecisionRtcDf64.js";
import { SensorVisibilityAtlas } from "../src/gpu/SensorVisibilityAtlas.js";

describe("SensorMetadataTexture", function () {
  it("packs RTC origin (hi/lo), atlas rect, flags, attenuation, and pickColor accurately", function () {
    const { Cartesian3, Color, Matrix4 } = getCesium();
    const origin = new Cartesian3(4512345.6789, 512345.1234, 4487654.9876);
    const sensor = DetailedSensor.omni({
      id: "radio-1",
      modelMatrix: Matrix4.fromTranslation(origin),
      verticalHalfAngle: Math.PI / 6,
      zMax: 25000.0,
      attenuationRadius: 8000.0,
      showIntersection: true,
      color: Color.CYAN.withAlpha(0.5),
    });

    const atlas = new SensorVisibilityAtlas({ size: 2048 });
    const page = atlas.allocate(sensor, 1);

    const meta = new SensorMetadataTexture({ initialCapacity: 4 });
    meta.writeSensor(0, sensor, page, {
      red: 0.25,
      green: 0.5,
      blue: 0.75,
      alpha: 1.0,
    });

    const data = meta.getData();
    // Reconstruction DF64 de l'origine ECEF
    const rx = joinDf64(data[0], data[4]);
    const ry = joinDf64(data[1], data[5]);
    const rz = joinDf64(data[2], data[6]);
    expect(Math.abs(rx - origin.x)).toBeLessThan(1e-5);
    expect(Math.abs(ry - origin.y)).toBeLessThan(1e-5);
    expect(Math.abs(rz - origin.z)).toBeLessThan(1e-5);

    // Rectangle d'atlas
    expect(data[8]).toBe(page.u0);
    expect(data[9]).toBe(page.v0);
    expect(data[10]).toBe(page.uSpan);
    expect(data[11]).toBe(page.vSpan);

    // Atténuation + drapeaux
    expect(data[23]).toBe(8000.0);
    const expectedFlags =
      METADATA_FLAG_SHOW |
      METADATA_FLAG_SHOW_VOLUME |
      METADATA_FLAG_SHOW_INTERSECTION |
      METADATA_FLAG_OCTAHEDRAL;
    expect(data[27]).toBe(expectedFlags);

    // PickColor
    expect(data[36]).toBe(0.25);
    expect(data[37]).toBe(0.5);
    expect(data[38]).toBe(0.75);
    expect(data[39]).toBe(1.0);

    // Croissance dynamique de capacité jusqu'à 500 senseurs
    const entries = [];
    for (let i = 0; i < 500; i++) {
      entries.push({ sensor, page });
    }
    meta.packAll(entries);
    expect(meta.count).toBe(500);
    expect(meta.capacity).toBe(512);
    expect(meta.getData().length).toBe(512 * SENSOR_METADATA_FLOATS);

    const tex = meta.syncToCesiumContext({});
    expect(tex).not.toBeNull();
    meta.destroy();
    expect(tex.isDestroyed()).toBe(true);
    atlas.destroy();
    sensor.destroy();
  });
});
