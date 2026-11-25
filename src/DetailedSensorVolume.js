import { getCesium } from "./cesium.js";

const Cesium = getCesium();
const {
  Appearance = Cesium.Appearance,
  BoundingSphere = Cesium.BoundingSphere,
  Cartesian2 = Cesium.Cartesian2,
  Cartesian3 = Cesium.Cartesian3,
  Cartesian4 = Cesium.Cartesian4,
  ColorGeometryInstanceAttribute = Cesium.ColorGeometryInstanceAttribute,
  ComponentDatatype = Cesium.ComponentDatatype,
  defined = Cesium.defined,
  Geometry = Cesium.Geometry,
  GeometryAttribute = Cesium.GeometryAttribute,
  GeometryInstance = Cesium.GeometryInstance,
  Matrix4 = Cesium.Matrix4,
  PixelDatatype = Cesium.PixelDatatype,
  PixelFormat = Cesium.PixelFormat,
  Primitive = Cesium.Primitive,
  PrimitiveType = Cesium.PrimitiveType,
  RenderState = Cesium.RenderState,
  Sampler = Cesium.Sampler,
  Texture = Cesium.Texture,
  TextureMagnificationFilter = Cesium.TextureMagnificationFilter,
  TextureMinificationFilter = Cesium.TextureMinificationFilter,
  TextureWrap = Cesium.TextureWrap,
} = Cesium;

import {
  createOccluderUniformArrays,
  packShaderOccluders,
  SHADER_OCCLUDER_CAPACITY,
} from "./core/ShaderOccluderSet.js";
import {
  colorToCartesian4,
  createMaskPlaceholder,
  createSensorShaderSources,
} from "./core/SensorBoundaryShader.js";
import { encodeTerrainHorizonTexture } from "./core/TerrainOcclusion.js";

/**
 * Cache de textures d'horizon partagées (P12.2). Indexé par contexte WebGL puis
 * par identité stricte de l'encodage : deux volumes ne partagent une texture que
 * si ses octets, ses métadonnées et sa base sont bit-à-bit identiques. Le
 * compteur de références garantit qu'une texture n'est détruite qu'au dernier
 * utilisateur.
 *
 * @type {WeakMap<object, Map<string, {texture: Texture, users: number}>>}
 */
const horizonTextureCache = new WeakMap();

function sharedHorizonCache(context) {
  let cache = horizonTextureCache.get(context);
  if (!cache) {
    cache = new Map();
    horizonTextureCache.set(context, cache);
  }
  return cache;
}

/**
 * Clé stricte d'une texture d'horizon : dimensions, métadonnées d'encodage,
 * vecteurs de base et octets encodés. Toute différence, même d'un seul octet,
 * produit une texture distincte.
 * @private
 */
function horizonTextureKey(encoded, basis) {
  const parts = [
    encoded.width,
    encoded.height,
    encoded.minElevation,
    encoded.maxElevation,
    encoded.maximumRadius,
    encoded.epsilon,
  ];
  for (let i = 0; i < 3; i++) {
    const axis = basis[i];
    parts.push(axis && axis.x, axis && axis.y, axis && axis.z);
  }
  parts.push(encoded.data.join(","));
  return parts.join("|");
}

function acquireHorizonTexture(context, encoded, key) {
  const cache = sharedHorizonCache(context);
  const entry = cache.get(key);
  if (defined(entry)) {
    entry.users++;
    return entry.texture;
  }
  const texture = new Texture({
    context: context,
    width: encoded.width,
    height: encoded.height,
    pixelFormat: PixelFormat.RGBA,
    pixelDatatype: PixelDatatype.UNSIGNED_BYTE,
    flipY: false,
    sampler: new Sampler({
      wrapS: TextureWrap.CLAMP_TO_EDGE,
      wrapT: TextureWrap.CLAMP_TO_EDGE,
      minificationFilter: TextureMinificationFilter.NEAREST,
      magnificationFilter: TextureMagnificationFilter.NEAREST,
    }),
    source: {
      width: encoded.width,
      height: encoded.height,
      arrayBufferView: encoded.data,
    },
  });
  cache.set(key, { texture: texture, users: 1 });
  return texture;
}

function releaseHorizonTexture(context, key) {
  const cache = horizonTextureCache.get(context);
  if (!defined(cache)) {
    return;
  }
  const entry = cache.get(key);
  if (!defined(entry)) {
    return;
  }
  entry.users--;
  if (entry.users > 0) {
    return;
  }
  cache.delete(key);
  if (
    defined(entry.texture) &&
    !(
      typeof entry.texture.isDestroyed === "function" &&
      entry.texture.isDestroyed()
    )
  ) {
    entry.texture.destroy();
  }
}

/**
 * Texture interne d'un senseur pour la décision CPU de premier hit. Elle est
 * possédée par le volume : aucun buffer n'est partagé avec Cesium ni avec un
 * autre volume. L'échantillonnage est `NEAREST` pour coller à la direction de
 * la grille CPU plutôt qu'à une interpolation inventée côté GPU.
 * @private
 */
function createSceneHitTexture(context, publication) {
  return new Texture({
    context: context,
    width: publication.width,
    height: publication.height,
    pixelFormat: PixelFormat.RGBA,
    pixelDatatype: PixelDatatype.UNSIGNED_BYTE,
    flipY: false,
    sampler: new Sampler({
      wrapS: TextureWrap.CLAMP_TO_EDGE,
      wrapT: TextureWrap.CLAMP_TO_EDGE,
      minificationFilter: TextureMinificationFilter.NEAREST,
      magnificationFilter: TextureMagnificationFilter.NEAREST,
    }),
    source: {
      width: publication.width,
      height: publication.height,
      arrayBufferView: publication.data,
    },
  });
}

/**
 * Qualité de rendu d'un volume (P12.1).
 *
 * `HIGH` conserve strictement le découpage et le liseré P11.11d. `AUTO` réduit
 * le liseré et le nombre d'occulteurs testés sur les volumes de faible priorité
 * écran. `PERFORMANCE` et `PERFORMANCE_MAX` conservent le shader complet et
 * réduisent uniquement la résolution globale du Viewer (ADR-0012) : ils sont
 * appliqués par `DetailedSensorVisualizer`, jamais par un volume isolé.
 * Le maillage V, le LOD et la signature du senseur ne sont jamais modifiés.
 *
 * @type {{HIGH: string, AUTO: string, PERFORMANCE: string, PERFORMANCE_MAX: string}}
 * @constant
 */
export const RENDER_QUALITY = Object.freeze({
  HIGH: "HIGH",
  AUTO: "AUTO",
  PERFORMANCE: "PERFORMANCE",
  PERFORMANCE_MAX: "PERFORMANCE_MAX",
});

// Rayon projeté en dessous duquel un volume est traité comme secondaire.
const AUTO_MIN_PIXEL_RADIUS = 8.0;
// Occulteurs testés par fragment pour un volume secondaire en AUTO.
const AUTO_MAX_OCCLUDERS = 4;

export function normalizeRenderQuality(value) {
  const quality = value === undefined ? RENDER_QUALITY.HIGH : value;
  if (
    quality !== RENDER_QUALITY.HIGH &&
    quality !== RENDER_QUALITY.AUTO &&
    quality !== RENDER_QUALITY.PERFORMANCE &&
    quality !== RENDER_QUALITY.PERFORMANCE_MAX
  ) {
    throw new Error(
      "renderQuality must be RENDER_QUALITY.HIGH, AUTO, PERFORMANCE or PERFORMANCE_MAX.",
    );
  }
  return quality;
}

/**
 * Rendu du volume V calculé par un {@link DetailedSensor}.
 *
 * La géométrie est fournie par le maillage CPU ; le shader P9 garde la charge
 * du premier hit exact et du liseré. Le `Primitive` n'est reconstruit que
 * quand `getMeshVersion()` change : les bascules `showVolume` /
 * `showIntersection` et les couleurs ne modifient que les uniforms.
 *
 * @alias DetailedSensorVolume
 * @constructor
 *
 * @param {object} options Options.
 * @param {DetailedSensor} options.sensor Senseur dont on rend le volume.
 * @param {Scene} [options.scene] Scène Cesium (fournit `primitives`, `context`,
 *   et optionnellement `camera` et `canvas` pour la priorité écran).
 * @param {string} [options.renderQuality=RENDER_QUALITY.HIGH] Qualité de rendu.
 */
export function DetailedSensorVolume(options = {}) {
  if (!defined(options.sensor)) {
    throw new Error("DetailedSensorVolume requires a sensor.");
  }
  this._sensor = options.sensor;
  const scene = options.scene;
  this._scene = scene;
  this._primitives = scene && scene.primitives ? scene.primitives : undefined;
  this._context = scene && scene.context ? scene.context : undefined;
  this._renderQuality = normalizeRenderQuality(options.renderQuality);
  this._useContext = defined(this._context);
  // Le volume ne ray-marche pas le relief : la carte d'horizon est encodée
  // dans u_maskTexture, exactement comme le sampler CPU du senseur.
  this._sources = createSensorShaderSources(this._useContext);
  this._occluderArrays = createOccluderUniformArrays(SHADER_OCCLUDER_CAPACITY);
  this._primitive = undefined;
  this._meshVersion = -1;
  this._destroyed = false;
  this._horizonMap = undefined;
  this._horizonEncoding = undefined;
  this._horizonShareKey = undefined;
  this._sceneHitPublication = undefined;
  this._sceneHitTexture = undefined;
  // Dernière valeur écrite sur primitive.show : évite d'écraser un masquage
  // manuel (tests e2e, outils d'inspection) tant que l'état calculé est stable.
  this._renderEnabled = undefined;
  // Clé du dernier lot d'occulteurs encodé (P12.2).
  this._occluderCacheKey = undefined;

  if (this._useContext) {
    this._horizonTexture = createMaskPlaceholder(this._context);
    this._sceneHitTexture = createMaskPlaceholder(this._context);
  }
}

Object.defineProperty(DetailedSensorVolume.prototype, "primitive", {
  get: function () {
    return this._primitive;
  },
});

Object.defineProperty(DetailedSensorVolume.prototype, "renderQuality", {
  get: function () {
    return this._renderQuality;
  },
  set: function (value) {
    const quality = normalizeRenderQuality(value);
    if (quality === this._renderQuality) {
      return;
    }
    this._renderQuality = quality;
    // Qualité et maillage sont indépendants : seule la passe d'uniforms change.
    this._applyUniforms();
  },
});

/**
 * Priorité écran du volume en mode AUTO.
 *
 * Le rayon de la sphère englobante du senseur est projeté sur la hauteur du
 * canvas avec le champ de vision vertical de la caméra. Sans caméra, sans
 * canvas ou avec une projection non perspective, la dégradation est désactivée :
 * le comportement reste celui de HIGH, ce qui garde les tests Node
 * déterministes.
 *
 * @returns {boolean} `true` si le volume occupe moins de 8 pixels de rayon.
 * @private
 */
DetailedSensorVolume.prototype._isLowScreenPriority = function () {
  const scene = this._scene;
  const camera = scene && scene.camera;
  const canvas = scene && scene.canvas;
  const frustum = camera && camera.frustum;
  if (
    !camera ||
    !defined(camera.positionWC) ||
    !canvas ||
    !frustum ||
    !defined(frustum.fovy)
  ) {
    return false;
  }
  const bounds = this._sensor.bounds;
  if (!defined(bounds) || !(bounds.radius > 0.0)) {
    return false;
  }
  const height = canvas.clientHeight || canvas.height;
  if (!(height > 0)) {
    return false;
  }
  const fovy = frustum.fovy;
  if (!(fovy > 0.0) || fovy >= Math.PI) {
    return false;
  }
  const distance = Cartesian3.distance(camera.positionWC, this._sensor.origin);
  if (!(distance > 0.0)) {
    return false;
  }
  const pixels =
    (bounds.radius / distance) * (height / (2.0 * Math.tan(fovy * 0.5)));
  return pixels < AUTO_MIN_PIXEL_RADIUS;
};

DetailedSensorVolume.prototype._removePrimitive = function () {
  const primitive = this._primitive;
  if (!defined(primitive)) {
    return;
  }
  this._primitive = undefined;
  if (defined(this._primitives)) {
    this._primitives.remove(primitive);
  }
  const alreadyDestroyed =
    typeof primitive.isDestroyed === "function" && primitive.isDestroyed();
  if (!alreadyDestroyed && typeof primitive.destroy === "function") {
    primitive.destroy();
  }
};

DetailedSensorVolume.prototype._createUniforms = function () {
  const sensor = this._sensor;
  const uniforms = {
    u_sensorOriginWC: Cartesian3.clone(sensor.origin),
    u_ellipsoidOcclusion: sensor._occlusionOptions.ellipsoid,
    u_showIntersection: sensor.showIntersection,
    u_intersectionColor: colorToCartesian4(sensor.intersectionColor),
    u_intersectionWidth: sensor.intersectionWidth,
    u_volumeAlpha: sensor.showVolume ? 1.0 : 0.0,
    u_shaderOccluders: false,
    u_occluderCount: 0,
    u_occluderWorldToLocal: this._occluderArrays.worldToLocal,
    u_occluderOriginLocal: this._occluderArrays.originLocal,
    u_occluderMinimum: this._occluderArrays.minimum,
    u_occluderMaximum: this._occluderArrays.maximum,
    u_occluderParams: this._occluderArrays.params,
  };
  if (this._useContext) {
    uniforms.u_terrainEnabled = false;
    uniforms.u_maskTexture = this._horizonTexture;
    uniforms.u_maskAxis = Cartesian3.clone(Cesium.Cartesian3.UNIT_Z);
    uniforms.u_maskEast = Cartesian3.clone(Cesium.Cartesian3.UNIT_X);
    uniforms.u_maskNorth = Cartesian3.clone(Cesium.Cartesian3.UNIT_Y);
    uniforms.u_terrainHorizonRange = new Cartesian2(0.0, 1.0);
    uniforms.u_terrainHorizonRadius = 1.0;
    uniforms.u_terrainHorizonEpsilon = 1e-4;
    uniforms.u_sceneHitEnabled = false;
    uniforms.u_sceneHitTexture = this._sceneHitTexture;
    uniforms.u_sceneHitClockRange = new Cartesian4(0.0, 1.0, 0.0, 1.0);
    uniforms.u_sceneHitAxis = Cartesian3.clone(Cesium.Cartesian3.UNIT_Z);
    uniforms.u_sceneHitEast = Cartesian3.clone(Cesium.Cartesian3.UNIT_X);
    uniforms.u_sceneHitNorth = Cartesian3.clone(Cesium.Cartesian3.UNIT_Y);
    uniforms.u_sceneHitMaxDistance = 1.0;
    uniforms.u_sceneHitWorldScale = 1.0;
  }
  return uniforms;
};

/**
 * Libère la texture d'horizon courante : une texture partagée est rendue au
 * cache (détruite seulement au dernier utilisateur), une texture possédée est
 * détruite immédiatement.
 * @private
 */
DetailedSensorVolume.prototype._disposeHorizonTexture = function () {
  const texture = this._horizonTexture;
  if (
    defined(texture) &&
    !(typeof texture.isDestroyed === "function" && texture.isDestroyed())
  ) {
    if (defined(this._horizonShareKey)) {
      releaseHorizonTexture(this._context, this._horizonShareKey);
    } else {
      texture.destroy();
    }
  }
  this._horizonTexture = undefined;
  this._horizonShareKey = undefined;
};

/**
 * Obtient la texture d'horizon correspondant à un encodage, en la partageant
 * uniquement avec les volumes dont l'encodage est strictement identique.
 * @private
 */
DetailedSensorVolume.prototype._uploadHorizonTexture = function (
  encoded,
  basis,
) {
  const key = horizonTextureKey(encoded, basis);
  if (
    key === this._horizonShareKey &&
    defined(this._horizonTexture) &&
    !(
      typeof this._horizonTexture.isDestroyed === "function" &&
      this._horizonTexture.isDestroyed()
    )
  ) {
    return;
  }
  this._disposeHorizonTexture();
  this._horizonTexture = acquireHorizonTexture(this._context, encoded, key);
  this._horizonShareKey = key;
};

DetailedSensorVolume.prototype._disposeSceneHitTexture = function () {
  const texture = this._sceneHitTexture;
  if (
    defined(texture) &&
    !(typeof texture.isDestroyed === "function" && texture.isDestroyed())
  ) {
    texture.destroy();
  }
  this._sceneHitTexture = undefined;
};

/**
 * Publie le champ CPU de premier hit au fragment shader. C'est le seul chemin
 * par lequel un mur triangulé, un proxy 3D Tiles ou la crête interpolated par
 * le CPU peuvent découper le rendu : la texture ne contient que des décisions
 * déjà prises par `viewOf()` et par le maillage V.
 * @private
 */
DetailedSensorVolume.prototype._applySceneHits = function (uniforms) {
  if (!this._useContext || !uniforms) {
    return;
  }
  const sensor = this._sensor;
  const publication =
    typeof sensor.getSceneHitPublication === "function"
      ? sensor.getSceneHitPublication()
      : undefined;
  const enabled = Boolean(
    publication && publication.data && publication.data.length > 0,
  );
  uniforms.u_sceneHitEnabled = enabled;
  if (!enabled) {
    uniforms.u_sceneHitTexture = this._sceneHitTexture;
    return;
  }
  if (publication !== this._sceneHitPublication) {
    this._disposeSceneHitTexture();
    this._sceneHitTexture = createSceneHitTexture(this._context, publication);
    this._sceneHitPublication = publication;
  }
  const basis = publication.basis;
  uniforms.u_sceneHitAxis = basis[2];
  uniforms.u_sceneHitEast = basis[0];
  uniforms.u_sceneHitNorth = basis[1];
  uniforms.u_sceneHitClockRange.x = publication.clockMin;
  uniforms.u_sceneHitClockRange.y = publication.clockSpan;
  uniforms.u_sceneHitClockRange.z = publication.elevationMin;
  uniforms.u_sceneHitClockRange.w = publication.elevationSpan;
  uniforms.u_sceneHitMaxDistance = publication.maximumDistance;
  uniforms.u_sceneHitWorldScale = publication.worldScale;
  uniforms.u_sceneHitTexture = this._sceneHitTexture;
};

/**
 * Partage l'horizon map du sampler CPU avec le fragment shader (P11.11c).
 * @private
 */
DetailedSensorVolume.prototype._applyTerrainHorizon = function (uniforms) {
  if (!this._useContext || !uniforms) {
    return;
  }
  const sensor = this._sensor;
  const map =
    typeof sensor.getTerrainHorizonMap === "function"
      ? sensor.getTerrainHorizonMap()
      : undefined;
  const enabled = defined(map) && sensor._occlusionOptions.terrain === true;
  uniforms.u_terrainEnabled = enabled;
  if (!enabled) {
    uniforms.u_maskTexture = this._horizonTexture;
    return;
  }

  if (map !== this._horizonMap) {
    const encoding = encodeTerrainHorizonTexture(map);
    this._uploadHorizonTexture(encoding, map.basis);
    this._horizonEncoding = encoding;
    this._horizonMap = map;
  }

  const encoding = this._horizonEncoding;
  const basis = map.basis;
  uniforms.u_maskAxis = basis[2];
  uniforms.u_maskEast = basis[0];
  uniforms.u_maskNorth = basis[1];
  uniforms.u_terrainHorizonRange.x = encoding.minElevation;
  uniforms.u_terrainHorizonRange.y =
    encoding.maxElevation - encoding.minElevation;
  uniforms.u_terrainHorizonRadius = encoding.maximumRadius;
  uniforms.u_terrainHorizonEpsilon = encoding.epsilon;
  uniforms.u_maskTexture = this._horizonTexture;
};

DetailedSensorVolume.prototype._build = function (mesh) {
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
    // Les positions du maillage sont déjà en coordonnées monde.
    modelMatrix: Matrix4.clone(Matrix4.IDENTITY),
    attributes: {
      color: ColorGeometryInstanceAttribute.fromColor(this._sensor.color),
    },
  });
  const appearance = new Appearance({
    vertexShaderSource: this._sources.vertexShaderSource,
    fragmentShaderSource: this._sources.fragmentShaderSource,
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
  appearance.uniforms = this._createUniforms();

  this._removePrimitive();
  this._primitive = new Primitive({
    geometryInstances: instance,
    appearance: appearance,
    asynchronous: false,
  });
  // Le nouveau Primitive repart de show = true : _applyUniforms doit donc
  // réécrire l'état calculé, même s'il n'a pas changé depuis le rendu précédent.
  this._renderEnabled = undefined;
  if (defined(this._primitives)) {
    this._primitives.add(this._primitive);
  }
  this._applyUniforms();
};

/**
 * Encode le lot d'occulteurs uniquement quand son entrée change (P12.2). La clé
 * couvre la version du senseur, la taille du lot et la limite imposée par le
 * mode dégradé : entre deux `sync()` sans modification, les tableaux
 * d'uniformes sont réutilisés tels quels. Un lot qui devient vide est
 * réencodé, ce qui remet `u_occluderCount` à zéro et désactive
 * `u_shaderOccluders`.
 * @private
 */
DetailedSensorVolume.prototype._syncOccluders = function (degraded) {
  const sensor = this._sensor;
  const descriptors = sensor._descriptors;
  const count = Array.isArray(descriptors) ? descriptors.length : 0;
  const maxOccluders = degraded ? AUTO_MAX_OCCLUDERS : SHADER_OCCLUDER_CAPACITY;
  const key = sensor.version + "|" + count + "|" + maxOccluders;
  if (key === this._occluderCacheKey) {
    return;
  }
  const bounds = sensor.bounds;
  const reach =
    bounds.radius + bounds.halfHeight + Math.abs(bounds.centerZ) + 1.0;
  packShaderOccluders(
    descriptors,
    sensor.origin,
    reach,
    this._occluderArrays,
    degraded ? { maxOccluders: AUTO_MAX_OCCLUDERS } : undefined,
  );
  this._occluderCacheKey = key;
};

DetailedSensorVolume.prototype._applyUniforms = function () {
  const primitive = this._primitive;
  if (!defined(primitive) || !defined(primitive.appearance)) {
    return;
  }
  const uniforms = primitive.appearance.uniforms;
  if (!defined(uniforms)) {
    return;
  }
  const sensor = this._sensor;
  const degraded =
    this._renderQuality === RENDER_QUALITY.AUTO && this._isLowScreenPriority();
  this._syncOccluders(degraded);
  const occluderCount = this._occluderArrays.count;
  uniforms.u_ellipsoidOcclusion = sensor._occlusionOptions.ellipsoid;
  // Le liseré est supprimé sur les volumes secondaires, jamais la visibilité.
  uniforms.u_showIntersection = degraded ? false : sensor.showIntersection;
  uniforms.u_intersectionWidth = sensor.intersectionWidth;
  colorToCartesian4(sensor.intersectionColor, uniforms.u_intersectionColor);
  uniforms.u_volumeAlpha = sensor.showVolume ? 1.0 : 0.0;
  uniforms.u_shaderOccluders = occluderCount > 0;
  uniforms.u_occluderCount = occluderCount;

  // P12.2 : aucun draw quand ni le volume ni le liseré ne sont visibles. On ne
  // réécrit show que si l'état calculé change, afin de préserver un masquage
  // manuel éventuel (outils d'inspection, tests e2e).
  const showVolume = sensor.showVolume !== false;
  const showIntersection = degraded ? false : sensor.showIntersection === true;
  const renderEnabled =
    sensor.show !== false && (showVolume || showIntersection);
  if (renderEnabled !== this._renderEnabled) {
    primitive.show = renderEnabled;
    this._renderEnabled = renderEnabled;
  }

  this._applyTerrainHorizon(uniforms);
  this._applySceneHits(uniforms);
};

/**
 * Synchronise le rendu avec la version courante du maillage CPU.
 */
DetailedSensorVolume.prototype.sync = function () {
  if (this._destroyed) {
    return;
  }
  const sensor = this._sensor;
  const version = sensor.getMeshVersion();
  const mesh = sensor.getMesh();
  if (version < 0 || !mesh.indices || mesh.indices.length === 0) {
    this._removePrimitive();
    return;
  }
  if (version !== this._meshVersion) {
    this._build(mesh);
    this._meshVersion = version;
  }
  this._applyUniforms();
};

DetailedSensorVolume.prototype.destroy = function () {
  if (this._destroyed) {
    return;
  }
  this._destroyed = true;
  this._removePrimitive();
  this._disposeHorizonTexture();
  this._disposeSceneHitTexture();
  this._sceneHitPublication = undefined;
  this._horizonMap = undefined;
  this._horizonEncoding = undefined;
};

DetailedSensorVolume.prototype.isDestroyed = function () {
  return this._destroyed;
};
