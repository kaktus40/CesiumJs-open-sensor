import {
  LOS_MODE,
  LineOfSightAnalysis,
  OpenViewshed,
  configureCesium,
} from "../src/index.js";

const Cesium = window.Cesium;
const statusEl = document.getElementById("status");
const resultsEl = document.getElementById("query-results");
const profileSvg = document.getElementById("los-profile-svg");
const modeSelect = document.getElementById("los-mode");
const imagerySelect = document.getElementById("los-imagery");
const pcfCheckbox = document.getElementById("los-pcf");
const runBtn = document.getElementById("btn-run-los");
const geoBtn = document.getElementById("btn-export-geojson");

if (!Cesium) {
  statusEl.textContent = "Error: Cesium failed to load.";
} else {
  window.CESIUM_BASE_URL = "/node_modules/cesium/Build/Cesium/";
  configureCesium(Cesium);

  const {
    Cartesian3,
    CesiumTerrainProvider,
    Color,
    HeadingPitchRange,
    Math: CesiumMath,
    OpenStreetMapImageryProvider,
    Viewer,
    WebMapTileServiceImageryProvider,
  } = Cesium;

  function createBaseImagery(kind) {
    if (kind === "none") {
      return null;
    }
    if (kind === "osm") {
      return new OpenStreetMapImageryProvider({
        url: "https://tile.openstreetmap.org/",
      });
    }
    return new WebMapTileServiceImageryProvider({
      url: "https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=ORTHOIMAGERY.ORTHOPHOTOS&STYLE=normal&TILEMATRIXSET=PM&TILEMATRIX={TileMatrix}&TILEROW={TileRow}&TILECOL={TileCol}&FORMAT=image/jpeg",
      layer: "ORTHOIMAGERY.ORTHOPHOTOS",
      style: "normal",
      format: "image/jpeg",
      tileMatrixSetID: "PM",
      maximumLevel: 19,
      credit: "IGN Géoplateforme",
    });
  }

  const terrainProvider = await CesiumTerrainProvider.fromUrl("/terrain/");
  const viewer = new Viewer("cesiumContainer", {
    terrainProvider,
    animation: false,
    baseLayerPicker: false,
    geocoder: false,
    homeButton: false,
    infoBox: false,
    sceneModePicker: false,
    selectionIndicator: false,
    timeline: false,
    navigationHelpButton: false,
    baseLayer: false,
    requestRenderMode: true,
    maximumRenderTimeChange: Infinity,
  });

  let baseLayerRef = null;
  function setBaseImagery(kind) {
    if (baseLayerRef) {
      viewer.imageryLayers.remove(baseLayerRef, true);
      baseLayerRef = null;
    }
    const provider = createBaseImagery(kind);
    if (provider) {
      baseLayerRef = viewer.imageryLayers.addImageryProvider(provider);
    }
    viewer.scene.requestRender();
  }
  setBaseImagery(imagerySelect?.value || "ign");
  imagerySelect?.addEventListener("change", () => {
    setBaseImagery(imagerySelect.value);
  });

  viewer.scene.globe.baseColor = Color.fromCssColorString("#16232e");
  const origin = Cartesian3.fromDegrees(6.0303, 45.0553, 1450);

  const targets = [
    Cartesian3.fromDegrees(6.055, 45.068, 900),
    Cartesian3.fromDegrees(6.062, 45.055, 850),
    Cartesian3.fromDegrees(6.048, 45.041, 1100),
    Cartesian3.fromDegrees(6.012, 45.044, 1050),
    Cartesian3.fromDegrees(6.075, 45.075, 1650),
    Cartesian3.fromDegrees(6.041, 45.082, 1200),
  ];

  // Add an occluder wall entity between observer and target #1.
  const wallPos = Cartesian3.fromDegrees(6.046, 45.0553, 1100);
  const wallEntity = viewer.entities.add({
    id: "los-demo-wall",
    position: wallPos,
    box: {
      dimensions: new Cartesian3(60, 1200, 900),
      material: Color.fromCssColorString("#f59e0b").withAlpha(0.75),
    },
  });

  const viewshed = new OpenViewshed({
    scene: viewer.scene,
    origin,
    azimuth: 75,
    elevation: -6,
    fovHorizontal: 110,
    fovVertical: 65,
    minRange: 50,
    maxRange: 6500,
    pcfEnabled: true,
    opacity: 0.4,
  });
  const manager = viewshed.getManager();
  manager.addOccluder(wallEntity);

  const los = new LineOfSightAnalysis({
    scene: viewer.scene,
    manager,
    origin,
    targets,
    mode: LOS_MODE.HYBRID,
    includeProfile: true,
    profileSamples: 24,
  });

  function renderProfileSvg(profile) {
    if (!profileSvg || !Array.isArray(profile) || profile.length < 2) {
      return;
    }
    const w = 280;
    const h = 90;
    const pad = 8;
    const maxD = Math.max(1, profile[profile.length - 1].distanceM);
    let minH = Infinity;
    let maxH = -Infinity;
    for (const s of profile) {
      minH = Math.min(minH, s.rayHeightM, s.terrainHeightM ?? s.rayHeightM);
      maxH = Math.max(maxH, s.rayHeightM, s.terrainHeightM ?? s.rayHeightM);
    }
    if (!Number.isFinite(minH) || maxH <= minH) {
      minH = 0;
      maxH = 2000;
    }
    const toX = (d) => pad + (d / maxD) * (w - 2 * pad);
    const toY = (z) => h - pad - ((z - minH) / (maxH - minH)) * (h - 2 * pad);

    const rayPts = profile
      .map(
        (s) => `${toX(s.distanceM).toFixed(1)},${toY(s.rayHeightM).toFixed(1)}`,
      )
      .join(" ");
    const terPts = profile
      .filter((s) => s.terrainHeightM !== null)
      .map(
        (s) =>
          `${toX(s.distanceM).toFixed(1)},${toY(s.terrainHeightM).toFixed(1)}`,
      )
      .join(" ");

    profileSvg.innerHTML =
      (terPts
        ? `<polyline fill="none" stroke="#94a3b8" stroke-width="1.5" points="${terPts}" />`
        : "") +
      `<polyline fill="none" stroke="#22c55e" stroke-width="2" points="${rayPts}" />`;
  }

  async function runAnalysis() {
    await manager.updateDirtyPages({ budget: 1 });
    const mode = modeSelect?.value || "targets";
    if (mode === "sector") {
      los.update({
        targets: undefined,
        sector: {
          azimuth: 75,
          elevation: -4,
          fovHorizontal: 100,
          minRange: 300,
          maxRange: 5500,
          azimuthSteps: 5,
          rangeSteps: 3,
        },
      });
    } else {
      los.update({ sector: null, targets });
    }
    const out = await los.analyze();
    renderProfileSvg(out.results[0]?.profile);
    statusEl.textContent = `LOS (${mode}): ${out.summary.visible}/${out.summary.total} visible · ${out.elapsedMs.toFixed(1)} ms`;
    resultsEl.textContent = JSON.stringify(out.summary);
    viewer.scene.requestRender();
    return out;
  }

  viewer.camera.lookAt(
    origin,
    new HeadingPitchRange(
      CesiumMath.toRadians(75),
      CesiumMath.toRadians(-25),
      5500,
    ),
  );
  viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);

  pcfCheckbox?.addEventListener("change", () => {
    viewshed.update({ pcfEnabled: pcfCheckbox.checked });
    viewer.scene.requestRender();
  });
  modeSelect?.addEventListener("change", runAnalysis);
  runBtn?.addEventListener("click", runAnalysis);
  geoBtn?.addEventListener("click", () => {
    const geo = los.toGeoJson();
    resultsEl.textContent = `GeoJSON: ${geo.features.length} features`;
  });

  function waitForInitialTerrain(globe, timeoutMs = 3000) {
    if (!globe || globe.tilesLoaded) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) {
          return;
        }
        done = true;
        removeListener?.();
        clearTimeout(timer);
        resolve();
      };
      const removeListener = globe.tileLoadProgressEvent?.addEventListener?.(
        (remaining) => {
          if (remaining === 0) {
            finish();
          }
        },
      );
      const timer = setTimeout(finish, timeoutMs);
      viewer.scene.requestRender();
    });
  }

  await waitForInitialTerrain(viewer.scene.globe);
  await runAnalysis();

  window.__openSensorPrototype = {
    viewer,
    viewshed,
    los,
    runAnalysis,
  };
}
