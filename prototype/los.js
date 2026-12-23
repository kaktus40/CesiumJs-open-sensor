import {
  LOS_MODE,
  LineOfSightAnalysis,
  OpenViewshed,
  RENDER_MODE,
  TrajectoryLosAnalysis,
  ViewshedGizmo,
  configureCesium,
} from "../src/index.js";

const Cesium = window.Cesium;
const statusEl = document.getElementById("status");
const resultsEl = document.getElementById("query-results");
const profileSvg = document.getElementById("los-profile-svg");
const profileRaySelect = document.getElementById("los-profile-ray");
const profileAzInput = document.getElementById("los-profile-az");
const profileAzVal = document.getElementById("los-profile-az-val");
const modeSelect = document.getElementById("los-mode");
const rfFreqSelect = document.getElementById("los-rf-freq");
const kFactorCheckbox = document.getElementById("los-k-factor");
const imagerySelect = document.getElementById("los-imagery");
const pcfCheckbox = document.getElementById("los-pcf");
const networkCheckbox = document.getElementById("los-network-toggle");
const gizmoToggle = document.getElementById("los-gizmo-toggle");
const coneVolumeToggle = document.getElementById("los-cone-volume");
const gizmoAzInput = document.getElementById("gizmo-az");
const gizmoElInput = document.getElementById("gizmo-el");
const gizmoFovInput = document.getElementById("gizmo-fov");
const gizmoRangeInput = document.getElementById("gizmo-range");
const pickObserverCheckbox = document.getElementById("los-pick-observer");
const runBtn = document.getElementById("btn-run-los");
const geoBtn = document.getElementById("btn-export-geojson");

if (!Cesium) {
  statusEl.textContent = "Error: Cesium failed to load.";
} else {
  window.CESIUM_BASE_URL = "/node_modules/cesium/Build/Cesium/";
  configureCesium(Cesium);

  const {
    Cartesian3,
    Cesium3DTileset,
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
  viewer.scene.globe.depthTestAgainstTerrain = true;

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

  viewer.scene.globe.tileLoadProgressEvent.addEventListener(() => {
    viewer.scene.requestRender();
  });

  viewer.scene.globe.baseColor = Color.fromCssColorString("#16232e");
  const buildingsTileset = await Cesium3DTileset.fromUrl(
    "/terrain/alps_buildings/tileset.json",
  );
  viewer.scene.primitives.add(buildingsTileset);

  let origin = Cartesian3.fromDegrees(6.0303, 45.0553, 1450);

  const targets = [
    Cartesian3.fromDegrees(6.055, 45.068, 900),
    Cartesian3.fromDegrees(6.062, 45.055, 850),
    Cartesian3.fromDegrees(6.048, 45.041, 1100),
    Cartesian3.fromDegrees(6.012, 45.044, 1050),
    Cartesian3.fromDegrees(6.075, 45.075, 1650),
    Cartesian3.fromDegrees(6.041, 45.082, 1200),
  ];

  // Add a compact occluder wall entity in the valley between observer and buildings.
  const wallPos = Cartesian3.fromDegrees(6.04, 45.0553, 845);
  const wallEntity = viewer.entities.add({
    id: "los-demo-wall",
    position: wallPos,
    box: {
      dimensions: new Cartesian3(40, 360, 260),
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
  await manager.initializeGpu();
  const coneLines = new Cesium.PolylineCollection();
  viewer.scene.primitives.add(coneLines);
  let coneFacesPrimitive = null;
  const updateConeVolume = () => {
    const show = coneVolumeToggle ? coneVolumeToggle.checked : true;
    const s = viewshed.getSensor();
    s.showVolume = false;
    s.markDirty();
    manager.showVolumes = false;
    coneLines.removeAll();
    if (coneFacesPrimitive) {
      viewer.scene.primitives.remove(coneFacesPrimitive);
      coneFacesPrimitive = null;
    }
    if (!show) {
      viewer.scene.requestRender();
      return;
    }
    const state = typeof gizmo !== "undefined" ? gizmo.getState() : null;
    const fovH = ((state?.fovHorizontal ?? 110) * Math.PI) / 180;
    const fovV = ((state?.fovVertical ?? 65) * Math.PI) / 180;
    const rangeM = state?.maxRange ?? 6500;
    const tx = Math.tan(0.5 * fovH);
    const ty = Math.tan(0.5 * fovV);
    const localCorners = [
      new Cartesian3(-tx, -ty, 1),
      new Cartesian3(tx, -ty, 1),
      new Cartesian3(tx, ty, 1),
      new Cartesian3(-tx, ty, 1),
    ];
    const m = s.modelMatrix;
    const corners = localCorners.map((lc) => {
      Cartesian3.normalize(lc, lc);
      Cartesian3.multiplyByScalar(lc, rangeM, lc);
      return Cesium.Matrix4.multiplyByPoint(m, lc, new Cartesian3());
    });
    const edgeColor = Color.fromCssColorString("#38bdf8").withAlpha(0.75);
    const lineMat = Cesium.Material.fromType("Color", { color: edgeColor });
    for (let i = 0; i < 4; i++) {
      coneLines.add({
        positions: [s.origin, corners[i]],
        width: 2,
        material: lineMat,
      });
      coneLines.add({
        positions: [corners[i], corners[(i + 1) % 4]],
        width: 1.5,
        material: lineMat,
      });
    }
    const faceColor = Cesium.ColorGeometryInstanceAttribute.fromColor(
      Color.fromCssColorString("#38bdf8").withAlpha(0.14),
    );
    const instances = [0, 1, 2, 3].map(
      (i) =>
        new Cesium.GeometryInstance({
          geometry: Cesium.PolygonGeometry.fromPositions({
            positions: [s.origin, corners[i], corners[(i + 1) % 4]],
            perPositionHeight: true,
          }),
          attributes: { color: faceColor },
        }),
    );
    coneFacesPrimitive = new Cesium.Primitive({
      geometryInstances: instances,
      appearance: new Cesium.PerInstanceColorAppearance({
        translucent: true,
        closed: false,
      }),
      asynchronous: false,
    });
    viewer.scene.primitives.add(coneFacesPrimitive);
    viewer.scene.requestRender();
  };
  coneVolumeToggle?.addEventListener("change", updateConeVolume);
  manager.addOccluder(wallEntity);
  manager.attachTileset(buildingsTileset, { id: "alps-ign-buildings" });
  manager.attachLocalTerrainClipmap(viewer.scene.globe, origin, 6500, {
    width: 128,
    height: 128,
  });
  void manager.attachLocalTerrainProviderClipmap(
    viewer.terrainProvider,
    origin,
    6500,
  );

  let relayViewshed = null;
  let trajectoryAnalysis = null;
  let lastLosOut = null;
  const profileHighlight = new Cesium.PolylineCollection();
  viewer.scene.primitives.add(profileHighlight);

  let sliceInFlight = false;
  async function sliceProfileAtAzimuth(azDeg) {
    if (sliceInFlight) {
      return;
    }
    sliceInFlight = true;
    try {
      const state = gizmo.getState();
      const rangeM = Math.min(state.maxRange, 4500);
      const freqVal = Number(rfFreqSelect?.value || 0);
      const res = await viewshed.sampleElevationProfile({
        azimuthDeg: azDeg,
        elevationDeg: state.elevation,
        rangeM,
        samples: 24,
        frequencyGhz: freqVal > 0 ? freqVal : null,
        kFactor: kFactorCheckbox?.checked ? 4 / 3 : 1.0,
      });
      renderProfileSvg(res?.profile);
      profileHighlight.removeAll();
      if (res?.target) {
        profileHighlight.add({
          positions: [
            origin,
            new Cartesian3(res.target.x, res.target.y, res.target.z),
          ],
          width: 4,
          material: Cesium.Material.fromType("Color", {
            color: Color.fromCssColorString("#38bdf8").withAlpha(0.85),
          }),
        });
      }
      viewer.scene.requestRender();
    } finally {
      sliceInFlight = false;
    }
  }

  function computeLocalAzimuthDeg(orig, tgt) {
    const enu = Cesium.Transforms.eastNorthUpToFixedFrame(orig);
    const invEnu = Cesium.Matrix4.inverse(enu, new Cesium.Matrix4());
    const d = new Cartesian3(tgt.x - orig.x, tgt.y - orig.y, tgt.z - orig.z);
    const local = Cesium.Matrix4.multiplyByPointAsVector(
      invEnu,
      d,
      new Cartesian3(),
    );
    let az = (Math.atan2(local.x, local.y) * 180) / Math.PI;
    if (az < 0) az += 360;
    return az;
  }

  function updateSelectedProfileRay(idx) {
    if (!lastLosOut?.results?.length) {
      return;
    }
    const clampedIdx = Math.max(
      0,
      Math.min(lastLosOut.results.length - 1, idx | 0),
    );
    const res = lastLosOut.results[clampedIdx];
    renderProfileSvg(res?.profile);
    profileHighlight.removeAll();
    if (res?.target) {
      profileHighlight.add({
        positions: [
          origin,
          new Cartesian3(res.target.x, res.target.y, res.target.z),
        ],
        width: 4,
        material: Cesium.Material.fromType("Color", {
          color: Color.fromCssColorString("#38bdf8").withAlpha(0.75),
        }),
      });
    }
    viewer.scene.requestRender();
  }

  const gizmo = new ViewshedGizmo({
    scene: viewer.scene,
    viewshed,
    altitudeOffsetM: 25,
    enabled: gizmoToggle ? gizmoToggle.checked : true,
    onChange: (state) => {
      origin = Cartesian3.clone(state.origin);
      if (gizmoAzInput) gizmoAzInput.value = String(Math.round(state.azimuth));
      if (gizmoElInput)
        gizmoElInput.value = String(Math.round(state.elevation));
      if (gizmoFovInput)
        gizmoFovInput.value = String(Math.round(state.fovHorizontal));
      if (gizmoRangeInput)
        gizmoRangeInput.value = String(Math.round(state.maxRange));
      void manager.updateTerrainProviderClipmapOrigin(origin);
      updateConeVolume();
    },
  });
  updateConeVolume();

  function generateRandomDroneWaypoints(waypointCount = 4) {
    const startLon = 6.02 + Math.random() * 0.015;
    const startLat = 45.046 + Math.random() * 0.014;
    const headingRad = (Math.random() * 140 - 20) * (Math.PI / 180);
    const stepLon = Math.cos(headingRad) * 0.011;
    const stepLat = Math.sin(headingRad) * 0.007;
    const waypoints = [];
    for (let i = 0; i < waypointCount; i++) {
      const lonDeg = startLon + i * stepLon + (Math.random() - 0.5) * 0.004;
      const latDeg = startLat + i * stepLat + (Math.random() - 0.5) * 0.003;
      const groundH = viewer.scene.globe?.getHeight?.(
        Cesium.Cartographic.fromDegrees(lonDeg, latDeg),
      );
      const aglM = 80 + Math.random() * 220;
      const altM = Number.isFinite(groundH)
        ? groundH + aglM
        : 780 + Math.random() * 340;
      waypoints.push(Cartesian3.fromDegrees(lonDeg, latDeg, altM));
    }
    return waypoints;
  }

  let droneWaypoints = generateRandomDroneWaypoints(4);

  const los = new LineOfSightAnalysis({
    scene: viewer.scene,
    manager,
    origin,
    targets,
    mode: LOS_MODE.ANALYTIC,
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
      minH = Math.min(
        minH,
        s.rayHeightM,
        s.terrainHeightM ?? s.rayHeightM,
        s.surfaceHeightM ?? s.rayHeightM,
      );
      maxH = Math.max(
        maxH,
        s.rayHeightM,
        s.terrainHeightM ?? s.rayHeightM,
        s.surfaceHeightM ?? s.rayHeightM,
      );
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
    const surfPts = profile
      .filter((s) => s.surfaceHeightM !== null)
      .map(
        (s) =>
          `${toX(s.distanceM).toFixed(1)},${toY(s.surfaceHeightM).toFixed(1)}`,
      )
      .join(" ");

    const fresnelSamples = profile.filter((s) => s.fresnelRequiredM !== null);
    let fresnelBandSvg = "";
    if (fresnelSamples.length >= 2) {
      let maxReqM = 0;
      const upperPts = [];
      const lowerPts = [];
      for (const s of fresnelSamples) {
        if (s.fresnelRequiredM > maxReqM) {
          maxReqM = s.fresnelRequiredM;
        }
        const centerH = s.refractedRayHeightM ?? s.rayHeightM;
        const x = toX(s.distanceM).toFixed(1);
        const yCenter = toY(centerH);
        const halfPx = Math.max(
          2.5,
          Math.abs(toY(centerH - s.fresnelRequiredM) - yCenter),
        );
        upperPts.push(`${x},${(yCenter - halfPx).toFixed(1)}`);
        lowerPts.push(`${x},${(yCenter + halfPx).toFixed(1)}`);
      }
      const polyPts = [...upperPts, ...lowerPts.slice().reverse()].join(" ");
      fresnelBandSvg =
        `<polygon fill="rgba(56, 189, 248, 0.22)" stroke="none" points="${polyPts}" />` +
        `<polyline fill="none" stroke="#38bdf8" stroke-width="1.2" stroke-dasharray="4 3" points="${upperPts.join(" ")}" />` +
        `<polyline fill="none" stroke="#38bdf8" stroke-width="1.2" stroke-dasharray="4 3" points="${lowerPts.join(" ")}" />` +
        `<text x="10" y="14" fill="#38bdf8" font-size="10" font-family="monospace">Fresnel 60%: ±${maxReqM.toFixed(1)} m</text>`;
    }

    profileSvg.innerHTML =
      (terPts
        ? `<polyline fill="none" stroke="#94a3b8" stroke-width="1.5" points="${terPts}" />`
        : "") +
      (surfPts
        ? `<polyline fill="none" stroke="#f59e0b" stroke-width="1.5" points="${surfPts}" />`
        : "") +
      `<polyline fill="none" stroke="#22c55e" stroke-width="1.5" points="${rayPts}" />` +
      fresnelBandSvg;
  }

  function pickRandomBuildingTargets(count = 6) {
    const leafTargets = [];
    const stack = buildingsTileset?.root ? [buildingsTileset.root] : [];
    while (stack.length > 0) {
      const tile = stack.pop();
      if (!tile) {
        continue;
      }
      if (!tile.children || tile.children.length === 0) {
        const bv = tile.boundingVolume;
        if (bv?.rectangle && Number.isFinite(bv.minimumHeight)) {
          const rect = bv.rectangle;
          const lon = (rect.west + rect.east) * 0.5;
          const lat = (rect.south + rect.north) * 0.5;
          // Aim slightly beyond the building at street level so the ray hits
          // the building facade/roof and shows the red occluded segment behind it.
          const originLon = CesiumMath.toRadians(6.0303);
          const originLat = CesiumMath.toRadians(45.0553);
          const dLon = lon - originLon;
          const dLat = lat - originLat;
          const norm = Math.hypot(dLon, dLat) || 1;
          const overshootRad = 35 / 6378137;
          leafTargets.push(
            Cartesian3.fromRadians(
              lon + (dLon / norm) * overshootRad,
              lat + (dLat / norm) * overshootRad,
              bv.minimumHeight + 2.0,
            ),
          );
        } else if (tile.boundingSphere?.center) {
          const c = tile.boundingSphere.center;
          const dir = Cartesian3.subtract(c, origin, new Cartesian3());
          Cartesian3.normalize(dir, dir);
          leafTargets.push(
            Cartesian3.add(
              c,
              Cartesian3.multiplyByScalar(dir, 35, new Cartesian3()),
              new Cartesian3(),
            ),
          );
        }
      } else {
        for (const child of tile.children) {
          stack.push(child);
        }
      }
    }
    const picked = [];
    if (leafTargets.length >= count) {
      const pool = [...leafTargets];
      for (let i = 0; i < count; i++) {
        const idx = Math.floor(Math.random() * pool.length);
        picked.push(pool.splice(idx, 1)[0]);
      }
      return picked;
    }
    for (let i = 0; i < count; i++) {
      const lon = 6.025 + Math.random() * 0.017;
      const lat = 45.051 + Math.random() * 0.01;
      const h = 735 + Math.random() * 10;
      picked.push(Cartesian3.fromDegrees(lon, lat, h));
    }
    return picked;
  }

  let buildingTargets = pickRandomBuildingTargets(6);

  async function runAnalysis() {
    await manager.updateDirtyPages({ budget: 1 });
    const mode = modeSelect?.value || "targets";
    if (trajectoryAnalysis) {
      trajectoryAnalysis.destroy();
      trajectoryAnalysis = null;
    }
    if (mode === "trajectory") {
      profileHighlight.removeAll();
      los.setEnabled(false);
      trajectoryAnalysis = new TrajectoryLosAnalysis({
        scene: viewer.scene,
        manager,
        origin,
        waypoints: droneWaypoints,
        samples: 24,
        mode: LOS_MODE.ANALYTIC,
      });
      const out = await trajectoryAnalysis.analyze();
      statusEl.textContent = `Trajectory LOS: ${out.coveragePercent.toFixed(1)}% visible · ${out.outageSegments.length} outage(s) · ${out.elapsedMs.toFixed(1)} ms`;
      resultsEl.textContent = JSON.stringify({
        coveragePercent: Number(out.coveragePercent.toFixed(1)),
        outages: out.outageSegments.length,
      });
      viewer.scene.requestRender();
      return out;
    }
    los.setEnabled(true);
    const freqVal = Number(rfFreqSelect?.value || 0);
    const frequencyGhz = freqVal > 0 ? freqVal : null;
    const kFactor = kFactorCheckbox?.checked ? 4 / 3 : 1.0;
    if (mode === "sector") {
      los.update({
        origin,
        targets: undefined,
        includeProfile: true,
        frequencyGhz,
        kFactor,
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
    } else if (mode === "buildings") {
      los.update({
        origin,
        sector: null,
        includeProfile: true,
        frequencyGhz,
        kFactor,
        targets: buildingTargets,
      });
    } else {
      los.update({
        origin,
        sector: null,
        includeProfile: true,
        frequencyGhz,
        kFactor,
        targets,
      });
    }
    const out = await los.analyze();
    lastLosOut = out;
    if (profileRaySelect) {
      const prevIdx = Number(profileRaySelect.value || 0);
      profileRaySelect.innerHTML = out.results
        .map((r, i) => {
          const az = Math.round(computeLocalAzimuthDeg(origin, r.target));
          const km = (r.targetDistanceM / 1000).toFixed(1);
          const tag = r.visible ? "✓" : "✕";
          return `<option value="${i}">${tag} Ray #${i} · Az ${az}° · ${km} km</option>`;
        })
        .join("");
      const nextIdx =
        prevIdx >= 0 && prevIdx < out.results.length ? prevIdx : 0;
      profileRaySelect.value = String(nextIdx);
      updateSelectedProfileRay(nextIdx);
    } else {
      renderProfileSvg(out.results[0]?.profile);
    }
    const fresnelText =
      out.summary.fresnelClear !== undefined
        ? ` · Fresnel 60%: ${out.summary.fresnelClear}/${out.summary.total}`
        : "";
    statusEl.textContent = `LOS (${mode}): ${out.summary.visible}/${out.summary.total} visible${fresnelText} · ${out.elapsedMs.toFixed(1)} ms`;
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
  rfFreqSelect?.addEventListener("change", runAnalysis);
  kFactorCheckbox?.addEventListener("change", runAnalysis);
  profileRaySelect?.addEventListener("change", () => {
    updateSelectedProfileRay(Number(profileRaySelect.value || 0));
  });
  profileAzInput?.addEventListener("input", () => {
    const az = Number(profileAzInput.value || 0);
    if (profileAzVal) {
      profileAzVal.textContent = `${az}°`;
    }
    void sliceProfileAtAzimuth(az);
  });
  networkCheckbox?.addEventListener("change", async () => {
    if (networkCheckbox.checked) {
      if (!relayViewshed) {
        relayViewshed = new OpenViewshed({
          scene: viewer.scene,
          manager,
          origin: Cartesian3.fromDegrees(6.055, 45.068, 1280),
          azimuth: 235,
          elevation: -12,
          fovHorizontal: 100,
          fovVertical: 60,
          minRange: 50,
          maxRange: 6500,
        });
      }
      manager.heatmapMax = 2;
      manager.setRenderMode(RENDER_MODE.HEATMAP);
      await manager.updateDirtyPages({ budget: 4 });
      statusEl.textContent =
        "Heatmap (2-Sensor Redundancy): 1 sensor = cyan/green, 2 sensors = yellow/red";
    } else {
      if (relayViewshed) {
        relayViewshed.destroy();
        relayViewshed = null;
      }
      manager.setRenderMode(RENDER_MODE.VIEWSHED);
      await manager.updateDirtyPages({ budget: 4 });
    }
    viewer.scene.requestRender();
  });

  gizmoToggle?.addEventListener("change", () => {
    gizmo.setEnabled(gizmoToggle.checked);
  });
  const applySlidersToGizmo = () => {
    gizmo.setParams({
      azimuth: Number(gizmoAzInput?.value ?? 75),
      elevation: Number(gizmoElInput?.value ?? -6),
      fovHorizontal: Number(gizmoFovInput?.value ?? 110),
      maxRange: Number(gizmoRangeInput?.value ?? 6500),
    });
  };
  gizmoAzInput?.addEventListener("input", applySlidersToGizmo);
  gizmoElInput?.addEventListener("input", applySlidersToGizmo);
  gizmoFovInput?.addEventListener("input", applySlidersToGizmo);
  gizmoRangeInput?.addEventListener("input", applySlidersToGizmo);

  const handler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
  handler.setInputAction((movement) => {
    if (!pickObserverCheckbox?.checked) {
      return;
    }
    let picked = viewer.scene.pickPosition(movement.position);
    if (!picked) {
      const ray = viewer.camera.getPickRay(movement.position);
      picked = ray ? viewer.scene.globe.pick(ray, viewer.scene) : null;
    }
    if (!picked) {
      return;
    }
    const up = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(picked);
    origin = Cartesian3.add(
      picked,
      Cartesian3.multiplyByScalar(up, 25, new Cartesian3()),
      new Cartesian3(),
    );
    gizmo.setParams({ origin });
    manager.attachLocalTerrainClipmap(viewer.scene.globe, origin, 6500, {
      width: 128,
      height: 128,
    });
    void manager.updateTerrainProviderClipmapOrigin(origin);
    runAnalysis();
  }, Cesium.ScreenSpaceEventType.LEFT_CLICK);
  function refreshRandomInputsForMode() {
    if (modeSelect?.value === "buildings") {
      buildingTargets = pickRandomBuildingTargets(6);
    } else if (modeSelect?.value === "trajectory") {
      droneWaypoints = generateRandomDroneWaypoints(4);
    }
  }

  modeSelect?.addEventListener("change", () => {
    refreshRandomInputsForMode();
    runAnalysis();
  });
  runBtn?.addEventListener("click", () => {
    refreshRandomInputsForMode();
    runAnalysis();
  });
  geoBtn?.addEventListener("click", () => {
    const isTraj = Boolean(trajectoryAnalysis);
    const geo = isTraj ? trajectoryAnalysis.toGeoJson() : los.toGeoJson();
    const filename = isTraj
      ? "open-sensor-trajectory.geojson"
      : "open-sensor-los.geojson";
    const blob = new Blob([JSON.stringify(geo, null, 2)], {
      type: "application/geo+json",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    resultsEl.textContent = `Downloaded ${filename} (${geo.features.length} features)`;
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

  let reanalyzeTimer = null;
  let initialBuildingsSettled = false;
  buildingsTileset.tileLoad.addEventListener(() => {
    if (initialBuildingsSettled) {
      return;
    }
    clearTimeout(reanalyzeTimer);
    reanalyzeTimer = setTimeout(() => {
      initialBuildingsSettled = true;
      if (modeSelect?.value === "buildings") {
        buildingTargets = pickRandomBuildingTargets(6);
      }
      runAnalysis();
    }, 650);
  });

  window.__openSensorPrototype = {
    viewer,
    buildingsTileset,
    viewshed,
    los,
    runAnalysis,
  };
}
