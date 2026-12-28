/**
 * Visualiseur CesiumJS (`DetailedSensorVisualizer`) pilotant un ou plusieurs
 * `SensorManager` V2 (GPGPU-First) à partir d'une `EntityCollection`.
 *
 * Garanties V2 :
 * - mise à jour **en place** de la pose (`setModelMatrix`), des couleurs,
 *   de la visibilité et du LOD lors des déplacements d'entités (zéro
 *   destruction/recréation de `DetailedSensor` ou de primitive WebGL) ;
 * - prise en charge multi-`DataSource`, multi-senseurs par entité (tableau
 *   `entity.detailedSensor`), et `managerId` distincts ;
 * - respect de la politique 3D-only (déléguée à `SensorManager`).
 *
 * @module dataSources/DetailedSensorVisualizer
 */

import { getCesium } from "../cesium.js";
import { normalizeGainLut } from "../gpu/GainLutTexture.js";
import { DetailedSensor, SENSOR_TYPE } from "../core/DetailedSensor.js";
import { SensorManager } from "../core/SensorManager.js";
import { createSensorPattern } from "../core/SensorPattern.js";
import { isTileset } from "../gpu/Tiles3DOcclusionGpu.js";

const DEFAULT_MANAGER_ID = "default";

function readPropertyValue(prop, time, defaultValue) {
  if (prop === undefined || prop === null) {
    return defaultValue;
  }
  if (typeof prop.getValue === "function") {
    const val = prop.getValue(time);
    return val !== undefined ? val : defaultValue;
  }
  return prop;
}

function colorsEqual(a, b) {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  return (
    Math.abs((a.red ?? 0) - (b.red ?? 0)) < 1e-6 &&
    Math.abs((a.green ?? 0) - (b.green ?? 0)) < 1e-6 &&
    Math.abs((a.blue ?? 0) - (b.blue ?? 0)) < 1e-6 &&
    Math.abs((a.alpha ?? 1) - (b.alpha ?? 1)) < 1e-6
  );
}

function hashContours(contours) {
  if (!Array.isArray(contours)) {
    return "";
  }
  let sig = `${contours.length}:`;
  for (let i = 0; i < contours.length; i++) {
    const c = contours[i];
    if (!Array.isArray(c)) {
      continue;
    }
    sig += `[${c.length}`;
    for (let j = 0; j < c.length; j++) {
      const p = c[j];
      sig += `,${Number(p?.clock).toFixed(6)}:${Number(p?.elevation).toFixed(6)}`;
    }
    sig += "]";
  }
  return sig;
}

function hashPatternTable(table) {
  if (!Array.isArray(table)) {
    return "";
  }
  let sig = `${table.length}:`;
  for (let i = 0; i < table.length; i++) {
    const p = table[i];
    sig += `${Number(p?.angle).toFixed(5)}:${Number(p?.attenuationDb).toFixed(3)},`;
  }
  return sig;
}

function computeStructuralKey(spec) {
  return [
    spec.type,
    spec.projection,
    spec.zMin,
    spec.zMax,
    spec.maximumRadius,
    spec.maxRadius,
    spec.outerHalfAngle,
    spec.innerHalfAngle,
    spec.minimumClockAngle,
    spec.maximumClockAngle,
    spec.xHalfAngle,
    spec.yHalfAngle,
    spec.samples,
    spec.horizontalHalfAngle,
    spec.verticalHalfAngle,
    spec.innerVerticalHalfAngle,
    spec.elevationMin,
    spec.elevationMax,
    spec.lowerHalfAngle,
    spec.upperHalfAngle,
    spec.sideLobeCount,
    spec.sideLobeRatio,
    spec.frontToBackRatio,
    spec.azimuth,
    spec.tilt,
    spec.maxHorizontalScan,
    spec.maxVerticalScanUp,
    spec.maxVerticalScanDown,
    spec.beamHorizontalHalfAngle,
    spec.beamVerticalHalfAngle,
    spec.beamHalfAngle,
    spec.sideLobeHalfAngle,
    spec.lobeSeparation,
    spec.backLobeScale,
    spec.cutoffDb,
    spec.tangencyEpsilon,
    hashContours(spec.contours),
    hashPatternTable(spec.horizontalPattern),
    hashPatternTable(spec.verticalPattern),
  ].join("|");
}

function computeEntityModelMatrix(entity, time, scratchMatrix) {
  const { Matrix3, Matrix4, Transforms } = getCesium();
  if (typeof entity.computeModelMatrix === "function") {
    const mat = entity.computeModelMatrix(time, scratchMatrix);
    if (mat) {
      return mat;
    }
  }
  const pos = readPropertyValue(entity.position, time, null);
  if (!pos) {
    return null;
  }
  const orientation = readPropertyValue(entity.orientation, time, null);
  if (orientation) {
    const rot = Matrix3.fromQuaternion(orientation, new Matrix3());
    return Matrix4.fromRotationTranslation(rot, pos, scratchMatrix);
  }
  return Transforms.eastNorthUpToFixedFrame(pos, undefined, scratchMatrix);
}

function buildSensorFromSpec(spec, modelMatrix) {
  const base = {
    id: spec.compositeId,
    modelMatrix,
    zMin: spec.zMin,
    zMax: spec.zMax,
    maximumRadius: spec.maximumRadius,
    maxRadius: spec.maxRadius,
    lod: spec.lod,
    tangencyEpsilon: spec.tangencyEpsilon,
    attenuationRadius: spec.attenuationRadius,
    weight: spec.weight,
    falloffExponent: spec.falloffExponent,
    falloffRefDist: spec.falloffRefDist,
    occludedTransmission: spec.occludedTransmission,
    angularFalloff: spec.angularFalloff,
    mediaAttenuationPerMeter: spec.mediaAttenuationPerMeter,
    userData: spec.userData,
    userData2: spec.userData2,
    gainLut: spec.gainLut,
    show: spec.show,
    showVolume: spec.showVolume,
    showIntersection: spec.showIntersection,
    color: spec.color,
    intersectionColor: spec.intersectionColor,
    intersectionWidth: spec.intersectionWidth,
  };

  let sensor;
  switch (spec.type) {
    case SENSOR_TYPE.CONIC:
      sensor = DetailedSensor.conic({
        ...base,
        outerHalfAngle: spec.outerHalfAngle,
        innerHalfAngle: spec.innerHalfAngle,
        minimumClockAngle: spec.minimumClockAngle,
        maximumClockAngle: spec.maximumClockAngle,
      });
      break;
    case SENSOR_TYPE.RECTANGULAR:
      sensor = DetailedSensor.rectangular({
        ...base,
        xHalfAngle: spec.xHalfAngle,
        yHalfAngle: spec.yHalfAngle,
      });
      break;
    case SENSOR_TYPE.ELLIPTICAL:
      sensor = DetailedSensor.elliptical({
        ...base,
        xHalfAngle: spec.xHalfAngle,
        yHalfAngle: spec.yHalfAngle,
        samples: spec.samples,
      });
      break;
    case SENSOR_TYPE.FAN_BEAM:
      sensor = DetailedSensor.fanBeam({
        ...base,
        projection: spec.projection,
        azimuth: spec.azimuth,
        tilt: spec.tilt,
        horizontalHalfAngle: spec.horizontalHalfAngle,
        verticalHalfAngle: spec.verticalHalfAngle,
        innerVerticalHalfAngle: spec.innerVerticalHalfAngle,
      });
      break;
    case SENSOR_TYPE.TORUS:
      sensor = DetailedSensor.torus({
        ...base,
        projection: spec.projection,
        azimuth: spec.azimuth,
        tilt: spec.tilt,
        verticalHalfAngle: spec.verticalHalfAngle,
        elevationMin: spec.elevationMin,
        elevationMax: spec.elevationMax,
        minimumClockAngle: spec.minimumClockAngle,
        maximumClockAngle: spec.maximumClockAngle,
      });
      break;
    case SENSOR_TYPE.LIDAR:
      sensor = DetailedSensor.lidar({
        ...base,
        projection: spec.projection,
        azimuth: spec.azimuth,
        tilt: spec.tilt,
        lowerHalfAngle: spec.lowerHalfAngle,
        upperHalfAngle: spec.upperHalfAngle,
        minimumClockAngle: spec.minimumClockAngle,
        maximumClockAngle: spec.maximumClockAngle,
      });
      break;
    case SENSOR_TYPE.DOME:
      sensor = DetailedSensor.dome({
        ...base,
        projection: spec.projection,
        outerHalfAngle: spec.outerHalfAngle,
        innerHalfAngle: spec.innerHalfAngle,
      });
      break;
    case SENSOR_TYPE.ANTENNA:
      sensor = DetailedSensor.antenna({
        ...base,
        horizontalHalfAngle: spec.horizontalHalfAngle,
        verticalHalfAngle: spec.verticalHalfAngle,
        sideLobeCount: spec.sideLobeCount,
        sideLobeRatio: spec.sideLobeRatio,
        frontToBackRatio: spec.frontToBackRatio,
        azimuth: spec.azimuth,
        tilt: spec.tilt,
      });
      break;
    case SENSOR_TYPE.OMNI:
      sensor = DetailedSensor.omni({
        ...base,
        verticalHalfAngle: spec.verticalHalfAngle,
        azimuth: spec.azimuth,
        tilt: spec.tilt,
      });
      break;
    case SENSOR_TYPE.BEAMFORMING:
      sensor = DetailedSensor.beamforming({
        ...base,
        projection: spec.projection,
        azimuth: spec.azimuth,
        tilt: spec.tilt,
        maxHorizontalScan: spec.maxHorizontalScan,
        maxVerticalScanUp: spec.maxVerticalScanUp,
        maxVerticalScanDown: spec.maxVerticalScanDown,
        beamHorizontalHalfAngle: spec.beamHorizontalHalfAngle,
        beamVerticalHalfAngle: spec.beamVerticalHalfAngle,
        frontToBackRatio: spec.frontToBackRatio,
      });
      break;
    case SENSOR_TYPE.PARABOLIC:
      sensor = DetailedSensor.parabolic({
        ...base,
        projection: spec.projection,
        azimuth: spec.azimuth,
        tilt: spec.tilt,
        beamHalfAngle: spec.beamHalfAngle,
        sideLobeHalfAngle: spec.sideLobeHalfAngle,
        frontToBackRatio: spec.frontToBackRatio,
      });
      break;
    case SENSOR_TYPE.BIDIRECTIONAL:
      sensor = DetailedSensor.bidirectional({
        ...base,
        projection: spec.projection,
        azimuth: spec.azimuth,
        tilt: spec.tilt,
        horizontalHalfAngle: spec.horizontalHalfAngle,
        verticalHalfAngle: spec.verticalHalfAngle,
        lobeSeparation: spec.lobeSeparation,
        backLobeScale: spec.backLobeScale,
      });
      break;
    case SENSOR_TYPE.YAGI:
      sensor = DetailedSensor.yagi({
        ...base,
        projection: spec.projection,
        azimuth: spec.azimuth,
        tilt: spec.tilt,
        horizontalHalfAngle: spec.horizontalHalfAngle,
        verticalHalfAngle: spec.verticalHalfAngle,
        sideLobeCount: spec.sideLobeCount,
        sideLobeRatio: spec.sideLobeRatio,
        frontToBackRatio: spec.frontToBackRatio,
      });
      break;
    case SENSOR_TYPE.CARDIOID:
      sensor = DetailedSensor.cardioid({
        ...base,
        projection: spec.projection,
        azimuth: spec.azimuth,
        tilt: spec.tilt,
        horizontalHalfAngle: spec.horizontalHalfAngle,
        verticalHalfAngle: spec.verticalHalfAngle,
      });
      break;
    case SENSOR_TYPE.RADIATION_PATTERN:
      sensor = DetailedSensor.fromRadiationPattern({
        ...base,
        projection: spec.projection,
        azimuth: spec.azimuth,
        tilt: spec.tilt,
        horizontalPattern: spec.horizontalPattern,
        verticalPattern: spec.verticalPattern,
        cutoffDb: spec.cutoffDb,
      });
      break;
    case SENSOR_TYPE.ARBITRARY:
    default: {
      const pattern = createSensorPattern(spec.contours);
      sensor = new DetailedSensor({
        ...base,
        projection: spec.projection,
        pattern,
      });
      break;
    }
  }

  sensor.entityId = spec.entityId;
  sensor.localId = spec.localId;
  sensor.excludedEntityIds = Array.isArray(spec.excludedEntityIds)
    ? spec.excludedEntityIds.slice()
    : [];
  sensor.excludedOccluderIds = Array.isArray(spec.excludedOccluderIds)
    ? spec.excludedOccluderIds.slice()
    : [];
  return sensor;
}

/**
 * Visualiseur CesiumJS reliant une `EntityCollection` à un ou plusieurs
 * `SensorManager` V2.
 */
export class DetailedSensorVisualizer {
  /**
   * @param {object|null} scene Scène CesiumJS (optionnelle en mode Node/headless).
   * @param {object} entityCollection Collection `Cesium.EntityCollection`.
   * @param {object} [options]
   * @param {SensorManager} [options.manager] `SensorManager` externe à réutiliser.
   * @param {Function} [options.getManagerOptions] Fournisseur d'options CZML (`openSensor_manager`).
   * @param {Function} [options.onDestroy] Rappel invoqué à la destruction.
   * @param {number} [options.atlasSize=2048] Taille par défaut du Méga-Atlas si le visualizer crée ses managers.
   * @param {boolean} [options.strictGlobalIds=false] Lève une erreur si deux entités déclarent le même `id` local.
   */
  constructor(scene, entityCollection, options = {}) {
    if (!entityCollection) {
      throw new Error("DetailedSensorVisualizer requires an entityCollection.");
    }
    this._scene = scene || null;
    this._entityCollection = entityCollection;
    this._externalManager = options.manager || null;
    this._getManagerOptions = options.getManagerOptions || null;
    this._onDestroy = options.onDestroy || null;
    this._defaultAtlasSize = options.atlasSize || 2048;
    this._defaultBackend = options.backend || options.forceBackend || "auto";
    this._strictGlobalIds = options.strictGlobalIds === true;

    this._ownedManagers = new Map();
    this._appliedTilesetConfigs = new WeakMap();
    this._entriesByEntity = new Map();
    this._createdCount = 0;
    this._updatedInPlaceCount = 0;
    this._destroyed = false;

    const { Matrix4 } = getCesium();
    this._scratchMatrix = new Matrix4();

    if (
      entityCollection.collectionChanged &&
      typeof entityCollection.collectionChanged.addEventListener === "function"
    ) {
      this._removeCollectionListener =
        entityCollection.collectionChanged.addEventListener(
          (collection, added, removed) => {
            if (Array.isArray(removed)) {
              for (let i = 0; i < removed.length; i++) {
                this._removeEntity(removed[i]);
              }
            }
          },
        );
    } else {
      this._removeCollectionListener = null;
    }
  }

  /**
   * Nombre total d'instanciations de `DetailedSensor` (utile pour vérifier
   * l'absence de recréation sur déplacement).
   */
  get createdSensorCount() {
    return this._createdCount;
  }

  /**
   * Nombre total de mises à jour en place effectuées sans recréation.
   */
  get updatedInPlaceCount() {
    return this._updatedInPlaceCount;
  }

  isDestroyed() {
    return this._destroyed;
  }

  getManager(managerId = DEFAULT_MANAGER_ID) {
    if (this._externalManager && managerId === DEFAULT_MANAGER_ID) {
      return this._externalManager;
    }
    return this._ownedManagers.get(managerId) || null;
  }

  getManagers() {
    const out = [];
    if (this._externalManager) {
      out.push(this._externalManager);
    }
    for (const mgr of this._ownedManagers.values()) {
      if (mgr !== this._externalManager) {
        out.push(mgr);
      }
    }
    return out;
  }

  getSensors() {
    const out = [];
    for (const list of this._entriesByEntity.values()) {
      for (let i = 0; i < list.length; i++) {
        out.push(list[i].sensor);
      }
    }
    return out;
  }

  getSensorForEntity(entity) {
    const list = this._entriesByEntity.get(entity);
    if (!list || list.length === 0) {
      return null;
    }
    return list.length === 1 ? list[0].sensor : list.map((e) => e.sensor);
  }

  _getOrCreateManager(managerId) {
    const id = managerId || DEFAULT_MANAGER_ID;
    if (this._externalManager && id === DEFAULT_MANAGER_ID) {
      return this._externalManager;
    }
    let mgr = this._ownedManagers.get(id);
    if (!mgr) {
      const cfg = this._getManagerOptions?.() || {};
      mgr = new SensorManager(this._scene, {
        atlasSize: cfg.atlasSize || this._defaultAtlasSize,
        backend: cfg.backend || this._defaultBackend,
        ellipsoidOcclusion: cfg.ellipsoid !== false,
        renderMode: cfg.renderMode,
        heatmapMax: cfg.heatmapMax,
      });
      this._ownedManagers.set(id, mgr);
      this._applyTilesetsConfig(mgr, cfg);
    }
    return mgr;
  }

  _applyTilesetsConfig(mgr, cfg) {
    if (!mgr || !cfg || this._destroyed) {
      return;
    }
    let state = this._appliedTilesetConfigs.get(mgr);
    if (!state) {
      state = { collectionAttached: false, specs: new Map() };
      this._appliedTilesetConfigs.set(mgr, state);
    }

    const primitives = this._scene?.primitives;
    if (cfg.tiles3D === true && primitives && !state.collectionAttached) {
      state.collectionAttached = mgr.addOccluderCollection(primitives);
    } else if (
      cfg.tiles3D === false &&
      primitives &&
      state.collectionAttached
    ) {
      mgr.removeOccluderCollection(primitives);
      state.collectionAttached = false;
    }

    if (!Array.isArray(cfg.tilesets)) {
      return;
    }

    const { Cesium3DTileset } = getCesium();
    for (let i = 0; i < cfg.tilesets.length; i++) {
      const raw = cfg.tilesets[i];
      if (!raw) {
        continue;
      }
      const spec = typeof raw === "string" ? { url: raw } : raw;
      const key =
        spec.id ||
        spec.url ||
        (spec.assetId !== undefined ? `ion:${spec.assetId}` : null);
      if (!key) {
        continue;
      }
      let rec = state.specs.get(key);
      if (rec?.tileset) {
        if (spec.enabled !== undefined) {
          mgr.setTilesetEnabled(rec.tileset, spec.enabled);
        }
        continue;
      }
      if (rec?.loading) {
        continue;
      }

      // Recherche d'un tileset déjà présent dans scene.primitives
      let found = null;
      if (primitives && typeof primitives.get === "function") {
        const len = primitives.length || 0;
        for (let j = 0; j < len; j++) {
          const p = primitives.get(j);
          if (!isTileset(p)) {
            continue;
          }
          if (
            (spec.id && p.id === spec.id) ||
            (spec.url && (p._url === spec.url || p.url === spec.url)) ||
            (spec.assetId !== undefined && p._assetId === spec.assetId)
          ) {
            found = p;
            break;
          }
        }
      }
      if (found) {
        mgr.attachTileset(found, { id: spec.id, enabled: spec.enabled });
        state.specs.set(key, { tileset: found, loading: false });
        continue;
      }

      let loadPromise = null;
      if (spec.url && typeof Cesium3DTileset?.fromUrl === "function") {
        loadPromise = Cesium3DTileset.fromUrl(spec.url);
      } else if (
        spec.assetId !== undefined &&
        typeof Cesium3DTileset?.fromIonAssetId === "function"
      ) {
        loadPromise = Cesium3DTileset.fromIonAssetId(spec.assetId);
      }
      if (loadPromise && typeof loadPromise.then === "function") {
        state.specs.set(key, { tileset: null, loading: true });
        loadPromise.then(
          (ts) => {
            if (this._destroyed || mgr.isDestroyed() || !ts) {
              state.specs.delete(key);
              return;
            }
            if (primitives && typeof primitives.add === "function") {
              const already =
                typeof primitives.contains === "function" &&
                primitives.contains(ts);
              if (!already) {
                primitives.add(ts);
              }
            }
            mgr.attachTileset(ts, { id: spec.id, enabled: spec.enabled });
            state.specs.set(key, { tileset: ts, loading: false });
          },
          () => {
            state.specs.delete(key);
          },
        );
      }
    }
  }

  _applyManagerOptions() {
    const cfg = this._getManagerOptions?.();
    if (!cfg) {
      return;
    }
    for (const mgr of this._ownedManagers.values()) {
      if (cfg.ellipsoid !== undefined) {
        mgr.ellipsoidOcclusion = cfg.ellipsoid !== false;
      }
      if (cfg.renderMode !== undefined) {
        mgr.renderMode = cfg.renderMode;
      }
      if (cfg.heatmapMax !== undefined) {
        mgr.heatmapMax = cfg.heatmapMax;
      }
      this._applyTilesetsConfig(mgr, cfg);
    }
  }

  _disposeEntry(entry) {
    if (!entry) {
      return;
    }
    entry.manager?.remove(entry.sensor);
    entry.sensor?.destroy();
  }

  _removeEntity(entity) {
    const entries = this._entriesByEntity.get(entity);
    if (!entries) {
      return;
    }
    for (let i = 0; i < entries.length; i++) {
      this._disposeEntry(entries[i]);
    }
    this._entriesByEntity.delete(entity);
  }

  _extractSpec(entity, graphics, index, time) {
    const type = readPropertyValue(graphics.type, time, SENSOR_TYPE.ARBITRARY);
    const localId = readPropertyValue(graphics.id, time, null);
    const entityId = entity.id ?? null;
    const compositeId =
      localId !== null && localId !== undefined
        ? entityId !== null && !this._strictGlobalIds
          ? `${entityId}/${localId}`
          : String(localId)
        : entityId !== null
          ? `${entityId}#${index}`
          : `sensor#${index}`;

    return {
      entityId,
      localId:
        localId !== null && localId !== undefined ? String(localId) : null,
      compositeId,
      managerId: readPropertyValue(
        graphics.managerId,
        time,
        DEFAULT_MANAGER_ID,
      ),
      type,
      contours: readPropertyValue(graphics.contours, time, null),
      excludedEntityIds: readPropertyValue(
        graphics.excludedEntityIds,
        time,
        null,
      ),
      excludedOccluderIds: readPropertyValue(
        graphics.excludedOccluderIds,
        time,
        null,
      ),
      zMin: readPropertyValue(graphics.zMin, time, 0.0),
      zMax: readPropertyValue(graphics.zMax, time, undefined),
      maximumRadius: readPropertyValue(graphics.maximumRadius, time, undefined),
      maxRadius: readPropertyValue(graphics.maxRadius, time, undefined),
      outerHalfAngle: readPropertyValue(
        graphics.outerHalfAngle,
        time,
        undefined,
      ),
      innerHalfAngle: readPropertyValue(
        graphics.innerHalfAngle,
        time,
        undefined,
      ),
      minimumClockAngle: readPropertyValue(
        graphics.minimumClockAngle,
        time,
        undefined,
      ),
      maximumClockAngle: readPropertyValue(
        graphics.maximumClockAngle,
        time,
        undefined,
      ),
      xHalfAngle: readPropertyValue(graphics.xHalfAngle, time, undefined),
      yHalfAngle: readPropertyValue(graphics.yHalfAngle, time, undefined),
      samples: readPropertyValue(graphics.samples, time, undefined),
      horizontalHalfAngle: readPropertyValue(
        graphics.horizontalHalfAngle,
        time,
        undefined,
      ),
      verticalHalfAngle: readPropertyValue(
        graphics.verticalHalfAngle,
        time,
        undefined,
      ),
      innerVerticalHalfAngle: readPropertyValue(
        graphics.innerVerticalHalfAngle,
        time,
        undefined,
      ),
      elevationMin: readPropertyValue(graphics.elevationMin, time, undefined),
      elevationMax: readPropertyValue(graphics.elevationMax, time, undefined),
      lowerHalfAngle: readPropertyValue(
        graphics.lowerHalfAngle,
        time,
        undefined,
      ),
      upperHalfAngle: readPropertyValue(
        graphics.upperHalfAngle,
        time,
        undefined,
      ),
      sideLobeCount: readPropertyValue(graphics.sideLobeCount, time, undefined),
      sideLobeRatio: readPropertyValue(graphics.sideLobeRatio, time, undefined),
      frontToBackRatio: readPropertyValue(
        graphics.frontToBackRatio,
        time,
        undefined,
      ),
      azimuth: readPropertyValue(graphics.azimuth, time, undefined),
      tilt: readPropertyValue(graphics.tilt, time, undefined),
      projection: readPropertyValue(graphics.projection, time, undefined),
      maxHorizontalScan: readPropertyValue(
        graphics.maxHorizontalScan,
        time,
        undefined,
      ),
      maxVerticalScanUp: readPropertyValue(
        graphics.maxVerticalScanUp,
        time,
        undefined,
      ),
      maxVerticalScanDown: readPropertyValue(
        graphics.maxVerticalScanDown,
        time,
        undefined,
      ),
      beamHorizontalHalfAngle: readPropertyValue(
        graphics.beamHorizontalHalfAngle,
        time,
        undefined,
      ),
      beamVerticalHalfAngle: readPropertyValue(
        graphics.beamVerticalHalfAngle,
        time,
        undefined,
      ),
      beamHalfAngle: readPropertyValue(graphics.beamHalfAngle, time, undefined),
      sideLobeHalfAngle: readPropertyValue(
        graphics.sideLobeHalfAngle,
        time,
        undefined,
      ),
      lobeSeparation: readPropertyValue(
        graphics.lobeSeparation,
        time,
        undefined,
      ),
      backLobeScale: readPropertyValue(graphics.backLobeScale, time, undefined),
      horizontalPattern: readPropertyValue(
        graphics.horizontalPattern,
        time,
        null,
      ),
      verticalPattern: readPropertyValue(graphics.verticalPattern, time, null),
      cutoffDb: readPropertyValue(graphics.cutoffDb, time, undefined),
      lod: readPropertyValue(graphics.lod, time, 2),
      tangencyEpsilon: readPropertyValue(graphics.tangencyEpsilon, time, 1e-3),
      attenuationRadius: readPropertyValue(
        graphics.attenuationRadius,
        time,
        0.0,
      ),
      weight: readPropertyValue(graphics.weight, time, 1.0),
      falloffExponent: readPropertyValue(graphics.falloffExponent, time, 2.0),
      falloffRefDist: readPropertyValue(graphics.falloffRefDist, time, 1.0),
      occludedTransmission: readPropertyValue(
        graphics.occludedTransmission,
        time,
        0.0,
      ),
      angularFalloff: readPropertyValue(graphics.angularFalloff, time, 0.0),
      mediaAttenuationPerMeter: readPropertyValue(
        graphics.mediaAttenuationPerMeter,
        time,
        0.0,
      ),
      userData: readPropertyValue(graphics.userData, time, 0.0),
      userData2: readPropertyValue(graphics.userData2, time, 0.0),
      gainLut: readPropertyValue(graphics.gainLut, time, null),
      show:
        entity.isShowing !== false &&
        readPropertyValue(graphics.show, time, true) !== false,
      showVolume: readPropertyValue(graphics.showVolume, time, true) !== false,
      showIntersection:
        readPropertyValue(graphics.showIntersection, time, false) === true,
      color: readPropertyValue(graphics.color, time, undefined),
      intersectionColor: readPropertyValue(
        graphics.intersectionColor,
        time,
        undefined,
      ),
      intersectionWidth: readPropertyValue(
        graphics.intersectionWidth,
        time,
        5.0,
      ),
    };
  }

  _updateSensorInPlace(entry, spec, modelMatrix) {
    const { Color } = getCesium();
    const sensor = entry.sensor;
    let metadataDirty = false;

    if (modelMatrix) {
      const prevVer = sensor.version;
      sensor.setModelMatrix(modelMatrix);
      if (sensor.version !== prevVer) {
        metadataDirty = true;
      }
    }

    if (sensor.show !== spec.show) {
      sensor.show = spec.show;
      metadataDirty = true;
    }
    if (sensor.showVolume !== spec.showVolume) {
      sensor.showVolume = spec.showVolume;
      metadataDirty = true;
    }
    if (sensor.showIntersection !== spec.showIntersection) {
      sensor.showIntersection = spec.showIntersection;
      metadataDirty = true;
    }
    if (spec.color && !colorsEqual(sensor.color, spec.color)) {
      sensor.color = Color.clone(spec.color, sensor.color);
      metadataDirty = true;
    }
    if (
      spec.intersectionColor &&
      !colorsEqual(sensor.intersectionColor, spec.intersectionColor)
    ) {
      sensor.intersectionColor = Color.clone(
        spec.intersectionColor,
        sensor.intersectionColor,
      );
      metadataDirty = true;
    }
    if (sensor.intersectionWidth !== spec.intersectionWidth) {
      sensor.intersectionWidth = spec.intersectionWidth;
      metadataDirty = true;
    }
    const atten =
      Number.isFinite(spec.attenuationRadius) && spec.attenuationRadius > 0.0
        ? spec.attenuationRadius
        : 0.0;
    if (sensor.attenuationRadius !== atten) {
      sensor.attenuationRadius = atten;
      metadataDirty = true;
    }
    const weight = Number.isFinite(spec.weight) ? spec.weight : 1.0;
    if (sensor.weight !== weight) {
      sensor.weight = weight;
      metadataDirty = true;
    }
    const falloffExp = Number.isFinite(spec.falloffExponent)
      ? Math.max(0.0, spec.falloffExponent)
      : 2.0;
    if (sensor.falloffExponent !== falloffExp) {
      sensor.falloffExponent = falloffExp;
      metadataDirty = true;
    }
    const falloffRef =
      Number.isFinite(spec.falloffRefDist) && spec.falloffRefDist > 0.0
        ? spec.falloffRefDist
        : 1.0;
    if (sensor.falloffRefDist !== falloffRef) {
      sensor.falloffRefDist = falloffRef;
      metadataDirty = true;
    }
    const occTrans = Number.isFinite(spec.occludedTransmission)
      ? Math.max(0.0, spec.occludedTransmission)
      : 0.0;
    if (sensor.occludedTransmission !== occTrans) {
      sensor.occludedTransmission = occTrans;
      metadataDirty = true;
    }
    const angFalloff = Number.isFinite(spec.angularFalloff)
      ? Math.max(0.0, spec.angularFalloff)
      : 0.0;
    if (sensor.angularFalloff !== angFalloff) {
      sensor.angularFalloff = angFalloff;
      metadataDirty = true;
    }
    const mediaAtten = Number.isFinite(spec.mediaAttenuationPerMeter)
      ? Math.max(0.0, spec.mediaAttenuationPerMeter)
      : 0.0;
    if (sensor.mediaAttenuationPerMeter !== mediaAtten) {
      sensor.mediaAttenuationPerMeter = mediaAtten;
      metadataDirty = true;
    }
    const uData = Number.isFinite(spec.userData) ? spec.userData : 0.0;
    if (sensor.userData !== uData) {
      sensor.userData = uData;
      metadataDirty = true;
    }
    const uData2 = Number.isFinite(spec.userData2) ? spec.userData2 : 0.0;
    if (sensor.userData2 !== uData2) {
      sensor.userData2 = uData2;
      metadataDirty = true;
    }
    if (spec.gainLut !== undefined) {
      const nextLut = normalizeGainLut(spec.gainLut);
      if (Boolean(nextLut) !== Boolean(sensor.gainLut) || nextLut) {
        sensor.gainLut = nextLut;
        metadataDirty = true;
      }
    }
    if (sensor.lod !== spec.lod) {
      sensor.lod = spec.lod;
      entry.manager.atlas.resize(sensor, spec.lod);
      entry.manager.atlas.markDirty(sensor);
      metadataDirty = true;
    }
    if (Array.isArray(spec.excludedEntityIds)) {
      sensor.excludedEntityIds = spec.excludedEntityIds.slice();
    }
    if (Array.isArray(spec.excludedOccluderIds)) {
      sensor.excludedOccluderIds = spec.excludedOccluderIds.slice();
    }

    if (metadataDirty) {
      entry.manager._syncMetadata();
      entry.manager.scene?.requestRender?.();
    }
    this._updatedInPlaceCount++;
  }

  /**
   * Synchronise tous les senseurs de la collection à l'instant `time`.
   *
   * @param {object} time Instant `Cesium.JulianDate`.
   * @returns {boolean} `true` (contrat `Cesium.Visualizer`).
   */
  update(time) {
    if (this._destroyed) {
      return true;
    }

    this._applyManagerOptions();

    const entities = this._entityCollection.values || [];
    const seenIdsByManager = new Map();
    const activeEntities = new Set();

    for (let i = 0; i < entities.length; i++) {
      const entity = entities[i];
      const raw = entity.detailedSensor;
      if (!raw) {
        if (this._entriesByEntity.has(entity)) {
          this._removeEntity(entity);
        }
        continue;
      }

      activeEntities.add(entity);
      const graphicsList = Array.isArray(raw) ? raw : [raw];
      const available =
        typeof entity.isAvailable === "function"
          ? entity.isAvailable(time)
          : true;
      const modelMatrix = available
        ? computeEntityModelMatrix(entity, time, this._scratchMatrix)
        : null;

      let entries = this._entriesByEntity.get(entity);
      if (!entries) {
        entries = [];
        this._entriesByEntity.set(entity, entries);
      }

      // Supprimer les entrées excédentaires si le tableau de senseurs a rétréci
      while (entries.length > graphicsList.length) {
        this._disposeEntry(entries.pop());
      }

      const entityLocalIds = new Set();
      for (let g = 0; g < graphicsList.length; g++) {
        const graphics = graphicsList[g];
        if (!graphics) {
          continue;
        }
        const spec = this._extractSpec(entity, graphics, g, time);
        if (!available || !modelMatrix) {
          spec.show = false;
        }

        // Détection de collision d'identifiant sur une même entité ou en mode strict
        if (spec.localId !== null) {
          if (entityLocalIds.has(spec.localId)) {
            throw new Error(
              `Duplicate sensor id "${spec.localId}" on entity "${entity.id}".`,
            );
          }
          entityLocalIds.add(spec.localId);
        }
        let mgrIds = seenIdsByManager.get(spec.managerId);
        if (!mgrIds) {
          mgrIds = new Set();
          seenIdsByManager.set(spec.managerId, mgrIds);
        }
        if (mgrIds.has(spec.compositeId)) {
          throw new Error(
            `Sensor id collision "${spec.compositeId}" in manager "${spec.managerId}".`,
          );
        }
        mgrIds.add(spec.compositeId);

        const structuralKey = computeStructuralKey(spec);
        const existing = entries[g];

        if (
          existing &&
          existing.structuralKey === structuralKey &&
          existing.managerId === spec.managerId
        ) {
          this._updateSensorInPlace(existing, spec, modelMatrix);
          continue;
        }

        // Création ou remplacement structurel uniquement si nécessaire
        if (existing) {
          this._disposeEntry(existing);
        }

        if (!modelMatrix && !existing) {
          // Entité pas encore positionnée : on attend une pose valide
          continue;
        }

        const manager = this._getOrCreateManager(spec.managerId);
        const sensor = buildSensorFromSpec(spec, modelMatrix);
        manager.add(sensor);
        this._createdCount++;

        entries[g] = {
          graphics,
          sensor,
          manager,
          managerId: spec.managerId,
          structuralKey,
          sensorId: spec.compositeId,
        };
      }
    }

    // Nettoyage des entités disparues sans notification collectionChanged
    for (const entity of Array.from(this._entriesByEntity.keys())) {
      if (!activeEntities.has(entity)) {
        this._removeEntity(entity);
      }
    }

    return true;
  }

  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._removeCollectionListener?.();
    this._removeCollectionListener = null;

    for (const entries of this._entriesByEntity.values()) {
      for (let i = 0; i < entries.length; i++) {
        this._disposeEntry(entries[i]);
      }
    }
    this._entriesByEntity.clear();

    for (const mgr of this._ownedManagers.values()) {
      mgr.destroy();
    }
    this._ownedManagers.clear();

    this._onDestroy?.();
    this._scene = null;
    this._entityCollection = null;
    this._externalManager = null;
  }
}
