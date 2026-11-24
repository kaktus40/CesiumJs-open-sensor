import { getCesium } from "../cesium.js";

import {
  createComputeBackendForNiveau,
  createCpuComputeBackend,
  detectComputeBackend,
  prepareComputeBackend,
  restreindreDescripteur,
} from "./SensorComputeBackend.js";
import { createComputeSnapshotCache } from "./SensorComputeCache.js";
import { isOccluderEntity, OccluderRegistry } from "./OccluderRegistry.js";
import { cylinderIntersectsSphere, descriptorToLocal } from "./SensorBounds.js";
import {
  createTiles3DFirstHitSampler,
  createTiles3DProxyIndex,
  getTiles3DSphere,
} from "./Tiles3DOcclusion.js";

const Cesium = getCesium();
const {
  Cartesian3 = Cesium.Cartesian3,
  Matrix4 = Cesium.Matrix4,
  BoundingSphere = Cesium.BoundingSphere,
  Event = Cesium.Event,
  defined = Cesium.defined,
} = Cesium;

// Appartenance exclusive : un senseur ne peut être attaché qu'à un manager.
const ownership = new WeakMap();

const scratchCenter = new Cartesian3();

function detruireDeviceWebgpu(device) {
  if (!device) {
    return;
  }
  try {
    device.destroy?.();
  } catch {
    // Device déjà perdu : la libération reste idempotente.
  }
}

function sphereFromEntity(entity) {
  if (!defined(entity)) {
    return undefined;
  }
  const positionProperty = entity.position;
  if (!defined(positionProperty)) {
    return undefined;
  }
  const getValue =
    typeof positionProperty.getValue === "function"
      ? positionProperty.getValue()
      : positionProperty;
  if (!(getValue instanceof Cartesian3)) {
    return undefined;
  }
  let radius = 1.0;
  const graphics = ["box", "ellipsoid", "cylinder", "model", "polygon", "wall"];
  for (let i = 0; i < graphics.length; i++) {
    const shape = entity[graphics[i]];
    if (!defined(shape)) {
      continue;
    }
    const dimensions = shape.dimensions || shape.radii;
    if (defined(dimensions)) {
      const value =
        typeof dimensions.getValue === "function"
          ? dimensions.getValue()
          : dimensions;
      if (value instanceof Cartesian3) {
        radius = Math.max(radius, value.x, value.y, value.z);
      }
    }
  }
  return { center: getValue, radius: radius };
}

/**
 * Manager de senseurs : registre central des occulteurs et fournisseur des
 * occulteurs pertinents à chaque senseur.
 *
 * Plusieurs managers peuvent coexister, mais un senseur n'appartient qu'à un
 * seul manager ; une double appartenance lève une `Error`. Les entités
 * occultantes sont enregistrées explicitement. Trois booléens globaux pilotent
 * l'ellipsoïde, le relief et les 3D Tiles ; les exclusions sont propres à
 * chaque senseur et comparées par référence `Entity`.
 *
 * @alias SensorManager
 * @constructor
 *
 * @param {object} [options]
 * @param {boolean} [options.ellipsoid=true] Occlusion par l'ellipsoïde.
 * @param {boolean} [options.terrain=false] Occlusion par le relief.
 * @param {boolean} [options.tiles3D=false] Occlusion par les 3D Tiles.
 * @param {function} [options.occluderFilter] Filtre `(entity) => boolean`
 *   appliqué aux entités découvertes dans les collections attachées. Défaut :
 *   {@link isOccluderEntity}.
 */
export function SensorManager(options = {}) {
  this._registry = new OccluderRegistry({
    filter: defined(options.occluderFilter)
      ? options.occluderFilter
      : isOccluderEntity,
  });
  this._sensors = new Map();
  this._flags = {
    ellipsoid: defined(options.ellipsoid) ? options.ellipsoid : true,
    terrain: defined(options.terrain) ? options.terrain : false,
    tiles3D: defined(options.tiles3D) ? options.tiles3D : false,
  };
  this._versions = { entities: 0, terrain: 0, tiles3D: 0, ellipsoid: 0 };
  this._tiles3D = createTiles3DProxyIndex();
  this._tiles3DSampler = createTiles3DFirstHitSampler(this._tiles3D);
  this._camera = undefined;
  this._destroyed = false;
  this._eventRemovers = [];
  this._changed = new Event();

  // Détection interne unique, lancée une fois à l'initialisation du manager.
  // Le producteur reste sur CPU jusqu'à la résolution ; aucun choix n'est
  // exposé en option publique. Les injections internes ci-dessous servent
  // uniquement aux tests : elles ne sélectionnent pas un backend depuis l'API.
  this._computeBackend = createCpuComputeBackend();
  this._computeInstance = null;
  this._computeNiveau = null;
  this._computeCache = createComputeSnapshotCache();
  this._computeDetection =
    typeof options._computeDetection === "function"
      ? options._computeDetection
      : detectComputeBackend;
  this._computeEnvironment = options._computeEnvironment || {};
  const manager = this;
  this._signalComputeFailure = function (instance) {
    manager._onComputeFailure(instance);
  };
  this._computeBackendReady = Promise.resolve()
    .then(() => this._computeDetection())
    .then(async (backend) => {
      if (this._destroyed) {
        detruireDeviceWebgpu(backend.webgpu?.device);
        return backend;
      }
      const prepare = await prepareComputeBackend(backend);
      if (this._destroyed) {
        detruireDeviceWebgpu(prepare.webgpu?.device);
        return prepare;
      }
      const niveau = this._computeNiveau ?? prepare.niveau;
      const effectif = restreindreDescripteur(prepare, niveau);
      const instance = createComputeBackendForNiveau(
        effectif,
        niveau,
        this._computeEnvironment,
      );
      if (instance) {
        if (niveau !== "webgpu") {
          detruireDeviceWebgpu(prepare.webgpu?.device);
        }
        this._computeBackend = effectif;
        this._computeNiveau = niveau;
        this._computeInstance = instance;
        this._sensors.forEach((_etat, senseur) => {
          senseur._setComputeBackend?.(instance);
          senseur._setComputeFailure?.(manager._signalComputeFailure);
          senseur._setComputeCache?.(manager._computeCache);
        });
      } else {
        detruireDeviceWebgpu(prepare.webgpu?.device);
        this._computeBackend = restreindreDescripteur(effectif, "cpu");
        this._computeNiveau = "cpu";
      }
      return this._computeBackend;
    })
    .catch(() => {
      this._computeBackend = createCpuComputeBackend();
      this._computeNiveau = "cpu";
      return this._computeBackend;
    });

  this._registryChangedRemover = this._registry.changed.addEventListener(
    function (registry, added, removed, changed) {
      manager._onRegistryChanged(added, removed, changed);
    },
  );
}

Object.defineProperty(SensorManager.prototype, "changed", {
  get: function () {
    return this._changed;
  },
});

Object.defineProperty(SensorManager.prototype, "version", {
  get: function () {
    return this._versions;
  },
});

/**
 * Attache un senseur à ce manager.
 *
 * @param {DetailedSensor} sensor Senseur à enregistrer.
 * @param {object} [options]
 * @param {Entity[]} [options.excludedEntities] Entités à exclure, par
 *   référence.
 * @returns {boolean} true si le senseur a été ajouté.
 */
SensorManager.prototype.addSensor = function (sensor, options = {}) {
  if (this._destroyed) {
    throw new Error("SensorManager is destroyed.");
  }
  if (!sensor || typeof sensor.setVersions !== "function") {
    throw new Error("addSensor requires a sensor.");
  }
  const owner = ownership.get(sensor);
  if (defined(owner) && owner !== this) {
    throw new Error("A sensor cannot belong to two managers.");
  }
  if (this._sensors.has(sensor)) {
    return false;
  }

  this._sensors.set(sensor, {
    excluded: new Set(options.excludedEntities || []),
    // Version courante du registre : le premier `_refreshSensor` doit toujours
    // fournir les descripteurs déjà enregistrés, sinon un senseur ajouté après
    // un occulteur ne le voit jamais.
    entityVersion: this._versions.entities,
    descriptorVersion: -1,
    terrainVersion: -1,
    tilesVersion: -1,
    ellipsoidVersion: -1,
  });
  ownership.set(sensor, this);
  if (this._computeInstance) {
    sensor._setComputeBackend?.(this._computeInstance);
    sensor._setComputeFailure?.(this._signalComputeFailure);
    sensor._setComputeCache?.(this._computeCache);
  }
  this._refreshSensor(sensor);
  return true;
};

SensorManager.prototype.registerSensor = SensorManager.prototype.addSensor;

/**
 * Détache un senseur.
 * @param {DetailedSensor} sensor Senseur à retirer.
 * @returns {boolean}
 */
SensorManager.prototype.removeSensor = function (sensor) {
  if (!this._sensors.delete(sensor)) {
    return false;
  }
  if (ownership.get(sensor) === this) {
    ownership.delete(sensor);
  }
  sensor._setComputeBackend?.(undefined);
  sensor._setComputeFailure?.(undefined);
  sensor._setComputeCache?.(undefined);
  for (const lod of [0, 1, 2]) {
    this._computeCache.clear(sensor, lod);
  }
  return true;
};

SensorManager.prototype.getSensors = function (result) {
  const sensors = result || [];
  sensors.length = 0;
  this._sensors.forEach(function (_state, sensor) {
    sensors.push(sensor);
  });
  return sensors;
};

SensorManager.prototype.addOccluder = function (entity) {
  return this._registry.add(entity);
};

SensorManager.prototype.removeOccluder = function (entity) {
  return this._registry.remove(entity);
};

/**
 * Suit une `EntityCollection` : ses entités qui passent le filtre deviennent
 * des occulteurs, et les ajouts, retraits ou changements ultérieurs sont
 * répercutés sur les senseurs. Le suivi est optionnel : aucun appel automatique
 * n'est effectué par le visualizer ou l'intégration CZML (ADR-0009).
 *
 * @param {EntityCollection} entities Collection à suivre.
 * @returns {boolean} true si la collection n'était pas déjà suivie.
 */
SensorManager.prototype.attachEntityCollection = function (entities) {
  return this._registry.addCollection(entities);
};

/**
 * Arrête de suivre une collection et retire ses occulteurs, sans toucher aux
 * entités enregistrées explicitement ni aux autres collections attachées.
 *
 * @param {EntityCollection} entities Collection à oublier.
 * @returns {boolean} true si la collection était suivie.
 */
SensorManager.prototype.detachEntityCollection = function (entities) {
  return this._registry.removeCollection(entities);
};

function setFlag(manager, key, value) {
  if (manager._destroyed) {
    throw new Error("SensorManager is destroyed.");
  }
  const next = Boolean(value);
  if (manager._flags[key] === next) {
    return false;
  }
  manager._flags[key] = next;
  manager._versions[key]++;
  const stateKey = stateVersionKey(key);
  manager._sensors.forEach(function (state) {
    state[stateKey] = manager._versions[key];
  });
  manager._refreshAll();
  manager._changed.raiseEvent(manager);
  return true;
}

SensorManager.prototype.setEllipsoidOcclusion = function (value) {
  return setFlag(this, "ellipsoid", value);
};

SensorManager.prototype.setTerrainOcclusion = function (value) {
  return setFlag(this, "terrain", value);
};

SensorManager.prototype.setTiles3DOcclusion = function (value) {
  return setFlag(this, "tiles3D", value);
};

SensorManager.prototype.getOcclusionOptions = function () {
  return Object.assign({}, this._flags);
};

/**
 * Remplace la caméra utilisée pour la priorité d'affichage. Les requêtes de
 * visibilité restent globales : la caméra ne sert qu'à ordonner les recalculs.
 *
 * @param {Camera} camera Caméra Cesium.
 */
SensorManager.prototype.setCamera = function (camera) {
  this._camera = camera;
};

SensorManager.prototype._onRegistryChanged = function (
  added,
  removed,
  changed,
) {
  if (this._destroyed) {
    return;
  }
  this._versions.entities++;
  const affected = (added || []).concat(removed || [], changed || []);
  const self = this;
  affected.forEach(function (entity) {
    const sphere = sphereFromEntity(entity);
    if (!sphere) {
      self._versions.terrain++;
      self._versions.tiles3D++;
      self._sensors.forEach(function (state) {
        state.terrainVersion = self._versions.terrain;
        state.tilesVersion = self._versions.tiles3D;
      });
      return;
    }
    self._sensors.forEach(function (state, sensor) {
      if (!self._sphereTouchesSensor(sphere, sensor)) {
        return;
      }
      state.entityVersion = self._versions.entities;
    });
  });
  this._refreshAll();
  this._changed.raiseEvent(this);
};

SensorManager.prototype._sphereTouchesSensor = function (sphere, sensor) {
  const local = descriptorToLocal(
    { boundingSphere: sphere },
    sensor.modelMatrix,
    sensor.inverseModelMatrix,
  );
  return local
    ? cylinderIntersectsSphere(sensor.bounds, local.center, local.radius)
    : true;
};

function stateVersionKey(versionKey) {
  return versionKey === "tiles3D" ? "tilesVersion" : versionKey + "Version";
}

SensorManager.prototype._targetSensors = function (sphere, versionKey) {
  this._versions[versionKey]++;
  const self = this;
  const key = stateVersionKey(versionKey);
  this._sensors.forEach(function (state, sensor) {
    if (!defined(sphere) || self._sphereTouchesSensor(sphere, sensor)) {
      state[key] = self._versions[versionKey];
    }
  });
  this._refreshAll();
  this._changed.raiseEvent(this);
};

/**
 * Invalide le relief. Sans zone fournie, tous les senseurs sont concernés ;
 * avec une sphère monde, seuls ceux dont la BDV l'intersecte sont recalculés.
 *
 * @param {BoundingSphere} [sphere] Zone modifiée.
 */
SensorManager.prototype.notifyTerrainChanged = function (sphere) {
  if (!this._flags.terrain) {
    return;
  }
  this._targetSensors(sphere, "terrain");
};

/**
 * Invalide les 3D Tiles. `tile.boundingSphere` fournit la zone modifiée.
 *
 * @param {BoundingSphere} [sphere] Zone modifiée.
 */
SensorManager.prototype.notifyTiles3DChanged = function (sphere) {
  if (!this._flags.tiles3D) {
    return;
  }
  this._targetSensors(sphere, "tiles3D");
};

/**
 * Nombre de proxies 3D Tiles actuellement dans l'index d'occlusion.
 * @returns {number}
 */
Object.defineProperty(SensorManager.prototype, "tiles3DProxyCount", {
  get: function () {
    return this._tiles3D.count;
  },
});

/**
 * Synchronise la présence d'une tuile avec l'index d'occlusion.
 *
 * `Cesium3DTileset.tileVisible` est émis à chaque frame et Cesium n'expose pas
 * d'événement de disparition : l'appelant doit donc comparer les tuiles vues
 * entre deux frames. Cette méthode ajoute ou retire le proxy, puis invalide la
 * BDV et le maillage V des senseurs concernés, y compris quand la tuile était
 * déjà chargée mais n'était plus sélectionnée.
 *
 * @param {Cesium3DTile} tile Tuile Cesium.
 * @param {boolean} visible `true` si la tuile vient d'apparaître.
 * @returns {boolean} `true` si l'index a été modifié.
 */
SensorManager.prototype.syncTiles3DVisibility = function (tile, visible) {
  const sphere = getTiles3DSphere(tile);
  const changed = visible
    ? this._tiles3D.add(tile)
    : this._tiles3D.remove(tile);
  // Même quand le proxy était déjà présent, une transition de visibilité doit
  // recalculer V : la scène a changé pour les senseurs qui croisent la tuile.
  this.notifyTiles3DChanged(sphere);
  return changed;
};

/**
 * Abonne le manager aux événements publics d'un `Globe`.
 *
 * @param {Globe} globe Globe Cesium.
 * @returns {function} Fonction de désabonnement.
 */
SensorManager.prototype.attachGlobe = function (globe) {
  if (!globe) {
    return function () {};
  }
  const self = this;
  const removers = [];
  if (globe.tileLoadProgressEvent) {
    removers.push(
      globe.tileLoadProgressEvent.addEventListener(function (remaining) {
        // Éviter un recalcul par tuile : on n'invalide qu'à la fin de la file.
        if (remaining === 0) {
          self.notifyTerrainChanged();
        }
      }),
    );
  }
  if (globe.terrainProviderChanged) {
    removers.push(
      globe.terrainProviderChanged.addEventListener(function () {
        self.notifyTerrainChanged();
      }),
    );
  }
  this._eventRemovers.push.apply(this._eventRemovers, removers);
  return function () {
    removers.forEach(function (remove) {
      if (typeof remove === "function") {
        remove();
      }
    });
  };
};

/**
 * Abonne le manager aux événements publics d'un `Cesium3DTileset`.
 *
 * @param {Cesium3DTileset} tileset Tileset Cesium.
 * @returns {function} Fonction de désabonnement.
 */
SensorManager.prototype.attachTileset = function (tileset) {
  if (!tileset) {
    return function () {};
  }
  const self = this;
  const removers = [];
  const attached = [];
  ["tileLoad", "tileUnload"].forEach(function (name) {
    if (tileset[name]) {
      removers.push(
        tileset[name].addEventListener(function (tile) {
          const sphere = getTiles3DSphere(tile);
          if (name === "tileLoad") {
            if (self._tiles3D.add(tile)) {
              attached.push(tile);
            }
          } else {
            self._tiles3D.remove(tile);
          }
          self.notifyTiles3DChanged(sphere);
        }),
      );
    }
  });
  this._eventRemovers.push.apply(this._eventRemovers, removers);
  return function () {
    removers.forEach(function (remove) {
      if (typeof remove === "function") {
        remove();
      }
    });
    attached.forEach(function (tile) {
      self._tiles3D.remove(tile);
    });
    if (!self._destroyed) {
      self.notifyTiles3DChanged();
    }
  };
};

SensorManager.prototype.getTiles3DSampler = function () {
  return this._flags.tiles3D ? this._tiles3DSampler : undefined;
};

SensorManager.prototype._descriptorsFor = function (descriptors, excluded) {
  if (excluded.size === 0) {
    return descriptors;
  }
  const ids = new Set();
  excluded.forEach(function (entity) {
    if (defined(entity) && defined(entity.id)) {
      ids.add(entity.id);
    }
  });
  return descriptors.filter(function (descriptor) {
    return !ids.has(descriptor.id);
  });
};

SensorManager.prototype._priority = function (sensor) {
  if (!defined(this._camera)) {
    return 0.0;
  }
  const cameraPosition = this._camera.positionWC || this._camera.position;
  if (!defined(cameraPosition)) {
    return 0.0;
  }
  const distance = Cartesian3.distance(cameraPosition, sensor.origin);
  if (defined(BoundingSphere) && this._camera.frustum) {
    const Frustum = Cesium.Frustum;
    if (defined(Frustum) && typeof Frustum.intersectsSphere === "function") {
      Matrix4.multiplyByPoint(
        sensor.modelMatrix,
        new Cartesian3(0.0, 0.0, sensor.bounds.centerZ),
        scratchCenter,
      );
      const sphere = new BoundingSphere(
        scratchCenter,
        sensor.bounds.radius + sensor.bounds.halfHeight,
      );
      if (!Frustum.intersectsSphere(this._camera.frustum, sphere)) {
        return Infinity;
      }
    }
  }
  return distance;
};

SensorManager.prototype._refreshAll = function () {
  const self = this;
  this._sensors.forEach(function (_state, sensor) {
    self._refreshSensor(sensor);
  });
};

SensorManager.prototype._refreshSensor = function (sensor) {
  const state = this._sensors.get(sensor);
  if (!state) {
    return;
  }
  const descriptors = this._registry.getDescriptors();
  if (state.descriptorVersion !== state.entityVersion) {
    sensor.setOccluders(this._descriptorsFor(descriptors, state.excluded));
    state.descriptorVersion = state.entityVersion;
  }
  sensor.setVersions({
    entities: state.entityVersion,
    terrain: state.terrainVersion,
    tiles3D: state.tilesVersion,
    ellipsoid: state.ellipsoidVersion,
  });
  if (typeof sensor.setOcclusionOptions === "function") {
    sensor.setOcclusionOptions(this._flags);
  }
  if (typeof sensor.setTiles3DSampler === "function") {
    sensor.setTiles3DSampler(this.getTiles3DSampler());
  }
};

/**
 * Applique un niveau de calcul une seule fois, en détruisant l'instance
 * précédente avant d'en créer une nouvelle. Aucun senseur ne garde l'ancien
 * backend : les lots en vol sont annulés par `_setComputeBackend`. Si le niveau
 * demandé ne peut pas être instancié, la chaîne descend jusqu'au CPU.
 *
 * @param {string} niveau Niveau visé : `webgpu`, `webgl2` ou `cpu`.
 * @private
 */
SensorManager.prototype._appliquerNiveauCompute = function (niveau) {
  if (this._destroyed || this._computeNiveau === niveau) {
    return;
  }
  const precedent = this._computeInstance;
  if (precedent && typeof precedent.destroy === "function") {
    precedent.destroy();
  }
  this._computeInstance = null;

  // Un device obtenu lors de la détection peut exister sans être possédé par
  // l'instance courante. Il est détruit ici, sauf si l'instance WebGPU venait
  // de le détruire elle-même.
  if (precedent?.niveau !== "webgpu" && niveau !== "webgpu") {
    detruireDeviceWebgpu(this._computeBackend?.webgpu?.device);
  }

  // Un niveau différent produit des snapshots de clés distinctes : les anciennes
  // entrées ne sont pas réutilisées après un repli.
  this._computeCache.clear(undefined, undefined);
  const effectif = restreindreDescripteur(this._computeBackend, niveau);
  this._computeBackend = effectif;
  this._computeNiveau = niveau;
  const instance = createComputeBackendForNiveau(
    effectif,
    niveau,
    this._computeEnvironment,
  );
  if (!instance && niveau !== "cpu") {
    this._appliquerNiveauCompute("cpu");
    return;
  }
  if (instance) {
    this._computeInstance = instance;
  }
  this._sensors.forEach((_etat, senseur) => {
    senseur._setComputeBackend?.(instance || undefined);
    senseur._setComputeFailure?.(
      instance ? this._signalComputeFailure : undefined,
    );
    senseur._setComputeCache?.(instance ? this._computeCache : undefined);
  });
};

/**
 * Reçoit un échec de calcul d'un senseur. L'identité de l'instance garantit
 * qu'un seul repli est appliqué par niveau : les autres senseurs qui échouent
 * dans la même frame portent encore l'ancienne instance et sont ignorés.
 *
 * @param {object} instance Instance ayant échoué.
 * @private
 */
SensorManager.prototype._onComputeFailure = function (instance) {
  if (
    this._destroyed ||
    !instance ||
    instance !== this._computeInstance ||
    this._computeNiveau === null ||
    this._computeNiveau === "cpu"
  ) {
    return;
  }
  this._appliquerNiveauCompute(
    this._computeNiveau === "webgpu" ? "webgl2" : "cpu",
  );
};

/**
 * Recalcule les senseurs sales dans la limite d'un budget temps par frame.
 *
 * @param {number} [timeBudgetMs=2] Budget temps.
 * @param {JulianDate} [time] Instant d'évaluation des entités.
 * @returns {number} Nombre de senseurs dont le maillage a été publié.
 */
SensorManager.prototype.update = function (timeBudgetMs, time) {
  if (this._destroyed) {
    return 0;
  }
  if (defined(time)) {
    this._registry.update(time);
  }
  const budget = defined(timeBudgetMs) ? timeBudgetMs : 2.0;
  const started = performance.now();
  const self = this;
  this._refreshAll();

  // Priorité calculée une seule fois par senseur et par frame : le comparateur
  // de `sort` l'appellerait des milliers de fois et consommerait le budget avant
  // tout calcul de V.
  const dirty = [];
  this._sensors.forEach(function (_state, sensor) {
    if (sensor.dirty) {
      dirty.push({ sensor: sensor, priority: self._priority(sensor) });
    }
  });
  dirty.sort(function (a, b) {
    return a.priority - b.priority;
  });

  let updated = 0;
  for (let i = 0; i < dirty.length; i++) {
    const remaining = budget - (performance.now() - started);
    if (i > 0 && remaining <= 0) {
      break;
    }
    // Garantie de progrès : au moins le senseur prioritaire est traité, même si
    // la préparation de la frame a déjà consommé le budget.
    if (dirty[i].sensor.update(i === 0 ? budget : remaining)) {
      updated++;
    }
  }
  return updated;
};

SensorManager.prototype.destroy = function () {
  if (this._destroyed) {
    return;
  }
  this._destroyed = true;
  this._eventRemovers.forEach(function (remove) {
    if (typeof remove === "function") {
      remove();
    }
  });
  this._eventRemovers.length = 0;
  if (typeof this._registryChangedRemover === "function") {
    this._registryChangedRemover();
  }
  const self = this;
  this._sensors.forEach(function (_state, sensor) {
    if (ownership.get(sensor) === self) {
      ownership.delete(sensor);
    }
    sensor._setComputeBackend?.(undefined);
    sensor._setComputeFailure?.(undefined);
    sensor._setComputeCache?.(undefined);
  });
  this._computeCache.clear(undefined, undefined);
  this._sensors.clear();
  this._tiles3D.clear();
  this._registry.destroy();
  const instanceNiveau = this._computeInstance?.niveau;
  if (
    this._computeInstance &&
    typeof this._computeInstance.destroy === "function"
  ) {
    this._computeInstance.destroy();
  }
  this._computeInstance = null;
  if (instanceNiveau !== "webgpu" && this._computeBackend?.webgpu?.device) {
    detruireDeviceWebgpu(this._computeBackend.webgpu.device);
    this._computeBackend.webgpu.device = null;
  }
  this._computeNiveau = "cpu";
};

SensorManager.prototype.isDestroyed = function () {
  return this._destroyed;
};
