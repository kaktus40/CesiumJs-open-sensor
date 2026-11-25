import { DetailedSensor } from "../src/core/DetailedSensor.js";
import { SensorManager } from "../src/core/SensorManager.js";

const Cesium = window.Cesium;
const statusEl = document.getElementById("status");
const queryResultsEl = document.getElementById("query-results");

if (!Cesium) {
  statusEl.textContent = "Erreur : Cesium non chargé";
  console.error("window.Cesium is undefined!");
} else {
  window.CESIUM_BASE_URL = "/node_modules/cesium/Build/Cesium/";

  const {
    Appearance,
    BoundingSphere,
    Cartesian2,
    Cartesian3,
    Color,
    ColorGeometryInstanceAttribute,
    ConstantPositionProperty,
    ComponentDatatype,
    Geometry,
    GeometryAttribute,
    GeometryInstance,
    HeadingPitchRange,
    LabelStyle,
    Math: CesiumMath,
    Matrix3,
    Matrix4,
    Primitive,
    PrimitiveType,
    RenderState,
    Transforms,
    VerticalOrigin,
    Viewer,
  } = Cesium;

  const ORIGIN_LONGITUDE = 5.72;
  const ORIGIN_LATITUDE = 45.19;
  const ORIGIN_HEIGHT = 80.0;
  const MAXIMUM_RADIUS = 60000.0;
  const SIDE_LOBE_RATIO = 0.35;
  const FRONT_TO_BACK_RATIO = 0.25;
  const VOLUME_COLOR = "#59c2ff";

  // Matériau du prototype uniquement : la distance r est reconstruite en
  // espace-oeil, puis l'alpha du volume suit 1 / (1 + (r / r0)²). Aucun gain,
  // aucune requête viewOf() et aucun shader de src/ ne sont touchés.
  const MATERIAL_VERTEX_SHADER = `
    in vec3 position3DHigh;
    in vec3 position3DLow;
    in vec4 color;
    in float batchId;
    uniform vec3 u_sensorOriginWC;
    out vec4 v_color;
    out float v_radius;
    void main() {
      vec4 position = czm_computePosition();
      vec4 positionEC = czm_modelViewRelativeToEye * position;
      vec4 originEC = czm_view * vec4(u_sensorOriginWC, 1.0);
      v_radius = length(positionEC.xyz - originEC.xyz);
      v_color = color;
      // czm_computePosition() est déjà relatif à l'oeil : ne pas réappliquer
      // la translation de vue ici.
      gl_Position = czm_modelViewProjectionRelativeToEye * position;
    }
  `;

  const MATERIAL_FRAGMENT_SHADER = `
    in vec4 v_color;
    in float v_radius;
    uniform float u_r0;
    uniform float u_attenuationEnabled;
    void main() {
      float ratio = v_radius / max(u_r0, 0.001);
      float attenuation = 1.0 / (1.0 + ratio * ratio);
      float alpha = v_color.a * mix(1.0, attenuation, u_attenuationEnabled);
      out_FragColor = vec4(v_color.rgb, alpha);
    }
  `;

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
    primitive: null,
    manager: null,
    occluder: null,
    targetEntities: [],
    markerEntities: [],
    queryResult: null,
  };
  // Snapshot de la vue de départ, pris après le premier cadrage. Le bouton de
  // retour restaure la position et l'orientation sans dépendre de la caméra
  // verrouillée par `lookAt`.
  let initialView = null;

  // Le manager possède le registre d'occulteurs et fournit les descripteurs
  // au senseur. Le même chemin alimente le maillage CPU et viewOf().
  const manager = new SensorManager({ ellipsoid: false });
  state.manager = manager;
  const occluderPosition = new ConstantPositionProperty(Cartesian3.ZERO);
  state.occluder = viewer.entities.add({
    id: "antennes-wall",
    position: occluderPosition,
    ellipsoid: {
      radii: new Cartesian3(1500.0, 1500.0, 1500.0),
      material: Color.fromCssColorString("#ff9f1c").withAlpha(0.35),
    },
  });

  const errors = [];
  window.addEventListener("error", (event) => {
    errors.push(String(event.message));
    statusEl.textContent = `Erreur JS : ${String(event.message)}`;
  });
  window.addEventListener("unhandledrejection", (event) => {
    errors.push(String(event.reason));
    statusEl.textContent = `Erreur : ${String(event.reason)}`;
  });

  function formatDegrees(value, digits = 0) {
    return `${value.toFixed(digits).replace(".", ",")}°`;
  }

  function attenuationAt(radius) {
    if (!(radius > 0.0)) {
      return 1.0;
    }
    const ratio = radius / state.r0;
    return 1.0 / (1.0 + ratio * ratio);
  }

  /** Matrice locale → monde : +Z pointe vers l'azimut et l'inclinaison. */
  function buildModelMatrix() {
    const origin = Cartesian3.fromDegrees(
      ORIGIN_LONGITUDE,
      ORIGIN_LATITUDE,
      ORIGIN_HEIGHT,
    );
    const enuToFixed = Transforms.eastNorthUpToFixedFrame(origin);
    const azimuth = CesiumMath.toRadians(state.azimuthDeg);
    const tilt = CesiumMath.toRadians(state.tiltDeg);
    const cosA = Math.cos(azimuth);
    const sinA = Math.sin(azimuth);
    const cosT = Math.cos(tilt);
    const sinT = Math.sin(tilt);
    const rotation = new Matrix3(
      -sinA,
      -sinT * cosA,
      cosT * cosA,
      cosA,
      -sinT * sinA,
      cosT * sinA,
      0.0,
      cosT,
      sinT,
    );
    const localToFixed = Matrix4.fromRotationTranslation(
      rotation,
      Cartesian3.ZERO,
      new Matrix4(),
    );
    return Matrix4.multiply(enuToFixed, localToFixed, new Matrix4());
  }

  function createSensor() {
    const common = {
      id: `prototype-antennes-${state.type}`,
      modelMatrix: buildModelMatrix(),
      maximumRadius: MAXIMUM_RADIUS,
      zMin: 0.0,
      lod: 2,
      color: Color.fromCssColorString(VOLUME_COLOR).withAlpha(0.32),
      showVolume: true,
      showIntersection: false,
      azimuth: CesiumMath.toRadians(state.azimuthDeg),
      tilt: CesiumMath.toRadians(state.tiltDeg),
    };
    if (state.type === "omni") {
      return DetailedSensor.omni(
        Object.assign(common, {
          verticalHalfAngle: CesiumMath.toRadians(state.verticalHalfAngleDeg),
        }),
      );
    }
    return DetailedSensor.antenna(
      Object.assign(common, {
        horizontalHalfAngle: CesiumMath.toRadians(state.horizontalHalfAngleDeg),
        verticalHalfAngle: CesiumMath.toRadians(state.verticalHalfAngleDeg),
        sideLobeCount: state.sideLobeCount,
        sideLobeRatio: SIDE_LOBE_RATIO,
        frontToBackRatio: FRONT_TO_BACK_RATIO,
      }),
    );
  }

  function createAttenuationPrimitive(sensor) {
    const mesh = sensor.getMesh();
    if (!(mesh.positions.length > 0) || !(mesh.indices.length > 0)) {
      throw new Error("Maillage du senseur vide.");
    }
    const positions = new Float64Array(mesh.positions.length);
    positions.set(mesh.positions);
    const geometry = new Geometry({
      attributes: {
        position: new GeometryAttribute({
          componentDatatype: ComponentDatatype.DOUBLE,
          componentsPerAttribute: 3,
          values: positions,
        }),
      },
      indices: mesh.indices,
      primitiveType: PrimitiveType.TRIANGLES,
      boundingSphere: BoundingSphere.fromVertices(positions, undefined, 3),
    });
    const instance = new GeometryInstance({
      geometry: geometry,
      // Le maillage publié est déjà en coordonnées monde.
      modelMatrix: Matrix4.clone(Matrix4.IDENTITY),
      attributes: {
        color: ColorGeometryInstanceAttribute.fromColor(sensor.color),
      },
    });
    const appearance = new Appearance({
      vertexShaderSource: MATERIAL_VERTEX_SHADER,
      fragmentShaderSource: MATERIAL_FRAGMENT_SHADER,
      renderState: RenderState.fromCache({
        depthTest: { enabled: true },
        depthMask: false,
        blending: {
          enabled: true,
          color: [0.0, 0.0, 0.0, 0.0],
          equationRgb: 32774,
          equationAlpha: 32774,
          functionSourceRgb: 770,
          functionSourceAlpha: 770,
          functionDestinationRgb: 771,
          functionDestinationAlpha: 771,
        },
      }),
      translucent: true,
      closed: false,
    });
    appearance.uniforms = {
      u_sensorOriginWC: Cartesian3.clone(sensor.origin),
      u_r0: state.r0,
      u_attenuationEnabled: state.attenuation ? 1.0 : 0.0,
    };
    return new Primitive({
      geometryInstances: instance,
      appearance: appearance,
      asynchronous: false,
    });
  }

  function removePrimitive() {
    const primitive = state.primitive;
    if (!primitive) {
      return;
    }
    state.primitive = null;
    viewer.scene.primitives.remove(primitive);
    if (
      typeof primitive.isDestroyed === "function" &&
      primitive.isDestroyed()
    ) {
      return;
    }
    if (typeof primitive.destroy === "function") {
      primitive.destroy();
    }
  }

  function targetDirectionLocal() {
    if (state.type === "omni") {
      const elevation = Math.min(
        CesiumMath.toRadians(5.0),
        CesiumMath.toRadians(state.verticalHalfAngleDeg * 0.5),
      );
      return new Cartesian3(Math.cos(elevation), 0.0, Math.sin(elevation));
    }
    return Cartesian3.clone(Cartesian3.UNIT_Z);
  }

  function targetPosition(distance) {
    const local = Cartesian3.multiplyByScalar(
      targetDirectionLocal(),
      distance,
      new Cartesian3(),
    );
    return Matrix4.multiplyByPoint(
      state.sensor.modelMatrix,
      local,
      new Cartesian3(),
    );
  }

  function removeTargets() {
    state.targetEntities.forEach((entity) => viewer.entities.remove(entity));
    state.targetEntities = [];
  }

  function updateTargets() {
    removeTargets();
    if (!state.sensor) {
      return;
    }
    [1, 2, 3].forEach((factor) => {
      const distance = state.r0 * factor;
      if (distance > MAXIMUM_RADIUS) {
        return;
      }
      const alpha = attenuationAt(distance);
      const entity = viewer.entities.add({
        id: `antennes-cible-${factor}`,
        position: targetPosition(distance),
        point: {
          pixelSize: 6.0 + (3 - factor) * 2.0,
          color: Color.fromCssColorString("#ffd166").withAlpha(
            Math.max(0.3, alpha),
          ),
          outlineColor: Color.WHITE.withAlpha(0.85),
          outlineWidth: 1.0,
        },
        label: {
          text: `r = ${factor}·r0 · α = ${alpha.toFixed(2)}`,
          font: "12px sans-serif",
          fillColor: Color.WHITE,
          outlineColor: Color.BLACK,
          outlineWidth: 2,
          style: LabelStyle.FILL_AND_OUTLINE,
          pixelOffset: new Cartesian2(0.0, -18.0),
          verticalOrigin: VerticalOrigin.BOTTOM,
          showBackground: true,
          backgroundColor: Color.BLACK.withAlpha(0.65),
        },
      });
      state.targetEntities.push(entity);
    });
  }

  function removeMarkers() {
    state.markerEntities.forEach((entity) => viewer.entities.remove(entity));
    state.markerEntities = [];
  }

  /** Point du repère dans le repère local du senseur, ramené en monde. */
  function localPointAt(clock, elevation, distance) {
    const cosElevation = Math.cos(elevation);
    const local = new Cartesian3(
      cosElevation * Math.cos(clock) * distance,
      cosElevation * Math.sin(clock) * distance,
      Math.sin(elevation) * distance,
    );
    return Matrix4.multiplyByPoint(
      state.sensor.modelMatrix,
      local,
      new Cartesian3(),
    );
  }

  function addMarker(id, text, clock, elevation, colorCss) {
    const color = Color.fromCssColorString(colorCss);
    const entity = viewer.entities.add({
      id: id,
      position: localPointAt(
        clock,
        elevation,
        Math.min(state.r0 * 0.8, MAXIMUM_RADIUS),
      ),
      point: {
        pixelSize: 4.0,
        color: color,
      },
      label: {
        text: text,
        font: "11px sans-serif",
        fillColor: color,
        outlineColor: Color.BLACK,
        outlineWidth: 2,
        style: LabelStyle.FILL_AND_OUTLINE,
        pixelOffset: new Cartesian2(0.0, -12.0),
        verticalOrigin: VerticalOrigin.BOTTOM,
        showBackground: true,
        backgroundColor: Color.BLACK.withAlpha(0.7),
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
    });
    state.markerEntities.push(entity);
  }

  /**
   * Repères des centres de lobes, calculés avec les mêmes rapports que
   * `antennaContours()` : les étiquettes désignent la géométrie réelle.
   */
  function updateMarkers() {
    removeMarkers();
    if (!state.sensor) {
      return;
    }
    const vertical = CesiumMath.toRadians(state.verticalHalfAngleDeg);
    const centrePrincipal = Math.PI * 0.5 - vertical * 0.5;
    if (state.type === "omni") {
      [0.0, 0.5, 1.0, 1.5].forEach((fraction, index) => {
        addMarker(
          `antennes-omni-${index}`,
          "Bande horizon 360°",
          fraction * Math.PI,
          centrePrincipal,
          "#7ae7c7",
        );
      });
    } else {
      const horizontal = CesiumMath.toRadians(state.horizontalHalfAngleDeg);
      const largeurSecondaire = horizontal * SIDE_LOBE_RATIO;
      const centreSecondaire = Math.PI * 0.5 - vertical * SIDE_LOBE_RATIO * 0.5;
      addMarker(
        "antennes-lobe-main",
        "Lobe principal",
        0.0,
        centrePrincipal,
        VOLUME_COLOR,
      );
      for (let i = 1; i <= state.sideLobeCount; i++) {
        const centre = horizontal + i * 1e-3 + (2 * i - 1) * largeurSecondaire;
        addMarker(
          `antennes-lobe-side-pos-${i}`,
          `Lobe secondaire +${i}`,
          centre,
          centreSecondaire,
          "#7ae7c7",
        );
        addMarker(
          `antennes-lobe-side-neg-${i}`,
          `Lobe secondaire −${i}`,
          -centre,
          centreSecondaire,
          "#7ae7c7",
        );
      }
      addMarker(
        "antennes-lobe-back",
        "Lobe arrière",
        Math.PI,
        Math.PI * 0.5 - vertical * FRONT_TO_BACK_RATIO * 0.5,
        "#ff7b9c",
      );
    }
    const mur = viewer.entities.add({
      id: "antennes-wall-label",
      position: occluderPosition,
      label: {
        text: "Mur occulteur",
        font: "11px sans-serif",
        fillColor: Color.fromCssColorString("#ff9f1c"),
        outlineColor: Color.BLACK,
        outlineWidth: 2,
        style: LabelStyle.FILL_AND_OUTLINE,
        pixelOffset: new Cartesian2(0.0, -12.0),
        verticalOrigin: VerticalOrigin.BOTTOM,
        showBackground: true,
        backgroundColor: Color.BLACK.withAlpha(0.7),
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
        show: state.occluderEnabled,
      },
    });
    state.markerEntities.push(mur);
    viewer.scene.requestRender();
  }

  /** Guide et légende adaptés au type et au nombre de cibles affichables. */
  function updateGuide() {
    const omni = state.type === "omni";
    document.getElementById("guide-antenna").hidden = omni;
    document.getElementById("guide-omni").hidden = !omni;
    document.getElementById("legend-main").hidden = omni;
    document.getElementById("legend-side").hidden = omni;
    document.getElementById("legend-back").hidden = omni;
    document.getElementById("legend-omni").hidden = !omni;
    const cibles = [1, 2, 3].filter(
      (factor) => state.r0 * factor <= MAXIMUM_RADIUS,
    ).length;
    document.getElementById("guide-count").textContent =
      `${cibles} repère${cibles > 1 ? "s" : ""} de cible affiché${cibles > 1 ? "s" : ""} à ce r0.`;
  }

  /** État courant, avec le résultat viewOf() visible sans clic supplémentaire. */
  function updateStatus() {
    if (!state.sensor) {
      return;
    }
    const triangles = state.sensor.getMesh().indices.length / 3;
    const result = state.queryResult;
    const viewOf = result
      ? `viewOf(cible r0) : dans V ${result.inVolume ? "oui" : "non"}, ` +
        `occluse ${result.occluded ? "oui" : "non"}, ` +
        `occludedBy ${result.occludedBy ? `${result.occludedBy.kind}/${result.occludedBy.id}` : "aucun"}`
      : "viewOf(cible r0) : en attente";
    statusEl.textContent =
      `Prêt — ${state.type}, ${triangles} triangles, ` +
      `r0 = ${(state.r0 / 1000).toFixed(1).replace(".", ",")} km, ` +
      `atténuation ${state.attenuation ? "ON" : "OFF"}, ` +
      `occulteur ${state.occluderEnabled ? "ON" : "OFF"} — ${viewOf}`;
  }

  function updateUniforms() {
    if (!state.primitive) {
      return;
    }
    state.primitive.appearance.uniforms.u_r0 = state.r0;
    state.primitive.appearance.uniforms.u_attenuationEnabled = state.attenuation
      ? 1.0
      : 0.0;
  }

  function updateControls() {
    document.getElementById("azimuth-value").textContent = formatDegrees(
      state.azimuthDeg,
    );
    document.getElementById("tilt-value").textContent = formatDegrees(
      state.tiltDeg,
      1,
    );
    document.getElementById("horizontal-value").textContent = formatDegrees(
      state.horizontalHalfAngleDeg,
    );
    document.getElementById("vertical-value").textContent = formatDegrees(
      state.verticalHalfAngleDeg,
      1,
    );
    document.getElementById("side-lobes-value").textContent = String(
      state.sideLobeCount,
    );
    document.getElementById("r0-value").textContent =
      `${(state.r0 / 1000).toFixed(1).replace(".", ",")} km`;
    const attenuationBtn = document.getElementById("btn-attenuation");
    attenuationBtn.textContent = `Fondu r² (alpha diminue avec r) : ${state.attenuation ? "ON" : "OFF"}`;
    attenuationBtn.classList.toggle("active", !state.attenuation);
    const occluderBtn = document.getElementById("btn-occluder");
    occluderBtn.textContent = `Mur occulteur du manager : ${state.occluderEnabled ? "ON" : "OFF"}`;
    occluderBtn.classList.toggle("active", state.occluderEnabled);
  }

  /** Place l'occulteur entre le senseur et la cible, sur le même axe. */
  function syncOccluder() {
    if (!state.sensor) {
      return;
    }
    occluderPosition.setValue(targetPosition(state.r0 * 0.45));
  }

  function setOccluder(enabled) {
    state.occluderEnabled = Boolean(enabled);
    rebuild();
  }

  function setCameraView(distance) {
    if (!state.sensor) {
      return;
    }
    viewer.camera.lookAt(
      state.sensor.origin,
      new HeadingPitchRange(
        CesiumMath.toRadians(state.azimuthDeg + 180.0),
        CesiumMath.toRadians(-28.0),
        distance,
      ),
    );
    viewer.scene.requestRender();
  }

  function captureInitialView() {
    initialView = {
      position: Cartesian3.clone(viewer.camera.positionWC),
      direction: Cartesian3.clone(viewer.camera.directionWC),
      up: Cartesian3.clone(viewer.camera.upWC),
    };
  }

  function resetView() {
    if (!initialView) {
      return;
    }
    // `lookAt` verrouille la caméra sur un repère local : `endTransform`
    // restaure le repère monde avant d'appliquer la vue enregistrée.
    viewer.camera.setView({
      destination: initialView.position,
      orientation: {
        direction: initialView.direction,
        up: initialView.up,
      },
      endTransform: Matrix4.IDENTITY,
    });
    viewer.scene.requestRender();
  }

  function rebuild() {
    try {
      removePrimitive();
      removeTargets();
      removeMarkers();
      if (state.sensor) {
        state.manager.removeSensor(state.sensor);
        if (typeof state.sensor.destroy === "function") {
          state.sensor.destroy();
        }
      }
      state.sensor = createSensor();
      state.manager.addSensor(state.sensor);
      syncOccluder();
      if (state.occluderEnabled) {
        state.manager.addOccluder(state.occluder);
      } else {
        state.manager.removeOccluder(state.occluder);
      }
      state.manager.update(Number.POSITIVE_INFINITY, viewer.clock.currentTime);
      state.primitive = createAttenuationPrimitive(state.sensor);
      viewer.scene.primitives.add(state.primitive);
      updateTargets();
      updateMarkers();
      updateControls();
      updateGuide();
      query();
      updateStatus();
      viewer.scene.requestRender();
      return state.sensor;
    } catch (error) {
      statusEl.textContent = `Erreur : ${String(error.message || error)}`;
      console.error("Prototype antenne :", error);
      return null;
    }
  }

  function query() {
    if (!state.sensor) {
      return null;
    }
    const position = targetPosition(state.r0);
    const view = state.sensor.viewOf(position, {
      targetId: "antennes-cible-1",
      includeOccludedVolume: true,
    });
    const attenuation = attenuationAt(state.r0);
    const result = {
      type: state.type,
      inVolume: Boolean(view && view.inVolume),
      occluded: Boolean(view && view.occluded),
      occludedBy:
        view && view.occludedBy ? Object.assign({}, view.occludedBy) : null,
      distanceM: view ? view.distance : null,
      r0: state.r0,
      attenuation: attenuation,
    };
    state.queryResult = result;
    queryResultsEl.innerHTML =
      `<div class="result-title">viewOf() — cible à r = r0</div>` +
      `<div>Dans V : <strong>${result.inVolume ? "oui" : "non"}</strong>` +
      ` · occulte : ${result.occluded ? "oui" : "non"}</div>` +
      `<div>Distance : ${result.distanceM === null ? "—" : `${(result.distanceM / 1000).toFixed(2)} km`}</div>` +
      `<div>Occulteur : ${result.occludedBy ? `${result.occludedBy.kind} / ${result.occludedBy.id}` : "aucun"}</div>` +
      `<div>Atténuation visuelle : ${attenuation.toFixed(3)}</div>`;
    updateStatus();
    viewer.scene.requestRender();
    return result;
  }

  document.querySelectorAll('input[name="antenna-type"]').forEach((input) => {
    input.addEventListener("change", () => {
      if (!input.checked) {
        return;
      }
      state.type = input.value;
      if (state.type === "omni" && state.tiltDeg < 60.0) {
        state.tiltDeg = 89.0;
        document.getElementById("tilt").value = String(state.tiltDeg);
      } else if (state.type === "antenna" && state.tiltDeg > 89.0) {
        state.tiltDeg = 85.0;
        document.getElementById("tilt").value = String(state.tiltDeg);
      }
      rebuild();
      setCameraView(90000.0);
    });
  });

  function bindGeometrySlider(id, key, formatter) {
    const input = document.getElementById(id);
    const output = document.getElementById(`${id}-value`);
    input.addEventListener("input", () => {
      output.textContent = formatter(Number(input.value));
    });
    input.addEventListener("change", () => {
      state[key] = Number(input.value);
      rebuild();
    });
  }

  bindGeometrySlider("azimuth", "azimuthDeg", (value) => formatDegrees(value));
  bindGeometrySlider("tilt", "tiltDeg", (value) => formatDegrees(value, 1));
  bindGeometrySlider("horizontal", "horizontalHalfAngleDeg", (value) =>
    formatDegrees(value),
  );
  bindGeometrySlider("vertical", "verticalHalfAngleDeg", (value) =>
    formatDegrees(value, 1),
  );
  bindGeometrySlider("side-lobes", "sideLobeCount", (value) => String(value));

  const r0Input = document.getElementById("r0");
  r0Input.addEventListener("input", () => {
    state.r0 = Number(r0Input.value) * 1000.0;
    document.getElementById("r0-value").textContent =
      `${(state.r0 / 1000).toFixed(1).replace(".", ",")} km`;
    if (state.occluderEnabled) {
      // Le maillage dépend de la position du mur : reconstruire dans ce cas.
      rebuild();
      return;
    }
    // Occulteur OFF : aucun rebuild, la version du maillage reste inchangée.
    updateUniforms();
    updateTargets();
    updateMarkers();
    updateGuide();
    query();
    updateStatus();
    viewer.scene.requestRender();
  });

  document.getElementById("btn-attenuation").addEventListener("click", () => {
    state.attenuation = !state.attenuation;
    updateUniforms();
    updateControls();
    updateStatus();
    viewer.scene.requestRender();
  });
  document.getElementById("btn-occluder").addEventListener("click", () => {
    setOccluder(!state.occluderEnabled);
  });
  document.getElementById("btn-query").addEventListener("click", query);
  document
    .getElementById("btn-view-sensor")
    .addEventListener("click", () => setCameraView(90000.0));
  document
    .getElementById("btn-view-target")
    .addEventListener("click", () => setCameraView(20000.0));
  document
    .getElementById("btn-view-reset")
    .addEventListener("click", resetView);

  window.openSensorAntennas = {
    viewer: viewer,
    errors: errors,
    get sensor() {
      return state.sensor;
    },
    get primitive() {
      return state.primitive;
    },
    get manager() {
      return state.manager;
    },
    get occluder() {
      return state.occluder;
    },
    get markerEntities() {
      return state.markerEntities;
    },
    get state() {
      return {
        type: state.type,
        azimuthDeg: state.azimuthDeg,
        tiltDeg: state.tiltDeg,
        horizontalHalfAngleDeg: state.horizontalHalfAngleDeg,
        verticalHalfAngleDeg: state.verticalHalfAngleDeg,
        sideLobeCount: state.sideLobeCount,
        r0: state.r0,
        attenuation: state.attenuation,
        occluderEnabled: state.occluderEnabled,
        queryResult: state.queryResult,
      };
    },
    attenuationAt: attenuationAt,
    rebuild: rebuild,
    query: query,
    setOccluder: setOccluder,
    resetView: resetView,
    shaderSources: {
      vertex: MATERIAL_VERTEX_SHADER,
      fragment: MATERIAL_FRAGMENT_SHADER,
    },
  };

  rebuild();
  setCameraView(90000.0);
  captureInitialView();
}
