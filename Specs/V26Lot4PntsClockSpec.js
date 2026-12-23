import { getCesium } from "../src/cesium.js";
import { OccluderRegistry } from "../src/core/OccluderRegistry.js";
import {
  parseB3dmTrianglesAsync,
  parsePntsTriangles,
} from "../src/gpu/Tiles3dParser.js";
import {
  LOS_MODE,
  LineOfSightAnalysis,
} from "../src/queries/LineOfSightAnalysis.js";
import { TrajectoryLosAnalysis } from "../src/queries/TrajectoryLosAnalysis.js";

function buildSyntheticPnts({ positions, rtcCenter }) {
  const ftJsonObj = {
    POINTS_LENGTH: positions.length / 3,
    POSITION: { byteOffset: 0 },
    ...(rtcCenter ? { RTC_CENTER: rtcCenter } : {}),
  };
  const jsonRaw = new globalThis.TextEncoder().encode(
    JSON.stringify(ftJsonObj),
  );
  const jsonPad = (8 - (jsonRaw.length % 8)) % 8;
  const ftJsonLen = jsonRaw.length + jsonPad;
  const ftBinLen = positions.length * 4;
  const totalLen = 28 + ftJsonLen + ftBinLen;

  const buf = new ArrayBuffer(totalLen);
  const dv = new DataView(buf);
  const u8 = new Uint8Array(buf);

  // "pnts" header
  dv.setUint32(0, 0x73746e70, true);
  dv.setUint32(4, 1, true);
  dv.setUint32(8, totalLen, true);
  dv.setUint32(12, ftJsonLen, true);
  dv.setUint32(16, ftBinLen, true);
  dv.setUint32(20, 0, true);
  dv.setUint32(24, 0, true);

  u8.set(jsonRaw, 28);
  for (let i = 0; i < jsonPad; i++) {
    u8[28 + jsonRaw.length + i] = 0x20;
  }

  const binStart = 28 + ftJsonLen;
  for (let i = 0; i < positions.length; i++) {
    dv.setFloat32(binStart + i * 4, positions[i], true);
  }
  return u8;
}

describe("v2.6 Lot 4 — pnts Point Cloud Voxelization & Cesium.Clock Playback", () => {
  it("parses pnts point clouds into voxelized LBVH boxes that occlude rays", async () => {
    const pnts = buildSyntheticPnts({
      // Two points in same 2m voxel at x=100, plus one far point at x=200
      positions: [100.2, 0.3, 0.4, 100.7, 0.8, 0.9, 200.1, 200.1, 0.1],
      rtcCenter: [4510000, 510000, 4490000],
    });

    const parsed = parsePntsTriangles(pnts, { voxelSizeM: 2.0 });
    expect(parsed.voxelCount).toBe(2);
    expect(parsed.triangleCount).toBe(24);

    // Also verify unified parseB3dmTrianglesAsync dispatches "pnts" cleanly
    const parsedAsync = await parseB3dmTrianglesAsync(pnts, {
      voxelSizeM: 2.0,
    });
    expect(parsedAsync.triangleCount).toBe(24);

    const registry = new OccluderRegistry();
    registry.setExternalTriangles("pnts-tile-1", parsed.triangles);

    const origin = { x: 4510000, y: 510001, z: 4490001 };
    const blockedTarget = { x: 4510150, y: 510001, z: 4490001 };
    const clearTarget = { x: 4510000, y: 510050, z: 4490001 };

    const los = new LineOfSightAnalysis({
      origin,
      targets: [blockedTarget, clearTarget],
      registry,
      ellipsoidOcclusion: false,
      mode: LOS_MODE.ANALYTIC,
    });
    const out = await los.analyze();
    expect(out.results[0].visible).toBe(false);
    expect(out.results[1].visible).toBe(true);

    los.destroy();
    registry.destroy();
  });

  it("evaluates live single-ray visibility on evaluateAtTime and Clock.onTick", async () => {
    const { Event, JulianDate } = getCesium();
    const origin = { x: 4510000, y: 510000, z: 4490000 };
    const waypoints = [
      { x: 4510050, y: 510080, z: 4490000 },
      { x: 4510150, y: 510000, z: 4490000 },
    ];

    const registry = new OccluderRegistry();
    registry.add({
      id: "clock-wall",
      position: { x: 4510100, y: 510000, z: 4490000 },
      box: { dimensions: { x: 10, y: 40, z: 60 } },
    });

    const startTime = JulianDate.fromIso8601("2026-12-17T12:00:00Z");
    const stopTime = JulianDate.addSeconds(startTime, 10, new JulianDate());

    const traj = new TrajectoryLosAnalysis({
      origin,
      waypoints,
      startTime,
      stopTime,
      samples: 10,
      registry,
      ellipsoidOcclusion: false,
      mode: LOS_MODE.ANALYTIC,
    });

    const liveStart = await traj.evaluateAtTime(0);
    const liveEnd = await traj.evaluateAtTime(1);
    expect(liveStart.visible).toBe(true);
    expect(liveEnd.visible).toBe(false);

    const onTick = new Event();
    const clock = {
      currentTime: stopTime,
      onTick,
    };
    const updates = [];
    traj.attachClock(clock, (res) => updates.push(res));
    onTick.raiseEvent(clock);
    await new Promise((r) => setTimeout(r, 20));
    expect(updates.length).toBe(1);
    expect(updates[0].visible).toBe(false);

    traj.detachClock();
    traj.destroy();
    registry.destroy();
  });
});
