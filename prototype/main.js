import { bakeTerrainHeightField } from "../src/core/TerrainHeightField.js";
import {
  buildTerrainHorizonMap,
  createMaxPyramid,
  createTerrainFirstHitSampler,
} from "../src/core/TerrainOcclusion.js";
import { DetailedSensorGraphics } from "../src/dataSources/DetailedSensorGraphics.js";
import { DetailedSensorVisualizer } from "../src/dataSources/DetailedSensorVisualizer.js";
import {
  SIMULATION,
  generatePylons,
  normalizePylonCount,
  selectBuildingPlacement,
} from "./simulation.js";

const Cesium = window.Cesium;

if (!Cesium) {
  document.getElementById("status").textContent = "Erreur : Cesium non chargé";
  console.error("window.Cesium is undefined!");
} else {
  // Cesium resolves its worker and shader assets relative to this base URL.
  window.CESIUM_BASE_URL = "/node_modules/cesium/Build/Cesium/";

  const {
    ArcType,
    Cartesian2,
    Cartesian3,
    Cartographic,
    Cesium3DTileset,
    CesiumTerrainProvider,
    Color,
    Ellipsoid,
    HeadingPitchRoll,
    HeightReference,
    LabelStyle,
    Material,
    Math: CesiumMath,
    Matrix3,
    Matrix4,
    Quaternion,
    Rectangle,
    sampleTerrainMostDetailed,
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
    requestRenderMode: true,
    maximumRenderTimeChange: Infinity,
    skyBox: false,
    skyAtmosphere: false,
    fog: false,
    scene3DOnly: true,
  });

  const statusEl = document.getElementById("status");
  const queryResultsEl = document.getElementById("query-results");
  const coordEl = document.getElementById("coord-display");
  const drawBtn = document.getElementById("btn-draw");
  const buildingBtn = document.getElementById("btn-building");
  const beamsBtn = document.getElementById("btn-beams");
  const reliefBtn = document.getElementById("btn-relief");
  const tiles3dBtn = document.getElementById("btn-tiles3d");
  const pylonInput = document.getElementById("pylon-count");
  const regenerateBtn = document.getElementById("btn-regenerate");

  window.addEventListener("error", (event) => {
    statusEl.textContent = `Erreur JS : ${String(event.message)}`;
    console.error("Prototype error:", event.message);
  });
  window.addEventListener("unhandledrejection", (event) => {
    statusEl.textContent = `Erreur : ${String(event.reason)}`;
    console.error("Prototype unhandled rejection:", event.reason);
  });

  viewer.scene.globe.show = true;
  viewer.scene.backgroundColor = Color.fromCssColorString("#0b1118");
  viewer.scene.globe.showGroundAtmosphere = false;

  // --- Pipeline de senseurs détaillés (occlusion terrain + 3D Tiles) --------
  //
  // Le prototype n'utilise que l'API actuelle : les entités portent des
  // `DetailedSensorGraphics`, le `DetailedSensorVisualizer` construit les
  // senseurs et leurs volumes V, et le `SensorManager` reçoit les invalidations
  // du globe et des tuiles pour recalculer BDV et maillage quand le LOD change.
  let detailedVisualizer = null;
  let detailedManager = null;
  let attachedTileset = null;
  let tilesVisibleLastFrame = new Set();
  let tilesVisibleThisFrame = new Set();
  let tiles3DProxyCount = 0;
  let tiles3DVisibleTileCount = 0;
  let tiles3DOcclusionActive = false;

  // --- Relief visible ------------------------------------------------------
  //
  // Le tileset quantized-mesh ne porte pas de normales de sommet
  // (`terrainProvider.hasVertexNormals === false`) : l'éclairage Cesium ne
  // peut pas creuser les pentes, et sans imagerie le globe n'est qu'un aplat.
  // On colore donc le terrain par altitude (hypsométrie) : vert dans les
  // vallées, brun sur les versants, clair sur les sommets. Le relief devient
  // lisible sans réseau ni régénération du tileset.
  function createElevationRamp() {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 1;
    const context = canvas.getContext("2d");
    const gradient = context.createLinearGradient(0, 0, canvas.width, 0);
    gradient.addColorStop(0.0, "#27402f");
    gradient.addColorStop(0.18, "#3f5b38");
    gradient.addColorStop(0.42, "#6f6a45");
    gradient.addColorStop(0.68, "#8c7d68");
    gradient.addColorStop(0.86, "#b9b2a8");
    gradient.addColorStop(1.0, "#f2f2f0");
    context.fillStyle = gradient;
    context.fillRect(0, 0, canvas.width, canvas.height);
    return canvas;
  }

  viewer.scene.globe.material = Material.fromType("ElevationRamp", {
    image: createElevationRamp(),
    minimumHeight: 0.0,
    maximumHeight: 4200.0,
  });
  viewer.scene.globe.enableLighting = false;
  viewer.scene.screenSpaceCameraController.minimumZoomDistance = 5.0;

  // --- Terrain ------------------------------------------------------------
  //
  // `terrain/` est le carré de 100 km couvert par le tileset quantized-mesh
  // produit par `scripts/build-terrain-tileset.py`. `fromUrl` est asynchrone :
  // le constructeur synchrone de Cesium lève depuis la 1.147.
  const terrainProvider = await CesiumTerrainProvider.fromUrl("/terrain");
  viewer.terrainProvider = terrainProvider;

  // --- Bâtiments en 3D Tiles -----------------------------------------------
  //
  // Le fixture fictif est produit par scripts/build-tiles3d-fictif.py dans
  // terrain/3dtiles. Il est chargé par défaut pour que les bâtiments soient
  // visibles dès l'ouverture. `?tiles3d=0` est uniquement un opt-out initial
  // du tileset et de l'occlusion 3D Tiles : il ne change jamais de pipeline de
  // rendu. Le bouton « Bâtiments 3D » charge ou masque le jeu à tout moment.
  const tiles3dEnabled = !/[?&]tiles3d=0(?:&|$)/.test(location.search);
  const tiles3dUrl = "/terrain/3dtiles/tileset.json";
  let tileset3d = null;
  let tiles3dLoading = null;
  let tiles3dVisible = tiles3dEnabled;
  tiles3DOcclusionActive = tiles3dEnabled;

  tiles3dBtn.textContent = `Bâtiments 3D : ${tiles3dVisible ? "ON" : "OFF"}`;
  tiles3dBtn.classList.toggle("active", !tiles3dVisible);

  function loadTiles3d() {
    if (tileset3d !== null) {
      return Promise.resolve(tileset3d);
    }
    if (tiles3dLoading !== null) {
      return tiles3dLoading;
    }
    tiles3dLoading = (async () => {
      const response = await window.fetch(tiles3dUrl, { method: "HEAD" });
      if (!response.ok) {
        throw new Error(`Fixture 3D Tiles absent (${response.status})`);
      }
      const tileset = await Cesium3DTileset.fromUrl(tiles3dUrl, {
        maximumScreenSpaceError: 16,
      });
      viewer.scene.primitives.add(tileset);
      tileset.show = tiles3dVisible;
      viewer.scene.requestRender();
      tileset3d = tileset;
      attachTilesetToManager(tileset);
      syncTiles3DOcclusion();
      return tileset;
    })()
      .catch((error) => {
        console.warn("Fixture 3D Tiles indisponible", error);
        return null;
      })
      .finally(() => {
        tiles3dLoading = null;
      });
    return tiles3dLoading;
  }

  // Le chargement initial est lancé en fin d'initialisation : plusieurs états
  // de la scène (`beamsVisible`, `terrainField`, …) sont déclarés plus bas, et
  // les `await` de la génération des pylônes laissent ces microtâches s'exécuter
  // avant la fin du module. Démarrer ici provoquerait une erreur de zone morte
  // temporalisée et annulerait le recadrage initial.
  let initialTiles3dReady = Promise.resolve(null);

  const discCenter = Cartesian3.fromDegrees(
    SIMULATION.discCenterLongitude,
    SIMULATION.discCenterLatitude,
    0.0,
  );
  const discEnuToFixed = Transforms.eastNorthUpToFixedFrame(discCenter);
  const discFixedToEnu = Matrix4.inverse(discEnuToFixed, new Matrix4());

  function localToCartesian(east, north, up) {
    return Matrix4.multiplyByPoint(
      discEnuToFixed,
      new Cartesian3(east, north, up),
      new Cartesian3(),
    );
  }

  function cartesianToLocal(cartesian) {
    return Matrix4.multiplyByPoint(discFixedToEnu, cartesian, new Cartesian3());
  }

  /**
   * Construit le quaternion d'orientation d'un cône dont l'axe local +Z doit
   * pointer vers l'azimut et l'élévation demandés (repère ENU).
   */
  function orientationForDirection(position, azimuthRad, elevationRad) {
    const direction = new Cartesian3(
      Math.sin(azimuthRad) * Math.cos(elevationRad),
      Math.cos(azimuthRad) * Math.cos(elevationRad),
      Math.sin(elevationRad),
    );

    let xAxis = Cartesian3.cross(
      Cartesian3.UNIT_Z,
      direction,
      new Cartesian3(),
    );
    if (Cartesian3.magnitudeSquared(xAxis) < 1e-12) {
      xAxis = Cartesian3.clone(Cartesian3.UNIT_X, new Cartesian3());
    } else {
      Cartesian3.normalize(xAxis, xAxis);
    }
    const yAxis = Cartesian3.cross(direction, xAxis, new Cartesian3());
    Cartesian3.normalize(yAxis, yAxis);

    const localToEnu = new Matrix3(
      xAxis.x,
      yAxis.x,
      direction.x,
      xAxis.y,
      yAxis.y,
      direction.y,
      xAxis.z,
      yAxis.z,
      direction.z,
    );

    const enuToFixed = Transforms.eastNorthUpToFixedFrame(position);
    const localToFixed = Matrix4.multiply(
      enuToFixed,
      Matrix4.fromRotationTranslation(localToEnu),
      new Matrix4(),
    );
    return Quaternion.fromRotationMatrix(
      Matrix4.getMatrix3(localToFixed, new Matrix3()),
    );
  }

  function labelOptions(text, fillColor) {
    return {
      text,
      font: "14px sans-serif",
      fillColor,
      outlineColor: Color.BLACK,
      outlineWidth: 2,
      style: LabelStyle.FILL_AND_OUTLINE,
      showBackground: true,
      backgroundColor: Color.BLACK.withAlpha(0.65),
      backgroundPadding: new Cartesian2(7, 5),
      verticalOrigin: VerticalOrigin.BOTTOM,
    };
  }

  function addDiscAndRings() {
    viewer.entities.add({
      id: "disc-boundary",
      ellipse: {
        semiMajorAxis: SIMULATION.discRadius,
        semiMinorAxis: SIMULATION.discRadius,
        height: 0.0,
        heightReference: HeightReference.CLAMP_TO_GROUND,
        material: Color.fromCssColorString("#7fb2d9").withAlpha(0.05),
        outline: true,
        outlineColor: Color.fromCssColorString("#7fb2d9").withAlpha(0.85),
        outlineWidth: 2.0,
      },
    });

    const segments = 128;
    for (const radius of [25000.0, 50000.0, 75000.0]) {
      const positions = [];
      for (let i = 0; i <= segments; i++) {
        const angle = (i / segments) * Math.PI * 2.0;
        positions.push(
          localToCartesian(
            radius * Math.sin(angle),
            radius * Math.cos(angle),
            0.0,
          ),
        );
      }
      viewer.entities.add({
        id: `disc-ring-${Math.round(radius)}`,
        polyline: {
          positions,
          width: 1.0,
          material: Color.WHITE.withAlpha(0.16),
          arcType: ArcType.GEODESIC,
          clampToGround: true,
        },
      });
    }
  }

  addDiscAndRings();

  // --- Pylônes et senseurs -------------------------------------------------

  // Le nombre de pylônes peut être choisi dans l'interface ou par l'URL
  // `?pylons=N`. La graine reste fixe pour que la scène soit reproductible.
  const pylonCountMatch = /[?&]pylons=(\d+)/.exec(location.search);
  const requestedPylonCount = normalizePylonCount(
    pylonCountMatch ? pylonCountMatch[1] : null,
  );
  const pylonModeMatch = /[?&]mode=behind-wall/.exec(location.search);
  const behindWallMode = pylonModeMatch !== null;
  const pylonRadioEverywhere = document.querySelector(
    'input[name="pylon-mode"][value="everywhere"]',
  );
  const pylonRadioBehind = document.querySelector(
    'input[name="pylon-mode"][value="behind-wall"]',
  );
  if (behindWallMode) {
    pylonRadioBehind.checked = true;
  }
  pylonRadioEverywhere.addEventListener("change", () => {
    if (!pylonRadioEverywhere.checked) {
      pylonRadioBehind.checked = true;
    }
    regeneratePylons();
  });
  pylonRadioBehind.addEventListener("change", () => {
    if (!pylonRadioBehind.checked) {
      pylonRadioEverywhere.checked = true;
    }
    regeneratePylons();
  });

  const pylons = generatePylons(SIMULATION.seed, requestedPylonCount, {
    behindWall: behindWallMode,
  });
  pylonInput.value = String(pylons.length);
  // En mode "derrière le mur", le mur doit être placé depuis la génération
  // "partout" de référence, sinon son azimut optimal changerait après le
  // filtrage et les pylônes ne seraient plus derrière le mur final.
  const building = selectBuildingPlacement(pylons, undefined, {
    behindWall: behindWallMode,
  });

  // --- Ancrage au sol ------------------------------------------------------
  //
  // Les pylônes, la cible et le mur sont posés sur le relief du tileset : un
  // pylône à 300 m au-dessus de l'ellipsoïde serait enterré sous près de
  // 4 000 m de montagne dans les Écrins. Les hauteurs sont échantillonnées au
  // niveau de détail maximal (zoom 13, maille ~25 m) en un seul lot.
  function groundCartographic(east, north) {
    return Cartographic.fromCartesian(localToCartesian(east, north, 0.0));
  }

  const groundSamples = [
    groundCartographic(0.0, 0.0),
    ...pylons.map((pylon) => groundCartographic(pylon.east, pylon.north)),
    groundCartographic(building.east, building.north),
  ];
  await sampleTerrainMostDetailed(terrainProvider, groundSamples);
  for (const sample of groundSamples) {
    if (!Number.isFinite(sample.height)) {
      sample.height = 0.0;
    }
  }

  const targetGroundHeight = groundSamples[0].height;
  const buildingGroundHeight = groundSamples[groundSamples.length - 1].height;

  function positionAboveGround(sample, heightAboveGround) {
    return Cartesian3.fromRadians(
      sample.longitude,
      sample.latitude,
      sample.height + heightAboveGround,
    );
  }

  const pylonEntities = [];
  const sensorEntities = [];
  const sensorMeta = [];
  const sensorMetaById = new Map();

  for (const pylon of pylons) {
    // `groundSamples` suit l'ordre des pylônes ; l'échantillon 0 est la cible
    // au centre du disque.
    const ground = groundSamples[pylon.index + 1];
    const base = positionAboveGround(ground, 0.0);
    const top = positionAboveGround(ground, SIMULATION.pylonHeight);

    pylonEntities.push(
      viewer.entities.add({
        id: pylon.id,
        position: top,
        polyline: {
          positions: [base, top],
          width: 1.6,
          material: Color.fromHsl(pylon.colorHue, 0.25, 0.72, 0.9),
          arcType: ArcType.NONE,
        },
        point: {
          pixelSize: 2.5,
          color: Color.WHITE.withAlpha(0.8),
          outlineWidth: 0.0,
        },
      }),
    );

    for (const sector of pylon.sensors) {
      const orientation = orientationForDirection(
        top,
        CesiumMath.toRadians(sector.azimuthDeg),
        CesiumMath.toRadians(sector.tiltDeg),
      );
      const color = Color.fromHsl(sector.colorHue, 0.8, 0.55, 0.12);
      const type = sector.type === "antenna" ? "antenna" : "conic";
      const graphicsOptions = {
        id: sector.id,
        type: type,
        zMax: SIMULATION.sensorRadius,
        lod: 2,
        color,
        showVolume: true,
        showIntersection: true,
        intersectionColor: Color.WHITE.withAlpha(0.85),
        intersectionWidth: 2.0,
        show: true,
      };
      if (type === "antenna") {
        // Le pylône témoin garde la même entrée UI (azimuth/tilt) : c'est
        // l'orientation de l'entité qui porte le pointage, pas ces métadonnées.
        Object.assign(graphicsOptions, {
          horizontalHalfAngle: SIMULATION.sensorHalfAngleRad,
          verticalHalfAngle: SIMULATION.antennaVerticalHalfAngleRad,
          sideLobeCount: SIMULATION.antennaSideLobeCount,
          sideLobeRatio: SIMULATION.antennaSideLobeRatio,
          frontToBackRatio: SIMULATION.antennaFrontToBackRatio,
        });
      } else {
        graphicsOptions.outerHalfAngle = SIMULATION.sensorHalfAngleRad;
      }
      const graphics = new DetailedSensorGraphics(graphicsOptions);

      const entity = viewer.entities.add({
        id: sector.id,
        position: top,
        orientation,
      });
      entity.addProperty("detailedSensor");
      entity.detailedSensor = graphics;

      sensorEntities.push(entity);
      const meta = {
        id: sector.id,
        pylonId: pylon.id,
        east: pylon.east,
        north: pylon.north,
        type: type,
        azimuthDeg: sector.azimuthDeg,
        tiltDeg: sector.tiltDeg,
        entity,
      };
      sensorMeta.push(meta);
      sensorMetaById.set(meta.id, meta);
    }
  }

  // --- Cible centrale ------------------------------------------------------

  const squarePosition = positionAboveGround(
    groundSamples[0],
    SIMULATION.targetHeight * 0.5,
  );
  const targetBoxEntity = viewer.entities.add({
    id: "target-square",
    position: squarePosition,
    orientation: Transforms.headingPitchRollQuaternion(
      squarePosition,
      new HeadingPitchRoll(0.0, 0.0, 0.0),
    ),
    box: {
      dimensions: new Cartesian3(
        SIMULATION.targetSize,
        SIMULATION.targetSize,
        SIMULATION.targetHeight,
      ),
      material: Color.fromCssColorString("#ffd166").withAlpha(0.95),
      outline: true,
      outlineColor: Color.BLACK,
      outlineWidth: 1.5,
    },
  });

  const targetMarkerEntity = viewer.entities.add({
    id: "target-marker",
    position: positionAboveGround(
      groundSamples[0],
      SIMULATION.targetHeight + 25.0,
    ),
    point: {
      pixelSize: 8,
      color: Color.fromCssColorString("#ffd166"),
      outlineColor: Color.BLACK,
      outlineWidth: 2,
    },
    label: {
      ...labelOptions(
        "Cible 15 × 15 × 10 m",
        Color.fromCssColorString("#ffd166"),
      ),
      pixelOffset: new Cartesian2(0, -10),
    },
  });

  // --- Mur d'occlusion -----------------------------------------------------

  const buildingSample = groundSamples[groundSamples.length - 1];
  // Le mur est une nappe verticale de hauteur constante posée sur le relief :
  // chaque point de sa ligne de crête est à `building.height` au-dessus du sol
  // local. Un unique parallélépipède posé à l'ellipsoïde traversait les crêtes
  // (sommet noyé) et surplombait les vallées ; ici le mur épouse le terrain.
  const wallBearingRad = CesiumMath.toRadians(building.bearingDeg);
  // Axe de longueur du mur : tangente au disque, voir
  // `buildingLocalCoordinates` dans `simulation.js`.
  const wallAlongEast = Math.cos(wallBearingRad);
  const wallAlongNorth = -Math.sin(wallBearingRad);
  const WALL_PROFILE_SAMPLES = 96;
  const wallProfile = [];
  for (let i = 0; i <= WALL_PROFILE_SAMPLES; i++) {
    const offset = (i / WALL_PROFILE_SAMPLES - 0.5) * building.width;
    wallProfile.push(
      groundCartographic(
        building.east + wallAlongEast * offset,
        building.north + wallAlongNorth * offset,
      ),
    );
  }
  await sampleTerrainMostDetailed(terrainProvider, wallProfile);
  for (const sample of wallProfile) {
    if (!Number.isFinite(sample.height)) {
      sample.height = 0.0;
    }
  }
  const wallGroundHeights = wallProfile.map((sample) => sample.height);
  const wallMaximumHeights = wallGroundHeights.map(
    (height) => height + building.height,
  );
  const wallPositions = wallProfile.map((sample) =>
    Cartesian3.fromRadians(sample.longitude, sample.latitude, sample.height),
  );
  // Bornes du profil, exposées pour les diagnostics et les tests.
  const wallBottomHeight = Math.min(...wallGroundHeights);
  const wallTopHeight = Math.max(...wallMaximumHeights);
  // `position` ne sert qu'au label et à la matrice de l'occluder : la
  // géométrie du mur vient de `positions`/`minimumHeights`/`maximumHeights`.
  const buildingPosition = Cartesian3.fromRadians(
    buildingSample.longitude,
    buildingSample.latitude,
    buildingGroundHeight + building.height * 0.5,
  );
  const buildingEntity = viewer.entities.add({
    id: "occlusion-building",
    position: buildingPosition,
    orientation: Transforms.headingPitchRollQuaternion(
      buildingPosition,
      new HeadingPitchRoll(wallBearingRad, 0.0, 0.0),
    ),
    wall: {
      positions: wallPositions,
      minimumHeights: wallGroundHeights,
      maximumHeights: wallMaximumHeights,
      // Opaque : un matériau translucide n'écrit pas dans le depth buffer
      // (`depthMask = false`) et laisserait voir les cônes et leur liseré à
      // travers le mur.
      material: Color.fromCssColorString("#d9772f"),
    },
    label: {
      ...labelOptions(
        "Mur d’occlusion 150 km · 2000 m",
        Color.fromCssColorString("#ffb27a"),
      ),
      pixelOffset: new Cartesian2(0, -35),
    },
  });

  // Le mur est une entité occultante : il sera enregistré explicitement sur le
  // manager dès que le visualizer détaillé aura créé ce manager (voir plus bas).
  // La bibliothèque décide seule de l'occlusion, sans test géométrique local.

  // --- État de l'interface -------------------------------------------------

  let activeTarget = targetBoxEntity;
  let activeTargetKind = "square";
  let rectangleEntity = null;
  let rectangleTargetEntity = null;
  let drawing = false;
  let rectStart = null;
  let buildingVisible = true;
  let beamsVisible = true;
  let terrainOcclusion = true;
  let lastQuery = null;

  // --- Pipeline détaillé : V, BDV et samplers -------------------------------
  //
  // Une seule source de vérité : `DetailedSensorVisualizer` dérive les senseurs
  // et les volumes des entités, puis met à jour le `SensorManager`. Le prototype
  // ne pilote que les options d'occlusion et les samplers partagés.
  detailedVisualizer = new DetailedSensorVisualizer(
    viewer.scene,
    viewer.entities,
    {
      timeBudgetMs: 4.0,
      viewer: viewer,
      getManagerOptions: function () {
        return {
          ellipsoid: true,
          terrain: terrainOcclusion,
          tiles3D: tiles3DOcclusionActive,
        };
      },
    },
  );
  detailedVisualizer.update(viewer.clock.currentTime);
  detailedManager = detailedVisualizer.getManager();
  detailedManager.setCamera(viewer.camera);
  detailedManager.attachGlobe(viewer.scene.globe);
  detailedManager.addOccluder(buildingEntity);

  const detailedSensorById = new Map();
  function refreshDetailedSensorIndex() {
    detailedSensorById.clear();
    for (const sensor of detailedVisualizer.getSensors()) {
      detailedSensorById.set(sensor.id, sensor);
    }
  }
  refreshDetailedSensorIndex();
  detailedVisualizer.changed.addEventListener(refreshDetailedSensorIndex);

  for (const meta of sensorMeta) {
    Object.defineProperty(meta, "detailedSensor", {
      get: function () {
        return detailedSensorById.get(meta.id);
      },
      enumerable: true,
    });
  }

  function applyBeamVisibility() {
    for (const sensor of detailedVisualizer.getSensors()) {
      sensor.showVolume = beamsVisible;
    }
    for (const volume of detailedVisualizer.getVolumes()) {
      if (volume && volume.primitive) {
        volume.primitive.show = beamsVisible;
      }
    }
  }

  function syncTiles3DVisibility(tile, visible) {
    detailedManager.syncTiles3DVisibility(tile, visible);
    tiles3DProxyCount = detailedManager.tiles3DProxyCount;
  }

  function syncTiles3DOcclusion() {
    tiles3DOcclusionActive = tiles3dVisible && tileset3d !== null;
    if (!tiles3DOcclusionActive) {
      for (const tile of tilesVisibleLastFrame) {
        syncTiles3DVisibility(tile, false);
      }
      tilesVisibleLastFrame = new Set();
      tilesVisibleThisFrame = new Set();
      tiles3DVisibleTileCount = 0;
      tiles3DProxyCount = detailedManager.tiles3DProxyCount;
    }
    viewer.scene.requestRender();
  }

  function attachTilesetToManager(tileset) {
    if (!tileset || attachedTileset === tileset) {
      return;
    }
    attachedTileset = tileset;
    detailedManager.attachTileset(tileset);

    // `tileVisible` est émis à chaque frame pour chaque tuile sélectionnée, et
    // Cesium n'a pas d'événement symétrique. On compare donc l'ensemble des
    // tuiles vues en fin de frame pour détecter apparitions et disparitions.
    tileset.tileVisible.addEventListener(function (tile) {
      if (tiles3DOcclusionActive && tileset.show) {
        tilesVisibleThisFrame.add(tile);
      }
    });

    viewer.scene.postRender.addEventListener(function () {
      if (!attachedTileset) {
        return;
      }
      if (!tiles3DOcclusionActive) {
        tilesVisibleLastFrame = new Set();
        tilesVisibleThisFrame = new Set();
        return;
      }
      const previous = tilesVisibleLastFrame;
      const current = tilesVisibleThisFrame;
      for (const tile of current) {
        if (!previous.has(tile)) {
          syncTiles3DVisibility(tile, true);
        }
      }
      for (const tile of previous) {
        if (!current.has(tile)) {
          syncTiles3DVisibility(tile, false);
        }
      }
      tiles3DVisibleTileCount = current.size;
      tiles3DProxyCount = detailedManager.tiles3DProxyCount;
      tilesVisibleLastFrame = current;
      tilesVisibleThisFrame = new Set();
    });
  }

  function updateDetailedFrame() {
    detailedManager.setCamera(viewer.camera);
    detailedVisualizer.update(viewer.clock.currentTime);
  }

  viewer.scene.preRender.addEventListener(updateDetailedFrame);

  // --- Relief dans les volumes détaillés ------------------------------------
  //
  // Le champ de hauteurs du disque alimente une max-pyramid partagée. Chaque
  // senseur en dérive une horizon map lue à la fois par le sampler CPU (`viewOf`)
  // et par le fragment shader du volume V : le liseré suit le relief réel et
  // les faisceaux sont coupés sous la surface.
  let terrainField = null;

  function discRectangle(radius) {
    let west = Infinity;
    let south = Infinity;
    let east = -Infinity;
    let north = -Infinity;
    for (const [eastOffset, northOffset] of [
      [-radius, -radius],
      [radius, -radius],
      [-radius, radius],
      [radius, radius],
    ]) {
      const corner = Cartographic.fromCartesian(
        localToCartesian(eastOffset, northOffset, 0.0),
      );
      west = Math.min(west, corner.longitude);
      south = Math.min(south, corner.latitude);
      east = Math.max(east, corner.longitude);
      north = Math.max(north, corner.latitude);
    }
    return { west, south, east, north };
  }

  function applyTerrainField() {
    updateTerrainSamplers();
    viewer.scene.requestRender();
  }

  // Niveau 8 : quelques tuiles seulement pour 140 km, assez pour que la page
  // réponde vite. Dès que la file de tuiles du globe se vide, on recuit le même
  // champ au niveau le plus fin disponible : c'est ce second champ qui alimente
  // la texture GPU *et* le sampler CPU des volumes détaillés.
  let terrainFieldLevel = 0;
  let terrainBaking = false;
  let terrainSamplerField = null;
  let terrainSamplersEnabled = false;
  let terrainRefinementTimer = null;
  const terrainFailedLevels = new Set();
  const providerMaximum = Number.isFinite(terrainProvider.maximumLevel)
    ? Math.floor(terrainProvider.maximumLevel)
    : 12;
  const terrainTargetLevel = Math.max(8, Math.min(12, providerMaximum));
  const terrainLevels = terrainTargetLevel > 8 ? [8, terrainTargetLevel] : [8];

  let resolveTerrainFieldReady;
  let resolveTerrainRefinementReady;
  const terrainFieldReady = new Promise((resolve) => {
    resolveTerrainFieldReady = resolve;
  });
  const terrainRefinementReady = new Promise((resolve) => {
    resolveTerrainRefinementReady = resolve;
  });

  applyBeamVisibility();
  updateTerrainSamplers();

  // Construit une horizon map par senseur à partir du même champ partagé. La
  // max-pyramid n'est calculée qu'une fois ; le sampler CPU et la texture GPU
  // lisent ensuite la même carte.
  function updateTerrainSamplers() {
    const field = terrainOcclusion ? terrainField : null;
    if (
      field === terrainSamplerField &&
      terrainOcclusion === terrainSamplersEnabled
    ) {
      return;
    }
    terrainSamplerField = field;
    terrainSamplersEnabled = terrainOcclusion;

    const sensors = detailedVisualizer.getSensors();
    if (!field || sensors.length === 0) {
      for (const sensor of sensors) {
        sensor.setTerrainSampler(undefined);
      }
      return;
    }

    const pyramid = createMaxPyramid(field);
    const scratchPoint = new Cartesian3();
    const cartographicToCartesian = (longitude, latitude, height) =>
      Cartesian3.fromRadians(
        longitude,
        latitude,
        height,
        Ellipsoid.WGS84,
        scratchPoint,
      );

    for (const sensor of sensors) {
      const map = buildTerrainHorizonMap(pyramid, sensor.origin, {
        modelMatrix: sensor.modelMatrix,
        maximumRadius: Math.hypot(sensor.bounds.radius, sensor.bounds.zMax),
        cartographicToCartesian,
      });
      const sampler = createTerrainFirstHitSampler(map);
      sampler.map = map;
      sensor.setTerrainSampler(sampler);
    }
    detailedManager.notifyTerrainChanged();
  }

  function bakeTerrainField(level) {
    if (
      terrainBaking ||
      level <= terrainFieldLevel ||
      terrainFailedLevels.has(level)
    ) {
      return Promise.resolve(terrainField);
    }
    terrainBaking = true;
    return bakeTerrainHeightField(
      terrainProvider,
      discRectangle(SIMULATION.discRadius),
      { width: 96, height: 96, level },
    )
      .then((field) => {
        terrainField = field;
        terrainFieldLevel = level;
        applyTerrainField();
        return terrainField;
      })
      .catch((error) => {
        terrainFailedLevels.add(level);
        console.warn(
          `Champ de hauteurs terrain indisponible (niveau ${level})`,
          error,
        );
        return terrainField;
      })
      .finally(() => {
        terrainBaking = false;
        if (level === terrainLevels[0]) {
          resolveTerrainFieldReady(terrainField);
        }
        if (level >= terrainTargetLevel) {
          resolveTerrainRefinementReady(terrainField);
        }
        scheduleTerrainRefinement();
      });
  }

  function scheduleTerrainRefinement() {
    if (
      terrainBaking ||
      terrainRefinementTimer !== null ||
      terrainFieldLevel === 0
    ) {
      return;
    }
    const next = terrainLevels.find((level) => level > terrainFieldLevel);
    if (next === undefined) {
      resolveTerrainRefinementReady(terrainField);
      return;
    }
    // Anti-rebond : `tileLoadProgressEvent` peut être émis plusieurs fois dans
    // la même frame. Un seul timer coalesce ces notifications.
    terrainRefinementTimer = window.setTimeout(() => {
      terrainRefinementTimer = null;
      bakeTerrainField(next);
    }, 0);
  }

  viewer.scene.globe.tileLoadProgressEvent.addEventListener(
    function (remaining) {
      if (remaining === 0) {
        scheduleTerrainRefinement();
      }
    },
  );

  window.setTimeout(() => {
    bakeTerrainField(terrainLevels[0]);
  }, 3000);

  function resolveTargetPosition(target) {
    if (!target) {
      return undefined;
    }
    const property = target.position;
    if (property && typeof property.getValue === "function") {
      return property.getValue(viewer.clock.currentTime);
    }
    return property;
  }

  async function runQuery(options = {}) {
    const target = activeTarget;
    // Le relief du tileset coupe les lignes de vue ; `sceneOcclusion: false`
    // permet de mesurer l'écart avec un globe lisse.
    const sceneOcclusion =
      options.sceneOcclusion === undefined
        ? terrainOcclusion
        : options.sceneOcclusion;
    // La vue est dérivée du même V que le maillage affiché, avec les proxies
    // des tuiles 3D visibles et l'horizon du terrain raffiné. Les options de
    // requête sont temporaires : l'état de l'interface reprend après le calcul.
    detailedManager.setTerrainOcclusion(sceneOcclusion);
    detailedManager.setTiles3DOcclusion(tiles3DOcclusionActive);
    const views = detailedVisualizer
      .getSensors()
      .map((sensor) =>
        sensor.viewOf(target, {
          time: viewer.clock.currentTime,
          inverseRadii: Ellipsoid.WGS84.oneOverRadii,
          targetId:
            target && typeof target === "object" ? target.id : undefined,
          includeOccludedVolume: true,
        }),
      )
      .filter(Boolean)
      .sort((a, b) => a.distance - b.distance);
    detailedManager.setTerrainOcclusion(terrainOcclusion);
    const targetPosition = resolveTargetPosition(target);

    let visible = 0;
    let ellipsoidOccluded = 0;
    let buildingOccluded = 0;
    let tiles3DOccluded = 0;
    let terrainOccluded = 0;
    const results = [];

    for (const view of views) {
      const sensorId = view.sensor.id;
      const meta = sensorMetaById.get(sensorId);
      const occludedBy = view.occludedBy || null;
      const blockedByEllipsoid =
        occludedBy !== null && occludedBy.kind === "ellipsoid";
      const blockedByBuilding =
        occludedBy !== null && occludedBy.kind === "entity";
      const blockedByTiles3D =
        occludedBy !== null && occludedBy.kind === "tiles3D";
      const blockedByTerrain =
        occludedBy !== null && occludedBy.kind === "terrain";

      if (blockedByEllipsoid) {
        ellipsoidOccluded++;
      } else if (blockedByBuilding) {
        buildingOccluded++;
      } else if (blockedByTiles3D) {
        tiles3DOccluded++;
      } else if (blockedByTerrain) {
        terrainOccluded++;
      } else {
        visible++;
      }

      results.push({
        sensorId,
        pylonId: meta ? meta.pylonId : "inconnu",
        distance: view.distance,
        inVolume: view.inVolume,
        occluded:
          blockedByEllipsoid ||
          blockedByBuilding ||
          blockedByTiles3D ||
          blockedByTerrain,
        ellipsoidOccluded: blockedByEllipsoid,
        buildingOccluded: blockedByBuilding,
        tiles3DOccluded: blockedByTiles3D,
        terrainOccluded: blockedByTerrain,
      });
    }

    results.sort((a, b) => a.distance - b.distance);

    lastQuery = {
      targetKind: activeTargetKind,
      targetPosition: targetPosition
        ? [targetPosition.x, targetPosition.y, targetPosition.z]
        : null,
      buildingVisible,
      tiles3dVisible,
      tiles3DOcclusion: tiles3DOcclusionActive,
      sceneOcclusion,
      terrainFieldLevel,
      tiles3DProxyCount,
      tiles3DVisibleTileCount,
      counts: {
        total: results.length,
        visible,
        ellipsoidOccluded,
        buildingOccluded,
        tiles3DOccluded,
        terrainOccluded,
      },
      results,
    };

    renderQueryResults(lastQuery);
    return lastQuery;
  }

  function renderQueryResults(query) {
    const counts = query.counts;
    const targetLabel =
      query.targetKind === "rectangle" ? "rectangle" : "carré 15 m";
    const lines = [
      `<div class="result-title">Cible : ${targetLabel}</div>`,
      `<div><strong>${counts.visible}</strong> senseur(s) avec ligne de vue dégagée sur <strong>${counts.total}</strong> dans le volume</div>`,
      `<div class="muted">Mur ${query.buildingVisible ? "actif" : "désactivé"} · bâtiments 3D ${query.tiles3dVisible ? "actifs" : "inactifs"} · occultés mur : ${counts.buildingOccluded} · 3D Tiles : ${counts.tiles3DOccluded} · relief : ${counts.terrainOccluded} · ellipsoïde : ${counts.ellipsoidOccluded}${query.sceneOcclusion ? "" : " · relief ignoré"}</div>`,
    ];

    if (counts.total === 0) {
      lines.push(
        "<div>Aucun senseur ne voit la cible (hors portée ou hors volume).</div>",
      );
    } else {
      const maxRows = 12;
      lines.push(
        "<table><thead><tr><th>Senseur</th><th>Pylône</th><th>Portée (m)</th><th>État</th></tr></thead><tbody>",
      );
      for (const row of query.results.slice(0, maxRows)) {
        const state = row.ellipsoidOccluded
          ? "ellipsoïde"
          : row.buildingOccluded
            ? "mur"
            : row.tiles3DOccluded
              ? "3D Tiles"
              : row.terrainOccluded
                ? "relief"
                : "dégagé";
        lines.push(
          `<tr><td>${row.sensorId}</td><td>${row.pylonId}</td><td>${Math.round(row.distance)}</td><td>${state}</td></tr>`,
        );
      }
      lines.push("</tbody></table>");
      if (query.results.length > maxRows) {
        lines.push(
          `<div class="muted">+ ${query.results.length - maxRows} autre(s)…</div>`,
        );
      }
    }

    queryResultsEl.innerHTML = lines.join("");
  }

  function restoreSquare() {
    if (rectangleEntity) {
      viewer.entities.remove(rectangleEntity);
      rectangleEntity = null;
    }
    if (rectangleTargetEntity) {
      viewer.entities.remove(rectangleTargetEntity);
      rectangleTargetEntity = null;
    }
    targetBoxEntity.show = true;
    targetMarkerEntity.show = true;
    activeTarget = targetBoxEntity;
    activeTargetKind = "square";
    viewer.scene.requestRender();
  }

  function applyRectangle(west, south, east, north) {
    if (rectangleEntity) {
      viewer.entities.remove(rectangleEntity);
      rectangleEntity = null;
    }
    if (rectangleTargetEntity) {
      viewer.entities.remove(rectangleTargetEntity);
      rectangleTargetEntity = null;
    }

    targetBoxEntity.show = false;
    targetMarkerEntity.show = false;

    const coordinates = Rectangle.fromDegrees(west, south, east, north);
    rectangleEntity = viewer.entities.add({
      id: "target-rectangle",
      rectangle: {
        coordinates,
        height: 0.0,
        extrudedHeight: SIMULATION.targetHeight,
        material: Color.fromCssColorString("#ff5d5d").withAlpha(0.55),
        outline: true,
        outlineColor: Color.fromCssColorString("#ff8a8a"),
        outlineWidth: 2.0,
      },
    });

    const center = Rectangle.center(coordinates);
    const markerPosition = Cartesian3.fromRadians(
      center.longitude,
      center.latitude,
      SIMULATION.targetHeight * 0.5,
    );
    rectangleTargetEntity = viewer.entities.add({
      id: "target-rectangle-marker",
      position: markerPosition,
      point: {
        pixelSize: 8,
        color: Color.fromCssColorString("#ff8a8a"),
        outlineColor: Color.BLACK,
        outlineWidth: 2,
      },
      label: {
        ...labelOptions("Cible rectangle", Color.fromCssColorString("#ff8a8a")),
        pixelOffset: new Cartesian2(0, -10),
      },
    });

    activeTarget = rectangleTargetEntity;
    activeTargetKind = "rectangle";
    viewer.scene.requestRender();
    return { west, south, east, north };
  }

  function applyRectangleFromEnu(options = {}) {
    const east = options.east ?? 0.0;
    const north = options.north ?? 0.0;
    const width = options.width ?? 1000.0;
    const depth = options.depth ?? 1000.0;
    const corners = [
      localToCartesian(east - width * 0.5, north - depth * 0.5, 0.0),
      localToCartesian(east + width * 0.5, north - depth * 0.5, 0.0),
      localToCartesian(east - width * 0.5, north + depth * 0.5, 0.0),
      localToCartesian(east + width * 0.5, north + depth * 0.5, 0.0),
    ];

    let west = Infinity;
    let eastBound = -Infinity;
    let south = Infinity;
    let northBound = -Infinity;

    for (const corner of corners) {
      const cartographic = Ellipsoid.WGS84.cartesianToCartographic(corner);
      const longitude = CesiumMath.toDegrees(cartographic.longitude);
      const latitude = CesiumMath.toDegrees(cartographic.latitude);
      west = Math.min(west, longitude);
      eastBound = Math.max(eastBound, longitude);
      south = Math.min(south, latitude);
      northBound = Math.max(northBound, latitude);
    }

    return applyRectangle(west, south, eastBound, northBound);
  }

  function setBeamsVisible(visible) {
    beamsVisible = visible;
    applyBeamVisibility();
    beamsBtn.textContent = `Faisceaux : ${visible ? "ON" : "OFF"}`;
    beamsBtn.classList.toggle("active", !visible);
    viewer.scene.requestRender();
  }

  function setTerrainOcclusion(enabled) {
    terrainOcclusion = enabled;
    reliefBtn.textContent = `Relief : ${enabled ? "ON" : "OFF"}`;
    reliefBtn.classList.toggle("active", !enabled);
    detailedManager.setTerrainOcclusion(enabled);
    applyTerrainField();
  }

  function setBuildingVisible(visible) {
    buildingVisible = visible;
    buildingEntity.show = visible;
    if (visible) {
      detailedManager.addOccluder(buildingEntity);
    } else {
      detailedManager.removeOccluder(buildingEntity);
    }
    buildingBtn.textContent = `Mur : ${visible ? "ON" : "OFF"}`;
    buildingBtn.classList.toggle("active", !visible);
    // Le registre du manager a changé : les volumes se resynchronisent à la
    // prochaine frame via `DetailedSensorVisualizer.update()`.
    viewer.scene.requestRender();
  }

  function setTiles3dVisible(visible) {
    tiles3dVisible = visible;
    tiles3dBtn.textContent = `Bâtiments 3D : ${visible ? "ON" : "OFF"}`;
    tiles3dBtn.classList.toggle("active", !visible);
    if (visible && tileset3d === null) {
      // Chargement à la demande, y compris après l'opt-out initial `?tiles3d=0`.
      // Le pipeline détaillé reste identique : seul le flag d'occlusion change.
      loadTiles3d().then((tileset) => {
        if (tileset !== null) {
          setTiles3dView(tileset);
        }
      });
      return;
    }
    if (tileset3d !== null) {
      tileset3d.show = visible;
      syncTiles3DOcclusion();
      viewer.scene.requestRender();
    }
  }

  // --- Caméra --------------------------------------------------------------

  function setOverviewView() {
    viewer.camera.setView({
      destination: localToCartesian(0.0, -220000.0, 170000.0),
      orientation: {
        heading: 0.0,
        pitch: CesiumMath.toRadians(-37.7),
        roll: 0.0,
      },
    });
    viewer.scene.requestRender();
  }

  // Le fixture couvre quelques kilomètres seulement : depuis la vue d'ensemble
  // du prototype (≈ 275 km), l'erreur écran reste sous le seuil et Cesium ne
  // demande jamais le contenu. La vue initiale cadre donc directement la tuile,
  // une fois l'initialisation terminée, pour que les bâtiments soient visibles
  // dès l'ouverture. Le bouton « Vue disque » permet de revenir à l'ensemble.
  function setTiles3dView(tileset) {
    const center = Cartographic.fromCartesian(tileset.boundingSphere.center);
    const distance = 4500.0;
    viewer.camera.setView({
      destination: Cartesian3.fromRadians(
        center.longitude,
        center.latitude - distance / 6378137.0,
        center.height + 6000.0,
      ),
      orientation: {
        heading: 0.0,
        pitch: CesiumMath.toRadians(-45.0),
        roll: 0.0,
      },
    });
    viewer.scene.requestRender();
  }

  function setTargetView() {
    viewer.camera.flyTo({
      destination: localToCartesian(0.0, -400.0, targetGroundHeight + 160.0),
      orientation: {
        heading: 0.0,
        pitch: CesiumMath.toRadians(-22.0),
        roll: 0.0,
      },
      duration: 1.2,
    });
  }

  function setOcclusionView() {
    const bearingRad = CesiumMath.toRadians(building.bearingDeg);
    // Vue oblique au-dessus du mur : la cible reste visible au-delà du sommet,
    // tandis que les faisceaux rasants sont coupés par le mur.
    const distance = 12000.0;
    const height = buildingGroundHeight + 4000.0;
    const pitch = Math.atan2(
      targetGroundHeight + SIMULATION.targetHeight * 0.5 - height,
      distance,
    );
    viewer.camera.flyTo({
      destination: localToCartesian(
        distance * Math.sin(bearingRad),
        distance * Math.cos(bearingRad),
        height,
      ),
      orientation: {
        heading: bearingRad + Math.PI,
        pitch,
        roll: 0.0,
      },
      duration: 1.2,
    });
  }

  // --- Interactions --------------------------------------------------------

  document.getElementById("btn-query").addEventListener("click", () => {
    runQuery().catch((error) => {
      queryResultsEl.textContent = `Erreur query : ${String(error)}`;
      console.error("Query error:", error);
    });
  });

  buildingBtn.addEventListener("click", () => {
    setBuildingVisible(!buildingVisible);
    // Mise à jour des faisceaux quand le mur change d'état
    setBeamsVisible(beamsVisible);
  });

  beamsBtn.addEventListener("click", () => {
    setBeamsVisible(!beamsVisible);
  });

  reliefBtn.addEventListener("click", () => {
    setTerrainOcclusion(!terrainOcclusion);
  });

  tiles3dBtn.addEventListener("click", () => {
    setTiles3dVisible(!tiles3dVisible);
  });

  function regeneratePylons() {
    const count = normalizePylonCount(pylonInput.value);
    pylonInput.value = String(count);
    const behindWall = pylonRadioBehind.checked;
    const modeParam = behindWall ? `&mode=behind-wall` : "";
    const tiles3dParam = tiles3dEnabled ? "" : "&tiles3d=0";
    location.search = `?pylons=${count}${modeParam}${tiles3dParam}`;
  }

  regenerateBtn.addEventListener("click", regeneratePylons);
  pylonInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      regeneratePylons();
    }
  });

  document
    .getElementById("btn-square")
    .addEventListener("click", restoreSquare);
  document
    .getElementById("btn-view-disc")
    .addEventListener("click", setOverviewView);
  document
    .getElementById("btn-view-buildings")
    .addEventListener("click", () => {
      if (tileset3d !== null) {
        setTiles3dView(tileset3d);
      }
    });
  document
    .getElementById("btn-view-target")
    .addEventListener("click", setTargetView);
  document
    .getElementById("btn-view-occlusion")
    .addEventListener("click", setOcclusionView);

  drawBtn.addEventListener("click", () => {
    drawing = !drawing;
    drawBtn.classList.toggle("active", drawing);
    drawBtn.textContent = drawing
      ? "Cliquez deux coins du rectangle"
      : "Dessiner rectangle";
    if (!drawing) {
      rectStart = null;
    }
    queryResultsEl.innerHTML = drawing
      ? "Dessinez un rectangle : premier clic, puis coin opposé."
      : "";
  });

  const handler = new ScreenSpaceEventHandler(viewer.scene.canvas);
  const ellipsoid = viewer.scene.globe.ellipsoid;

  handler.setInputAction((movement) => {
    coordEl.style.display = "block";
    coordEl.style.left = `${movement.endPosition.x + 10}px`;
    coordEl.style.top = `${movement.endPosition.y + 10}px`;

    const cartesian = viewer.camera.pickEllipsoid(
      movement.endPosition,
      ellipsoid,
    );
    if (!cartesian) {
      coordEl.textContent = "—";
      return;
    }
    const cartographic = ellipsoid.cartesianToCartographic(cartesian);
    const longitude = CesiumMath.toDegrees(cartographic.longitude).toFixed(4);
    const latitude = CesiumMath.toDegrees(cartographic.latitude).toFixed(4);
    const altitude = Math.round(cartographic.height).toLocaleString();
    coordEl.textContent = `Lon: ${longitude}°  Lat: ${latitude}°  Alt: ${altitude} m`;
  }, ScreenSpaceEventType.MOUSE_MOVE);

  handler.setInputAction((movement) => {
    if (!drawing || !movement.position) {
      return;
    }
    const cartesian = viewer.camera.pickEllipsoid(movement.position, ellipsoid);
    if (!cartesian) {
      return;
    }
    const cartographic = ellipsoid.cartesianToCartographic(cartesian);

    if (!rectStart) {
      rectStart = cartographic;
      drawBtn.textContent = "Second clic : coin opposé";
      return;
    }

    const start = rectStart;
    const end = cartographic;
    const west = CesiumMath.toDegrees(Math.min(start.longitude, end.longitude));
    const east = CesiumMath.toDegrees(Math.max(start.longitude, end.longitude));
    const south = CesiumMath.toDegrees(Math.min(start.latitude, end.latitude));
    const north = CesiumMath.toDegrees(Math.max(start.latitude, end.latitude));

    applyRectangle(west, south, east, north);
    rectStart = null;
    drawing = false;
    drawBtn.classList.remove("active");
    drawBtn.textContent = "Dessiner rectangle";
    queryResultsEl.innerHTML =
      "<div>Rectangle appliqué. Cliquez sur Query cible pour tester la visibilité.</div>";
  }, ScreenSpaceEventType.LEFT_CLICK);

  // --- Diagnostics et API de test -----------------------------------------

  function sensorDiagnostics() {
    const summary = {
      pylonCount: pylons.length,
      sensorCount: sensorMeta.length,
      registeredSensors: detailedVisualizer.getSensors().length,
      scenePrimitives: viewer.scene.primitives.length,
      buildingBlockedSensors: building.blockedSensors,
      beamsVisible,
      buildingVisible,
      tiles3dVisible,
      tiles3DOcclusion: tiles3DOcclusionActive,
      terrainFieldLevel,
      tiles3DProxyCount,
      tiles3DVisibleTileCount,
      occlusionOptions: detailedManager.getOcclusionOptions(),
      activeTargetKind,
    };
    console.log("[open-sensor] simulation", summary);
    return summary;
  }

  window.openSensorPrototype = {
    Cesium,
    viewer,
    detailedVisualizer,
    detailedManager,
    get detailedSensors() {
      return detailedVisualizer.getSensors();
    },
    get detailedVolumes() {
      return detailedVisualizer.getVolumes();
    },
    pylons,
    sensorMeta,
    pylonEntities,
    sensorEntities,
    targetBoxEntity,
    targetMarkerEntity,
    buildingEntity,
    building,
    wallBottomHeight,
    wallTopHeight,
    discEnuToFixed,
    discFixedToEnu,
    localToCartesian,
    cartesianToLocal,
    simulation: SIMULATION,
    terrainProvider,
    get tiles3dReady() {
      return tiles3dLoading !== null
        ? tiles3dLoading
        : Promise.resolve(tileset3d);
    },
    targetGroundHeight,
    buildingGroundHeight,
    pylonGroundHeights: pylons.map(
      (pylon) => groundSamples[pylon.index + 1].height,
    ),
    stats: {
      pylonCount: pylons.length,
      sensorCount: sensorMeta.length,
      discRadius: SIMULATION.discRadius,
      sensorRadius: SIMULATION.sensorRadius,
      sensorHalfAngleRad: SIMULATION.sensorHalfAngleRad,
      antennaSensorCount: sensorMeta.filter(
        (sensor) => sensor.type === "antenna",
      ).length,
      sensorTiltDeg: SIMULATION.sensorTiltDeg,
      targetSize: SIMULATION.targetSize,
      targetHeight: SIMULATION.targetHeight,
      buildingHeight: SIMULATION.buildingHeight,
    },
    runQuery,
    applyRectangleFromEnu,
    applyRectangle,
    restoreSquare,
    setBeamsVisible,
    setBuildingVisible,
    setTiles3dVisible,
    setTerrainOcclusion,
    sensorDiagnostics,
    normalizePylonCount,
    regeneratePylons,
    get activeTarget() {
      return activeTarget;
    },
    get activeTargetKind() {
      return activeTargetKind;
    },
    get rectangleEntity() {
      return rectangleEntity;
    },
    get rectangleTargetEntity() {
      return rectangleTargetEntity;
    },
    get buildingVisible() {
      return buildingVisible;
    },
    get tiles3dVisible() {
      return tiles3dVisible;
    },
    get beamsVisible() {
      return beamsVisible;
    },
    get terrainOcclusion() {
      return terrainOcclusion;
    },
    get terrainField() {
      return terrainField;
    },
    terrainFieldReady,
    terrainRefinementReady,
    get terrainFieldLevel() {
      return terrainFieldLevel;
    },
    get tiles3DOcclusion() {
      return tiles3DOcclusionActive;
    },
    get tiles3DProxyCount() {
      return tiles3DProxyCount;
    },
    get tiles3DVisibleTileCount() {
      return tiles3DVisibleTileCount;
    },
    get tileset3d() {
      return tileset3d;
    },
    get lastQuery() {
      return lastQuery;
    },
  };

  setOverviewView();
  if (tiles3dEnabled) {
    initialTiles3dReady = loadTiles3d();
    initialTiles3dReady.then((tileset) => {
      if (tileset !== null) {
        setTiles3dView(tileset);
      }
    });
  }
  statusEl.textContent = `Prêt : ${pylons.length} pylônes · ${sensorMeta.length} senseurs · disque ${Math.round(
    (2.0 * SIMULATION.discRadius) / 1000.0,
  )} km · terrain ${Math.round(targetGroundHeight)} m`;
}
