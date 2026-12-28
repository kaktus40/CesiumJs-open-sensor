/**
 * Modèle de senseur V2 (GPGPU-First) : familles géométriques génériques
 * (`arbitrary`, `conic`, `rectangular`) et fabriques d'antennes RF couvrant
 * tous les modèles courants (`antenna`, `omni`, `beamforming` 5G, `parabolic`
 * FH/satellite, `bidirectional`, `yagi`, `cardioid`, `fromRadiationPattern`).
 *
 * Contrairement à la v1, `DetailedSensor` ne construit aucun maillage sur CPU :
 * il porte la définition géométrique, la pose `Float64`, les bornes BDV et
 * les drapeaux de fraîcheur consommés par `SensorVisibilityAtlas` et le rendu
 * GPU WebGL2.
 *
 * @module core/DetailedSensor
 */

import { getCesium } from "../cesium.js";
import { normalizeGainLut } from "../gpu/GainLutTexture.js";
import { computeSensorVolumeFromAtlas } from "../queries/SensorVolumeCalculator.js";
import { computeSensorBounds } from "./SensorBounds.js";
import {
  ATLAS_PROJECTION,
  SENSOR_TYPE,
  createAntennaSensor,
  createBeamformingSensor,
  createBidirectionalSensor,
  createCardioidSensor,
  createConicSensor,
  createDomeSensor,
  createEllipticalSensor,
  createFanBeamSensor,
  createLidarSensor,
  createOmniSensor,
  createParabolicSensor,
  createRadiationPatternSensor,
  createRectangularSensor,
  createScanningPair,
  createTorusSensor,
  createYagiSensor,
  resolveZBounds,
} from "./SensorFactories.js";
import { createConicPattern } from "./SensorPattern.js";

export { ATLAS_PROJECTION, SENSOR_TYPE };

const TWO_PI = 2.0 * Math.PI;
const POLAR_ELEVATION = 1e-6;
const EPSILON = 1e-9;

function resolveProjection(explicitProjection, pattern) {
  if (explicitProjection !== undefined && explicitProjection !== null) {
    if (
      explicitProjection !== ATLAS_PROJECTION.ANGULAR &&
      explicitProjection !== ATLAS_PROJECTION.OCTAHEDRAL
    ) {
      throw new Error(`Unknown atlas projection: ${explicitProjection}.`);
    }
    return explicitProjection;
  }
  if (
    pattern &&
    (pattern.elevationMin <= 0.0 ||
      (pattern.elevationMin <= POLAR_ELEVATION * 10.0 &&
        pattern.clockSpan >= TWO_PI - 1e-4))
  ) {
    return ATLAS_PROJECTION.OCTAHEDRAL;
  }
  return ATLAS_PROJECTION.ANGULAR;
}

/**
 * Senseur détaillé V2 (GPGPU-First).
 */
export class DetailedSensor {
  /**
   * @param {object} options
   * @param {object} [options.pattern] Motif issu de `createSensorPattern`.
   * @param {object} [options.conic] Raccourci `{ elevationMin, elevationMax }`.
   * @param {number} [options.zMin=0] Borne inférieure projetée sur +Z.
   * @param {number} [options.zMax] Borne supérieure projetée sur +Z.
   * @param {number} [options.maximumRadius] Alias de `zMax`.
   * @param {Matrix4} [options.modelMatrix] Pose locale → monde ECEF.
   * @param {number} [options.maxRadius] Plafond optionnel du rayon de la BDV.
   * @param {number} [options.lod=2] Palier d'atlas initial (`0`=256, `1`=128, `2`=64).
   * @param {number} [options.tangencyEpsilon=1e-3] Tolérance de rejet rasant.
   * @param {number} [options.attenuationRadius=0] Rayon `r0` d'atténuation `r²` (`0`=désactivé).
   * @param {number} [options.weight=1.0] Generic scalar reference intensity / baseline for weighted deferred field modes (`WEIGHTED_MAX` / `WEIGHTED_SUM`).
   * @param {number} [options.falloffExponent=2.0] Generic distance-decay exponent (power-law exponent or log10 slope when `falloffScale === "log"`).
   * @param {number} [options.falloffRefDist=1.0] Positive reference distance `r0` in meters for weighted field falloff.
   * @param {number} [options.occludedTransmission=0.0] Occluded transmission factor `[0..1]` (or additive log penalty when `falloffScale === "log"`); `0.0` means strict blocking.
   * @param {number} [options.angularFalloff=0.0] Smooth angular lobe roll-off exponent from beam center toward pattern edges (`0.0` = sharp `tex.inPattern` cutoff).
   * @param {number} [options.mediaAttenuationPerMeter=0.0] Optional Beer-Lambert attenuation coefficient (`m^-1`) applied in `DEFAULT_FIELD_EVALUATOR` when an `attenuationGrid` is attached (`0.0` = disabled).
   * @param {number} [options.userData=0.0] Generic per-emitter `f32` scalar forwarded to `OpenSensorFieldSample.userData` (`0.0` default, ignored by `DEFAULT_FIELD_EVALUATOR`).
   * @param {number} [options.userData2=0.0] Second generic per-emitter `f32` scalar forwarded to `OpenSensorFieldSample.userData2` (`0.0` default, ignored by `DEFAULT_FIELD_EVALUATOR`).
   * @param {object} [options.gainLut] Optional continuous H/V angular gain LUT (`{horizontal, vertical, mode}`, `360`-sample `R32F` texture, identical across WebGPU, WebGL2, and CPU).
   * @param {"angular"|"octahedral"} [options.projection] Projection de page dans le Méga-Atlas (`"angular"` par défaut, `"octahedral"` pour 360° sans couture).
   */
  constructor(options = {}) {
    const Cesium = getCesium();
    const { Cartesian3, Color, Matrix4 } = Cesium;

    if (options.pattern) {
      this.pattern = options.pattern;
    } else if (options.conic) {
      this.pattern = createConicPattern(
        options.conic.elevationMin,
        options.conic.elevationMax,
      );
    } else {
      throw new Error("DetailedSensor requires `pattern` or `conic`.");
    }

    const { zMin, zMax } = resolveZBounds(options);
    this.id = options.id;
    this.type = options._type || SENSOR_TYPE.ARBITRARY;
    this.projection = resolveProjection(
      options.projection !== undefined
        ? options.projection
        : options._projection,
      this.pattern,
    );
    this.zMin = zMin;
    this.zMax = zMax;
    this.maximumRadius = options.maximumRadius;

    this.bounds = computeSensorBounds(
      this.pattern,
      this.zMin,
      this.zMax,
      options.maxRadius,
    );

    this.modelMatrix = options.modelMatrix
      ? Matrix4.clone(options.modelMatrix)
      : Matrix4.clone(Matrix4.IDENTITY);
    this.inverseModelMatrix = Matrix4.clone(Matrix4.IDENTITY);
    this.origin = new Cartesian3();
    this.axis = new Cartesian3(0.0, 0.0, 1.0);
    this._syncPoseDerived();

    const lod = options.lod !== undefined ? options.lod : 2;
    if (lod !== 0 && lod !== 1 && lod !== 2) {
      throw new Error(`Unknown sensor LOD / atlas tier: ${lod}.`);
    }
    this._lod = lod;

    this.tangencyEpsilon =
      options.tangencyEpsilon !== undefined ? options.tangencyEpsilon : 1e-3;
    this.show = options.show !== false;
    this.showVolume = options.showVolume !== false;
    this.showIntersection = options.showIntersection === true;
    this.color = options.color
      ? Color.clone(options.color)
      : Color.WHITE.withAlpha(0.35);
    this.intersectionColor = options.intersectionColor
      ? Color.clone(options.intersectionColor)
      : Color.WHITE.clone();
    this.intersectionWidth =
      options.intersectionWidth !== undefined &&
      options.intersectionWidth >= 0.0
        ? options.intersectionWidth
        : 5.0;
    this.attenuationRadius =
      Number.isFinite(options.attenuationRadius) &&
      options.attenuationRadius > 0.0
        ? options.attenuationRadius
        : 0.0;
    this.weight = Number.isFinite(options.weight) ? options.weight : 1.0;
    this.falloffExponent = Number.isFinite(options.falloffExponent)
      ? Math.max(0.0, options.falloffExponent)
      : 2.0;
    this.falloffRefDist =
      Number.isFinite(options.falloffRefDist) && options.falloffRefDist > 0.0
        ? options.falloffRefDist
        : 1.0;
    this.occludedTransmission = Number.isFinite(options.occludedTransmission)
      ? Math.max(0.0, options.occludedTransmission)
      : 0.0;
    this.angularFalloff = Number.isFinite(options.angularFalloff)
      ? Math.max(0.0, options.angularFalloff)
      : 0.0;
    this.mediaAttenuationPerMeter = Number.isFinite(
      options.mediaAttenuationPerMeter,
    )
      ? Math.max(0.0, options.mediaAttenuationPerMeter)
      : 0.0;
    this.userData = Number.isFinite(options.userData) ? options.userData : 0.0;
    this.userData2 = Number.isFinite(options.userData2)
      ? options.userData2
      : 0.0;
    this.gainLut = normalizeGainLut(options.gainLut);

    this._version = 1;
    this._dirty = true;
    this._manager = null;
    this._destroyed = false;
  }

  _syncPoseDerived() {
    const { Cartesian3, Matrix4 } = getCesium();
    if (Matrix4.equals(this.modelMatrix, Matrix4.IDENTITY)) {
      Matrix4.clone(Matrix4.IDENTITY, this.inverseModelMatrix);
    } else {
      Matrix4.inverse(this.modelMatrix, this.inverseModelMatrix);
    }
    Matrix4.getTranslation(this.modelMatrix, this.origin);
    Matrix4.getColumn(this.modelMatrix, 2, this.axis);
    if (Cartesian3.magnitudeSquared(this.axis) > EPSILON * EPSILON) {
      Cartesian3.normalize(this.axis, this.axis);
    }
  }

  get lod() {
    return this._lod;
  }

  set lod(value) {
    if (value !== 0 && value !== 1 && value !== 2) {
      throw new Error(`Unknown sensor LOD / atlas tier: ${value}.`);
    }
    if (this._lod !== value) {
      this._lod = value;
      this.markDirty();
    }
  }

  get version() {
    return this._version;
  }

  get dirty() {
    return this._dirty;
  }

  /**
   * Met à jour en place la pose monde du senseur sans recréer l'objet.
   *
   * @param {Matrix4} modelMatrix Nouvelle matrice locale → monde.
   */
  setModelMatrix(modelMatrix) {
    if (this._destroyed || !modelMatrix) {
      return;
    }
    const { Matrix4 } = getCesium();
    if (Matrix4.equals(this.modelMatrix, modelMatrix)) {
      return;
    }
    Matrix4.clone(modelMatrix, this.modelMatrix);
    this._syncPoseDerived();
    this.markDirty();
  }

  markDirty() {
    if (this._destroyed) {
      return;
    }
    this._version++;
    this._dirty = true;
  }

  clearDirty() {
    this._dirty = false;
  }

  /**
   * Requête unitaire asynchrone : évalue la visibilité d'une position monde
   * `target` depuis ce senseur en exécutant le pipeline GPGPU du
   * `SensorManager` (ou un test géométrique autonome si le senseur n'est pas
   * attaché à un gestionnaire).
   *
   * @param {{x: number, y: number, z: number}} target Position monde ECEF.
   * @param {object} [options]
   * @param {string|number|null} [options.targetId] Identifiant auto-exclu.
   * @param {boolean} [options.includeHidden=false]
   * @param {boolean} [options.includeOccludedVolume=false]
   * @param {boolean} [options.flushDirty=true]
   * @param {object} [options.time]
   * @param {"webgpu"|"webgl2"|"cpu"} [options.forceBackend]
   * @returns {Promise<object|null>} Résultat `{ sensor, distance, inVolume, occluded, occludedBy, occludedKind, hitDistance, backend }` ou `null`.
   */
  async viewOf(target, options = {}) {
    if (this._destroyed || !target) {
      return null;
    }
    if (this._manager && !this._manager.isDestroyed()) {
      return this._manager.querySensorPoint(this, target, options);
    }
    if (!this.show && !options.includeHidden) {
      return null;
    }
    const rx = target.x - this.origin.x;
    const ry = target.y - this.origin.y;
    const rz = target.z - this.origin.z;
    const inv = this.inverseModelMatrix;
    const lx = inv[0] * rx + inv[4] * ry + inv[8] * rz;
    const ly = inv[1] * rx + inv[5] * ry + inv[9] * rz;
    const lz = inv[2] * rx + inv[6] * ry + inv[10] * rz;
    const dist = Math.hypot(lx, ly, lz);
    if (!(dist > 1e-4) || dist > this.bounds.maxDistance) {
      return null;
    }
    const isOct = this.projection === ATLAS_PROJECTION.OCTAHEDRAL;
    if (!isOct && (lz < this.zMin || lz > this.zMax)) {
      return null;
    }
    const elev = Math.asin(Math.max(-1.0, Math.min(1.0, lz / dist)));
    const clk = Math.atan2(ly, lx);
    if (!this.pattern.contains(clk, elev)) {
      return null;
    }
    return {
      sensor: this,
      distance: dist,
      inVolume: true,
      occluded: false,
      occludedBy: null,
      occludedKind: 0,
      hitDistance: NaN,
    };
  }

  /**
   * Computes theoretical, visible (unoccluded), and occluded sensor volumes
   * (in m³). Delegates to the attached `SensorManager` to account for GPU
   * occlusion in the Mega-Atlas.
   *
   * @param {object} [options]
   * @param {number} [options.resolution=64] Quadrature resolution when standalone.
   * @returns {Promise<object|null>}
   */
  async computeVolume(options = {}) {
    if (this._destroyed) {
      return null;
    }
    if (this._manager && !this._manager.isDestroyed()) {
      return this._manager.computeSensorVolume(this, options);
    }
    return computeSensorVolumeFromAtlas(this, null, options.resolution || 64);
  }

  /**
   * Samples a vertical elevation + RF Fresnel profile slice from this sensor's
   * origin along any local ENU azimuth (`0..359` degrees).
   *
   * @param {object} [options]
   * @param {number} [options.azimuthDeg=0] Local ENU azimuth in degrees (`0`=North, `90`=East).
   * @param {number} [options.elevationDeg=0] Elevation angle in degrees.
   * @param {number} [options.rangeM] Slice range in meters (defaults to `min(zMax, 50000)`).
   * @param {number} [options.samples=24] Number of profile samples (`>= 2`).
   * @param {number|null} [options.frequencyGhz=null] Optional RF frequency in GHz for Fresnel clearance.
   * @param {number} [options.kFactor=1] Earth-curvature refraction factor (`1` optical, `4/3` RF).
   * @param {number} [options.fresnelClearanceRatio=0.6] Required Fresnel zone fraction.
   * @param {object|null} [options.manager] Optional `SensorManager` override.
   * @returns {Promise<object|null>}
   */
  async sampleElevationProfile(options = {}) {
    if (this._destroyed) {
      return null;
    }
    const m = this.modelMatrix;
    const origin = { x: m[12], y: m[13], z: m[14] };
    const defaultRange = Number.isFinite(this.zMax)
      ? Math.min(this.zMax, 50000)
      : 5000;
    const { sampleAzimuthElevationProfile } =
      await import("../queries/LineOfSightAnalysis.js");
    return sampleAzimuthElevationProfile(origin, {
      ...options,
      rangeM: options.rangeM ?? defaultRange,
      manager: options.manager || this._manager || null,
    });
  }

  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._dirty = false;
    this._manager = null;
  }

  isDestroyed() {
    return this._destroyed;
  }

  /**
   * Crée un senseur conique (`outerHalfAngle` et `innerHalfAngle` depuis +Z).
   */
  static conic(options = {}) {
    return createConicSensor(DetailedSensor, options);
  }

  /**
   * Crée un senseur pyramidal rectangulaire (`xHalfAngle`, `yHalfAngle`).
   */
  static rectangular(options = {}) {
    return createRectangularSensor(DetailedSensor, options);
  }

  /**
   * Creates a smooth elliptical cone sensor (`xHalfAngle`, `yHalfAngle`).
   */
  static elliptical(options = {}) {
    return createEllipticalSensor(DetailedSensor, options);
  }

  /**
   * Creates a fan-beam / SAR radar swath sensor (`horizontalHalfAngle`,
   * `verticalHalfAngle`, `innerVerticalHalfAngle`).
   */
  static fanBeam(options = {}) {
    return createFanBeamSensor(DetailedSensor, options);
  }

  /**
   * Alias for `DetailedSensor.fanBeam(options)` for SAR radar imagery.
   */
  static sar(options = {}) {
    return createFanBeamSensor(DetailedSensor, options);
  }

  /**
   * Creates a 360° or sectorial torus sensor spanning `[elevationMin, elevationMax]`
   * around the equatorial plane (compatible with `TorusSensor` / `agi_torusSensor`).
   */
  static torus(options = {}) {
    return createTorusSensor(DetailedSensor, options);
  }

  /**
   * Creates a 3D LiDAR sensor (`360°` or sector × `[-lowerHalfAngle, +upperHalfAngle]`).
   */
  static lidar(options = {}) {
    return createLidarSensor(DetailedSensor, options);
  }

  /**
   * Creates a hemispherical, wide-angle, or full-sphere dome sensor
   * (`outerHalfAngle` in `(0, π]`, octahedral projection).
   */
  static dome(options = {}) {
    return createDomeSensor(DetailedSensor, options);
  }

  /**
   * Creates a coupled Field-of-Regard (`fieldOfRegard`) + animated
   * Field-of-View (`fieldOfView`) scanning pair for radars or gimbals.
   */
  static scanningPair(options = {}) {
    return createScanningPair(DetailedSensor, options);
  }

  /**
   * Crée un senseur d'antenne secteur multi-lobes.
   */
  static antenna(options = {}) {
    return createAntennaSensor(DetailedSensor, options);
  }

  /**
   * Crée un émetteur omnidirectionnel 360° (projection octaédrique dans l'atlas).
   */
  static omni(options = {}) {
    return createOmniSensor(DetailedSensor, options);
  }

  /**
   * Crée une antenne active 5G à faisceau orientable (*Massive MIMO / AESA*)
   * modélisée par son **gabarit enveloppe balayant les orientations maximales**
   * (dépointage azimutal `±maxHorizontalScan`, dépointage vertical asymétrique
   * haut/bas + demi-ouverture du faisceau élémentaire).
   *
   * @param {object} [options]
   * @param {number} [options.azimuth=0] Azimut mécanique du panneau (rad).
   * @param {number} [options.tilt] Inclinaison mécanique de référence (rad, défaut `85°`).
   * @param {number} [options.maxHorizontalScan] Dépointage azimutal maximal `±` (rad, défaut `60°`).
   * @param {number} [options.maxVerticalScanUp] Dépointage vertical haut maximal (rad, défaut `10°`).
   * @param {number} [options.maxVerticalScanDown] Dépointage vertical bas maximal (rad, défaut `20°`).
   * @param {number} [options.beamHorizontalHalfAngle] Demi-largeur H du faisceau élémentaire (rad, défaut `6°`).
   * @param {number} [options.beamVerticalHalfAngle] Demi-largeur V du faisceau élémentaire (rad, défaut `4°`).
   * @param {number} [options.frontToBackRatio=0.15] Lobe arrière résiduel (`0` = aucun).
   */
  static beamforming(options = {}) {
    return createBeamformingSensor(DetailedSensor, options);
  }

  /**
   * Crée une antenne parabolique / faisceau hertzien (FH) / station satellite :
   * faisceau pinceau étroit orientable par `(azimuth, tilt)` ou directement en
   * point-à-point `(origin, target)`.
   *
   * @param {object} [options]
   * @param {object} [options.origin] Position `Cartesian3` de l'émetteur (mode point-à-point).
   * @param {object} [options.target] Position `Cartesian3` du récepteur (oriente automatiquement et fixe `zMax = distance` si absent).
   * @param {number} [options.azimuth=0] Azimut de visée (rad).
   * @param {number} [options.tilt=0] Élévation de visée (rad, `[-π/2, π/2]`, `0` = horizontal).
   * @param {number} [options.beamHalfAngle] Demi-angle d'ouverture du faisceau principal (rad, défaut `2°`).
   * @param {number} [options.halfAngle] Alias de `beamHalfAngle`.
   * @param {number} [options.sideLobeHalfAngle=0] Demi-angle optionnel d'un anneau de débordement concentrique (rad).
   * @param {number} [options.frontToBackRatio=0] Ratio optionnel de lobe arrière.
   */
  static parabolic(options = {}) {
    return createParabolicSensor(DetailedSensor, options);
  }

  /**
   * Crée une antenne bi-directionnelle (dos-à-dos en tunnel / voie ferrée /
   * autoroute ou double faisceau en V) en un seul senseur octaédrique 360°.
   *
   * @param {object} [options]
   * @param {number} [options.azimuth=0] Azimut du premier lobe (rad).
   * @param {number} [options.tilt] Inclinaison (rad, défaut `85°`).
   * @param {number} [options.horizontalHalfAngle] Demi-ouverture H de chaque lobe (rad, défaut `35°`).
   * @param {number} [options.verticalHalfAngle] Demi-ouverture V de chaque lobe (rad, défaut `25°`).
   * @param {number} [options.lobeSeparation=Math.PI] Écart angulaire entre les 2 lobes (`π` = 180° dos-à-dos).
   * @param {number} [options.backLobeScale=1.0] Facteur d'échelle du second lobe `(0, 1]`.
   */
  static bidirectional(options = {}) {
    return createBidirectionalSensor(DetailedSensor, options);
  }

  /**
   * Crée une antenne Yagi / log-périodique (faisceau directif plus étroit,
   * lobes secondaires multiples et lobe arrière prononcé).
   *
   * @param {object} [options]
   * @param {number} [options.azimuth=0] Azimut principal (rad).
   * @param {number} [options.tilt] Inclinaison (rad, défaut `85°`).
   * @param {number} [options.horizontalHalfAngle] Demi-ouverture H (rad, défaut `22.5°`).
   * @param {number} [options.verticalHalfAngle] Demi-ouverture V (rad, défaut `22.5°`).
   * @param {number} [options.sideLobeCount=2] Nombre de paires de lobes secondaires.
   * @param {number} [options.sideLobeRatio=0.35] Ratio de taille des lobes secondaires.
   * @param {number} [options.frontToBackRatio=0.3] Ratio du lobe arrière.
   */
  static yagi(options = {}) {
    return createYagiSensor(DetailedSensor, options);
  }

  /**
   * Crée une antenne cardioïde / directive très large (> 180° avec encoche
   * arrière, typique FM / DAB+ / TNT côtière ou frontalière) en projection
   * octaédrique 360°.
   *
   * @param {object} [options]
   * @param {number} [options.azimuth=0] Direction du maximum de rayonnement (rad).
   * @param {number} [options.tilt] Inclinaison (rad, défaut `85°`).
   * @param {number} [options.horizontalHalfAngle] Demi-ouverture azimutale dans `(0, π)` (rad, défaut `120°`).
   * @param {number} [options.verticalHalfAngle] Demi-ouverture verticale maximale (rad, défaut `25°`).
   */
  static cardioid(options = {}) {
    return createCardioidSensor(DetailedSensor, options);
  }

  /**
   * Construit un senseur à partir d'un diagramme de rayonnement constructeur
   * mesuré H + V (ex. issu d'un fichier MSI / Planet / NSMA parsé par
   * l'application appelante).
   *
   * Accepte indifféremment les atténuations signées négatives (`-3` dB) ou
   * positives en perte (`+3` dB) : un échantillon appartient au gabarit si
   * `|attenuationDb| <= |cutoffDb|`.
   *
   * @param {object} options
   * @param {Array<{angle: number, attenuationDb: number}>} options.horizontalPattern
   *   Coupe horizontale (angles en radians, `0 dB` = gain maximal).
   * @param {Array<{angle: number, attenuationDb: number}>} options.verticalPattern
   *   Coupe verticale (angles en radians, `0 dB` = gain maximal).
   * @param {number} [options.cutoffDb=-3] Seuil d'atténuation (dB) définissant l'enveloppe.
   * @param {number} [options.azimuth=0] Azimut de référence (rad).
   * @param {number} [options.tilt] Inclinaison de référence (rad, défaut `85°`).
   */
  static fromRadiationPattern(options = {}) {
    return createRadiationPatternSensor(DetailedSensor, options);
  }
}
