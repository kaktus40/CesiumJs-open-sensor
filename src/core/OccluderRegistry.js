import { getCesium } from "../cesium.js";

const Cesium = getCesium();
const {
  defined = Cesium.defined,
  Event = Cesium.Event,
  JulianDate = Cesium.JulianDate,
} = Cesium;
import { entityToOccluder } from "./EntityOccluder.js";
import { onModelBoundsLoaded } from "./GltfBounds.js";

/**
 * Graphismes d’entité qui décrivent un volume susceptible d’occulter un
 * senseur. Les graphismes d’écran (`point`, `billboard`, `label`) et les
 * lignes (`polyline`, `arc`) n’en font pas partie. Les modèles (`model`) en
 * font partie : ils sont approchés par la boîte englobante de leur glTF.
 *
 * @type {string[]}
 * @constant
 */
export const OCCLUDER_GRAPHICS = [
  "box",
  "ellipsoid",
  "cylinder",
  "plane",
  "wall",
  "corridor",
  "polygon",
  "polylineVolume",
  "model",
];

function resolveColor(value) {
  if (!defined(value)) {
    return undefined;
  }
  if (typeof value.getValue !== "function") {
    return value;
  }
  try {
    const time =
      defined(JulianDate) && typeof JulianDate.now === "function"
        ? JulianDate.now()
        : undefined;
    const resolved = value.getValue(time);
    return defined(resolved) && defined(resolved.color)
      ? resolved.color
      : resolved;
  } catch {
    // Une propriété temporelle sans valeur à l’instant courant ne permet pas
    // de conclure : l’entité reste traitée comme opaque.
    return undefined;
  }
}

function isTranslucent(entity) {
  for (let i = 0; i < OCCLUDER_GRAPHICS.length; i++) {
    const graphics = entity[OCCLUDER_GRAPHICS[i]];
    if (!defined(graphics)) {
      continue;
    }
    const material = graphics.material;
    const color = resolveColor(
      defined(material) ? material.color : graphics.color,
    );
    if (
      defined(color) &&
      typeof color.alpha === "number" &&
      color.alpha < 1.0
    ) {
      return true;
    }
  }
  return false;
}

function isUnfilled(entity) {
  for (let i = 0; i < OCCLUDER_GRAPHICS.length; i++) {
    const graphics = entity[OCCLUDER_GRAPHICS[i]];
    if (defined(graphics) && graphics.fill === false) {
      return true;
    }
  }
  return false;
}

/**
 * Filtre par défaut des occluders potentiels.
 *
 * Une entité est retenue si elle porte un graphisme volumique, n’est pas
 * translucide, n’est pas un contour seul et ne porte pas de senseur (pour
 * éviter l’auto-occlusion et l’occlusion entre senseurs, ADR-0002).
 *
 * @param {Entity} entity Entité candidate.
 * @param {object} [options]
 * @param {boolean} [options.models=true] Considérer `entity.model` comme un
 *   volume (approché par la boîte englobante de son glTF).
 * @returns {boolean} true si l’entité peut occulter un senseur.
 */
export function isOccluderEntity(entity, options = {}) {
  if (!defined(entity)) {
    return false;
  }
  if (defined(entity.detailedSensor)) {
    return false;
  }

  const graphics = OCCLUDER_GRAPHICS;
  let hasVolume = false;
  for (let i = 0; i < graphics.length; i++) {
    if (graphics[i] === "model" && options.models === false) {
      continue;
    }
    if (defined(entity[graphics[i]])) {
      hasVolume = true;
      break;
    }
  }
  if (!hasVolume) {
    return false;
  }

  return !isTranslucent(entity) && !isUnfilled(entity);
}

/**
 * Registre des occluders d’un {@link SensorManager}.
 *
 * Le registre détient la définition unique des occluders, consommée par les
 * backends de la requête et du rendu. Il suit automatiquement une ou plusieurs
 * `EntityCollection` : les entités ajoutées, retirées ou modifiées sont
 * reflétées sans requête, et un compteur de version permet d’invalider les
 * caches géométriques.
 *
 * Toute entité d’une collection suivie est observée, même lorsqu’elle ne passe
 * pas le filtre : si elle gagne un volume opaque plus tard (ajout d’un `box`,
 * opacité restaurée), elle entre alors dans le registre. `add` enregistre une
 * entité explicitement et outre-passe ce filtre ; `addCollection` l’applique.
 * La provenance (enregistrement explicite et/ou collections) est conservée par
 * entité : retirer une collection ne supprime ni un occulteur explicite, ni une
 * entité encore présente dans une autre collection. Deux entités distinctes
 * partageant le même `id` sont refusées par une `Error`, sans modification du
 * registre.
 *
 * @alias OccluderRegistry
 * @constructor
 *
 * @param {object} [options] Options.
 * @param {function} [options.filter] Filtre `(entity) => boolean` appliqué aux
 *   entités découvertes dans les collections. Défaut : {@link isOccluderEntity}.
 */
export function OccluderRegistry(options = {}) {
  this._filter = options.filter || isOccluderEntity;
  this._entries = new Map();
  this._candidates = new Map();
  this._collections = new Map();
  this._changed = new Event();
  this._version = 0;
  this._time = undefined;
  this._destroyed = false;

  this._descriptors = undefined;
  this._descriptorVersion = -1;
  this._descriptorTime = undefined;

  // Un modèle devient testable dès que les bornes de son glTF arrivent : sans
  // cette invalidation, il n'occulterait qu'au prochain changement d'entité.
  const registry = this;
  this._removeModelBoundsListener = onModelBoundsLoaded(function () {
    registry._invalidateDescriptors();
  });
}

/**
 * Oublie les descripteurs en cache et incrémente la version, pour que les lots
 * du rendu se reconstruisent au prochain `update`.
 *
 * Appelée quand les bornes glTF d'un modèle arrivent.
 *
 * @private
 */
OccluderRegistry.prototype._invalidateDescriptors = function () {
  if (this._destroyed) {
    return;
  }
  this._descriptors = undefined;
  this._descriptorVersion = -1;
  this._descriptorTime = undefined;
  this._version++;
};

/**
 * Événement émis quand la composition du registre change : `(registry, added,
 * removed, changed)`. `changed` liste les entités déjà enregistrées dont la
 * définition a changé.
 *
 * @memberof OccluderRegistry.prototype
 * @type {Event}
 * @readonly
 */
Object.defineProperty(OccluderRegistry.prototype, "changed", {
  get: function () {
    return this._changed;
  },
});

/**
 * Compteur incrémenté à chaque modification de la composition du registre.
 * Permet d’invalider les volumes mis en cache.
 *
 * @memberof OccluderRegistry.prototype
 * @type {number}
 * @readonly
 */
Object.defineProperty(OccluderRegistry.prototype, "version", {
  get: function () {
    return this._version;
  },
});

/**
 * Enregistre explicitement une entité comme occluder, sans appliquer le filtre
 * par défaut. Une entité déjà connue conserve son descripteur : la nouvelle
 * source (enregistrement explicite ou collection) est simplement ajoutée à sa
 * provenance. Deux entités distinctes partageant le même `id` sont refusées.
 *
 * @param {Entity} entity Entité à enregistrer.
 * @param {EntityCollection} [collection] Collection d’origine, si l’entité en
 *   provient d’une collection suivie.
 * @returns {boolean} true si le registre a changé.
 */
OccluderRegistry.prototype.add = function (entity, collection) {
  if (this._destroyed) {
    throw new Error("OccluderRegistry is destroyed.");
  }
  if (!defined(entity) || !defined(entity.id)) {
    throw new Error("add requires an entity with an `id`.");
  }
  this._assertNoCollision(entity);

  const existing = this._entries.get(entity.id);
  if (defined(existing)) {
    if (defined(collection)) {
      existing.collections.add(collection);
    } else {
      existing.explicit = true;
    }
    return false;
  }

  const entry = {
    entity: entity,
    collections: new Set(),
    explicit: !defined(collection),
    removeListener: undefined,
  };
  if (defined(collection)) {
    entry.collections.add(collection);
  }
  this._entries.set(entity.id, entry);

  if (defined(collection)) {
    // L’observation de l’entité est déjà assurée par la collection suivie.
    this._watchCandidate(entity, collection);
  } else {
    entry.removeListener = this._subscribe(entity);
  }

  this._version++;
  this._changed.raiseEvent(this, [entity], [], []);
  return true;
};

/**
 * Retire une entité du registre.
 *
 * @param {Entity} entity Entité à retirer.
 * @returns {boolean} true si le registre a changé.
 */
OccluderRegistry.prototype.remove = function (entity) {
  if (!defined(entity) || !defined(entity.id)) {
    return false;
  }
  return this._removeEntry(entity.id);
};

/**
 * Suit une `EntityCollection` : les entités qui passent le filtre sont
 * enregistrées, et toutes les entités de la collection sont observées. La
 * collection est validée entièrement avant tout abonnement : un identifiant
 * déjà porté par une autre entité, dans cette collection ou ailleurs dans le
 * registre, lève une `Error` sans modifier l'état.
 *
 * @param {EntityCollection} collection Collection à suivre.
 * @returns {boolean} true si la collection est nouvellement suivie.
 */
OccluderRegistry.prototype.addCollection = function (collection) {
  if (this._destroyed) {
    throw new Error("OccluderRegistry is destroyed.");
  }
  if (!defined(collection) || !defined(collection.collectionChanged)) {
    throw new Error("addCollection requires an EntityCollection.");
  }
  if (this._collections.has(collection)) {
    return false;
  }

  const values = collection.values || [];
  const seen = new Map();
  for (let i = 0; i < values.length; i++) {
    const entity = values[i];
    if (!defined(entity) || !defined(entity.id)) {
      continue;
    }
    if (seen.has(entity.id) && seen.get(entity.id) !== entity) {
      throw this._collisionError(entity.id);
    }
    seen.set(entity.id, entity);
    this._assertNoCollision(entity);
  }

  const removeListener = collection.collectionChanged.addEventListener(
    this._onCollectionChanged,
    this,
  );
  this._collections.set(collection, removeListener);

  for (let i = 0; i < values.length; i++) {
    this._consider(values[i], collection);
  }
  return true;
};

/**
 * Arrête de suivre une `EntityCollection` et retire les entités qui en
 * provenaient.
 *
 * @param {EntityCollection} collection Collection à oublier.
 * @returns {boolean} true si la collection était suivie.
 */
OccluderRegistry.prototype.removeCollection = function (collection) {
  if (!defined(collection) || !this._collections.has(collection)) {
    return false;
  }

  const removeListener = this._collections.get(collection);
  this._collections.delete(collection);
  if (typeof removeListener === "function") {
    removeListener();
  }

  const ids = this._idsFrom(collection);
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const entity = this._entries.get(id) || this._candidates.get(id);
    this._forgetInCollection(entity.entity, collection);
  }
  return true;
};

/**
 * Retire tous les occluders enregistrés et oublie les entités observées. Les
 * collections restent suivies pour les changements ultérieurs.
 *
 * @returns {number} Nombre d’entités retirées.
 */
OccluderRegistry.prototype.clear = function () {
  const ids = Array.from(this._entries.keys());
  for (let i = 0; i < ids.length; i++) {
    this._removeEntry(ids[i]);
  }

  const candidateIds = Array.from(this._candidates.keys());
  for (let i = 0; i < candidateIds.length; i++) {
    this._forgetCandidate(candidateIds[i]);
  }
  return ids.length;
};

/**
 * Indique si une entité est enregistrée.
 *
 * @param {Entity} entity Entité à vérifier.
 * @returns {boolean}
 */
OccluderRegistry.prototype.has = function (entity) {
  return defined(entity) && this._entries.has(entity.id);
};

/**
 * Liste les occluders enregistrés, dans l’ordre d’enregistrement.
 *
 * @param {Entity[]} [result] Tableau à réutiliser.
 * @returns {Entity[]}
 */
OccluderRegistry.prototype.getOccluders = function (result) {
  const occluders = defined(result) ? result : [];
  occluders.length = 0;
  this._entries.forEach(function (entry) {
    occluders.push(entry.entity);
  });
  return occluders;
};

/**
 * Nombre d’occluders enregistrés.
 *
 * @returns {number}
 */
OccluderRegistry.prototype.getCount = function () {
  return this._entries.size;
};

/**
 * Mémorise l’instant d’évaluation utilisé par les prochains volumes. Les
 * formes sont converties à la demande (P7.2) ; ce point d’entrée existe pour
 * que le visualizer et la requête partagent le même temps.
 *
 * @param {JulianDate} [time] Instant d’évaluation.
 */
OccluderRegistry.prototype.update = function (time) {
  this._time = time;
};

/**
 * Descripteurs géométriques des occluders enregistrés, mis en cache par
 * version et par instant.
 *
 * Les entités non affichées, indisponibles ou sans graphisme convertible sont
 * omises : un occluder sans descripteur ne produit aucun faux positif.
 *
 * @param {JulianDate} [time] Instant d’évaluation (défaut : dernier `update`).
 * @returns {object[]} Descripteurs acceptés par `segmentOccluder`.
 */
OccluderRegistry.prototype.getDescriptors = function (time) {
  const evaluationTime = defined(time) ? time : this._time;
  if (
    defined(this._descriptors) &&
    this._descriptorVersion === this._version &&
    this._descriptorTime === evaluationTime
  ) {
    return this._descriptors;
  }

  const descriptors = [];
  this._entries.forEach(function (entry) {
    const descriptor = entityToOccluder(entry.entity, evaluationTime);
    if (defined(descriptor)) {
      descriptors.push(descriptor);
    }
  });

  this._descriptors = descriptors;
  this._descriptorVersion = this._version;
  this._descriptorTime = evaluationTime;
  return descriptors;
};

/**
 * Instant d’évaluation mémorisé par le dernier appel à `update`.
 *
 * @returns {JulianDate|undefined}
 */
OccluderRegistry.prototype.getTime = function () {
  return this._time;
};

/**
 * Libère les abonnements du registre.
 */
OccluderRegistry.prototype.destroy = function () {
  if (this._destroyed) {
    return;
  }
  this._destroyed = true;

  this._collections.forEach(function (removeListener) {
    if (typeof removeListener === "function") {
      removeListener();
    }
  });
  this._collections.clear();

  this._entries.forEach(function (entry) {
    if (typeof entry.removeListener === "function") {
      entry.removeListener();
    }
  });
  this._entries.clear();

  this._candidates.forEach(function (candidate) {
    if (typeof candidate.removeListener === "function") {
      candidate.removeListener();
    }
  });
  this._candidates.clear();

  if (typeof this._removeModelBoundsListener === "function") {
    this._removeModelBoundsListener();
    this._removeModelBoundsListener = undefined;
  }

  this._descriptors = undefined;
  this._descriptorVersion = -1;
  this._descriptorTime = undefined;
};

/**
 * @returns {boolean} true si le registre est détruit.
 */
OccluderRegistry.prototype.isDestroyed = function () {
  return this._destroyed;
};

/**
 * Retire une collection de la provenance d'une entité. L'entité n'est oubliée
 * que si elle n'a plus d'autre collection et n'a pas été enregistrée
 * explicitement.
 *
 * @param {Entity} entity Entité concernée.
 * @param {EntityCollection} collection Collection à retirer.
 * @private
 */
OccluderRegistry.prototype._forgetInCollection = function (entity, collection) {
  if (!defined(entity) || !defined(entity.id)) {
    return;
  }
  const id = entity.id;
  const entry = this._entries.get(id);
  if (defined(entry)) {
    entry.collections.delete(collection);
    if (entry.collections.size === 0 && !entry.explicit) {
      this._removeEntry(id);
    }
  }
  const candidate = this._candidates.get(id);
  if (defined(candidate)) {
    candidate.collections.delete(collection);
    if (candidate.collections.size === 0) {
      this._forgetCandidate(id);
    }
  }
};

OccluderRegistry.prototype._idsFrom = function (collection) {
  const ids = [];
  this._entries.forEach(function (entry, id) {
    if (entry.collections.has(collection)) {
      ids.push(id);
    }
  });
  this._candidates.forEach(function (candidate, id) {
    if (candidate.collections.has(collection) && ids.indexOf(id) === -1) {
      ids.push(id);
    }
  });
  return ids;
};

OccluderRegistry.prototype._consider = function (entity, collection) {
  if (!defined(entity) || !defined(entity.id)) {
    return;
  }
  this._assertNoCollision(entity);
  this._watchCandidate(entity, collection);
  if (this._filter(entity)) {
    this.add(entity, collection);
  }
};

/**
 * Refuse deux entités distinctes partageant le même identifiant : le registre
 * indexant par `id`, une telle collision rendrait l'une des deux silencieusement
 * invisible.
 *
 * @param {Entity} entity Entité à vérifier.
 * @private
 */
OccluderRegistry.prototype._assertNoCollision = function (entity) {
  const entry = this._entries.get(entity.id);
  const candidate = this._candidates.get(entity.id);
  if (
    (defined(entry) && entry.entity !== entity) ||
    (defined(candidate) && candidate.entity !== entity)
  ) {
    throw this._collisionError(entity.id);
  }
};

OccluderRegistry.prototype._collisionError = function (id) {
  return new Error(
    'Deux entités distinctes partagent l’identifiant "' +
      String(id) +
      '" ; le registre d’occulteurs ne peut pas les distinguer.',
  );
};

OccluderRegistry.prototype._watchCandidate = function (entity, collection) {
  if (this._candidates.has(entity.id)) {
    this._candidates.get(entity.id).collections.add(collection);
    return;
  }
  this._candidates.set(entity.id, {
    entity: entity,
    collections: new Set([collection]),
    removeListener: this._subscribe(entity),
  });
};

OccluderRegistry.prototype._forgetCandidate = function (id) {
  const candidate = this._candidates.get(id);
  if (!defined(candidate)) {
    return;
  }
  this._candidates.delete(id);
  if (typeof candidate.removeListener === "function") {
    candidate.removeListener();
  }
};

OccluderRegistry.prototype._subscribe = function (entity) {
  const registry = this;
  const definitionChanged = entity.definitionChanged;
  if (
    !defined(definitionChanged) ||
    typeof definitionChanged.addEventListener !== "function"
  ) {
    return undefined;
  }

  return definitionChanged.addEventListener(function (changedEntity) {
    registry._onEntityDefinitionChanged(changedEntity);
  });
};

OccluderRegistry.prototype._onEntityDefinitionChanged = function (entity) {
  if (this._destroyed || !defined(entity)) {
    return;
  }

  const candidate = this._candidates.get(entity.id);
  const entry = this._entries.get(entity.id);

  if (defined(candidate)) {
    // Entité issue d’une collection suivie : sa présence suit le filtre.
    if (this._filter(entity)) {
      const collections = Array.from(candidate.collections);
      let added = false;
      if (collections.length === 0) {
        added = this.add(entity);
      } else {
        for (let i = 0; i < collections.length; i++) {
          if (this.add(entity, collections[i])) {
            added = true;
          }
        }
      }
      if (!added) {
        this._version++;
        this._changed.raiseEvent(this, [], [], [entity]);
      }
    } else {
      const collections = Array.from(candidate.collections);
      for (let i = 0; i < collections.length; i++) {
        this._forgetInCollection(entity, collections[i]);
      }
    }
    return;
  }

  if (defined(entry)) {
    this._version++;
    this._changed.raiseEvent(this, [], [], [entity]);
  }
};

OccluderRegistry.prototype._onCollectionChanged = function (
  collection,
  added,
  removed,
  changed,
) {
  if (this._destroyed) {
    return;
  }

  let i;
  for (i = 0; i < added.length; i++) {
    this._consider(added[i], collection);
  }
  for (i = 0; i < changed.length; i++) {
    const entity = changed[i];
    if (this._filter(entity)) {
      this._consider(entity, collection);
    } else {
      this._forgetInCollection(entity, collection);
    }
  }
  for (i = 0; i < removed.length; i++) {
    this._forgetInCollection(removed[i], collection);
  }
};

OccluderRegistry.prototype._removeEntry = function (id) {
  const entry = this._entries.get(id);
  if (!defined(entry)) {
    return false;
  }

  this._entries.delete(id);
  if (typeof entry.removeListener === "function") {
    entry.removeListener();
  }
  this._version++;
  this._changed.raiseEvent(this, [], [entry.entity], []);
  return true;
};
