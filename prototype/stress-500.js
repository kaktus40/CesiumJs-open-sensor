import {
  DetailedSensor,
  RENDER_MODE,
  SensorManager,
  configureCesium,
  initialize,
} from "../src/index.js";

const Cesium = window.Cesium;
const statusEl = document.getElementById("status");
const queryResultsEl = document.getElementById("query-results");
const backendBadgeEl = document.getElementById("backend-badge");
const sensorCountEl = document.getElementById("sensor-count");
const frameTimeEl = document.getElementById("frame-time");
const batchTimeEl = document.getElementById("batch-time");

if (!Cesium) {
  statusEl.textContent = "Erreur : Cesium non chargé";
  console.error("window.Cesium is undefined!");
} else {
  window.CESIUM_BASE_URL = "/node_modules/cesium/Build/Cesium/";
  configureCesium(Cesium);

  const {
    Cartesian3,
    Color,
    CzmlDataSource,
    HeadingPitchRange,
    Math: CesiumMath,
    Matrix3,
    Matrix4,
    Transforms,
    Viewer,
  } = Cesium;

  const viewer = new Viewer("cesiumContainer", {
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
    requestRenderMode: false,
    skyBox: false,
    skyAtmosphere: false,
    fog: false,
    scene3DOnly: true,
  });

  initialize(viewer);

  viewer.scene.backgroundColor = Color.fromCssColorString("#0b1118");
  viewer.scene.globe.baseColor = Color.fromCssColorString("#101b26");
  viewer.scene.globe.showGroundAtmosphere = false;

  const errors = [];
  window.addEventListener("error", (event) => {
    errors.push(String(event.message));
    statusEl.textContent = `Erreur JS : ${String(event.message)}`;
  });
  window.addEventListener("unhandledrejection", (event) => {
    errors.push(String(event.reason));
    statusEl.textContent = `Erreur : ${String(event.reason)}`;
  });

  const backendSelect = document.getElementById("backend-select");
  const requestedBackend =
    new URLSearchParams(location.search).get("backend") || "webgl2";
  if (backendSelect) {
    backendSelect.value = requestedBackend;
  }

  const manager = new SensorManager(viewer.scene, {
    atlasSize: 2048,
    backend: requestedBackend,
    ellipsoidOcclusion: true,
    renderMode: RENDER_MODE.FOOTPRINT,
    heatmapMax: 8,
    maxPagesPerFrame: 24,
  });
  await manager.initializeGpu();
  backendBadgeEl.textContent = manager.getBackend().toUpperCase();
  if (backendSelect) {
    backendSelect.addEventListener("change", async () => {
      const next = await manager.setBackend(backendSelect.value);
      backendBadgeEl.textContent = next.toUpperCase();
      statusEl.textContent = `${manager.count} senseurs actifs (${next.toUpperCase()})`;
    });
  }

  const mobileSensors = [];
  let activeCzmlSource = null;
  let animating = true;
  let activeMode = "mobile";
  let lastTick = performance.now();
  let emaFrameMs = 16.0;

  const centerLon = 6.2;
  const centerLat = 45.0;

  function poseForOrbitalSensor(lonDeg, latDeg, altM) {
    const pos = Cartesian3.fromDegrees(lonDeg, latDeg, altM);
    const enu = Transforms.eastNorthUpToFixedFrame(pos);
    const e = Matrix4.getColumn(enu, 0, new Cartesian3());
    const n = Matrix4.getColumn(enu, 1, new Cartesian3());
    const u = Matrix4.getColumn(enu, 2, new Cartesian3());
    // Pointe vers le nadir (-U)
    return new Matrix4(
      e.x,
      -n.x,
      -u.x,
      pos.x,
      e.y,
      -n.y,
      -u.y,
      pos.y,
      e.z,
      -n.z,
      -u.z,
      pos.z,
      0,
      0,
      0,
      1,
    );
  }

  function clearMobileSensors() {
    for (let i = 0; i < mobileSensors.length; i++) {
      manager.remove(mobileSensors[i].sensor);
      mobileSensors[i].sensor.destroy();
    }
    mobileSensors.length = 0;
  }

  async function clearCzml() {
    if (activeCzmlSource) {
      viewer.dataSources.remove(activeCzmlSource, true);
      activeCzmlSource = null;
    }
  }

  async function loadMobile500() {
    activeMode = "mobile";
    await clearCzml();
    clearMobileSensors();

    const count = 500;
    for (let i = 0; i < count; i++) {
      const ring = Math.floor(i / 25);
      const slot = i % 25;
      const baseLon = centerLon + (slot - 12) * 0.25;
      const baseLat = centerLat + (ring - 10) * 0.18;
      const alt = 18000.0 + (i % 5) * 4000.0;
      const sensor = DetailedSensor.conic({
        id: `mobile-${i}`,
        modelMatrix: poseForOrbitalSensor(baseLon, baseLat, alt),
        outerHalfAngle: 0.32,
        zMax: 45000.0,
        lod: 2,
        showVolume: true,
        showIntersection: true,
        color: Color.fromHsl((i % 36) / 36, 0.78, 0.55, 0.22),
        intersectionColor: Color.CYAN,
        intersectionWidth: 1.5,
      });
      manager.add(sensor);
      mobileSensors.push({
        sensor,
        baseLon,
        baseLat,
        alt,
        phase: (i * 0.37) % (Math.PI * 2),
      });
    }

    sensorCountEl.textContent = String(manager.count);
    statusEl.textContent = `500 senseurs mobiles actifs (${manager.getBackend().toUpperCase()})`;

    viewer.camera.lookAt(
      Cartesian3.fromDegrees(centerLon, centerLat, 0),
      new HeadingPitchRange(0, CesiumMath.toRadians(-55), 550000),
    );
    viewer.camera.lookAtTransform(Matrix4.IDENTITY);
  }

  async function loadBenchmarkCzml() {
    activeMode = "czml";
    clearMobileSensors();
    await clearCzml();
    statusEl.textContent = "Chargement de Specs/fixtures/benchmark-500.czml…";
    const t0 = performance.now();
    activeCzmlSource = await CzmlDataSource.load(
      "/Specs/fixtures/benchmark-500.czml",
    );
    await viewer.dataSources.add(activeCzmlSource);
    viewer.clock.shouldAnimate = animating;
    viewer.scene.render();
    const dt = performance.now() - t0;
    const entityCount = activeCzmlSource.entities.values.length;
    sensorCountEl.textContent = `${entityCount} CZML`;
    statusEl.textContent = `CZML chargé : ${entityCount} entités en ${dt.toFixed(0)} ms`;
    viewer.camera.flyHome(0);
    return { entityCount, loadMs: dt };
  }

  async function runBatch50k() {
    if (manager.count === 0) {
      await loadMobile500();
    }
    const targets = [];
    for (let i = 0; i < 100; i++) {
      const lon = centerLon + ((i % 10) - 4.5) * 0.35;
      const lat = centerLat + (Math.floor(i / 10) - 4.5) * 0.25;
      targets.push(Cartesian3.fromDegrees(lon, lat, 500.0));
    }
    // 500 senseurs × 100 cibles = 50 000 paires !
    const t0 = performance.now();
    const res = await manager.queryVisibilityBatch(targets, {
      flushDirty: false,
    });
    const dt = performance.now() - t0;
    let visible = 0;
    for (let i = 0; i < res.inVolume.length; i++) {
      visible += res.inVolume[i];
    }
    batchTimeEl.textContent = `${dt.toFixed(2)} ms`;
    queryResultsEl.innerHTML =
      `<div class="result-title">Batch ${res.inVolume.length.toLocaleString("fr-FR")} paires (${res.backend.toUpperCase()})</div>` +
      `<div>Temps : <strong>${dt.toFixed(2)} ms</strong> · Paires visibles : <strong>${visible}</strong></div>`;
    return {
      pairCount: res.inVolume.length,
      visible,
      elapsedMs: dt,
      backend: res.backend,
    };
  }

  viewer.scene.preRender.addEventListener(() => {
    const now = performance.now();
    const dt = now - lastTick;
    lastTick = now;
    if (dt > 0 && dt < 500) {
      emaFrameMs = emaFrameMs * 0.9 + dt * 0.1;
      const fps = 1000 / Math.max(0.1, emaFrameMs);
      frameTimeEl.textContent = `${emaFrameMs.toFixed(1)} ms (${fps.toFixed(0)} FPS)`;
    }

    if (animating && activeMode === "mobile" && mobileSensors.length > 0) {
      const t = now * 0.0005;
      // Déplacement continu en place d'une vague de senseurs sans recréation
      for (let i = 0; i < mobileSensors.length; i += 5) {
        const item = mobileSensors[i];
        const lon = item.baseLon + Math.sin(t + item.phase) * 0.04;
        const lat = item.baseLat + Math.cos(t + item.phase) * 0.03;
        item.sensor.setModelMatrix(poseForOrbitalSensor(lon, lat, item.alt));
      }
    }
  });

  document
    .getElementById("btn-mode-mobile")
    .addEventListener("click", loadMobile500);
  document
    .getElementById("btn-mode-czml")
    .addEventListener("click", loadBenchmarkCzml);
  document.getElementById("render-mode").addEventListener("change", (evt) => {
    manager.renderMode = evt.target.value;
  });
  const animBtn = document.getElementById("btn-animate");
  animBtn.addEventListener("click", () => {
    animating = !animating;
    viewer.clock.shouldAnimate = animating;
    animBtn.textContent = `Animation : ${animating ? "ON" : "OFF"}`;
  });
  document
    .getElementById("btn-batch-50k")
    .addEventListener("click", runBatch50k);

  void Matrix3;
  const params = new URLSearchParams(location.search);
  if (params.get("mode") === "czml") {
    await loadBenchmarkCzml();
  } else {
    await loadMobile500();
  }

  window.__openSensorPrototype = {
    viewer,
    manager,
    errors,
    loadMobile500,
    loadBenchmarkCzml,
    runBatch50k,
  };
}
