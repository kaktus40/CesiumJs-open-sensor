import {
  DetailedSensorGraphics,
  DetailedSensorVisualizer,
  OCCLUDED_KIND,
  RENDER_MODE,
  SensorManager,
  configureCesium,
} from "../src/index.js";
import {
  SIMULATION,
  generatePylons,
  normalizePylonCount,
  selectBuildingPlacement,
} from "./simulation.js";

const Cesium = window.Cesium;
const statusEl = document.getElementById("status");
const queryResultsEl = document.getElementById("query-results");
const backendBadgeEl = document.getElementById("backend-badge");
const gpuLatencyEl = document.getElementById("gpu-latency");

if (!Cesium) {
  statusEl.textContent = "Erreur : Cesium non chargé";
  console.error("window.Cesium is undefined!");
} else {
  window.CESIUM_BASE_URL = "/node_modules/cesium/Build/Cesium/";
  configureCesium(Cesium);

  const {
    Cartesian3,
    Cartographic,
    Cesium3DTileset,
    CesiumTerrainProvider,
    Color,
    HeadingPitchRange,
    HeadingPitchRoll,
    JulianDate,
    Material,
    Math: CesiumMath,
    Matrix3,
    Matrix4,
    PolygonHierarchy,
    Quaternion,
    Rectangle,
    sampleTerrainMostDetailed,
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
    requestRenderMode: true,
    maximumRenderTimeChange: Infinity,
    skyBox: false,
    skyAtmosphere: false,
    fog: false,
    scene3DOnly: true,
  });

  const buildingBtn = document.getElementById("btn-building");
  const beamsBtn = document.getElementById("btn-beams");
  const reliefBtn = document.getElementById("btn-relief");
  const tiles3dBtn = document.getElementById("btn-tiles3d");
  const renderModeSelect = document.getElementById("render-mode");
  const pcfToggle = document.getElementById("pcf-toggle");
  const angularFalloffToggle = document.getElementById(
    "angular-falloff-toggle",
  );
  const gainLutToggle = document.getElementById("gain-lut-toggle");
  const log10NormToggle = document.getElementById("log10-norm-toggle");
  const canopyAttenToggle = document.getElementById("canopy-atten-toggle");
  const fieldOpacitySlider = document.getElementById("field-opacity-slider");
  const fieldOpacityVal = document.getElementById("field-opacity-val");
  const observerHeightSlider = document.getElementById(
    "observer-height-slider",
  );
  const observerHeightVal = document.getElementById("observer-height-val");
  const observerRefSelect = document.getElementById("observer-ref-select");
  const colorRampSelect = document.getElementById("color-ramp-select");
  const pcfTapsSelect = document.getElementById("pcf-taps-select");
  const pcssToggle = document.getElementById("pcss-toggle");
  const suspendRenderToggle = document.getElementById("suspend-render-toggle");
  const evalGridBtn = document.getElementById("btn-eval-grid");

  // Sample H/V gain LUT for conic beams (+Z boresight = +90 deg elevation):
  // strong azimuthal lobes + roll-off away from boresight (+90 deg).
  const sample3gppGainLut = {
    horizontal: Array.from({ length: 360 }, (_, deg) => {
      const rad = (deg * Math.PI) / 180;
      return 0.1 + 0.9 * Math.pow(Math.cos(rad), 2);
    }),
    vertical: Array.from({ length: 181 }, (_, idx) => {
      const el = idx - 90;
      return Math.max(0.05, Math.exp(-0.5 * ((90 - el) / 18) ** 2));
    }),
    mode: "linear",
  };
  const backendSelect = document.getElementById("backend-select");
  const pylonInput = document.getElementById("pylon-count");
  const regenerateBtn = document.getElementById("btn-regenerate");
  const queryBtn = document.getElementById("btn-query");

  const errors = [];
  window.addEventListener("error", (event) => {
    errors.push(String(event.message));
    statusEl.textContent = `Erreur JS : ${String(event.message)}`;
  });
  window.addEventListener("unhandledrejection", (event) => {
    errors.push(String(event.reason));
    statusEl.textContent = `Erreur : ${String(event.reason)}`;
  });

  viewer.scene.globe.show = true;
  viewer.scene.backgroundColor = Color.fromCssColorString("#0b1118");
  viewer.scene.globe.showGroundAtmosphere = false;
  viewer.scene.globe.enableLighting = false;
  viewer.scene.screenSpaceCameraController.minimumZoomDistance = 5.0;

  function createElevationRamp() {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 1;
    const ctx = canvas.getContext("2d");
    const gradient = ctx.createLinearGradient(0, 0, canvas.width, 0);
    gradient.addColorStop(0.0, "#27402f");
    gradient.addColorStop(0.18, "#3f5b38");
    gradient.addColorStop(0.42, "#6f6a45");
    gradient.addColorStop(0.68, "#8c7d68");
    gradient.addColorStop(0.86, "#b9b2a8");
    gradient.addColorStop(1.0, "#f2f2f0");
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    return canvas;
  }

  viewer.scene.globe.material = Material.fromType("ElevationRamp", {
    image: createElevationRamp(),
    minimumHeight: 0.0,
    maximumHeight: 4200.0,
  });

  const terrainProvider = await CesiumTerrainProvider.fromUrl("/terrain");
  viewer.terrainProvider = terrainProvider;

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
    heatmapMax: 6,
    maxPagesPerFrame: 32,
    maxSensorsPerTile: 128,
    fieldMin: 0.0,
    fieldMax: 2.0,
    fieldThreshold: 0.05,
    belowThresholdColor: [0.15, 0.15, 0.25, 0.45],
  });
  await manager.initializeGpu();
  backendBadgeEl.textContent = manager.getBackend().toUpperCase();

  const visualizer = new DetailedSensorVisualizer(
    viewer.scene,
    viewer.entities,
    { manager },
  );

  const terrainRect = Rectangle.fromDegrees(5.58, 44.58, 6.82, 45.42);
  let reliefActive = true;
  let wallActive = true;
  let beamsActive = true;
  let tiles3dActive = !/[?&]tiles3d=0(?:&|$)/.test(location.search);
  let tileset3d = null;
  let wallEntity = null;
  let targetEntity = null;
  let pylonEntities = [];
  let buildingPlacement = null;

  const discCenter = Cartesian3.fromDegrees(
    SIMULATION.discCenterLongitude,
    SIMULATION.discCenterLatitude,
    720.0,
  );
  const discEnu = Transforms.eastNorthUpToFixedFrame(discCenter);
  const vEast = Matrix4.getColumn(discEnu, 0, new Cartesian3());
  const vNorth = Matrix4.getColumn(discEnu, 1, new Cartesian3());
  const vUp = Matrix4.getColumn(discEnu, 2, new Cartesian3());

  function enuToWorld(east, north, up) {
    return new Cartesian3(
      discCenter.x + east * vEast.x + north * vNorth.x + up * vUp.x,
      discCenter.y + east * vEast.y + north * vNorth.y + up * vUp.y,
      discCenter.z + east * vEast.z + north * vNorth.z + up * vUp.z,
    );
  }

  function orientationForAim(worldPos, azimuthDeg, tiltDeg) {
    const localEnu = Transforms.eastNorthUpToFixedFrame(worldPos);
    const e = Matrix4.getColumn(localEnu, 0, new Cartesian3());
    const n = Matrix4.getColumn(localEnu, 1, new Cartesian3());
    const u = Matrix4.getColumn(localEnu, 2, new Cartesian3());

    const az = CesiumMath.toRadians(azimuthDeg);
    const tilt = CesiumMath.toRadians(tiltDeg);
    const cosT = Math.cos(tilt);
    const sinT = Math.sin(tilt);
    const sinA = Math.sin(az);
    const cosA = Math.cos(az);

    const zAxis = Cartesian3.normalize(
      new Cartesian3(
        cosT * (sinA * e.x + cosA * n.x) + sinT * u.x,
        cosT * (sinA * e.y + cosA * n.y) + sinT * u.y,
        cosT * (sinA * e.z + cosA * n.z) + sinT * u.z,
      ),
      new Cartesian3(),
    );
    const xAxis = Cartesian3.normalize(
      Cartesian3.cross(u, zAxis, new Cartesian3()),
      new Cartesian3(),
    );
    const yAxis = Cartesian3.normalize(
      Cartesian3.cross(zAxis, xAxis, new Cartesian3()),
      new Cartesian3(),
    );
    const rot = new Matrix3(
      xAxis.x,
      yAxis.x,
      zAxis.x,
      xAxis.y,
      yAxis.y,
      zAxis.y,
      xAxis.z,
      yAxis.z,
      zAxis.z,
    );
    return Quaternion.fromRotationMatrix(rot, new Quaternion());
  }

  function updateReliefAttachment() {
    if (reliefActive) {
      manager.attachGlobe(viewer.scene.globe, terrainRect, {
        width: 128,
        height: 128,
      });
    } else {
      manager.detachGlobe();
      manager.setTerrainField(null);
    }
    reliefBtn.textContent = `Relief : ${reliefActive ? "ON" : "OFF"}`;
  }

  async function ensureTileset3d() {
    if (tileset3d) {
      tileset3d.show = tiles3dActive;
      manager.setTilesetEnabled(tileset3d, tiles3dActive);
      return;
    }
    if (!tiles3dActive) {
      return;
    }
    try {
      tileset3d = await Cesium3DTileset.fromUrl(
        "/terrain/3dtiles/tileset.json",
        {
          maximumScreenSpaceError: 4,
          dynamicScreenSpaceError: false,
        },
      );
      viewer.scene.primitives.add(tileset3d);
      manager.attachTileset(tileset3d, { enabled: tiles3dActive });
    } catch (err) {
      console.warn("3D Tiles indisponibles:", err);
    }
  }

  function clearSceneEntities() {
    for (let i = 0; i < pylonEntities.length; i++) {
      viewer.entities.remove(pylonEntities[i]);
    }
    pylonEntities = [];
    if (wallEntity) {
      manager.removeOccluder(wallEntity);
      viewer.entities.remove(wallEntity);
      wallEntity = null;
    }
    if (targetEntity) {
      viewer.entities.remove(targetEntity);
      targetEntity = null;
    }
  }

  let buildGeneration = 0;

  async function sampleGroundHeights(cartographics) {
    const validH = (v) =>
      Number.isFinite(v) && v > -12000 && v < 10000 ? v : null;
    try {
      const sampled = await sampleTerrainMostDetailed(
        terrainProvider,
        cartographics.map((c) => Cartographic.clone(c)),
      );
      return sampled.map((c, idx) => {
        const sH = validH(c.height);
        const gH = validH(viewer.scene.globe.getHeight(cartographics[idx]));
        if (sH !== null && gH !== null) {
          return Math.max(sH, gH);
        }
        return sH ?? gH ?? 720.0;
      });
    } catch {
      return cartographics.map((c) => {
        const gH = validH(viewer.scene.globe.getHeight(c));
        return gH ?? 720.0;
      });
    }
  }

  async function buildScene() {
    const myGen = ++buildGeneration;
    const requested = normalizePylonCount(pylonInput.value);
    const count = Math.min(500, requested);
    pylonInput.value = String(count);
    const mode =
      document.querySelector('input[name="pylon-mode"]:checked')?.value ||
      "everywhere";

    clearSceneEntities();
    statusEl.textContent = `Génération de ${count} pylônes (${mode})…`;

    const pylons = generatePylons(SIMULATION.seed, count, {
      behindWall: mode === "behind-wall",
    });
    buildingPlacement = selectBuildingPlacement(pylons);

    // Échantillonnage des altitudes réelles du MNT pour la cible, le mur et tous les pylônes
    const baseCartos = [
      Cartographic.fromCartesian(enuToWorld(0, 0, 0)),
      Cartographic.fromCartesian(
        buildingPlacement
          ? enuToWorld(buildingPlacement.east, buildingPlacement.north, 0)
          : discCenter,
      ),
      ...pylons.map((p) =>
        Cartographic.fromCartesian(enuToWorld(p.east, p.north, 0)),
      ),
    ];
    const groundHeights = await sampleGroundHeights(baseCartos);
    if (myGen !== buildGeneration) {
      return;
    }

    // Cible centrale posée sur le relief réel
    const targetCarto = baseCartos[0];
    const targetPos = Cartesian3.fromRadians(
      targetCarto.longitude,
      targetCarto.latitude,
      groundHeights[0] + SIMULATION.targetHeight * 2.0,
    );
    targetEntity = viewer.entities.add({
      id: "target-box",
      name: "Cible centrale",
      position: targetPos,
      box: {
        dimensions: new Cartesian3(
          SIMULATION.targetSize * 4,
          SIMULATION.targetSize * 4,
          SIMULATION.targetHeight * 4,
        ),
        material: Color.GOLD.withAlpha(0.9),
      },
    });

    // Mur occulteur opaque ancré au sol
    if (buildingPlacement) {
      const wallCarto = baseCartos[1];
      const wallPos = Cartesian3.fromRadians(
        wallCarto.longitude,
        wallCarto.latitude,
        groundHeights[1] + SIMULATION.buildingHeight * 0.5,
      );
      const wallHpr = new HeadingPitchRoll(
        CesiumMath.toRadians(buildingPlacement.headingDeg || 0),
        0,
        0,
      );
      wallEntity = viewer.entities.add({
        id: "occlusion-wall",
        name: "Mur occulteur",
        show: wallActive,
        position: wallPos,
        orientation: Transforms.headingPitchRollQuaternion(wallPos, wallHpr),
        box: {
          dimensions: new Cartesian3(
            SIMULATION.buildingWidth,
            SIMULATION.buildingDepth,
            SIMULATION.buildingHeight,
          ),
          material: Color.fromCssColorString("#ff9f1c").withAlpha(0.75),
        },
      });
      if (wallActive) {
        manager.addOccluder(wallEntity);
      }
    }

    // Pylônes + DetailedSensorGraphics posés au-dessus du relief réel (+300 m)
    const lod = count > 200 ? 2 : 1;
    for (let i = 0; i < pylons.length; i++) {
      const p = pylons[i];
      const pCarto = baseCartos[2 + i];
      const topPos = Cartesian3.fromRadians(
        pCarto.longitude,
        pCarto.latitude,
        groundHeights[2 + i] + SIMULATION.pylonHeight,
      );
      const color = Color.fromHsl(p.colorHue, 0.78, 0.55, 0.28);
      const firstSensor = p.sensors?.[0] || {
        type: "conic",
        azimuthDeg: p.azimuthDeg ?? 0,
        tiltDeg: p.tiltDeg ?? -5,
      };
      const orientation = orientationForAim(
        topPos,
        firstSensor.azimuthDeg,
        firstSensor.tiltDeg,
      );

      const graphics =
        firstSensor.type === "antenna"
          ? new DetailedSensorGraphics({
              id: `sensor-${p.id}`,
              type: "antenna",
              horizontalHalfAngle: SIMULATION.sensorHalfAngleRad,
              verticalHalfAngle: SIMULATION.antennaVerticalHalfAngleRad,
              sideLobeCount: SIMULATION.antennaSideLobeCount,
              sideLobeRatio: SIMULATION.antennaSideLobeRatio,
              frontToBackRatio: SIMULATION.antennaFrontToBackRatio,
              zMax: SIMULATION.sensorRadius,
              lod,
              show: beamsActive,
              showVolume: beamsActive,
              showIntersection: true,
              color,
              intersectionColor: Color.CYAN,
              intersectionWidth: 2.5,
              attenuationRadius: 12000.0,
              weight: 0.45 + (p.id % 3) * 0.2,
              falloffExponent: 2.0,
              falloffRefDist: 15000.0,
              occludedTransmission: 0.0,
              angularFalloff: angularFalloffToggle?.checked ? 1.5 : 0.0,
              gainLut: gainLutToggle?.checked ? sample3gppGainLut : null,
            })
          : new DetailedSensorGraphics({
              id: `sensor-${p.id}`,
              type: "conic",
              outerHalfAngle: SIMULATION.sensorHalfAngleRad * 0.45,
              zMax: SIMULATION.sensorRadius,
              lod,
              show: beamsActive,
              showVolume: beamsActive,
              showIntersection: true,
              color,
              intersectionColor: Color.fromHsl(p.colorHue, 0.9, 0.65, 1.0),
              intersectionWidth: 2.0,
              weight: 0.45 + (p.id % 3) * 0.2,
              falloffExponent: 2.0,
              falloffRefDist: 15000.0,
              occludedTransmission: 0.0,
              angularFalloff: angularFalloffToggle?.checked ? 1.5 : 0.0,
              gainLut: gainLutToggle?.checked ? sample3gppGainLut : null,
            });

      const entity = viewer.entities.add({
        id: `pylon-${p.id}`,
        position: topPos,
        orientation,
        point: {
          pixelSize: 5,
          color: Color.fromHsl(p.colorHue, 0.9, 0.65, 1.0),
        },
      });
      entity.addProperty("detailedSensor");
      entity.detailedSensor = graphics;
      pylonEntities.push(entity);
    }

    visualizer.update(JulianDate.now());
    const t0 = performance.now();
    await manager.updateDirtyPages({ budget: count });
    const bakeMs = performance.now() - t0;
    gpuLatencyEl.textContent = `${bakeMs.toFixed(1)} ms (${count} pages)`;
    statusEl.textContent = `${manager.count} senseurs prêts · backend ${manager.getBackend().toUpperCase()} · mode ${manager.renderMode}`;
    viewer.scene.requestRender();
  }

  async function runTargetBatchQuery() {
    if (!targetEntity) {
      return null;
    }
    const targetPos = targetEntity.position.getValue(JulianDate.now());
    const t0 = performance.now();
    const res = await manager.queryVisibilityBatch(
      [{ id: "target-box", position: targetPos }],
      { flushDirty: true },
    );
    const dtMs = performance.now() - t0;

    let visible = 0;
    let occEntity = 0;
    let occTerrain = 0;
    let occTiles = 0;
    let occEllipsoid = 0;
    for (let i = 0; i < res.sensorCount; i++) {
      if (res.inVolume[i] === 1) {
        visible++;
      } else if (res.occluded[i] === 1) {
        const k = res.occludedKind[i];
        if (k === OCCLUDED_KIND.ENTITY) occEntity++;
        else if (k === OCCLUDED_KIND.TERRAIN) occTerrain++;
        else if (k === OCCLUDED_KIND.TILES3D) occTiles++;
        else if (k === OCCLUDED_KIND.ELLIPSOID) occEllipsoid++;
      }
    }

    gpuLatencyEl.textContent = `query ${dtMs.toFixed(2)} ms`;
    queryResultsEl.innerHTML =
      `<div class="result-title">Requête batch GPU (${res.backend.toUpperCase()}) · ${dtMs.toFixed(2)} ms</div>` +
      `<div>Senseurs testés : <strong>${res.sensorCount}</strong> · Visibles : <strong>${visible}</strong></div>` +
      `<div class="muted">Occultés — Mur/Entité : ${occEntity} · Relief : ${occTerrain} · 3D Tiles : ${occTiles} · Ellipsoïde : ${occEllipsoid}</div>`;
    return {
      res,
      visible,
      occEntity,
      occTerrain,
      occTiles,
      occEllipsoid,
      dtMs,
    };
  }

  function flyToDisc() {
    viewer.camera.lookAt(
      discCenter,
      new HeadingPitchRange(0, CesiumMath.toRadians(-45), 65000),
    );
    viewer.camera.lookAtTransform(Matrix4.IDENTITY);
    viewer.scene.requestRender();
  }

  function flyToTarget() {
    const pos = targetEntity?.position.getValue(JulianDate.now()) || discCenter;
    viewer.camera.lookAt(
      pos,
      new HeadingPitchRange(0, CesiumMath.toRadians(-35), 4000),
    );
    viewer.camera.lookAtTransform(Matrix4.IDENTITY);
    viewer.scene.requestRender();
  }

  function flyToOcclusion() {
    const pos = wallEntity?.position.getValue(JulianDate.now()) || discCenter;
    viewer.camera.lookAt(
      pos,
      new HeadingPitchRange(
        CesiumMath.toRadians(25),
        CesiumMath.toRadians(-25),
        8000,
      ),
    );
    viewer.camera.lookAtTransform(Matrix4.IDENTITY);
    viewer.scene.requestRender();
  }

  function flyToBuildings() {
    if (tileset3d?.boundingSphere) {
      viewer.camera.viewBoundingSphere(
        tileset3d.boundingSphere,
        new HeadingPitchRange(0, CesiumMath.toRadians(-35), 1800),
      );
      viewer.camera.lookAtTransform(Matrix4.IDENTITY);
      viewer.scene.requestRender();
    } else {
      flyToTarget();
    }
  }

  regenerateBtn.addEventListener("click", () => {
    buildScene();
  });
  pylonInput.addEventListener("keydown", (evt) => {
    if (evt.key === "Enter") {
      buildScene();
    }
  });
  const shadowHeightInput = document.getElementById("shadow-height");
  const shadowZonesBtn = document.getElementById("btn-shadow-zones");
  const shadowEntities = [];

  function clearShadowEntities() {
    for (let i = 0; i < shadowEntities.length; i++) {
      viewer.entities.remove(shadowEntities[i]);
    }
    shadowEntities.length = 0;
  }

  async function runShadowZoneAnalysis() {
    clearShadowEntities();
    const heightAgl = Math.max(0, Number(shadowHeightInput?.value) || 0);
    const cLon = SIMULATION.discCenterLongitude;
    const cLat = SIMULATION.discCenterLatitude;
    const zonePoly = [
      [cLon - 0.12, cLat - 0.08],
      [cLon + 0.12, cLat - 0.08],
      [cLon + 0.12, cLat + 0.08],
      [cLon - 0.12, cLat + 0.08],
    ];

    const t0 = performance.now();
    const res = await manager.analyzeShadowZones(zonePoly, {
      height: heightAgl,
      resolution: 350,
    });
    const dt = performance.now() - t0;
    gpuLatencyEl.textContent = `shadow ${dt.toFixed(1)} ms`;

    // Contour du polygone analysé (cyan)
    const outlineCoords = zonePoly.map(([lon, lat]) =>
      Cartesian3.fromDegrees(lon, lat, 3600),
    );
    outlineCoords.push(outlineCoords[0]);
    shadowEntities.push(
      viewer.entities.add({
        polyline: {
          positions: outlineCoords,
          width: 3,
          material: Color.CYAN,
          clampToGround: true,
        },
      }),
    );

    // Polygones vectoriels des zones d'ombre extraites
    for (let i = 0; i < res.shadowZones.length; i++) {
      const z = res.shadowZones[i];
      const hierarchy = new PolygonHierarchy(
        z.positions,
        z.holes.map((h) => new PolygonHierarchy(h)),
      );
      shadowEntities.push(
        viewer.entities.add({
          polygon: {
            hierarchy,
            material: Color.CRIMSON.withAlpha(0.55),
            outline: true,
            outlineColor: Color.YELLOW,
            perPositionHeight: heightAgl > 0,
          },
        }),
      );
    }

    const s = res.summary;
    const b = s.occludedByBreakdown;
    queryResultsEl.innerHTML =
      `<div class="result-title">Zones d'ombre (${res.backend.toUpperCase()}) · ${dt.toFixed(1)} ms · +${heightAgl} m AGL</div>` +
      `<div>Couvert : <strong>${(s.coverageRatio * 100).toFixed(1)} %</strong> · Ombre : <strong>${(s.shadowRatio * 100).toFixed(1)} %</strong> (${res.shadowZones.length} poche(s))</div>` +
      `<div>Occulté — Relief : ${b.terrain} · 3D Tiles : ${b.tiles3d} · Mur/Entité : ${b.entity} · Hors portée : ${s.outOfRangeCells}</div>`;
    viewer.scene.requestRender();
    return res;
  }

  queryBtn.addEventListener("click", () => {
    runTargetBatchQuery();
  });
  if (shadowZonesBtn) {
    shadowZonesBtn.addEventListener("click", () => {
      runShadowZoneAnalysis();
    });
  }
  renderModeSelect.addEventListener("change", () => {
    manager.renderMode = renderModeSelect.value;
    if (pcfToggle) {
      manager.pcfEnabled = pcfToggle.checked;
    }
    statusEl.textContent = `${manager.count} senseurs · backend ${manager.getBackend().toUpperCase()} · mode ${manager.renderMode} · PCF ${manager.pcfEnabled ? "ON" : "OFF"}`;
  });
  if (pcfToggle) {
    pcfToggle.checked = true;
    manager.pcfEnabled = pcfToggle.checked;
    pcfToggle.addEventListener("change", () => {
      manager.pcfEnabled = pcfToggle.checked;
      statusEl.textContent = `${manager.count} senseurs · backend ${manager.getBackend().toUpperCase()} · mode ${manager.renderMode} · PCF ${manager.pcfEnabled ? "ON" : "OFF"}`;
      viewer.scene.requestRender();
    });
  }
  if (pcfTapsSelect) {
    manager.pcfTaps = Number(pcfTapsSelect.value) || 9;
    pcfTapsSelect.addEventListener("change", () => {
      manager.pcfTaps = Number(pcfTapsSelect.value) || 4;
      viewer.scene.requestRender();
    });
  }
  if (pcssToggle) {
    manager.pcssEnabled = pcssToggle.checked;
    manager.pcssScale = 3.5;
    pcssToggle.addEventListener("change", () => {
      manager.pcssEnabled = pcssToggle.checked;
      viewer.scene.requestRender();
    });
  }
  if (suspendRenderToggle) {
    suspendRenderToggle.addEventListener("change", () => {
      manager.setRenderSuspended(suspendRenderToggle.checked);
    });
  }
  if (angularFalloffToggle) {
    angularFalloffToggle.addEventListener("change", () => {
      const val = angularFalloffToggle.checked ? 1.5 : 0.0;
      for (const entity of viewer.entities.values) {
        if (entity.detailedSensor) {
          entity.detailedSensor.angularFalloff = val;
        }
      }
      for (const s of manager.getSensors()) {
        s.angularFalloff = val;
      }
      manager._syncMetadata?.();
      viewer.scene.requestRender();
    });
  }
  if (gainLutToggle) {
    gainLutToggle.addEventListener("change", () => {
      const nextLut = gainLutToggle.checked ? sample3gppGainLut : null;
      for (const entity of viewer.entities.values) {
        if (entity.detailedSensor) {
          entity.detailedSensor.gainLut = nextLut;
        }
      }
      visualizer.update(JulianDate.now());
      manager._syncMetadata?.();
      viewer.scene.requestRender();
    });
  }
  if (log10NormToggle) {
    log10NormToggle.addEventListener("change", () => {
      const useLog10 = log10NormToggle.checked;
      manager.fieldNormalization = useLog10 ? "log10" : "linear";
      manager.fieldMin = useLog10 ? 1e-4 : 0.0;
      viewer.scene.requestRender();
    });
  }
  if (fieldOpacitySlider) {
    fieldOpacitySlider.addEventListener("input", () => {
      const pct = Number(fieldOpacitySlider.value);
      manager.fieldOpacity = pct / 100;
      if (fieldOpacityVal) {
        fieldOpacityVal.textContent = `${pct}%`;
      }
      viewer.scene.requestRender();
    });
  }
  if (observerHeightSlider) {
    observerHeightSlider.addEventListener("input", () => {
      const h = Number(observerHeightSlider.value);
      manager.observerHeightOffsetM = h;
      if (observerHeightVal) {
        observerHeightVal.textContent = `${h}`;
      }
      viewer.scene.requestRender();
    });
  }
  if (observerRefSelect) {
    observerRefSelect.addEventListener("change", () => {
      manager.observerHeightReference = observerRefSelect.value;
      viewer.scene.requestRender();
    });
  }
  if (colorRampSelect) {
    const COLOR_RAMPS = {
      default: null,
      viridis: [
        { stop: 0.0, color: "#440154" },
        { stop: 0.25, color: "#3b528b" },
        { stop: 0.5, color: "#21918c" },
        { stop: 0.75, color: "#5ec962" },
        { stop: 1.0, color: "#fde725" },
      ],
      "rf-steps": [
        { stop: 0.0, color: "#1e3a8a" },
        { stop: 0.329, color: "#1e3a8a" },
        { stop: 0.33, color: "#059669" },
        { stop: 0.659, color: "#059669" },
        { stop: 0.66, color: "#d97706" },
        { stop: 0.849, color: "#d97706" },
        { stop: 0.85, color: "#dc2626" },
        { stop: 1.0, color: "#dc2626" },
      ],
    };
    colorRampSelect.addEventListener("change", () => {
      const val = colorRampSelect.value;
      manager.colorRampInterpolation =
        val === "rf-steps" ? "nearest" : "linear";
      manager.colorRamp = COLOR_RAMPS[val] ?? null;
      viewer.scene.requestRender();
    });
  }
  let canopyVisualEntity = null;
  if (canopyAttenToggle) {
    canopyAttenToggle.addEventListener("change", () => {
      const enabled = canopyAttenToggle.checked;
      const attenVal = enabled ? 0.04 : 0.0;
      const canopyRect = {
        west: 6.08,
        south: 44.96,
        east: 6.26,
        north: 45.06,
      };
      if (enabled) {
        const w = 32;
        const h = 32;
        const heights = new Float32Array(w * h).fill(120.0);
        manager.attachAttenuationGrid(
          {
            ...canopyRect,
            width: w,
            height: h,
            heights,
          },
          { units: "degrees", steps: 12 },
        );
        if (!canopyVisualEntity) {
          canopyVisualEntity = viewer.entities.add({
            name: "Canopy Attenuation Zone (25 m)",
            rectangle: {
              coordinates: Cesium.Rectangle.fromDegrees(
                canopyRect.west,
                canopyRect.south,
                canopyRect.east,
                canopyRect.north,
              ),
              material: Cesium.Color.LIMEGREEN.withAlpha(0.22),
              classificationType: Cesium.ClassificationType.TERRAIN,
            },
            polyline: {
              positions: Cesium.Cartesian3.fromDegreesArray([
                canopyRect.west,
                canopyRect.south,
                canopyRect.east,
                canopyRect.south,
                canopyRect.east,
                canopyRect.north,
                canopyRect.west,
                canopyRect.north,
                canopyRect.west,
                canopyRect.south,
              ]),
              width: 2,
              material: Cesium.Color.LIME.withAlpha(0.9),
              clampToGround: true,
            },
          });
        }
      } else {
        manager.detachAttenuationGrid();
        if (canopyVisualEntity) {
          viewer.entities.remove(canopyVisualEntity);
          canopyVisualEntity = null;
        }
      }
      for (const entity of viewer.entities.values) {
        if (entity.detailedSensor) {
          entity.detailedSensor.mediaAttenuationPerMeter = attenVal;
        }
      }
      for (const s of manager.getSensors()) {
        s.mediaAttenuationPerMeter = attenVal;
      }
      manager._syncMetadata?.();
      viewer.scene.requestRender();
    });
  }
  if (evalGridBtn) {
    evalGridBtn.addEventListener("click", async () => {
      const res = await manager.evaluateScalarFieldGrid({
        bounds: { west: 5.7, south: 44.7, east: 6.7, north: 45.3 },
        width: 128,
        height: 128,
        heightAboveGroundM: 2.0,
        mode:
          manager.renderMode === RENDER_MODE.WEIGHTED_SUM
            ? RENDER_MODE.WEIGHTED_SUM
            : RENDER_MODE.WEIGHTED_MAX,
      });
      const total = res.width * res.height;
      const whitePct = ((1 - res.coveredCount / total) * 100).toFixed(1);
      gpuLatencyEl.textContent = `grid ${res.durationMs.toFixed(2)} ms`;
      queryResultsEl.innerHTML =
        `<div class="result-title">Eval Grid 128x128 (${res.backend.toUpperCase()}) · ${res.durationMs.toFixed(2)} ms</div>` +
        `<div>Covered: <strong>${res.coveredCount}/${total}</strong> · White-zone: <strong>${whitePct}%</strong></div>` +
        `<div class="muted">Occluded: ${res.occludedCount} · Out of range: ${res.outOfRangeCount}</div>`;
    });
  }
  if (backendSelect) {
    backendSelect.addEventListener("change", async () => {
      const next = await manager.setBackend(backendSelect.value);
      backendBadgeEl.textContent = next.toUpperCase();
      await manager.updateDirtyPages({ budget: manager.count });
      statusEl.textContent = `${manager.count} senseurs · backend ${next.toUpperCase()} · mode ${manager.renderMode}`;
      viewer.scene.requestRender();
    });
  }
  buildingBtn.addEventListener("click", () => {
    wallActive = !wallActive;
    if (wallEntity) {
      wallEntity.show = wallActive;
      if (wallActive) manager.addOccluder(wallEntity);
      else manager.removeOccluder(wallEntity);
    }
    buildingBtn.textContent = `Mur : ${wallActive ? "ON" : "OFF"}`;
    viewer.scene.requestRender();
  });
  beamsBtn.addEventListener("click", () => {
    beamsActive = !beamsActive;
    manager.show = beamsActive;
    beamsBtn.textContent = `Faisceaux : ${beamsActive ? "ON" : "OFF"}`;
  });
  reliefBtn.addEventListener("click", () => {
    reliefActive = !reliefActive;
    updateReliefAttachment();
  });
  tiles3dBtn.addEventListener("click", async () => {
    tiles3dActive = !tiles3dActive;
    tiles3dBtn.textContent = `Bâtiments 3D : ${tiles3dActive ? "ON" : "OFF"}`;
    await ensureTileset3d();
    viewer.scene.requestRender();
  });

  document.getElementById("btn-view-disc").addEventListener("click", flyToDisc);
  document
    .getElementById("btn-view-buildings")
    .addEventListener("click", flyToBuildings);
  document
    .getElementById("btn-view-target")
    .addEventListener("click", flyToTarget);
  document
    .getElementById("btn-view-occlusion")
    .addEventListener("click", flyToOcclusion);

  // Initialisation scène
  const initialCount = new URLSearchParams(location.search).get("count");
  if (initialCount) {
    pylonInput.value = String(normalizePylonCount(initialCount));
  }
  tiles3dBtn.textContent = `Bâtiments 3D : ${tiles3dActive ? "ON" : "OFF"}`;
  flyToDisc();
  updateReliefAttachment();
  await ensureTileset3d();
  await buildScene();

  // Vérification initiale de coordonnées cartographiques pour éviter tout warning unused
  void Cartographic;

  window.__openSensorPrototype = {
    viewer,
    manager,
    visualizer,
    errors,
    runTargetBatchQuery,
    runShadowZoneAnalysis,
    buildScene,
  };
}
