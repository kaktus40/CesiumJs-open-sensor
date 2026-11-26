import {
  DetailedSensor,
  RENDER_MODE,
  SensorManager,
  configureCesium,
} from "../src/index.js";

const Cesium = window.Cesium;
const statusEl = document.getElementById("status");
const queryResultsEl = document.getElementById("query-results");
const backendBadgeEl = document.getElementById("backend-badge");

if (!Cesium) {
  statusEl.textContent = "Erreur : Cesium non chargé";
  console.error("window.Cesium is undefined!");
} else {
  window.CESIUM_BASE_URL = "/node_modules/cesium/Build/Cesium/";
  configureCesium(Cesium);

  const {
    Cartesian2,
    Cartesian3,
    Color,
    HeadingPitchRange,
    LabelStyle,
    Math: CesiumMath,
    Matrix3,
    Matrix4,
    Transforms,
    VerticalOrigin,
    Viewer,
  } = Cesium;

  const ORIGIN_LON = 5.72;
  const ORIGIN_LAT = 45.19;
  const ORIGIN_HEIGHT = 250.0;
  const MAXIMUM_RADIUS = 45000.0;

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

  viewer.scene.backgroundColor = Color.fromCssColorString("#0b1118");
  viewer.scene.globe.baseColor = Color.fromCssColorString("#101b26");
  viewer.scene.globe.showGroundAtmosphere = false;
  viewer.scene.screenSpaceCameraController.minimumZoomDistance = 100.0;

  const origin = Cartesian3.fromDegrees(ORIGIN_LON, ORIGIN_LAT, ORIGIN_HEIGHT);
  const enu = Transforms.eastNorthUpToFixedFrame(origin);
  const vEast = Matrix4.getColumn(enu, 0, new Cartesian3());
  const vNorth = Matrix4.getColumn(enu, 1, new Cartesian3());
  const vUp = Matrix4.getColumn(enu, 2, new Cartesian3());

  const state = {
    type: "antenna",
    azimuthDeg: 35.0,
    tiltDeg: 85.0,
    horizontalHalfAngleDeg: 60.0,
    verticalHalfAngleDeg: 32.5,
    sideLobeCount: 1,
    r0: 10000.0,
    attenuation: true,
    occluderEnabled: false,
    sensor: null,
  };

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
    atlasSize: 1024,
    backend: requestedBackend,
    ellipsoidOcclusion: false,
    renderMode: RENDER_MODE.FOOTPRINT,
  });
  await manager.initializeGpu();
  backendBadgeEl.textContent = manager.getBackend().toUpperCase();
  if (backendSelect) {
    backendSelect.addEventListener("change", async () => {
      const next = await manager.setBackend(backendSelect.value);
      backendBadgeEl.textContent = next.toUpperCase();
      await manager.updateDirtyPages({ budget: 1 });
      viewer.scene.requestRender();
    });
  }

  // Pylône source
  viewer.entities.add({
    id: "antenna-mast",
    position: origin,
    point: { pixelSize: 9, color: Color.fromCssColorString("#59c2ff") },
    label: {
      text: "Antenne V2",
      font: "12px sans-serif",
      style: LabelStyle.FILL_AND_OUTLINE,
      fillColor: Color.WHITE,
      outlineWidth: 2,
      verticalOrigin: VerticalOrigin.BOTTOM,
      pixelOffset: new Cartesian2(0, -10),
    },
  });

  const wallEntity = viewer.entities.add({
    id: "antennes-wall",
    show: false,
    position: origin,
    box: {
      dimensions: new Cartesian3(2400.0, 4500.0, 4500.0),
      material: Color.fromCssColorString("#ff9f1c").withAlpha(0.55),
    },
  });

  const targetEntities = [1, 2, 3].map((mult) =>
    viewer.entities.add({
      id: `target-${mult}r0`,
      position: origin,
      point: {
        pixelSize: 8,
        color: Color.fromCssColorString("#ffd166"),
        outlineColor: Color.BLACK,
        outlineWidth: 2,
      },
      label: {
        text: `${mult}·r0`,
        font: "12px sans-serif",
        fillColor: Color.fromCssColorString("#ffd166"),
        style: LabelStyle.FILL_AND_OUTLINE,
        outlineWidth: 2,
        verticalOrigin: VerticalOrigin.BOTTOM,
        pixelOffset: new Cartesian2(0, -10),
      },
    }),
  );

  function computeSensorPoseMatrix(azimuthDeg, tiltDeg) {
    // Convention DetailedSensor.antenna : azimuth & tilt dans le repère ENU local
    const az = CesiumMath.toRadians(azimuthDeg);
    const tilt = CesiumMath.toRadians(tiltDeg);
    const cosA = Math.cos(az);
    const sinA = Math.sin(az);
    const cosT = Math.cos(tilt);
    const sinT = Math.sin(tilt);

    const localMat = new Matrix4(
      -sinA,
      -sinT * cosA,
      cosT * cosA,
      0,
      cosA,
      -sinT * sinA,
      cosT * sinA,
      0,
      0,
      cosT,
      sinT,
      0,
      0,
      0,
      0,
      1,
    );
    return Matrix4.multiply(enu, localMat, new Matrix4());
  }

  function mainBeamWorldDirection(azimuthDeg, tiltDeg) {
    const pose = computeSensorPoseMatrix(azimuthDeg, tiltDeg);
    const vHalf = CesiumMath.toRadians(state.verticalHalfAngleDeg);
    const isOctType =
      state.type === "omni" ||
      state.type === "bidirectional" ||
      state.type === "cardioid";
    const elev = isOctType ? 0.5 * vHalf : CesiumMath.PI_OVER_TWO - 0.5 * vHalf;
    const localDir = new Cartesian3(Math.cos(elev), 0.0, Math.sin(elev));
    const dir = Matrix4.multiplyByPointAsVector(
      pose,
      localDir,
      new Cartesian3(),
    );
    return Cartesian3.normalize(dir, dir);
  }

  function positionTargetsAndWall() {
    const dir = mainBeamWorldDirection(state.azimuthDeg, state.tiltDeg);
    const scalePoint = (dist) =>
      new Cartesian3(
        origin.x + dir.x * dist,
        origin.y + dir.y * dist,
        origin.z + dir.z * dist,
      );

    for (let i = 0; i < targetEntities.length; i++) {
      const mult = i + 1;
      const dist = Math.min(MAXIMUM_RADIUS * 0.92, state.r0 * mult);
      targetEntities[i].position = scalePoint(dist);
      targetEntities[i].label.text =
        `${mult}·r0 (${(dist / 1000).toFixed(1)} km)`;
    }

    const wallDist = Math.max(2500.0, state.r0 * 0.55);
    wallEntity.position = scalePoint(wallDist);
    wallEntity.show = state.occluderEnabled;
  }

  async function rebuildSensor(structureChanged = true) {
    const pose = computeSensorPoseMatrix(state.azimuthDeg, state.tiltDeg);
    const attenRadius = state.attenuation ? state.r0 : 0.0;

    if (!structureChanged && state.sensor) {
      // Mise à jour fluide en place (60 FPS, zéro recréation)
      state.sensor.setModelMatrix(pose);
      state.sensor.attenuationRadius = attenRadius;
      manager._syncMetadata();
      positionTargetsAndWall();
      await manager.updateDirtyPages({ budget: 1 });
      viewer.scene.requestRender();
      return;
    }

    if (state.sensor) {
      manager.remove(state.sensor);
      state.sensor.destroy();
      state.sensor = null;
    }

    const common = {
      id: `demo-${state.type}`,
      modelMatrix: pose,
      zMax: MAXIMUM_RADIUS,
      lod: 1,
      showVolume: true,
      showIntersection: true,
      color: Color.fromCssColorString("#59c2ff").withAlpha(0.45),
      intersectionColor: Color.fromCssColorString("#7ae7c7"),
      intersectionWidth: 2.5,
      attenuationRadius: attenRadius,
    };

    if (state.type === "omni") {
      state.sensor = DetailedSensor.omni({
        ...common,
        verticalHalfAngle: CesiumMath.toRadians(state.verticalHalfAngleDeg),
      });
    } else if (state.type === "beamforming") {
      state.sensor = DetailedSensor.beamforming({
        ...common,
        maxHorizontalScan: CesiumMath.toRadians(state.horizontalHalfAngleDeg),
        maxVerticalScanUp: CesiumMath.toRadians(
          Math.max(5, state.verticalHalfAngleDeg * 0.4),
        ),
        maxVerticalScanDown: CesiumMath.toRadians(
          Math.max(8, state.verticalHalfAngleDeg * 0.7),
        ),
      });
    } else if (state.type === "parabolic") {
      state.sensor = DetailedSensor.parabolic({
        ...common,
        beamHalfAngle: CesiumMath.toRadians(
          Math.min(12, Math.max(1.5, state.horizontalHalfAngleDeg * 0.1)),
        ),
      });
    } else if (state.type === "bidirectional") {
      state.sensor = DetailedSensor.bidirectional({
        ...common,
        horizontalHalfAngle: CesiumMath.toRadians(
          Math.min(45, state.horizontalHalfAngleDeg),
        ),
        verticalHalfAngle: CesiumMath.toRadians(state.verticalHalfAngleDeg),
      });
    } else if (state.type === "yagi") {
      state.sensor = DetailedSensor.yagi({
        ...common,
        horizontalHalfAngle: CesiumMath.toRadians(
          Math.min(35, state.horizontalHalfAngleDeg * 0.5),
        ),
        verticalHalfAngle: CesiumMath.toRadians(
          Math.min(35, state.verticalHalfAngleDeg * 0.7),
        ),
        sideLobeCount: Math.max(1, state.sideLobeCount),
      });
    } else if (state.type === "cardioid") {
      state.sensor = DetailedSensor.cardioid({
        ...common,
        horizontalHalfAngle: CesiumMath.toRadians(
          Math.min(165, Math.max(95, state.horizontalHalfAngleDeg * 2.0)),
        ),
        verticalHalfAngle: CesiumMath.toRadians(state.verticalHalfAngleDeg),
      });
    } else {
      state.sensor = DetailedSensor.antenna({
        ...common,
        horizontalHalfAngle: CesiumMath.toRadians(state.horizontalHalfAngleDeg),
        verticalHalfAngle: CesiumMath.toRadians(state.verticalHalfAngleDeg),
        sideLobeCount: state.sideLobeCount,
        sideLobeRatio: 0.35,
        frontToBackRatio: 0.25,
      });
    }

    manager.add(state.sensor);
    positionTargetsAndWall();
    const t0 = performance.now();
    await manager.updateDirtyPages({ budget: 1 });
    const dt = performance.now() - t0;

    document.getElementById("guide-antenna").hidden = state.type === "omni";
    document.getElementById("guide-omni").hidden = state.type !== "omni";
    document.getElementById("guide-count").textContent =
      `Projection ${state.sensor.projection} · page cuite en ${dt.toFixed(1)} ms`;
    statusEl.textContent = `Antenne ${state.type} prête · r0 = ${(state.r0 / 1000).toFixed(1)} km · atténuation native ${state.attenuation ? "ON" : "OFF"}`;
    viewer.scene.requestRender();
  }

  async function runViewOfChecks() {
    if (!state.sensor) {
      return [];
    }
    const rows = [];
    for (let i = 0; i < targetEntities.length; i++) {
      const ent = targetEntities[i];
      const pos = ent.position.getValue();
      const t0 = performance.now();
      const res = await state.sensor.viewOf(pos, { targetId: ent.id });
      const ms = performance.now() - t0;
      rows.push({
        label: `${i + 1}·r0`,
        res,
        ms,
      });
    }

    queryResultsEl.innerHTML =
      `<div class="result-title">Résultats async await sensor.viewOf()</div>` +
      `<table><thead><tr><th>Cible</th><th>Statut</th><th>Occulteur</th><th>Backend</th></tr></thead><tbody>` +
      rows
        .map(({ label, res }) => {
          if (!res) {
            return `<tr><td>${label}</td><td>Hors volume</td><td>—</td><td>—</td></tr>`;
          }
          const st = res.inVolume
            ? `Visible (${(res.distance / 1000).toFixed(1)} km)`
            : `Occulté (${(res.hitDistance / 1000).toFixed(1)} km)`;
          return `<tr><td>${label}</td><td>${st}</td><td>${res.occludedBy || "—"}</td><td>${(res.backend || "gpu").toUpperCase()}</td></tr>`;
        })
        .join("") +
      `</tbody></table>`;

    return rows;
  }

  function bindRange(id, outputId, fmt, onChange) {
    const input = document.getElementById(id);
    const out = document.getElementById(outputId);
    input.addEventListener("input", () => {
      const val = Number(input.value);
      out.textContent = fmt(val);
      onChange(val);
    });
  }

  document.querySelectorAll('input[name="antenna-type"]').forEach((radio) => {
    radio.addEventListener("change", () => {
      if (radio.checked) {
        state.type = radio.value;
        rebuildSensor(true);
      }
    });
  });

  bindRange(
    "azimuth",
    "azimuth-value",
    (v) => `${v.toFixed(0)}°`,
    (v) => {
      state.azimuthDeg = v;
      rebuildSensor(false);
    },
  );
  bindRange(
    "tilt",
    "tilt-value",
    (v) => `${v.toFixed(1).replace(".", ",")}°`,
    (v) => {
      state.tiltDeg = v;
      rebuildSensor(false);
    },
  );
  bindRange(
    "horizontal",
    "horizontal-value",
    (v) => `${v.toFixed(0)}°`,
    (v) => {
      state.horizontalHalfAngleDeg = v;
      rebuildSensor(true);
    },
  );
  bindRange(
    "vertical",
    "vertical-value",
    (v) => `${v.toFixed(1).replace(".", ",")}°`,
    (v) => {
      state.verticalHalfAngleDeg = v;
      rebuildSensor(true);
    },
  );
  bindRange(
    "side-lobes",
    "side-lobes-value",
    (v) => String(Math.round(v)),
    (v) => {
      state.sideLobeCount = Math.round(v);
      rebuildSensor(true);
    },
  );
  bindRange(
    "r0",
    "r0-value",
    (v) => `${v.toFixed(1).replace(".0", "")} km`,
    (v) => {
      state.r0 = v * 1000.0;
      rebuildSensor(false);
    },
  );

  const attenBtn = document.getElementById("btn-attenuation");
  attenBtn.addEventListener("click", () => {
    state.attenuation = !state.attenuation;
    attenBtn.textContent = `Atténuation native r² : ${state.attenuation ? "ON" : "OFF"}`;
    rebuildSensor(false);
  });

  const occBtn = document.getElementById("btn-occluder");
  occBtn.addEventListener("click", () => {
    state.occluderEnabled = !state.occluderEnabled;
    if (state.occluderEnabled) {
      manager.addOccluder(wallEntity);
    } else {
      manager.removeOccluder(wallEntity);
    }
    wallEntity.show = state.occluderEnabled;
    occBtn.textContent = `Mur occulteur : ${state.occluderEnabled ? "ON" : "OFF"}`;
    manager.updateDirtyPages({ budget: 1 }).then(() => {
      viewer.scene.requestRender();
    });
  });

  document.getElementById("btn-query").addEventListener("click", () => {
    runViewOfChecks();
  });

  function flyOverview() {
    viewer.camera.lookAt(
      origin,
      new HeadingPitchRange(
        CesiumMath.toRadians(20),
        CesiumMath.toRadians(-35),
        90000,
      ),
    );
    viewer.camera.lookAtTransform(Matrix4.IDENTITY);
    viewer.scene.requestRender();
  }

  function flyTarget() {
    const pos = targetEntities[0].position.getValue();
    viewer.camera.lookAt(
      pos,
      new HeadingPitchRange(0, CesiumMath.toRadians(-30), 20000),
    );
    viewer.camera.lookAtTransform(Matrix4.IDENTITY);
    viewer.scene.requestRender();
  }

  document
    .getElementById("btn-view-sensor")
    .addEventListener("click", flyOverview);
  document
    .getElementById("btn-view-target")
    .addEventListener("click", flyTarget);
  document
    .getElementById("btn-view-reset")
    .addEventListener("click", flyOverview);

  void Matrix3;
  await rebuildSensor(true);
  flyOverview();

  window.__openSensorPrototype = {
    viewer,
    manager,
    state,
    errors,
    runViewOfChecks,
  };
}
