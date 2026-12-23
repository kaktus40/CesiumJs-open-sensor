import { sampleSensorClipmapGrid } from "/node_modules/cesium-pmtiles/dist/index.js";
import {
  LOS_MODE,
  LineOfSightAnalysis,
  OpenViewshed,
  configureCesium,
} from "../src/index.js";

const Cesium = window.Cesium;
const statusEl = document.getElementById("status");
const resultsEl = document.getElementById("query-results");
const geoidSelect = document.getElementById("pm-geoid-offset");
const excludeFidCheckbox = document.getElementById("pm-exclude-fid");
const runBtn = document.getElementById("btn-pm-run");

if (!Cesium) {
  statusEl.textContent = "Error: Cesium failed to load.";
} else {
  window.CESIUM_BASE_URL = "/node_modules/cesium/Build/Cesium/";
  configureCesium(Cesium);

  const {
    Cartesian3,
    Cesium3DTileset,
    CesiumTerrainProvider,
    HeadingPitchRange,
    Math: CesiumMath,
    OpenStreetMapImageryProvider,
    Viewer,
  } = Cesium;

  const terrainProvider = await CesiumTerrainProvider.fromUrl("/terrain");
  const viewer = new Viewer("cesiumContainer", {
    terrainProvider,
    baseLayerPicker: false,
    geocoder: false,
    homeButton: false,
    sceneModePicker: false,
    timeline: false,
    animation: false,
    navigationHelpButton: false,
    infoBox: false,
    selectionIndicator: false,
    imageryProvider: new OpenStreetMapImageryProvider({
      url: "https://tile.openstreetmap.org/",
    }),
  });
  viewer.scene.globe.depthTestAgainstTerrain = true;

  const buildingsTileset = await Cesium3DTileset.fromUrl(
    "/terrain/alps_buildings/tileset.json",
  );
  viewer.scene.primitives.add(buildingsTileset);

  const originCarto = Cesium.Cartographic.fromDegrees(6.0303, 45.0553, 1450);
  const origin = Cartesian3.fromRadians(
    originCarto.longitude,
    originCarto.latitude,
    originCarto.height,
  );
  const targets = [
    Cartesian3.fromDegrees(6.055, 45.068, 900),
    Cartesian3.fromDegrees(6.062, 45.055, 850),
    Cartesian3.fromDegrees(6.048, 45.041, 1100),
    Cartesian3.fromDegrees(6.075, 45.075, 1650),
  ];

  // Adapter exposing CesiumTerrainProvider as a heightmap tile provider
  // compatible with cesium-pmtiles sampleSensorClipmapGrid() (XYZ tiling).
  const tileHeightCache = new Map();
  const clipmapProvider = {
    maximumLevel: 11,
    tilingScheme: {
      getNumberOfXTilesAtLevel: (l) => 2 << l,
      getNumberOfYTilesAtLevel: (l) => 1 << l,
    },
    async requestTileGeometry(tx, ty, level) {
      const key = `${level}/${tx}/${ty}`;
      if (tileHeightCache.has(key)) {
        return tileHeightCache.get(key);
      }
      const numX = 2 << level;
      const numY = 1 << level;
      const wDeg = (tx / numX) * 360 - 180;
      const eDeg = ((tx + 1) / numX) * 360 - 180;
      const nDeg = 90 - (ty / numY) * 180;
      const sDeg = 90 - ((ty + 1) / numY) * 180;
      const size = 9;
      const pts = [];
      for (let r = 0; r < size; r++) {
        const latDeg = nDeg - (r / (size - 1)) * (nDeg - sDeg);
        for (let c = 0; c < size; c++) {
          const lonDeg = wDeg + (c / (size - 1)) * (eDeg - wDeg);
          pts.push(Cesium.Cartographic.fromDegrees(lonDeg, latDeg));
        }
      }
      await Cesium.sampleTerrain(terrainProvider, level, pts);
      const buffer = new Float32Array(size * size);
      for (let i = 0; i < pts.length; i++) {
        buffer[i] = Number.isFinite(pts[i].height) ? pts[i].height : 0;
      }
      const tile = { buffer, width: size, height: size };
      tileHeightCache.set(key, tile);
      return tile;
    },
  };

  // Sample a sensor-centered clipmap grid via cesium-pmtiles@0.6.3 sampleSensorClipmapGrid
  const tGrid0 = performance.now();
  const viewshed = new OpenViewshed({
    scene: viewer.scene,
    origin,
    azimuth: 75,
    elevation: -6,
    fovHorizontal: 160,
    fovVertical: 65,
    minRange: 50,
    maxRange: 6500,
    pcfEnabled: true,
    opacity: 0.4,
  });
  const manager = viewshed.getManager();
  await manager.attachClipmapFromSampler({
    sampleSensorClipmapGrid,
    provider: clipmapProvider,
    originWorld: origin,
    rangeMeters: 5000,
    resolution: 48,
    level: 11,
    geoidOffsetMeters: 0,
  });
  const gridMs = performance.now() - tGrid0;
  const grid = { width: 48, height: 48 };

  // Place a dedicated "Geoid Grazing" target whose chord clears every point
  // along the 0 m clipmap by at least +20 m (equality at the limiting peak),
  // so switching Geoid Offset to +49.5 m visibly flips that ray GREEN -> RED.
  const tf = manager.terrainField;
  const baseHeights = tf?.levels?.[0];
  if (tf && baseHeights && tf.rectangle) {
    const startLon = 6.0303;
    const startLat = 45.0553;
    const endLon = 6.035;
    const endLat = 45.08;
    let requiredTargetH = 100;
    for (let s = 1; s <= 31; s++) {
      const t = s / 32;
      const lonRad = CesiumMath.toRadians(startLon + (endLon - startLon) * t);
      const latRad = CesiumMath.toRadians(startLat + (endLat - startLat) * t);
      const u = Math.max(
        0,
        Math.min(
          1,
          (lonRad - tf.rectangle.west) /
            (tf.rectangle.east - tf.rectangle.west),
        ),
      );
      const v = Math.max(
        0,
        Math.min(
          1,
          (tf.rectangle.north - latRad) /
            (tf.rectangle.north - tf.rectangle.south),
        ),
      );
      const col = Math.min(tf.width - 1, Math.round(u * (tf.width - 1)));
      const row = Math.min(tf.height - 1, Math.round(v * (tf.height - 1)));
      const hGround = baseHeights[row * tf.width + col];
      const hReq = (hGround + 20 - originCarto.height * (1 - t)) / t;
      if (hReq > requiredTargetH) {
        requiredTargetH = hReq;
      }
    }
    targets.push(Cartesian3.fromDegrees(endLon, endLat, requiredTargetH));
  }
  if (Number(geoidSelect?.value || 0) !== 0) {
    await manager.attachClipmapFromSampler({
      sampleSensorClipmapGrid,
      provider: clipmapProvider,
      originWorld: origin,
      rangeMeters: 5000,
      resolution: 48,
      level: 11,
      geoidOffsetMeters: Number(geoidSelect.value || 0),
    });
  }

  // Target #6: passes directly through the highest roof triangle of Building #0
  // (_FEATURE_ID_0 === 0 in 15/33866/24585.glb) so toggling "Exclude Building #0"
  // flips #6 RED -> GREEN.
  const b0Roof = new Cartesian3(
    4488848.410655261,
    474646.24412469286,
    4492090.20348513,
  );
  const b0Dir = Cartesian3.normalize(
    Cartesian3.subtract(b0Roof, origin, new Cartesian3()),
    new Cartesian3(),
  );
  targets.push(
    Cartesian3.add(
      b0Roof,
      Cartesian3.multiplyByScalar(b0Dir, 10, new Cartesian3()),
      new Cartesian3(),
    ),
  );

  let detachTileset = manager.attachTileset(buildingsTileset, {
    id: "pm-alps-buildings",
    excludeFeatureIds: excludeFidCheckbox?.checked ? [0] : undefined,
  });

  const los = new LineOfSightAnalysis({
    scene: viewer.scene,
    manager,
    origin,
    targets,
    mode: LOS_MODE.ANALYTIC,
  });

  viewer.camera.lookAt(
    origin,
    new HeadingPitchRange(
      CesiumMath.toRadians(75),
      CesiumMath.toRadians(-25),
      5500,
    ),
  );
  viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);

  async function runParityCheck() {
    await manager.updateDirtyPages({ budget: 1 });
    const losOut = await los.analyze();
    const sensor = viewshed.getSensor();
    let mismatches = 0;
    let checked = 0;
    const viewResults = [];
    for (let i = 0; i < targets.length; i++) {
      const v = await sensor.viewOf(targets[i]);
      viewResults.push(v);
      if (!v) continue;
      checked++;
      const losVis = losOut.results[i].visible;
      if (Boolean(!v.occluded) !== Boolean(losVis)) {
        mismatches++;
      }
    }
    const minH = manager.terrainField?.minHeight?.toFixed(0) ?? "?";
    const maxH = manager.terrainField?.maxHeight?.toFixed(0) ?? "?";
    statusEl.textContent = `Clipmap ${grid.width}x${grid.height} (${gridMs.toFixed(1)} ms, geoid ${geoidSelect?.value || 0}m, Z ${minH}..${maxH}m) · LOS ${losOut.summary.visible}/${losOut.summary.total} visible · viewOf parity mismatches: ${mismatches}/${checked}`;
    const rayStates = losOut.results.map(
      (r, idx) => `#${idx + 1}:${r.visible ? "GREEN" : "RED"}`,
    );
    resultsEl.textContent = JSON.stringify({
      gridMs: Number(gridMs.toFixed(1)),
      losVisible: losOut.summary.visible,
      mismatches,
      rays: rayStates,
    });
    viewer.scene.requestRender();
    return { losOut, viewResults, mismatches };
  }

  geoidSelect?.addEventListener("change", async () => {
    await manager.attachClipmapFromSampler({
      sampleSensorClipmapGrid,
      provider: clipmapProvider,
      originWorld: origin,
      rangeMeters: 5000,
      resolution: 48,
      level: 11,
      geoidOffsetMeters: Number(geoidSelect.value || 0),
    });
    void runParityCheck();
  });
  excludeFidCheckbox?.addEventListener("change", async () => {
    detachTileset();
    detachTileset = manager.attachTileset(buildingsTileset, {
      id: "pm-alps-buildings",
      excludeFeatureIds: excludeFidCheckbox.checked ? [0] : undefined,
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    await runParityCheck();
  });
  runBtn?.addEventListener("click", runParityCheck);

  // Wait briefly for initial 3D Tiles to stream into LBVH before first check
  await Promise.race([
    new Promise((resolve) => {
      if (buildingsTileset.tilesLoaded) {
        resolve();
      } else {
        const remove = buildingsTileset.allTilesLoaded.addEventListener(() => {
          remove();
          resolve();
        });
      }
    }),
    new Promise((resolve) => setTimeout(resolve, 1500)),
  ]);
  await runParityCheck();
  window.__openSensorPrototype = {
    viewer,
    manager,
    viewshed,
    los,
    grid,
    runParityCheck,
  };
}
