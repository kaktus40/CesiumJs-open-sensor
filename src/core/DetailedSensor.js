import { getCesium } from "../cesium.js";

import {
  buildComputeSnapshot,
  snapshotFingerprint,
} from "./SensorComputeSnapshot.js";
import { createConicPattern, samplePattern } from "./SensorPattern.js";
import {
  computeSensorBounds,
  descriptorToLocal,
  filterCandidates,
} from "./SensorBounds.js";
import { createSpatialHashGrid, createAabbTree } from "./SpatialIndex.js";
import { meshContentFingerprint } from "./SensorMeshFingerprint.js";
import { segmentOccluderExcludingTangent } from "./RayTangency.js";
import { ellipsoidOcclusion } from "./SensorOcclusion.js";
import { resolveTargetPosition } from "./EntityAdapter.js";
import {
  AntennaDetailedSensor,
  ConicDetailedSensor,
  OmniDetailedSensor,
  RectangularDetailedSensor,
} from "./SensorTypes.js";

const Cesium = getCesium();
const {
  Cartesian3 = Cesium.Cartesian3,
  Color = Cesium.Color,
  Matrix4 = Cesium.Matrix4,
  defined = Cesium.defined,
} = Cesium;

const TWO_PI = 2.0 * Math.PI;
const EPSILON = 1e-9;

// Nombre maximal de frames où un snapshot GPU peut rester en attente avant
// le repli CPU définitif. Le calcul doit toujours publier un maillage.
const GPU_ATTENTE_MAX_FRAMES = 24;

/** Niveaux de détail du maillage de V (spec § 5.3). */
export const SENSOR_LOD = Object.freeze({
  0: Object.freeze({ clocks: 128, elevations: 32 }),
  1: Object.freeze({ clocks: 64, elevations: 16 }),
  2: Object.freeze({ clocks: 32, elevations: 8 }),
});

const scratchLocalDirection = new Cartesian3();
const scratchLocalTarget = new Cartesian3();
const scratchWorldPoint = new Cartesian3();
const scratchWorldDirection = new Cartesian3();
const scratchWorldTarget = new Cartesian3();
const scratchTarget = new Cartesian3();

function directionAt(clock, elevation, result) {
  const cosElevation = Math.cos(elevation);
  result.x = cosElevation * Math.cos(clock);
  result.y = cosElevation * Math.sin(clock);
  result.z = Math.sin(elevation);
  return result;
}

/**
 * Ramène un couple proche d'une frontière du motif juste à l'intérieur, pour
 * que le test point-dans-polygone inclue les directions sur l'axe ou sur un
 * bord. Les points franchement extérieurs ne sont pas déplacés.
 * @private
 */
function nudgeIntoPattern(pattern, clock, elevation) {
  const tolerance = 1e-5;
  const inset = 1e-9;
  let c = clock;
  let e = elevation;
  if (c < pattern.clockMin && pattern.clockMin - c <= tolerance) {
    c = pattern.clockMin + inset;
  } else if (c > pattern.clockMax && c - pattern.clockMax <= tolerance) {
    c = pattern.clockMax - inset;
  }
  if (e < pattern.elevationMin && pattern.elevationMin - e <= tolerance) {
    e = pattern.elevationMin + inset;
  } else if (
    e > pattern.elevationMax &&
    e - pattern.elevationMax <= tolerance
  ) {
    e = pattern.elevationMax - inset;
  }
  return { clock: c, elevation: e };
}

function resolvePattern(options) {
  if (defined(options.pattern)) {
    return options.pattern;
  }
  if (defined(options.conic)) {
    return createConicPattern(
      options.conic.elevationMin,
      options.conic.elevationMax,
    );
  }
  throw new Error("DetailedSensor requires `pattern` or `conic`.");
}

/**
 * Senseur détaillé : motif angulaire arbitraire, bornes zMin/zMax projetées
 * sur l'axe Z, enveloppe BDV cylindrique et volume V calculé sur CPU.
 *
 * Le calcul est paresseux et incrémental : `update(budgetMs)` avance le balayage
 * des faisceaux jusqu'à épuisement du budget, puis construit le maillage. Le
 * matériau reste invalide tant que toutes les directions n'ont pas été
 * traitées, ce qui permet à un manager de répartir 500 senseurs sur plusieurs
 * frames sans jamais renvoyer un volume partiel.
 *
 * @alias DetailedSensor
 * @constructor
 *
 * @param {object} [options]
 * @param {object} [options.pattern] Motif de {@link createSensorPattern}.
 * @param {object} [options.conic] Raccourci `{ elevationMin, elevationMax }`.
 * @param {number} [options.zMin=0] Borne inférieure projetée sur Z.
 * @param {number} [options.zMax] Borne supérieure projetée sur Z.
 * @param {Matrix4} [options.modelMatrix] Matricelocale → monde.
 * @param {number} [options.maxRadius] Plafond du rayon de la BDV.
 * @param {number} [options.lod=2] Niveau de détail initial (0, 1 ou 2).
 * @param {number} [options.timeBudgetMs=2] Budget par appel à `update`.
 * @param {number} [options.tangencyEpsilon=0.001] Décalage relatif utilisé pour
 *   rejeter les contacts rasants (0 désactive le filtrage).
 * @param {number} [options.cellSize] Taille de cellule de la grille spatiale.
 * @param {string|number} [options.id] Identifiant du senseur.
 * @param {boolean} [options.show=true] Visibilité du senseur ; `false` est
 *   traité comme un senseur masqué par `viewOf()` et le rendu.
 */
export function DetailedSensor(options = {}) {
  this.id = options.id;
  this.pattern = resolvePattern(options);
  this.zMin = defined(options.zMin) ? options.zMin : 0.0;
  this.zMax = options.zMax;
  this.modelMatrix = defined(options.modelMatrix)
    ? Matrix4.clone(options.modelMatrix)
    : Matrix4.clone(Matrix4.IDENTITY);
  this.inverseModelMatrix = Matrix4.clone(this.modelMatrix);
  if (!Matrix4.equals(this.modelMatrix, Matrix4.IDENTITY)) {
    this.inverseModelMatrix = Matrix4.inverse(this.modelMatrix, new Matrix4());
  }
  this.origin = Matrix4.getTranslation(this.modelMatrix, new Cartesian3());
  this.axis = Matrix4.getColumn(this.modelMatrix, 2, new Cartesian3());
  Cartesian3.normalize(this.axis, this.axis);

  this.bounds = computeSensorBounds(
    this.pattern,
    this.zMin,
    this.zMax,
    options.maxRadius,
  );
  this.cellSize = options.cellSize;
  this.timeBudgetMs = defined(options.timeBudgetMs)
    ? options.timeBudgetMs
    : 2.0;
  this.tangencyEpsilon = defined(options.tangencyEpsilon)
    ? options.tangencyEpsilon
    : 1e-3;
  this.show = options.show !== false;
  this.showVolume = options.showVolume !== false;
  this.showIntersection = options.showIntersection === true;
  this.color = defined(options.color)
    ? options.color
    : Color.WHITE.withAlpha(0.35);
  this.intersectionColor = defined(options.intersectionColor)
    ? options.intersectionColor
    : Color.WHITE.clone();
  this.intersectionWidth =
    defined(options.intersectionWidth) && options.intersectionWidth >= 0.0
      ? options.intersectionWidth
      : 5.0;

  this._lod = 2;
  this.lod = defined(options.lod) ? options.lod : 2;

  this._descriptors = [];
  this._terrainSampler = undefined;
  this._tiles3DSampler = undefined;
  this._occlusionOptions = {
    ellipsoid: true,
    terrain: false,
    tiles3D: false,
  };
  this._versions = Object.create(null);
  this._version = 0;
  this._meshVersion = -1;
  this._meshEmpreintes = new Map();
  this._meshVersionCounter = -1;
  this._dirty = true;
  this._scan = undefined;
  // Backend de calcul possédé par le SensorManager : aucune option publique,
  // aucun contexte GPU créé ici. Tant qu'il est absent, le producteur reste
  // intégralement CPU.
  this._computeBackend = undefined;
  this._computeFailure = undefined;
  this._computeCache = undefined;
  this._gpuPending = undefined;
  this._gpuFallbacks = 0;
  this._mesh = { positions: new Float32Array(0), indices: new Uint32Array(0) };
  // Publication CPU -> rendu : distances de premier hit sur la grille de V.
  // Aucun buffer n'est partagé avec Cesium : le volume encode ce tableau dans
  // sa propre texture, exactement comme il le fait pour l'horizon terrain.
  this._sceneHits = undefined;
  this._stats = {
    rays: 0,
    candidates: 0,
    computeMs: 0,
  };
  this._destroyed = false;
}

/**
 * Crée un senseur conique à partir du senseur de base, sans `new`.
 *
 * Les options sont celles de {@link ConicDetailedSensor} : `outerHalfAngle`
 * (et optionnellement `innerHalfAngle`) sont des demi-angles depuis +Z, en
 * radians. La conversion vers les élévations du motif est faite par le type
 * spécialisé ; `zMax` ou `maximumRadius` reste obligatoire.
 *
 * @param {object} options Options du senseur conique.
 * @returns {ConicDetailedSensor} Le senseur créé.
 */
DetailedSensor.conic = function (options) {
  return new ConicDetailedSensor(options);
};

/**
 * Crée un senseur rectangulaire à partir du senseur de base, sans `new`.
 *
 * Les options sont celles de {@link RectangularDetailedSensor} :
 * `xHalfAngle` et `yHalfAngle` sont des demi-angles depuis +Z, en radians.
 * La projection angulaire de la pyramide est construite par le type
 * spécialisé ; `zMax` ou `maximumRadius` reste obligatoire.
 *
 * @param {object} options Options du senseur rectangulaire.
 * @returns {RectangularDetailedSensor} Le senseur créé.
 */
DetailedSensor.rectangular = function (options) {
  return new RectangularDetailedSensor(options);
};

/**
 * Crée un senseur d'antenne secteur avec lobes, sans `new`.
 *
 * Les options sont celles de {@link AntennaDetailedSensor}. Les rapports de
 * lobes sont des facteurs de dimension angulaire, pas des gains radio. Quand
 * `modelMatrix` est absent, `azimuth` et `tilt` orientent l'axe +Z : un downtilt
 * négatif doit être exprimé par l'appelant via `modelMatrix` ou via
 * `π/2 + tilt` selon sa convention. Quand `modelMatrix` est fourni, il est
 * prioritaire et `azimuth` / `tilt` ne sont que des métadonnées.
 *
 * @param {object} options Options du senseur d'antenne.
 * @returns {AntennaDetailedSensor} Le senseur créé.
 */
DetailedSensor.antenna = function (options) {
  return new AntennaDetailedSensor(options);
};

/**
 * Crée un senseur omnidirectionnel, sans `new`.
 *
 * Le motif couvre tout l'azimut et une bande d'élévation autour du plan X-Y,
 * bornée par `verticalHalfAngle` (π/6 par défaut). `modelMatrix` reste
 * prioritaire sur `azimuth` et `tilt`.
 *
 * @param {object} options Options du senseur omnidirectionnel.
 * @returns {OmniDetailedSensor} Le senseur créé.
 */
DetailedSensor.omni = function (options) {
  return new OmniDetailedSensor(options);
};

Object.defineProperties(DetailedSensor.prototype, {
  lod: {
    get: function () {
      return this._lod;
    },
    set: function (value) {
      if (!Object.prototype.hasOwnProperty.call(SENSOR_LOD, value)) {
        throw new Error(`Unknown sensor LOD: ${value}.`);
      }
      if (this._lod !== value) {
        this._lod = value;
        this._invalidate();
      }
    },
  },
  dirty: {
    get: function () {
      return this._dirty;
    },
  },
  version: {
    get: function () {
      return this._version;
    },
  },
  stats: {
    get: function () {
      return this._stats;
    },
  },
});

DetailedSensor.prototype._invalidate = function () {
  if (this._destroyed) {
    return;
  }
  if (!this._dirty) {
    this._version++;
  }
  this._dirty = true;
  this._scan = undefined;
  // Une entrée a changé : le snapshot GPU en vol n'est plus publiable.
  if (this._gpuPending) {
    this._computeBackend?.cancel?.(this._gpuPending.jeton);
    this._gpuPending = undefined;
  }
  this._computeCache?.clear(this, this._lod);
};

/**
 * Remplace la liste des descripteurs d'occulteurs fournis par le manager.
 *
 * @param {object[]} descriptors Descripteurs monde de `OccluderRegistry`.
 */
DetailedSensor.prototype.setOccluders = function (descriptors) {
  this._descriptors = Array.isArray(descriptors) ? descriptors : [];
  this._invalidate();
};

/**
 * Injecte le sampler terrain issu de l'horizon map (P11.11a).
 *
 * Le contrat est `(apexWC, directionWC, maximumRadius) => distance | null`.
 * Le même sampler est utilisé par `update` (maillage) et `viewOf` : il n'existe
 * qu'une seule source de vérité pour le premier hit. Passer `undefined`
 * désactive l'occlusion terrain.
 *
 * @param {Function|undefined} sampler Sampler terrain, ou `undefined`.
 */
DetailedSensor.prototype.setTerrainSampler = function (sampler) {
  const next = typeof sampler === "function" ? sampler : undefined;
  if (this._terrainSampler === next) {
    return;
  }
  this._terrainSampler = next;
  this._invalidate();
};

/**
 * Carte d'horizon partagée avec le sampler terrain, quand elle est exposée.
 *
 * `createTerrainSampler` attache sa carte au sampler. Le rendu encode cette
 * même carte dans `u_maskTexture` (P11.11c) : le liseré GPU et le premier hit
 * CPU ne peuvent donc pas diverger.
 *
 * @returns {object|undefined} Carte d'horizon, ou `undefined`.
 */
DetailedSensor.prototype.getTerrainHorizonMap = function () {
  const sampler = this._terrainSampler;
  return sampler && defined(sampler.map) ? sampler.map : undefined;
};

/**
 * Injecte le sampler des proxies 3D Tiles fourni par le manager (P11.11b).
 *
 * Même contrat que le terrain et même passe que les occluders d'entités : le
 * premier hit est partagé par `update` et `viewOf`.
 *
 * @param {Function|undefined} sampler Sampler 3D Tiles, ou `undefined`.
 */
DetailedSensor.prototype.setTiles3DSampler = function (sampler) {
  const next = typeof sampler === "function" ? sampler : undefined;
  if (this._tiles3DSampler === next) {
    return;
  }
  this._tiles3DSampler = next;
  this._invalidate();
};

/**
 *Applique les trois booléens globaux du manager. Ils pilotent l'occlusion
 * ellipsoïde dans les requêtes issues du volume V.
 *
 * @param {object} options Table `{ ellipsoid, terrain, tiles3D }`.
 */
DetailedSensor.prototype.setOcclusionOptions = function (options) {
  if (!options) {
    return;
  }
  const next = {
    ellipsoid: options.ellipsoid !== false,
    terrain: options.terrain === true,
    tiles3D: options.tiles3D === true,
  };
  if (
    next.ellipsoid !== this._occlusionOptions.ellipsoid ||
    next.terrain !== this._occlusionOptions.terrain ||
    next.tiles3D !== this._occlusionOptions.tiles3D
  ) {
    this._occlusionOptions = next;
    this._invalidate();
  }
};

/**
 * Déclare les versions externes (entités, terrain, tuiles, ellipsoïde) dont
 * dépend V. Une version qui change invalide le cache.
 *
 * @param {object} versions Table `{ entities: n, terrain: n, tiles3D: n,
 *   ellipsoid: n }`.
 */
DetailedSensor.prototype.setVersions = function (versions) {
  if (!versions) {
    return;
  }
  let changed = false;
  Object.keys(versions).forEach(
    function (key) {
      if (this._versions[key] !== versions[key]) {
        changed = true;
      }
    }.bind(this),
  );
  if (changed) {
    this._versions = Object.assign(Object.create(null), versions);
    this._invalidate();
  }
};

DetailedSensor.prototype._beginScan = function () {
  const grid = samplePattern(this.pattern, SENSOR_LOD[this._lod]);
  const minimum = new Cartesian3(
    this.bounds.minimum.x,
    this.bounds.minimum.y,
    this.bounds.minimum.z,
  );
  const maximum = new Cartesian3(
    this.bounds.maximum.x,
    this.bounds.maximum.y,
    this.bounds.maximum.z,
  );

  const locals = [];
  const cellSize =
    this.cellSize > 0
      ? this.cellSize
      : Math.max(1.0, this.bounds.radius * 0.25);
  const spatialIndex = createSpatialHashGrid({ cellSize: cellSize });
  for (let i = 0; i < this._descriptors.length; i++) {
    const local = descriptorToLocal(
      this._descriptors[i],
      this.modelMatrix,
      this.inverseModelMatrix,
    );
    if (!local) {
      continue;
    }
    locals.push(local);
    const corner = local.radius;
    spatialIndex.insert(
      local,
      new Cartesian3(
        local.center.x - corner,
        local.center.y - corner,
        local.center.z - corner,
      ),
      new Cartesian3(
        local.center.x + corner,
        local.center.y + corner,
        local.center.z + corner,
      ),
    );
  }

  const broad = spatialIndex.query(minimum, maximum);
  const candidates = filterCandidates(this.bounds, broad);
  const treeEntries = candidates.map(function (candidate) {
    return {
      item: candidate,
      minimum: new Cartesian3(
        candidate.center.x - candidate.radius,
        candidate.center.y - candidate.radius,
        candidate.center.z - candidate.radius,
      ),
      maximum: new Cartesian3(
        candidate.center.x + candidate.radius,
        candidate.center.y + candidate.radius,
        candidate.center.z + candidate.radius,
      ),
    };
  });

  this._scan = {
    grid: grid,
    candidates: candidates,
    tree: createAabbTree(treeEntries),
    outerDistances: new Float64Array(
      grid.clocks.length * grid.elevations.length,
    ),
    // RG : distance normalisée sur 16 bits, B : famille du bloqueur, A : 255.
    sceneHitBytes: new Uint8Array(
      grid.clocks.length * grid.elevations.length * 4,
    ),
    // Le plus long rayon de la grille sert d'échelle fixe à l'encodage : la
    // texture stocke des distances locales absolues, pas des ratios par rayon.
    maximumDistance: this.zMax / Math.max(Math.sin(grid.elevations[0]), 1e-6),
    cursor: 0,
  };
  this._stats.candidates = candidates.length;
  this._stats.rays = 0;
};

/**
 * S'assure que la passe 1 (sélection des occulteurs candidats) a été faite.
 * Les requêtes issues de V peuvent réutiliser ce cache sans déclencher le
 * calcul complet du maillage, qui reste réservé à `update`.
 *
 * @returns {object|undefined} Contexte de balayage courant.
 * @private
 */
DetailedSensor.prototype._ensureScan = function () {
  if (this._destroyed) {
    return undefined;
  }
  if (!this._scan) {
    this._beginScan();
  }
  return this._scan;
};

/**
 * Premier occulteur touché par un faisceau, avec son descripteur.
 *
 * La géométrie est exactement celle utilisée par `update` pour découper V :
 * même grille de candidats, même BVH, même tolérance de tangence. Les samplers
 * terrain (P11.11a) et 3D Tiles (P11.11b) sont combinés avec les occulteurs de
 * la même passe. La requête `viewOf` et le maillage partagent donc une seule
 * source de vérité (spec § 9.6 et § 11).
 *
 * @param {Cartesian3} direction Direction locale unitaire du faisceau.
 * @param {number} maxT Distance locale maximale (plan `zMax`).
 * @param {string} [skipId] Identifiant de la cible, jamais son propre occulteur.
 * @returns {{distance: number, descriptor: object, kind: string}|null}
 * @private
 */
DetailedSensor.prototype._firstHitInfo = function (direction, maxT, skipId) {
  const scan = this._ensureScan();
  if (!scan) {
    return null;
  }
  const sensor = this;
  const target = Cartesian3.multiplyByScalar(direction, maxT, scratchTarget);
  let closest = Infinity;
  let closestDescriptor = null;
  let terrainDistance = null;
  let tiles3DDistance = null;
  const useTerrain =
    this._occlusionOptions.terrain &&
    typeof this._terrainSampler === "function";
  const useTiles3D =
    this._occlusionOptions.tiles3D &&
    typeof this._tiles3DSampler === "function";

  if (useTerrain || useTiles3D) {
    Matrix4.multiplyByPointAsVector(
      this.modelMatrix,
      direction,
      scratchWorldDirection,
    );
    if (
      Cartesian3.magnitudeSquared(scratchWorldDirection) >
      EPSILON * EPSILON
    ) {
      Cartesian3.normalize(scratchWorldDirection, scratchWorldDirection);
      Matrix4.multiplyByPoint(this.modelMatrix, target, scratchWorldTarget);
      const worldRadius = Cartesian3.distance(this.origin, scratchWorldTarget);
      if (worldRadius > 0.0) {
        const scale = maxT / worldRadius;
        if (useTerrain) {
          const hit = this._terrainSampler(
            this.origin,
            scratchWorldDirection,
            worldRadius,
          );
          if (Number.isFinite(hit) && hit >= 0.0 && hit < worldRadius) {
            terrainDistance = hit * scale;
          }
        }
        if (useTiles3D) {
          const hit = this._tiles3DSampler(
            this.origin,
            scratchWorldDirection,
            worldRadius,
          );
          if (Number.isFinite(hit) && hit >= 0.0 && hit < worldRadius) {
            tiles3DDistance = hit * scale;
          }
        }
      }
    }
  }

  function visit(candidate) {
    const descriptor = candidate.descriptor;
    if (defined(skipId) && descriptor && descriptor.id === skipId) {
      return;
    }
    const result = segmentOccluderExcludingTangent(
      Cartesian3.ZERO,
      target,
      descriptor,
      sensor.tangencyEpsilon,
    );
    if (result.hit) {
      const distance = result.t * maxT;
      if (distance < closest) {
        closest = distance;
        closestDescriptor = descriptor;
      }
    }
  }

  if (scan.tree) {
    scan.tree.raycast(Cartesian3.ZERO, direction, maxT, visit);
  } else {
    for (let i = 0; i < scan.candidates.length; i++) {
      visit(scan.candidates[i]);
    }
  }
  let samplerDistance = Infinity;
  let samplerKind = null;
  if (terrainDistance !== null && terrainDistance < samplerDistance) {
    samplerDistance = terrainDistance;
    samplerKind = "terrain";
  }
  if (tiles3DDistance !== null && tiles3DDistance < samplerDistance) {
    samplerDistance = tiles3DDistance;
    samplerKind = "tiles3D";
  }
  if (samplerKind !== null && samplerDistance < closest) {
    return { distance: samplerDistance, descriptor: null, kind: samplerKind };
  }
  return closest === Infinity
    ? null
    : {
        distance: closest,
        descriptor: closestDescriptor,
        kind: "entity",
      };
};

/**
 * Distance du premier hit, sans le descripteur (utilisé par le maillage).
 *
 * @param {Cartesian3} direction Direction locale unitaire.
 * @param {number} maxT Distance locale maximale.
 * @param {string} [skipId] Identifiant de la cible à exclure.
 * @returns {number|null}
 * @private
 */
DetailedSensor.prototype._firstHit = function (direction, maxT, skipId) {
  const info = this._firstHitInfo(direction, maxT, skipId);
  return info === null ? null : info.distance;
};

// Assemblage unique du maillage : les distances viennent soit du balayage
// CPU, soit du snapshot GPU publié au CPU. Le même chemin garantit une
// sémantique de publication et une version identiques dans les deux cas.
DetailedSensor.prototype._construireMaillage = function (grid, distances) {
  const clockCount = grid.clocks.length;
  const elevationCount = grid.elevations.length;
  const positions = [];
  const indices = [];
  const outerIndex = new Int32Array(clockCount * elevationCount);
  const innerIndex = new Int32Array(clockCount * elevationCount);
  const sensor = this;

  function pushPosition(direction, distance) {
    Cartesian3.multiplyByScalar(direction, distance, scratchLocalDirection);
    Matrix4.multiplyByPoint(
      sensor.modelMatrix,
      scratchLocalDirection,
      scratchWorldPoint,
    );
    positions.push(
      scratchWorldPoint.x,
      scratchWorldPoint.y,
      scratchWorldPoint.z,
    );
    return positions.length / 3 - 1;
  }

  for (let row = 0; row < elevationCount; row++) {
    const elevation = grid.elevations[row];
    const sinElevation = Math.sin(elevation);
    const tMin = this.zMin / sinElevation;
    for (let column = 0; column < clockCount; column++) {
      directionAt(grid.clocks[column], elevation, scratchLocalDirection);
      const tMax = this.zMax / sinElevation;
      const hit = distances[row * clockCount + column];
      const tOuter = Math.min(tMax, hit);
      outerIndex[row * clockCount + column] = pushPosition(
        scratchLocalDirection,
        tOuter,
      );
      innerIndex[row * clockCount + column] = pushPosition(
        scratchLocalDirection,
        tMin,
      );
    }
  }

  function quad(a, b, c, d) {
    indices.push(a, b, c, a, c, d);
  }

  for (let row = 0; row + 1 < elevationCount; row++) {
    for (let column = 0; column + 1 < clockCount; column++) {
      const cell = row * (clockCount - 1) + column;
      if (grid.mask[cell] !== 1) {
        continue;
      }
      const a = row * clockCount + column;
      const b = row * clockCount + column + 1;
      const c = (row + 1) * clockCount + column + 1;
      const d = (row + 1) * clockCount + column;

      quad(outerIndex[a], outerIndex[b], outerIndex[c], outerIndex[d]);
      quad(innerIndex[d], innerIndex[c], innerIndex[b], innerIndex[a]);

      const inside = function (r, col) {
        if (
          r < 0 ||
          r >= elevationCount - 1 ||
          col < 0 ||
          col >= clockCount - 1
        ) {
          return false;
        }
        return grid.mask[r * (clockCount - 1) + col] === 1;
      };
      if (!inside(row, column - 1)) {
        quad(outerIndex[a], innerIndex[a], innerIndex[d], outerIndex[d]);
      }
      if (!inside(row, column + 1)) {
        quad(outerIndex[b], outerIndex[c], innerIndex[c], innerIndex[b]);
      }
      if (!inside(row - 1, column)) {
        quad(outerIndex[d], innerIndex[d], innerIndex[c], outerIndex[c]);
      }
      if (!inside(row + 1, column)) {
        quad(outerIndex[a], outerIndex[b], innerIndex[b], innerIndex[a]);
      }
    }
  }

  const mesh = {
    positions: new Float32Array(positions),
    indices: new Uint32Array(indices),
    vertexCount: positions.length / 3,
    triangleCount: indices.length / 3,
  };
  return { mesh: mesh, empreinte: meshContentFingerprint(mesh) };
};

/**
 * Jeton de version stable d'une empreinte de contenu. Deux publications au
 * même contenu gardent la même version ; un contenu jamais vu obtient un jeton
 * nouveau. Le compteur n'est ni le numéro de frame ni `_version`.
 *
 * @param {string} empreinte Empreinte du maillage publié.
 * @returns {number} Jeton de version.
 * @private
 */
DetailedSensor.prototype._versionPourEmpreinte = function (empreinte) {
  let version = this._meshEmpreintes.get(empreinte);
  if (version === undefined) {
    version = ++this._meshVersionCounter;
    this._meshEmpreintes.set(empreinte, version);
  }
  return version;
};

DetailedSensor.prototype._appliquerMaillage = function (resultat) {
  this._mesh = resultat.mesh;
  this._meshVersion = this._versionPourEmpreinte(resultat.empreinte);
  this._dirty = false;
  return resultat.empreinte;
};

DetailedSensor.prototype._publierMaillage = function (grid, distances) {
  return this._appliquerMaillage(this._construireMaillage(grid, distances));
};

DetailedSensor.prototype._finalizeMesh = function () {
  const scan = this._scan;
  this._publierMaillage(scan.grid, scan.outerDistances);
  const grid = scan.grid;
  const basis = [
    Matrix4.getColumn(this.modelMatrix, 0, new Cartesian3()),
    Matrix4.getColumn(this.modelMatrix, 1, new Cartesian3()),
    Matrix4.getColumn(this.modelMatrix, 2, new Cartesian3()),
  ];
  this._sceneHits = {
    data: scan.sceneHitBytes,
    width: grid.clocks.length,
    height: grid.elevations.length,
    clockMin: grid.clocks[0],
    clockSpan: grid.clocks[grid.clocks.length - 1] - grid.clocks[0],
    elevationMin: grid.elevations[0],
    elevationSpan:
      grid.elevations[grid.elevations.length - 1] - grid.elevations[0],
    maximumDistance: scan.maximumDistance,
    worldScale: Math.max(Cartesian3.magnitude(basis[0]), 1e-6),
    basis: basis,
  };
  this._scan = undefined;
};

/**
 * Injecte le backend de calcul choisi par le manager. Méthode interne : aucun
 * senseur n'expose d'option de backend.
 *
 * @param {object|undefined} backend Backend possédé par le manager.
 * @private
 */
DetailedSensor.prototype._setComputeBackend = function (backend) {
  if (this._computeBackend !== backend && this._gpuPending) {
    this._computeBackend?.cancel?.(this._gpuPending.jeton);
    this._gpuPending = undefined;
  }
  this._computeBackend = backend;
};

/**
 * Installe le signal d'échec interne vers le manager. Le senseur ne choisit
 * jamais de backend : il prévient seulement que l'instance courante est
 * défaillante, pour que le manager applique le repli suivant.
 *
 * @param {Function|undefined} callback Signal `(instance) => void`.
 * @private
 */
DetailedSensor.prototype._setComputeFailure = function (callback) {
  this._computeFailure = typeof callback === "function" ? callback : undefined;
};

/**
 * Injecte le magasin de snapshots possédé par le manager. Méthode interne :
 * aucun contrat de cache n'est exposé dans l'API du senseur.
 *
 * @param {object|undefined} cache Cache `{ begin, publish, get, ... }`.
 * @private
 */
DetailedSensor.prototype._setComputeCache = function (cache) {
  this._computeCache = cache;
};

/**
 * Obtient le snapshot publié pour le LOD courant. Pendant une mise à jour,
 * l'ancien snapshot complet reste lisible avec `stale`/`inFlight` à true.
 *
 * @returns {object|undefined} Snapshot interne ou undefined.
 * @private
 */
DetailedSensor.prototype._computeSnapshotPublie = function () {
  return this._destroyed || !this._computeCache
    ? undefined
    : this._computeCache.get(this, this._lod);
};

/**
 * Prévient le manager que l'instance courante a échoué. L'instance est transmise
 * pour qu'un repli déjà appliqué par un autre senseur ne soit pas rejoué.
 *
 * @private
 */
DetailedSensor.prototype._signalerEchecCompute = function () {
  const instance = this._computeBackend;
  if (typeof this._computeFailure === "function" && instance) {
    this._computeFailure(instance);
  }
};

/**
 * Contrôle d'oracle avant publication : un échantillon de directions est
 * rejoué sur le producteur CPU avec la tolérance figée
 * `max(1e-3 m, 1e-5 × d_cpu)`. Toute divergence déclenche le repli CPU.
 *
 * @param {object} snapshot Snapshot soumis au GPU.
 * @param {Float32Array} distances Distances lues depuis le GPU.
 * @returns {boolean} true si l'échantillon est conforme.
 * @private
 */
DetailedSensor.prototype._oracleGpuConforme = function (snapshot, distances) {
  const directions = snapshot.directions;
  const pas = Math.max(1, Math.floor(snapshot.n / 8));
  for (let index = 0; index < snapshot.n; index += pas) {
    const base = index * 4;
    const direction = new Cartesian3(
      directions[base],
      directions[base + 1],
      directions[base + 2],
    );
    const tMax = directions[base + 3];
    const cpu = this._firstHit(direction, tMax);
    const gpu = distances[index];
    if (cpu === null || !Number.isFinite(cpu)) {
      if (gpu > 0.0) {
        return false;
      }
      continue;
    }
    if (!(gpu > 0.0)) {
      return false;
    }
    const tolerance = Math.max(1e-3, 1e-5 * cpu);
    if (Math.abs(gpu - cpu) > tolerance) {
      return false;
    }
  }
  return true;
};

/**
 * Tente une étape du chemin GPU. Le calcul est soumis sans attente, puis lu à
 * une frame ultérieure (publication N-1). Une version ou une empreinte
 * différente, une divergence d'oracle ou une erreur GPU ramènent au CPU.
 *
 * @returns {string} `indisponible`, `ineligible`, `en_attente`, `publie` ou `divergent`.
 * @private
 */
DetailedSensor.prototype._gpuUpdate = function () {
  const backend = this._computeBackend;
  if (
    !backend ||
    typeof backend.submit !== "function" ||
    typeof backend.read !== "function"
  ) {
    return "indisponible";
  }

  if (this._gpuPending) {
    const attente = this._gpuPending;
    let distances;
    try {
      distances = backend.read(attente.jeton);
    } catch {
      this._gpuPending = undefined;
      this._gpuFallbacks++;
      this._signalerEchecCompute();
      return "divergent";
    }
    if (!distances) {
      attente.frames++;
      if (attente.frames > GPU_ATTENTE_MAX_FRAMES) {
        this._gpuPending = undefined;
        backend.cancel?.(attente.jeton);
        this._gpuFallbacks++;
        this._signalerEchecCompute();
        return "divergent";
      }
      return "en_attente";
    }
    this._gpuPending = undefined;
    if (attente.version !== this._version || this._destroyed) {
      backend.cancel?.(attente.jeton);
      this._gpuFallbacks++;
      this._signalerEchecCompute();
      return "divergent";
    }
    const snapshotCourant = buildComputeSnapshot(
      this,
      this._scan,
      attente.snapshot.grid,
    );
    const empreinte = snapshotFingerprint(snapshotCourant);
    if (
      empreinte !== attente.snapshot.fingerprint ||
      !this._oracleGpuConforme(attente.snapshot, distances)
    ) {
      this._gpuFallbacks++;
      this._signalerEchecCompute();
      return "divergent";
    }

    const directions = attente.snapshot.directions;
    const outer = new Float64Array(attente.snapshot.n);
    for (let index = 0; index < outer.length; index++) {
      const tMax = directions[index * 4 + 3];
      const distance = distances[index];
      outer[index] = distance > 0.0 ? Math.min(tMax, distance) : tMax;
    }
    const resultat = this._construireMaillage(attente.snapshot.grid, outer);
    this._computeCache?.publish(
      this,
      attente.lod,
      attente.cacheAttente,
      outer,
      resultat.empreinte,
    );
    this._appliquerMaillage(resultat);
    return "publie";
  }

  const scan = this._ensureScan();
  if (!scan) {
    return "indisponible";
  }
  const snapshot = buildComputeSnapshot(this, scan, scan.grid);
  if (!snapshot.eligible) {
    return "ineligible";
  }
  let jeton;
  try {
    jeton = backend.submit(snapshot);
  } catch {
    this._gpuFallbacks++;
    this._signalerEchecCompute();
    return "divergent";
  }
  const lod = this._lod;
  const cacheAttente = this._computeCache?.begin(
    this,
    lod,
    snapshot,
    backend.niveau,
    this._versions,
  );
  this._gpuPending = {
    jeton,
    snapshot,
    version: this._version,
    frames: 0,
    lod,
    cacheAttente,
  };
  return "en_attente";
};

/**
 * Avance le calcul de V. Sans budget, le maillage est calculé en une seule
 * fois. Avec un budget, le balayage des faisceaux est repris là où il s'était
 * arrêté ; le maillage n'est publié qu'une fois complet.
 *
 * @param {number} [budgetMs] Budget temps pour cet appel (défaut :
 *   `timeBudgetMs`).
 * @returns {boolean} true si le maillage a été (re)calculé pendant cet appel.
 */
DetailedSensor.prototype.update = function (budgetMs) {
  if (this._destroyed || !this._dirty) {
    return false;
  }
  const started = performance.now();
  const etatGpu = this._gpuUpdate();
  if (etatGpu === "publie") {
    this._stats.computeMs = performance.now() - started;
    return true;
  }
  if (etatGpu === "en_attente") {
    this._stats.computeMs = performance.now() - started;
    return false;
  }

  const limit = defined(budgetMs) ? budgetMs : this.timeBudgetMs;
  if (!this._scan) {
    this._beginScan();
  }

  const scan = this._scan;
  const grid = scan.grid;
  const total = grid.clocks.length * grid.elevations.length;
  while (scan.cursor < total) {
    const row = Math.floor(scan.cursor / grid.clocks.length);
    const column = scan.cursor % grid.clocks.length;
    const elevation = grid.elevations[row];
    directionAt(grid.clocks[column], elevation, scratchLocalDirection);
    const tMax = this.zMax / Math.sin(elevation);
    const info = this._firstHitInfo(scratchLocalDirection, tMax);
    const hit = info === null ? null : info.distance;
    scan.outerDistances[scan.cursor] =
      hit === null ? tMax : Math.min(tMax, hit);
    const byteOffset = scan.cursor * 4;
    if (info !== null && hit < tMax) {
      const ratio = Math.max(0.0, Math.min(1.0, hit / scan.maximumDistance));
      const encoded = Math.round(ratio * 65535.0);
      scan.sceneHitBytes[byteOffset] = (encoded >> 8) & 0xff;
      scan.sceneHitBytes[byteOffset + 1] = encoded & 0xff;
      scan.sceneHitBytes[byteOffset + 2] =
        info.kind === "terrain" ? 2 : info.kind === "tiles3D" ? 3 : 1;
    } else {
      // Zéro : aucune décision de premier hit sur cette direction.
      scan.sceneHitBytes[byteOffset] = 0;
      scan.sceneHitBytes[byteOffset + 1] = 0;
      scan.sceneHitBytes[byteOffset + 2] = 0;
    }
    scan.sceneHitBytes[byteOffset + 3] = 255;
    scan.cursor++;
    this._stats.rays++;
    if (defined(limit) && limit >= 0 && performance.now() - started >= limit) {
      break;
    }
  }

  if (scan.cursor < total) {
    this._stats.computeMs = performance.now() - started;
    return false;
  }
  this._finalizeMesh();
  this._stats.computeMs = performance.now() - started;
  return true;
};

/**
 * Vue d'une cible depuis ce senseur, dérivée du même volume V que le maillage.
 *
 * Un point est dans V si sa direction locale appartient au motif et si sa
 * coordonnée Z est comprise entre `zMin` et `zMax`. Le premier occulteur est
 * obtenu par {@link _firstHitInfo} : il définit à la fois la distance à la
 * surface de V et l'éventuelle occultation de la ligne de vue. L'ellipsoïde
 * reste un test analytique séparé, piloté par les booléens du manager.
 *
 * @param {object|Cartesian3} target Entité, Primitive ou point monde.
 * @param {object} [options]
 * @param {JulianDate} [options.time] Instant d'évaluation des propriétés.
 * @param {Cartesian3} [options.inverseRadii] Inverses des rayons ellipsoïdiques.
 * @param {boolean} [options.includeOccludedVolume=false] Conserver les vues
 *   occultées.
 * @param {string} [options.targetId] Identifiant de la cible, exclu de ses
 *   propres occulteurs.
 * @returns {object|null} `{ sensor, distance, inVolume, occluded, occludedBy }`,
 *   ou `null` si la cible est hors de V.
 */
DetailedSensor.prototype.viewOf = function (target, options = {}) {
  if (this._destroyed || this.show === false) {
    return null;
  }
  const targetPos = resolveTargetPosition(target, options.time);
  if (!targetPos) {
    return null;
  }

  const localTarget = Matrix4.multiplyByPoint(
    this.inverseModelMatrix,
    targetPos,
    scratchLocalTarget,
  );
  const localDistance = Cartesian3.magnitude(localTarget);
  if (!(localDistance > EPSILON)) {
    return {
      sensor: this,
      distance: 0.0,
      inVolume: true,
      occluded: false,
      occludedBy: null,
    };
  }

  const direction = Cartesian3.divideByScalar(
    localTarget,
    localDistance,
    scratchLocalDirection,
  );
  const sinElevation = direction.z;
  if (!(sinElevation > EPSILON)) {
    return null; // sous le plan X-Y local : hors de V
  }
  let clock = Math.atan2(direction.y, direction.x);
  if (clock < 0.0) {
    clock += TWO_PI;
  }
  const elevation = Math.asin(Math.min(1.0, sinElevation));
  const sample = nudgeIntoPattern(this.pattern, clock, elevation);
  if (!this.pattern.contains(sample.clock, sample.elevation)) {
    return null;
  }

  const tMin = this.zMin / sinElevation;
  const tMax = this.zMax / sinElevation;
  const tolerance = 1e-6;
  if (localDistance < tMin - tolerance || localDistance > tMax + tolerance) {
    return null; // en deçà de zMin ou au-delà de zMax
  }

  const targetId = defined(options.targetId)
    ? options.targetId
    : defined(target) && typeof target === "object"
      ? target.id
      : undefined;
  const first = this._firstHitInfo(direction, tMax, targetId);
  const worldDistance = Cartesian3.distance(this.origin, targetPos);
  const scale = worldDistance / localDistance;
  const outerDistance = first === null ? tMax : Math.min(tMax, first.distance);
  const distance = outerDistance * scale;

  let occluded = false;
  let occludedBy = null;
  if (defined(options.inverseRadii) && this._occlusionOptions.ellipsoid) {
    const ellipsoid = ellipsoidOcclusion(
      this.origin,
      targetPos,
      options.inverseRadii,
      true,
    );
    if (ellipsoid.occluded) {
      occluded = true;
      occludedBy = {
        kind: "ellipsoid",
        id: null,
        distance: (ellipsoid.t === null ? 1.0 : ellipsoid.t) * worldDistance,
      };
    }
  }
  if (
    !occluded &&
    first !== null &&
    first.distance < localDistance - tolerance
  ) {
    occluded = true;
    occludedBy = {
      kind: first.kind || "entity",
      id: first.descriptor ? first.descriptor.id : null,
      distance: first.distance * scale,
    };
  }

  if (occluded && !options.includeOccludedVolume) {
    return null;
  }
  return {
    sensor: this,
    distance: distance,
    inVolume: true,
    occluded: occluded,
    occludedBy: occludedBy,
  };
};

/**
 * Dernier maillage complet de V, en coordonnées monde.
 *
 * @returns {object} `{ positions: Float32Array, indices: Uint32Array,
 *   vertexCount, triangleCount }`.
 */
DetailedSensor.prototype.getMesh = function () {
  return this._mesh;
};

/**
 * @returns {number} Version du maillage publié, ou -1 si aucun calcul n'a
 *   abouti.
 */
DetailedSensor.prototype.getMeshVersion = function () {
  return this._meshVersion;
};

/**
 * Champ CPU de premier hit publié pour le rendu, sur la même grille que V.
 * `@private` : aucun appelant public n'est nécessaire, seul le volume lit
 * cette publication pour construire sa texture interne.
 *
 * @returns {object|undefined} Publication `{ data, width, height, ... }`.
 */
DetailedSensor.prototype.getSceneHitPublication = function () {
  return this._sceneHits;
};

/**
 * Libère les références détenues par le senseur.
 */
DetailedSensor.prototype.destroy = function () {
  if (this._destroyed) {
    return;
  }
  this._destroyed = true;
  if (this._gpuPending) {
    this._computeBackend?.cancel?.(this._gpuPending.jeton);
    this._gpuPending = undefined;
  }
  this._computeBackend = undefined;
  this._computeFailure = undefined;
  this._descriptors = [];
  this._terrainSampler = undefined;
  this._tiles3DSampler = undefined;
  this._scan = undefined;
  this._sceneHits = undefined;
  this._mesh = { positions: new Float32Array(0), indices: new Uint32Array(0) };
  this._meshEmpreintes.clear();
};

DetailedSensor.prototype.isDestroyed = function () {
  return this._destroyed;
};
