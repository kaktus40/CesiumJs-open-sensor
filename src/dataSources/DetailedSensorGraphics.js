import { getCesium } from "../cesium.js";

const Cesium = getCesium();
const {
  defined = Cesium.defined,
  DeveloperError = Cesium.DeveloperError,
  Event = Cesium.Event,
  createPropertyDescriptor = Cesium.createPropertyDescriptor,
} = Cesium;

function defaultValue(a, b) {
  return a !== undefined && a !== null ? a : b;
}

/**
 * Graphiques déclaratifs d'un senseur du nouveau modèle, attachés à une
 * {@link Entity}. Chaque propriété peut être une valeur simple ou une
 * {@link Property} Cesium pour un comportement time-dynamic.
 *
 * `type` vaut `"detailed"`, `"conic"`, `"rectangular"`, `"antenna"` ou
 * `"omni"` ; les angles coniques/rectangulaires sont exprimés dans la
 * convention du modèle (demi-angles depuis `+Z`). Le type est déduit des
 * propriétés présentes quand il est omis, sauf `"omni"` qui reste explicite
 * (voir {@link createSensorFromGraphics}).
 *
 * @alias DetailedSensorGraphics
 * @constructor
 *
 * @param {object} [options]
 * @param {Property|string} [options.type] Type de senseur.
 * @param {Property|Array} [options.contours] Contours `(clock, élévation)`.
 * @param {Property|number} [options.zMin] Borne inférieure sur Z.
 * @param {Property|number} [options.zMax] Borne supérieure sur Z.
 * @param {Property|number} [options.outerHalfAngle] Demi-angle externe.
 * @param {Property|number} [options.innerHalfAngle] Demi-angle interne.
 * @param {Property|number} [options.xHalfAngle] Demi-angle local selon X.
 * @param {Property|number} [options.yHalfAngle] Demi-angle local selon Y.
 * @param {Property|number} [options.horizontalHalfAngle] Demi-largeur du lobe
 *   principal d'une antenne secteur.
 * @param {Property|number} [options.verticalHalfAngle] Demi-ouverture verticale
 *   d'une antenne secteur ou d'un émetteur omnidirectionnel.
 * @param {Property|number} [options.sideLobeCount] Nombre de paires de lobes
 *   secondaires.
 * @param {Property|number} [options.sideLobeRatio] Facteur angulaire des lobes
 *   secondaires.
 * @param {Property|number} [options.frontToBackRatio] Facteur angulaire du lobe
 *   arrière.
 * @param {Property|number} [options.azimuth] Azimut de repli, sans `modelMatrix`.
 * @param {Property|number} [options.tilt] Élévation de repli, sans `modelMatrix`.
 * @param {Property|number} [options.maximumRadius] Passerelle legacy.
 * @param {Property|number} [options.lod] Niveau de détail initial.
 * @param {Property|boolean} [options.showVolume] Afficher le volume V.
 * @param {Property|boolean} [options.showIntersection] Afficher le liseré.
 * @param {Property|Color} [options.intersectionColor] Couleur du liseré.
 * @param {Property|number} [options.intersectionWidth] Largeur du liseré.
 * @param {Property|Color} [options.color] Couleur du volume.
 * @param {Property|string} [options.managerId] Identifiant du manager.
 * @param {Property|Array} [options.excludedEntityIds] Entités exclues, par id.
 * @param {Property|boolean} [options.show] Visibilité de l'entité.
 * @param {Property|string} [options.id] Identifiant du senseur.
 */
export function DetailedSensorGraphics(options = {}) {
  this._type = undefined;
  this._typeSubscription = undefined;
  this._contours = undefined;
  this._contoursSubscription = undefined;
  this._zMin = undefined;
  this._zMinSubscription = undefined;
  this._zMax = undefined;
  this._zMaxSubscription = undefined;
  this._outerHalfAngle = undefined;
  this._outerHalfAngleSubscription = undefined;
  this._innerHalfAngle = undefined;
  this._innerHalfAngleSubscription = undefined;
  this._xHalfAngle = undefined;
  this._xHalfAngleSubscription = undefined;
  this._yHalfAngle = undefined;
  this._yHalfAngleSubscription = undefined;
  this._horizontalHalfAngle = undefined;
  this._horizontalHalfAngleSubscription = undefined;
  this._verticalHalfAngle = undefined;
  this._verticalHalfAngleSubscription = undefined;
  this._sideLobeCount = undefined;
  this._sideLobeCountSubscription = undefined;
  this._sideLobeRatio = undefined;
  this._sideLobeRatioSubscription = undefined;
  this._frontToBackRatio = undefined;
  this._frontToBackRatioSubscription = undefined;
  this._azimuth = undefined;
  this._azimuthSubscription = undefined;
  this._tilt = undefined;
  this._tiltSubscription = undefined;
  this._maximumRadius = undefined;
  this._maximumRadiusSubscription = undefined;
  this._lod = undefined;
  this._lodSubscription = undefined;
  this._showVolume = undefined;
  this._showVolumeSubscription = undefined;
  this._showIntersection = undefined;
  this._showIntersectionSubscription = undefined;
  this._intersectionColor = undefined;
  this._intersectionColorSubscription = undefined;
  this._intersectionWidth = undefined;
  this._intersectionWidthSubscription = undefined;
  this._color = undefined;
  this._colorSubscription = undefined;
  this._managerId = undefined;
  this._managerIdSubscription = undefined;
  this._excludedEntityIds = undefined;
  this._excludedEntityIdsSubscription = undefined;
  this._show = undefined;
  this._showSubscription = undefined;
  this._id = undefined;
  this._idSubscription = undefined;
  this._definitionChanged = new Event();

  this.merge(options);
}

Object.defineProperties(DetailedSensorGraphics.prototype, {
  definitionChanged: {
    get: function () {
      return this._definitionChanged;
    },
  },
  type: createPropertyDescriptor("type"),
  contours: createPropertyDescriptor("contours"),
  zMin: createPropertyDescriptor("zMin"),
  zMax: createPropertyDescriptor("zMax"),
  outerHalfAngle: createPropertyDescriptor("outerHalfAngle"),
  innerHalfAngle: createPropertyDescriptor("innerHalfAngle"),
  xHalfAngle: createPropertyDescriptor("xHalfAngle"),
  yHalfAngle: createPropertyDescriptor("yHalfAngle"),
  horizontalHalfAngle: createPropertyDescriptor("horizontalHalfAngle"),
  verticalHalfAngle: createPropertyDescriptor("verticalHalfAngle"),
  sideLobeCount: createPropertyDescriptor("sideLobeCount"),
  sideLobeRatio: createPropertyDescriptor("sideLobeRatio"),
  frontToBackRatio: createPropertyDescriptor("frontToBackRatio"),
  azimuth: createPropertyDescriptor("azimuth"),
  tilt: createPropertyDescriptor("tilt"),
  maximumRadius: createPropertyDescriptor("maximumRadius"),
  lod: createPropertyDescriptor("lod"),
  showVolume: createPropertyDescriptor("showVolume"),
  showIntersection: createPropertyDescriptor("showIntersection"),
  intersectionColor: createPropertyDescriptor("intersectionColor"),
  intersectionWidth: createPropertyDescriptor("intersectionWidth"),
  color: createPropertyDescriptor("color"),
  managerId: createPropertyDescriptor("managerId"),
  excludedEntityIds: createPropertyDescriptor("excludedEntityIds"),
  show: createPropertyDescriptor("show"),
  id: createPropertyDescriptor("id"),
});

const PROPERTY_NAMES = [
  "type",
  "contours",
  "zMin",
  "zMax",
  "outerHalfAngle",
  "innerHalfAngle",
  "xHalfAngle",
  "yHalfAngle",
  "horizontalHalfAngle",
  "verticalHalfAngle",
  "sideLobeCount",
  "sideLobeRatio",
  "frontToBackRatio",
  "azimuth",
  "tilt",
  "maximumRadius",
  "lod",
  "showVolume",
  "showIntersection",
  "intersectionColor",
  "intersectionWidth",
  "color",
  "managerId",
  "excludedEntityIds",
  "show",
  "id",
];

DetailedSensorGraphics.prototype.clone = function (result) {
  if (!defined(result)) {
    result = new DetailedSensorGraphics();
  }
  for (let i = 0; i < PROPERTY_NAMES.length; i++) {
    const name = PROPERTY_NAMES[i];
    result[name] = this[name];
  }
  return result;
};

DetailedSensorGraphics.prototype.merge = function (source) {
  if (!defined(source)) {
    throw new DeveloperError("source is required.");
  }
  for (let i = 0; i < PROPERTY_NAMES.length; i++) {
    const name = PROPERTY_NAMES[i];
    this[name] = defaultValue(this[name], source[name]);
  }
};
