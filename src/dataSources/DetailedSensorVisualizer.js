import { getCesium } from "../cesium.js";

const Cesium = getCesium();
const { defined = Cesium.defined, Event = Cesium.Event } = Cesium;

// Facteurs internes du mode dégradé (ADR-0012). Les volumes ne modifient jamais
// l'état global du Viewer : c'est le visualiseur qui applique `resolutionScale`.
const RESOLUTION_SCALE_BY_QUALITY = Object.freeze({
  [RENDER_QUALITY.HIGH]: 1.0,
  [RENDER_QUALITY.AUTO]: 1.0,
  [RENDER_QUALITY.PERFORMANCE]: 0.5,
  [RENDER_QUALITY.PERFORMANCE_MAX]: 0.25,
});

// Propriété partagée de `viewer.resolutionScale`. Plusieurs visualizers peuvent
// écrire la même résolution : le dernier à être détruit restaure la valeur
// initiale, à condition que personne ne l'ait changée entre-temps.
const resolutionScaleStateByViewer = new WeakMap();

import { SensorManager } from "../core/SensorManager.js";
import {
  DetailedSensorVolume,
  RENDER_QUALITY,
  normalizeRenderQuality,
} from "../DetailedSensorVolume.js";
import {
  createSensorFromGraphics,
  sensorSignature,
} from "../core/SensorFactory.js";

/**
 * Visualizer du nouveau modèle : construit les senseurs à partir des
 * graphiques `detailedSensor` des entités, les enregistre auprès d'un
 * `SensorManager` par `managerId`, et pilote le calcul incrémental de V.
 *
 * Les entités occultantes restent enregistrées explicitement sur le manager
 * via l'API publique ; le CZML ne peut déclarer que les trois booléens globaux
 * et les exclusions par identifiant d'entité.
 *
 * @alias DetailedSensorVisualizer
 * @constructor
 *
 * @param {Scene} [scene] Scène Cesium (réservée au raccordement du rendu).
 * @param {EntityCollection} entityCollection Collection à surveiller.
 * @param {object} [options]
 * @param {number} [options.timeBudgetMs=2] Budget par appel à `update`.
 * @param {string} [options.renderQuality=RENDER_QUALITY.HIGH] Qualité de rendu
 *   transmise aux volumes ; `AUTO` ne dégrade que les volumes secondaires.
 *   `PERFORMANCE` et `PERFORMANCE_MAX` réduisent en plus la résolution du viewer.
 * @param {Viewer} [options.viewer] Viewer dont la résolution est pilotée par la
 *   qualité. Sans viewer, la qualité est seulement transmise aux volumes.
 * @param {function} [options.getManagerOptions] Fournit la configuration des
 *   managers pour la collection.
 * @param {boolean} [options.viewerMissingForScene] Diagnostic transmis par
 *   l'intégration CZML quand un viewer est enregistré mais pas pour cette scène.
 * @param {function} [options.onDestroy] Raccordement interne appelé une seule
 *   fois à la destruction, utilisé par l'intégration CZML pour libérer ses
 *   options de collection.
 */
export function DetailedSensorVisualizer(
  scene,
  entityCollection,
  options = {},
) {
  this._scene = scene;
  this._entities = entityCollection;
  this._options = options;
  this._managers = new Map();
  this._sensors = new Map();
  this._changed = new Event();
  this._destroyed = false;
  this._timeBudgetMs = defined(options.timeBudgetMs)
    ? options.timeBudgetMs
    : 2.0;
  this._viewer = options.viewer;
  this._viewerMissingForScene = options.viewerMissingForScene === true;
  this._resolutionState = undefined;
  this._renderQuality = normalizeRenderQuality(options.renderQuality);
  // Une valeur explicitement fournie pilote le viewer. La valeur par défaut ne
  // touche pas à une résolution déjà choisie par un autre visualiseur.
  if (defined(options.renderQuality)) {
    applyViewerResolutionScale(this, this._renderQuality);
  }

  const visualizer = this;
  if (entityCollection && entityCollection.collectionChanged) {
    this._removeCollectionChanged =
      entityCollection.collectionChanged.addEventListener(
        function (_collection, _added, removed) {
          (removed || []).forEach(function (entity) {
            visualizer._removeSensor(entity);
          });
        },
      );
  }
}

Object.defineProperty(DetailedSensorVisualizer.prototype, "changed", {
  get: function () {
    return this._changed;
  },
});

Object.defineProperty(
  DetailedSensorVisualizer.prototype,
  "viewerMissingForScene",
  {
    get: function () {
      return this._viewerMissingForScene;
    },
  },
);

/**
 * Applique le facteur de résolution associé à la qualité sur le viewer.
 *
 * La valeur initiale est capturée au premier écrit réel et restaurée par
 * `destroy()`, à condition que cette instance possède encore la propriété et
 * que personne n'ait modifié la résolution entre-temps. `resize()` n'est appelé
 * que si la valeur change. Sans viewer, la fonction est sans effet.
 *
 * @param {DetailedSensorVisualizer} visualizer Visualizer propriétaire.
 * @param {string} quality Qualité normalisée.
 * @private
 */
function applyViewerResolutionScale(visualizer, quality) {
  const viewer = visualizer._viewer;
  if (!viewer) {
    return;
  }
  const scale = RESOLUTION_SCALE_BY_QUALITY[quality];
  let state = resolutionScaleStateByViewer.get(viewer);

  if (viewer.resolutionScale === scale) {
    // Un second visualizer peut viser la même résolution que le premier : il
    // devient copropriétaire pour ne pas la voir restaurée trop tôt.
    if (state && !visualizer._resolutionState) {
      state.owners++;
      visualizer._resolutionState = state;
    }
    return;
  }

  if (!visualizer._resolutionState) {
    if (!state) {
      state = {
        previous: viewer.resolutionScale,
        applied: scale,
        owners: 0,
      };
      resolutionScaleStateByViewer.set(viewer, state);
    }
    state.owners++;
    visualizer._resolutionState = state;
  }
  state.applied = scale;
  viewer.resolutionScale = scale;
  if (typeof viewer.resize === "function") {
    viewer.resize();
  }
}

/**
 * Restaure la résolution initiale quand le dernier propriétaire disparaît.
 *
 * @param {DetailedSensorVisualizer} visualizer Visualizer détruit.
 * @private
 */
function restoreViewerResolutionScale(visualizer) {
  const state = visualizer._resolutionState;
  if (!state) {
    return;
  }
  visualizer._resolutionState = undefined;
  state.owners--;
  if (state.owners > 0) {
    return;
  }

  const viewer = visualizer._viewer;
  resolutionScaleStateByViewer.delete(viewer);
  if (
    viewer &&
    viewer.resolutionScale === state.applied &&
    viewer.resolutionScale !== state.previous
  ) {
    viewer.resolutionScale = state.previous;
    if (typeof viewer.resize === "function") {
      viewer.resize();
    }
  }
}

Object.defineProperty(DetailedSensorVisualizer.prototype, "renderQuality", {
  get: function () {
    return this._renderQuality;
  },
  set: function (value) {
    const quality = normalizeRenderQuality(value);
    if (quality === this._renderQuality) {
      return;
    }
    this._renderQuality = quality;
    applyViewerResolutionScale(this, quality);
    this._sensors.forEach(function (entry) {
      if (entry.volume) {
        entry.volume.renderQuality = quality;
      }
    });
  },
});

/**
 * @param {string} [id] Identifiant du manager (défaut : le manager global).
 * @returns {SensorManager|undefined} Manager existant.
 */
DetailedSensorVisualizer.prototype.getManager = function (id) {
  return this._managers.get(defined(id) ? id : "__default__");
};

DetailedSensorVisualizer.prototype.getSensors = function (result) {
  const sensors = result || [];
  sensors.length = 0;
  this._sensors.forEach(function (entry) {
    sensors.push(entry.sensor);
  });
  return sensors;
};

/**
 * @returns {DetailedSensorVolume[]} Volumes pilotés par ce visualizer.
 */
DetailedSensorVisualizer.prototype.getVolumes = function (result) {
  const volumes = result || [];
  volumes.length = 0;
  this._sensors.forEach(function (entry) {
    if (entry.volume) {
      volumes.push(entry.volume);
    }
  });
  return volumes;
};

DetailedSensorVisualizer.prototype._managerOptions = function () {
  const getter = this._options.getManagerOptions;
  if (typeof getter !== "function") {
    return undefined;
  }
  return getter(this._entities);
};

DetailedSensorVisualizer.prototype._managerFor = function (id) {
  const key = defined(id) ? String(id) : "__default__";
  let manager = this._managers.get(key);
  if (manager && !manager.isDestroyed()) {
    return manager;
  }
  const config = this._managerOptions() || {};
  manager = new SensorManager({
    ellipsoid: config.ellipsoid !== false,
    terrain: config.terrain === true,
    tiles3D: config.tiles3D === true,
  });
  this._managers.set(key, manager);
  return manager;
};

DetailedSensorVisualizer.prototype._applyManagerOptions = function () {
  const config = this._managerOptions();
  if (!config) {
    return;
  }
  this._managers.forEach(function (manager) {
    manager.setEllipsoidOcclusion(config.ellipsoid !== false);
    manager.setTerrainOcclusion(config.terrain === true);
    manager.setTiles3DOcclusion(config.tiles3D === true);
  });
};

DetailedSensorVisualizer.prototype._removeSensor = function (entity) {
  const entry = this._sensors.get(entity);
  if (!entry) {
    return false;
  }
  entry.manager.removeSensor(entry.sensor);
  if (entry.volume) {
    entry.volume.destroy();
  }
  entry.sensor.destroy();
  this._sensors.delete(entity);
  return true;
};

/**
 * Synchronise les entités puis avance le calcul des volumes dans la limite du
 * budget temps. Appelée par Cesium à chaque frame.
 *
 * @param {JulianDate} time Instant courant.
 */
DetailedSensorVisualizer.prototype.update = function (time) {
  if (this._destroyed || !this._entities) {
    return;
  }
  this._applyManagerOptions();
  const visualizer = this;
  const values = this._entities.values || [];
  values.forEach(function (entity) {
    const graphics = entity.detailedSensor;
    if (
      !defined(graphics) ||
      entity.show === false ||
      (defined(graphics.show) &&
        typeof graphics.show.getValue === "function" &&
        graphics.show.getValue(time) === false)
    ) {
      visualizer._removeSensor(entity);
      return;
    }

    let signature;
    try {
      signature = sensorSignature(graphics, time, entity);
    } catch {
      visualizer._removeSensor(entity);
      return;
    }
    const entry = visualizer._sensors.get(entity);
    if (entry && entry.signature === signature) {
      return;
    }

    let sensor;
    try {
      sensor = createSensorFromGraphics(graphics, time, { entity: entity });
    } catch {
      sensor = null;
    }
    visualizer._removeSensor(entity);
    if (!sensor) {
      return;
    }

    const managerId = defined(graphics.managerId)
      ? graphics.managerId.getValue(time)
      : undefined;
    const manager = visualizer._managerFor(managerId);
    const excludedIds = defined(graphics.excludedEntityIds)
      ? graphics.excludedEntityIds.getValue(time) || []
      : [];
    const excluded = excludedIds
      .map(function (id) {
        return visualizer._entities.getById(id);
      })
      .filter(function (entity) {
        return defined(entity);
      });
    manager.addSensor(sensor, { excludedEntities: excluded });
    visualizer._sensors.set(entity, {
      sensor: sensor,
      signature: signature,
      manager: manager,
      volume: new DetailedSensorVolume({
        sensor: sensor,
        scene: visualizer._scene,
        renderQuality: visualizer._renderQuality,
      }),
    });
    visualizer._changed.raiseEvent(visualizer, sensor, entity);
  });

  this._managers.forEach(function (manager) {
    manager.update(visualizer._timeBudgetMs, time);
  });
  this._sensors.forEach(function (entry) {
    if (entry.volume) {
      entry.volume.sync();
    }
  });
};

DetailedSensorVisualizer.prototype.destroy = function () {
  if (this._destroyed) {
    return;
  }
  this._destroyed = true;
  if (typeof this._removeCollectionChanged === "function") {
    this._removeCollectionChanged();
  }
  this._sensors.forEach(function (entry, entity) {
    entry.manager.removeSensor(entry.sensor);
    if (entry.volume) {
      entry.volume.destroy();
    }
    entry.sensor.destroy();
    this._sensors.delete(entity);
  }, this);
  this._managers.forEach(function (manager) {
    manager.destroy();
  });
  this._managers.clear();
  restoreViewerResolutionScale(this);
  if (typeof this._options.onDestroy === "function") {
    this._options.onDestroy();
  }
};

DetailedSensorVisualizer.prototype.isDestroyed = function () {
  return this._destroyed;
};
