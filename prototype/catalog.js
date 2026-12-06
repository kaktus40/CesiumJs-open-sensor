import {
  DetailedSensor,
  RENDER_MODE,
  SensorManager,
  configureCesium,
} from "../src/index.js";

const Cesium = window.Cesium;
const statusEl = document.getElementById("status");
const volumeEl = document.getElementById("volume-readout");
const listEl = document.getElementById("sensor-list");
const modeBtn = document.getElementById("btn-toggle-footprint");

window.CESIUM_BASE_URL = "/node_modules/cesium/Build/Cesium/";
configureCesium(Cesium);

const {
  Cartesian2,
  Cartesian3,
  Color,
  GridImageryProvider,
  HeadingPitchRange,
  LabelStyle,
  Math: CesiumMath,
  Matrix3,
  Matrix4,
  ScreenSpaceEventHandler,
  ScreenSpaceEventType,
  Transforms,
  VerticalOrigin,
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

viewer.scene.backgroundColor = Color.fromCssColorString("#0b1118");
viewer.scene.globe.baseColor = Color.fromCssColorString("#142230");
viewer.scene.globe.showGroundAtmosphere = false;
viewer.imageryLayers.addImageryProvider(
  new GridImageryProvider({
    cells: 8,
    color: Color.fromCssColorString("#2d4a66").withAlpha(0.55),
    glowColor: Color.fromCssColorString("#1e3448").withAlpha(0.25),
    backgroundColor: Color.fromCssColorString("#111d29"),
  }),
);

const manager = new SensorManager(viewer.scene, {
  backend: "webgl2",
  renderMode: RENDER_MODE.FOOTPRINT,
  ellipsoid: true,
});
await manager.initializeGpu();

const BASE_LON = 5.72;
const BASE_LAT = 45.19;
const GRID_STEP_DEG = 0.045;
const HIGH_ALTITUDE = 850.0;
const LOW_ALTITUDE = 850.0;
const RANGE = 2400.0;

function cellFrame(col, row, altitude = HIGH_ALTITUDE, tiltDownDeg = 130) {
  const lon = BASE_LON + (col - 1.5) * GRID_STEP_DEG;
  const lat = BASE_LAT + (1.5 - row) * GRID_STEP_DEG;
  const groundPos = Cartesian3.fromDegrees(lon, lat, 0.0);
  const pos = Cartesian3.fromDegrees(lon, lat, altitude);
  const enu = Transforms.eastNorthUpToFixedFrame(pos);
  // Rotate +Z downward toward -Y (South) so every beam projects onto the ground
  const rotX = Matrix3.fromRotationX(CesiumMath.toRadians(tiltDownDeg));
  const rot4 = Matrix4.fromRotationTranslation(rotX, Cartesian3.ZERO);
  return {
    lon,
    lat,
    groundPos,
    pos,
    modelMatrix: Matrix4.multiply(enu, rot4, new Matrix4()),
    enu,
  };
}

const specs = [
  {
    name: "conic (full)",
    color: Color.CYAN,
    alt: HIGH_ALTITUDE,
    build: (m) =>
      DetailedSensor.conic({
        id: "cat-conic",
        modelMatrix: m.modelMatrix,
        outerHalfAngle: CesiumMath.toRadians(28),
        zMax: RANGE,
        color: Color.CYAN.withAlpha(0.32),
      }),
  },
  {
    name: "conic (wedge)",
    color: Color.AQUA,
    alt: HIGH_ALTITUDE,
    build: (m) =>
      DetailedSensor.conic({
        id: "cat-conic-wedge",
        modelMatrix: m.modelMatrix,
        outerHalfAngle: CesiumMath.toRadians(35),
        minimumClockAngle: 0.3,
        maximumClockAngle: 2.1,
        zMax: RANGE,
        color: Color.AQUA.withAlpha(0.36),
      }),
  },
  {
    name: "rectangular",
    color: Color.LIME,
    alt: HIGH_ALTITUDE,
    build: (m) =>
      DetailedSensor.rectangular({
        id: "cat-rectangular",
        modelMatrix: m.modelMatrix,
        xHalfAngle: CesiumMath.toRadians(34),
        yHalfAngle: CesiumMath.toRadians(16),
        zMax: RANGE,
        color: Color.LIME.withAlpha(0.32),
      }),
  },
  {
    name: "elliptical",
    color: Color.YELLOW,
    alt: HIGH_ALTITUDE,
    build: (m) =>
      DetailedSensor.elliptical({
        id: "cat-elliptical",
        modelMatrix: m.modelMatrix,
        xHalfAngle: CesiumMath.toRadians(36),
        yHalfAngle: CesiumMath.toRadians(15),
        zMax: RANGE,
        color: Color.YELLOW.withAlpha(0.32),
      }),
  },
  {
    name: "fanBeam / sar",
    color: Color.ORANGE,
    alt: HIGH_ALTITUDE,
    build: (m) =>
      DetailedSensor.sar({
        id: "cat-sar",
        modelMatrix: m.modelMatrix,
        horizontalHalfAngle: CesiumMath.toRadians(5),
        verticalHalfAngle: CesiumMath.toRadians(38),
        innerVerticalHalfAngle: CesiumMath.toRadians(10),
        zMax: RANGE,
        color: Color.ORANGE.withAlpha(0.45),
      }),
  },
  {
    name: "torus",
    color: Color.RED,
    alt: LOW_ALTITUDE,
    build: (m) =>
      DetailedSensor.torus({
        id: "cat-torus",
        modelMatrix: m.enu,
        elevationMin: CesiumMath.toRadians(-25),
        elevationMax: CesiumMath.toRadians(12),
        zMax: RANGE * 0.75,
        color: Color.RED.withAlpha(0.32),
      }),
  },
  {
    name: "lidar",
    color: Color.MAGENTA,
    alt: LOW_ALTITUDE,
    build: (m) =>
      DetailedSensor.lidar({
        id: "cat-lidar",
        modelMatrix: m.enu,
        lowerHalfAngle: CesiumMath.toRadians(28),
        upperHalfAngle: CesiumMath.toRadians(10),
        zMax: RANGE * 0.75,
        color: Color.MAGENTA.withAlpha(0.32),
      }),
  },
  {
    name: "dome",
    color: Color.DEEPSKYBLUE,
    alt: LOW_ALTITUDE,
    build: (m) =>
      DetailedSensor.dome({
        id: "cat-dome",
        modelMatrix: m.enu,
        outerHalfAngle: CesiumMath.toRadians(120),
        zMax: RANGE * 0.65,
        color: Color.DEEPSKYBLUE.withAlpha(0.25),
      }),
  },
  {
    name: "scanningPair",
    color: Color.GOLD,
    alt: LOW_ALTITUDE,
    build: (m) => {
      const pair = DetailedSensor.scanningPair({
        id: "cat-scan",
        modelMatrix: m.enu,
        azimuth: -Math.PI / 2,
        tilt: -0.35,
        zMax: RANGE * 0.75,
      });
      pair.fieldOfRegard.lod = 0;
      manager.add(pair.fieldOfRegard);
      return pair.fieldOfView;
    },
  },
  {
    name: "antenna",
    color: Color.SPRINGGREEN,
    alt: HIGH_ALTITUDE,
    build: (m) =>
      DetailedSensor.antenna({
        id: "cat-antenna",
        modelMatrix: m.modelMatrix,
        zMax: RANGE,
        attenuationRadius: 1100,
        color: Color.SPRINGGREEN.withAlpha(0.35),
      }),
  },
  {
    name: "omni",
    color: Color.MEDIUMPURPLE,
    alt: LOW_ALTITUDE,
    build: (m) =>
      DetailedSensor.omni({
        id: "cat-omni",
        modelMatrix: m.enu,
        verticalHalfAngle: CesiumMath.toRadians(35),
        zMax: RANGE * 0.75,
        color: Color.MEDIUMPURPLE.withAlpha(0.3),
      }),
  },
  {
    name: "beamforming (5G)",
    color: Color.DODGERBLUE,
    alt: HIGH_ALTITUDE,
    build: (m) =>
      DetailedSensor.beamforming({
        id: "cat-5g",
        modelMatrix: m.modelMatrix,
        zMax: RANGE,
        color: Color.DODGERBLUE.withAlpha(0.35),
      }),
  },
  {
    name: "parabolic",
    color: Color.CHARTREUSE,
    alt: HIGH_ALTITUDE,
    build: (m) =>
      DetailedSensor.parabolic({
        id: "cat-parabolic",
        modelMatrix: m.modelMatrix,
        beamHalfAngle: CesiumMath.toRadians(8),
        sideLobeHalfAngle: CesiumMath.toRadians(18),
        zMax: RANGE,
        color: Color.CHARTREUSE.withAlpha(0.45),
      }),
  },
  {
    name: "bidirectional",
    color: Color.CORAL,
    alt: LOW_ALTITUDE,
    build: (m) =>
      DetailedSensor.bidirectional({
        id: "cat-bidirectional",
        modelMatrix: m.enu,
        zMax: RANGE * 0.75,
        color: Color.CORAL.withAlpha(0.35),
      }),
  },
  {
    name: "yagi",
    color: Color.GREENYELLOW,
    alt: HIGH_ALTITUDE,
    build: (m) =>
      DetailedSensor.yagi({
        id: "cat-yagi",
        modelMatrix: m.modelMatrix,
        zMax: RANGE,
        color: Color.GREENYELLOW.withAlpha(0.38),
      }),
  },
  {
    name: "cardioid",
    color: Color.HOTPINK,
    alt: LOW_ALTITUDE,
    build: (m) =>
      DetailedSensor.cardioid({
        id: "cat-cardioid",
        modelMatrix: m.enu,
        zMax: RANGE * 0.75,
        color: Color.HOTPINK.withAlpha(0.32),
      }),
  },
  {
    name: "fromRadiationPattern",
    color: Color.TURQUOISE,
    alt: HIGH_ALTITUDE,
    build: (m) =>
      DetailedSensor.fromRadiationPattern({
        id: "cat-msi",
        modelMatrix: m.modelMatrix,
        horizontalPattern: [
          { angle: 0, attenuationDb: 0 },
          { angle: 0.4, attenuationDb: -2.5 },
          { angle: 0.9, attenuationDb: -8 },
          { angle: 3.14, attenuationDb: -18 },
          { angle: 5.4, attenuationDb: -8 },
          { angle: 5.9, attenuationDb: -2.5 },
        ],
        verticalPattern: [
          { angle: -0.25, attenuationDb: -2.5 },
          { angle: 0, attenuationDb: 0 },
          { angle: 0.25, attenuationDb: -2.5 },
        ],
        zMax: RANGE,
        color: Color.TURQUOISE.withAlpha(0.35),
      }),
  },
];

const entries = [];
specs.forEach((spec, idx) => {
  const col = idx % 4;
  const row = Math.floor(idx / 4);
  const cell = cellFrame(col, row, spec.alt);
  const sensor = spec.build(cell);
  sensor.lod = 0;
  manager.add(sensor);

  // Visible pylon mast from ground (0 m) to sensor altitude
  viewer.entities.add({
    polyline: {
      positions: [cell.groundPos, cell.pos],
      width: 2.5,
      material: spec.color.withAlpha(0.75),
    },
  });

  // Ground occluder wall south of each pylon so Viewshed / Footprint shows real shadows
  const wallPos = Cartesian3.fromDegrees(cell.lon, cell.lat - 0.008, 120.0);
  const wallEntity = viewer.entities.add({
    id: `wall-${idx}`,
    position: wallPos,
    box: {
      dimensions: new Cartesian3(650.0, 90.0, 240.0),
      material: Color.SLATEGRAY.withAlpha(0.85),
      outline: true,
      outlineColor: Color.WHITE.withAlpha(0.4),
    },
  });
  manager.addOccluder(wallEntity);

  viewer.entities.add({
    position: cell.pos,
    label: {
      text: spec.name,
      font: "13px sans-serif",
      fillColor: spec.color,
      outlineColor: Color.BLACK,
      outlineWidth: 3,
      style: LabelStyle.FILL_AND_OUTLINE,
      verticalOrigin: VerticalOrigin.BOTTOM,
      pixelOffset: new Cartesian2(0, -10),
    },
  });

  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = spec.name;
  btn.style.fontSize = "11px";
  btn.addEventListener("click", () => focusSensor(spec.name, sensor, cell.pos));
  listEl.appendChild(btn);

  entries.push({ name: spec.name, sensor, pos: cell.pos });
});

async function inspectSensor(name, sensor) {
  const vol = await manager.computeSensorVolume(sensor);
  if (vol) {
    volumeEl.textContent =
      `${name} — Theoretical: ${(vol.theoreticalVolume / 1e6).toFixed(2)} M m³ · ` +
      `Visible: ${(vol.visibleVolume / 1e6).toFixed(2)} M m³ · ` +
      `Occluded: ${(vol.occludedRatio * 100).toFixed(1)}%`;
  }
}

async function focusSensor(name, sensor, pos) {
  viewer.camera.flyToBoundingSphere(new Cesium.BoundingSphere(pos, RANGE), {
    duration: 0.6,
    offset: new HeadingPitchRange(0.4, -0.55, RANGE * 1.25),
  });
  await inspectSensor(name, sensor);
}

function flyOverview() {
  const center = Cartesian3.fromDegrees(BASE_LON, BASE_LAT - 0.03, 200.0);
  viewer.camera.lookAt(
    center,
    new HeadingPitchRange(0.0, CesiumMath.toRadians(-42), 24000),
  );
  viewer.camera.lookAtTransform(Matrix4.IDENTITY);
}

const MODES = [
  RENDER_MODE.FOOTPRINT,
  RENDER_MODE.VIEWSHED,
  RENDER_MODE.HEATMAP,
];
let modeIndex = 0;

document.getElementById("btn-overview").addEventListener("click", flyOverview);
modeBtn.addEventListener("click", () => {
  modeIndex = (modeIndex + 1) % MODES.length;
  const next = MODES[modeIndex];
  manager.renderMode = next;
  modeBtn.textContent = `Mode: ${next.toUpperCase()}`;
});

const handler = new ScreenSpaceEventHandler(viewer.scene.canvas);
handler.setInputAction((click) => {
  const picked = viewer.scene.pick(click.position);
  const match = entries.find((e) => e.sensor === picked?.id);
  if (match) {
    inspectSensor(match.name, match.sensor);
  }
}, ScreenSpaceEventType.LEFT_CLICK);

await manager.updateDirtyPages();
flyOverview();
statusEl.textContent = `Ready — ${manager.getStats().sensorCount} sensors active (${manager.getStats().backend}).`;
