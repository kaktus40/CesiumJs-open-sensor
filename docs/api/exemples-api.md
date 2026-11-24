# Exemples complets de l’API publique

Ce document complète la [référence de l’API](open-sensor-api.md) par des extraits
de code couvrant **tous les symboles exportés** par `open-sensor`. Les extraits
sont indépendants : ils supposent un `viewer` Cesium déjà créé et, sauf mention
contraire, l’injection de Cesium décrite plus bas. La matérialisation du
maillage CPU est toujours le point de passage obligatoire avant Cesium.

## Sommaire

1. [Injection de Cesium](#1-injection-de-cesium)
2. [Créer tous les senseurs](#2-créer-tous-les-senseurs)
3. [Motifs, bornes et index](#3-motifs-bornes-et-index)
4. [Manager et occulteurs](#4-manager-et-occulteurs)
5. [Géométrie de rayonnement](#5-géométrie-de-rayonnement)
6. [Rendu et qualité](#6-rendu-et-qualité)
7. [Entity et CZML](#7-entity-et-czml)
8. [Terrain](#8-terrain)
9. [3D Tiles](#9-3d-tiles)
10. [Modèles glTF](#10-modèles-gltf)
11. [`viewOf()`](#11-viewof)
12. [Matériau d’antenne](#12-matériau-dantenne)
13. [Table de couverture](#13-table-de-couverture)

## 1. Injection de Cesium

```js
// Avec un bundler : injecter avant tout autre import de la bibliothèque.
import * as Cesium from "cesium";
import { configureCesium, getCesium, resetCesium } from "open-sensor";

configureCesium(Cesium);
console.log(getCesium() === Cesium); // true

// `resetCesium()` est réservé aux tests : il efface l'injection courante.
```

En page script-tag, le repli sur `window.Cesium` suffit ; voir le
[README](../../README.md#prérequis--windowcesium).

## 2. Créer tous les senseurs

```js
import { createSensorPattern, DetailedSensor, SENSOR_LOD } from "open-sensor";

const base = {
  modelMatrix: Cesium.Transforms.eastNorthUpToFixedFrame(
    Cesium.Cartesian3.fromDegrees(2.35, 48.85, 300.0),
  ),
  zMax: 25000.0,
  lod: SENSOR_LOD[2], // 32×8 ; 0 = 128×32, 1 = 64×16
};

const conique = DetailedSensor.conic({
  ...base,
  id: "radar",
  outerHalfAngle: 0.35,
  innerHalfAngle: 0.05,
});

const rectangulaire = DetailedSensor.rectangular({
  ...base,
  xHalfAngle: 0.2,
  yHalfAngle: 0.1,
});

const antenne = DetailedSensor.antenna({
  ...base,
  id: "site-secteur-a",
  horizontalHalfAngle: Math.PI / 3.0,
  verticalHalfAngle: (32.5 * Math.PI) / 180.0,
  sideLobeCount: 1,
  sideLobeRatio: 0.35,
  frontToBackRatio: 0.25,
  azimuth: Cesium.Math.toRadians(35.0),
  tilt: Cesium.Math.toRadians(85.0),
});

const radio = DetailedSensor.omni({
  ...base,
  id: "emetteur",
  verticalHalfAngle: Math.PI / 6.0, // bande d'horizon, jamais inférée du tilt
});

const arbitraire = new DetailedSensor({
  ...base,
  pattern: createSensorPattern([
    [
      { clock: 0.0, elevation: 0.35 },
      { clock: 1.57, elevation: 0.5 },
      { clock: 3.14, elevation: 0.35 },
    ],
  ]),
});
```

Les quatre fabriques statiques sont la seule surface publique pour les types
spécialisés. `AntennaDetailedSensor` et `OmniDetailedSensor` restent internes.

## 3. Motifs, bornes et index

```js
import {
  computeSensorBounds,
  createAabbTree,
  createConicPattern,
  createSensorPattern,
  createSpatialHashGrid,
  cylinderIntersectsAabb,
  cylinderIntersectsObb,
  cylinderIntersectsSphere,
  descriptorToLocal,
  filterCandidates,
  rayAabb,
  samplePattern,
} from "open-sensor";

const motifConique = createConicPattern(0.4, Math.PI / 2.0 - 1e-6);
const grille = samplePattern(motifConique, { clocks: 32, elevations: 8 });
const bornes = computeSensorBounds(motifConique, 0.0, 10000.0);

// Un descripteur issu d'une entité, converti dans le repère du senseur.
const descripteur = entityToOccluder(wall, viewer.clock.currentTime);
const local = descriptorToLocal(
  descripteur,
  sensor.modelMatrix,
  sensor.inverseModelMatrix,
);

if (local) {
  const rayon = new Cesium.Cartesian3(local.radius, local.radius, local.radius);
  const minimum = Cesium.Cartesian3.subtract(
    local.center,
    rayon,
    new Cesium.Cartesian3(),
  );
  const maximum = Cesium.Cartesian3.add(
    local.center,
    rayon,
    new Cesium.Cartesian3(),
  );

  cylinderIntersectsSphere(bornes, local.center, local.radius);
  cylinderIntersectsAabb(bornes, minimum, maximum);
  if (local.axes && local.extents) {
    cylinderIntersectsObb(bornes, local.center, local.axes, local.extents);
  }
  filterCandidates(bornes, [local]);
  rayAabb(
    Cesium.Cartesian3.ZERO,
    Cesium.Cartesian3.UNIT_Z,
    bornes.minimum,
    bornes.maximum,
    bornes.zMax,
  );

  // Les index attendent des boîtes explicites { item, minimum, maximum }.
  const grilleSpatiale = createSpatialHashGrid({ cellSize: 100.0 });
  grilleSpatiale.insert(local, minimum, maximum);
  grilleSpatiale.query(minimum, maximum);

  const arbre = createAabbTree([{ item: local, minimum, maximum }], {
    leafSize: 4,
  });
  arbre.raycast(
    Cesium.Cartesian3.ZERO,
    Cesium.Cartesian3.UNIT_Z,
    1000.0,
    (item, distance) => {
      console.log(item.id, distance);
      return true;
    },
  );
}
```

## 4. Manager et occulteurs

```js
import {
  entityToOccluder,
  isOccluderEntity,
  OCCLUDER_GRAPHICS,
  OccluderRegistry,
  SensorManager,
} from "open-sensor";

const manager = new SensorManager({
  ellipsoid: true,
  terrain: false,
  tiles3D: false,
  occluderFilter: isOccluderEntity,
});

manager.addSensor(antenne, { excludedEntities: [cibleEntity] });
manager.setCamera(viewer.camera);
manager.update(2, viewer.clock.currentTime);

// Entité isolée : l'enregistrement explicite outrepasse le filtre.
manager.addOccluder(wall);
manager.removeOccluder(wall);

// Collections entières : suivi opt-in.
manager.attachEntityCollection(viewer.entities);
manager.detachEntityCollection(viewer.entities);

// Briques avancées, si vous gérez vous-même le registre.
const registre = new OccluderRegistry({
  filter: (entity) => isOccluderEntity(entity, { models: true }),
});
registre.add(wall);
const descripteurs = registre.getDescriptors();
console.log(OCCLUDER_GRAPHICS.includes("box")); // true
console.log(entityToOccluder(wall, viewer.clock.currentTime));
```

Les booléens globaux et les samplers sont injectés automatiquement dans
**tous** les senseurs attachés, y compris `antenna` et `omni` :

```js
manager.setTerrainOcclusion(true);
manager.setTiles3DOcclusion(true);
manager.notifyTerrainChanged();
manager.notifyTiles3DChanged(tile.boundingSphere);
console.log(manager.getOcclusionOptions());
console.log(manager.version); // { entities, terrain, tiles3D, ellipsoid }
```

## 5. Géométrie de rayonnement

```js
import {
  segmentBox,
  segmentCylinder,
  segmentEllipsoid,
  segmentIntersectsSphere,
  segmentOccluder,
  segmentOccluderExcludingTangent,
  segmentPlane,
  segmentTriangles,
  shapeContainsPoint,
} from "open-sensor";

const debut = new Cesium.Cartesian3(0, 0, 0);
const fin = new Cesium.Cartesian3(0, 0, 1000);
const descripteur = entityToOccluder(wall, viewer.clock.currentTime);

segmentBox(debut, fin, descripteur);
segmentEllipsoid(debut, fin, descripteur);
segmentCylinder(debut, fin, descripteur);
segmentPlane(debut, fin, descripteur);
segmentTriangles(debut, fin, []);
segmentIntersectsSphere(debut, fin, new Cesium.Cartesian3(0, 0, 500), 100);
shapeContainsPoint(new Cesium.Cartesian3(0, 0, 500), descripteur);
segmentOccluder(debut, fin, descripteur);
segmentOccluderExcludingTangent(debut, fin, descripteur, 1e-3);
```

`segmentOccluderExcludingTangent()` est le prédicat utilisé par `viewOf()` pour
rejeter les contacts rasants. L’occlusion ellipsoidique analytique est exposée
séparément :

```js
import { ellipsoidOcclusion } from "open-sensor";

ellipsoidOcclusion(
  sensor.origin,
  ciblePosition,
  Cesium.Ellipsoid.WGS84.oneOverRadii,
  true,
); // { occluded, t }
```

## 6. Rendu et qualité

```js
import { DetailedSensorVolume, RENDER_QUALITY } from "open-sensor";

const volume = new DetailedSensorVolume({
  sensor: antenne,
  scene: viewer.scene,
  renderQuality: RENDER_QUALITY.AUTO,
});
viewer.scene.preUpdate.addEventListener(() => {
  manager.update(2, viewer.clock.currentTime);
  volume.sync();
});
volume.renderQuality = RENDER_QUALITY.HIGH;
console.log(antenne.getMesh(), antenne.getMeshVersion());
volume.destroy();
```

`RENDER_QUALITY.PERFORMANCE` (`0,5`) et `PERFORMANCE_MAX` (`0,25`) pilotent
`viewer.resolutionScale` via le visualiseur, jamais le maillage ni `viewOf()`.

## 7. Entity et CZML

```js
import {
  createSensorFromGraphics,
  DetailedSensorGraphics,
  DetailedSensorVisualizer,
  getManagerOptions,
  initialize,
  processDetailedSensor,
  processSensorManager,
  resolveSensorType,
  sensorModelMatrix,
  sensorSignature,
  SENSOR_TYPES,
  resolveTargetPosition,
  targetHasPosition,
} from "open-sensor";

const graphics = new DetailedSensorGraphics({
  type: "antenna",
  horizontalHalfAngle: Math.PI / 3.0,
  verticalHalfAngle: 0.6,
  zMax: 25000.0,
  managerId: "principal",
});
console.log(resolveSensorType(graphics, viewer.clock.currentTime)); // "antenna"
console.log(SENSOR_TYPES.ANTENNA);
console.log(sensorModelMatrix(entity, viewer.clock.currentTime));
console.log(sensorSignature(graphics, viewer.clock.currentTime, entity));
const copie = createSensorFromGraphics(graphics, viewer.clock.currentTime);

console.log(targetHasPosition(cibleEntity, viewer.clock.currentTime));
console.log(resolveTargetPosition(cibleEntity, viewer.clock.currentTime));

const visualizer = new DetailedSensorVisualizer(viewer.scene, viewer.entities, {
  viewer,
  timeBudgetMs: 2,
  renderQuality: RENDER_QUALITY.AUTO,
});
visualizer.update(viewer.clock.currentTime);
visualizer.getManager("principal");
visualizer.getSensors();
visualizer.getVolumes();
visualizer.destroy();

initialize(viewer);
processDetailedSensor(entity, viewer.clock.currentTime);
processSensorManager(entity, viewer.clock.currentTime);
console.log(getManagerOptions(entity.entityCollection));
```

Le schéma CZML (`openSensor_sensor`, alias `openSensor_model`, et
`openSensor_manager`) est décrit dans [czml-schema.md](czml-schema.md).

## 8. Terrain

```js
import {
  buildTerrainHorizonMap,
  createMaxPyramid,
  createTerrainFirstHitSampler,
  createTerrainHeightField,
  createTerrainSampler,
  encodeTerrainHorizonTexture,
  sampleTerrainHeightField,
  bakeTerrainHeightField,
  encodeTerrainHeightField,
  TERRAIN_HEIGHT_FIELD_DEFAULTS,
  TERRAIN_HORIZON_ENCODING,
  TERRAIN_OCCLUSION_DEFAULTS,
} from "open-sensor";

console.log(TERRAIN_HEIGHT_FIELD_DEFAULTS.width); // 128

// `createTerrainHeightField()` construit un champ vide ; en pratique on utilise
// `bakeTerrainHeightField()`, asynchrone, qui échantillonne un provider.
const vide = createTerrainHeightField({ width: 64, height: 64 });
const champ = await bakeTerrainHeightField(terrainProvider, rectangle, {
  width: 64,
  height: 64,
  level: 10,
});
console.log(
  sampleTerrainHeightField(
    champ,
    Cesium.Math.toRadians(2.35),
    Cesium.Math.toRadians(48.85),
  ),
);
console.log(encodeTerrainHeightField(champ).length, vide.width);

const pyramide = createMaxPyramid(champ);
const carte = buildTerrainHorizonMap(pyramide, sensor.origin, {
  azimuthCount: TERRAIN_OCCLUSION_DEFAULTS.azimuthCount,
  modelMatrix: sensor.modelMatrix,
  maximumRadius: 25000.0,
});
const sampler = createTerrainFirstHitSampler(carte);
sensor.setTerrainSampler(sampler);
manager.setTerrainOcclusion(true);

const samplerDirect = createTerrainSampler(champ, sensor.origin, {
  modelMatrix: sensor.modelMatrix,
  maximumRadius: 25000.0,
});
console.log(TERRAIN_HORIZON_ENCODING.azimuthCount);
console.log(encodeTerrainHorizonTexture(carte).data.length);
```

## 9. 3D Tiles

```js
import {
  createTiles3DFirstHitSampler,
  createTiles3DOcclusion,
  createTiles3DProxyIndex,
  getTiles3DSphere,
  TILES3D_OCCLUSION_DEFAULTS,
} from "open-sensor";

console.log(TILES3D_OCCLUSION_DEFAULTS.leafSize);
const index = createTiles3DProxyIndex({ leafSize: 4 });
const sphère = getTiles3DSphere(tile);
index.add(tile);
const samplerTuiles = createTiles3DFirstHitSampler(index);
sensor.setTiles3DSampler(samplerTuiles);
manager.setTiles3DOcclusion(true);

const occlusion = createTiles3DOcclusion({ leafSize: 4 });
console.log(index.count, sphère.radius, occlusion);
const detach = manager.attachTileset(tileset);
detach();
```

## 10. Modèles glTF

```js
import {
  clearModelBoundsCache,
  configureModelBounds,
  getModelBounds,
  onModelBoundsLoaded,
  parseGltfBounds,
  requestModelBounds,
} from "open-sensor";

const bornes = parseGltfBounds(glbArrayBuffer);
configureModelBounds({
  request: (uri) => fetch(uri).then((r) => r.arrayBuffer()),
});
const enCache = getModelBounds("batiment.glb");
requestModelBounds("batiment.glb");
onModelBoundsLoaded((uri, resultat) => console.log(uri, resultat));
clearModelBoundsCache();
```

Les bornes de modèles alimentent directement `entityToOccluder()` : tant qu’elles
ne sont pas chargées, le modèle n’occulte pas.

## 11. `viewOf()`

```js
const vue = antenne.viewOf(cibleEntity, {
  time: viewer.clock.currentTime,
  inverseRadii: viewer.scene.globe.ellipsoid.oneOverRadii,
  targetId: "cible-1",
  includeOccludedVolume: true,
});

console.log(
  vue && {
    distance: vue.distance,
    inVolume: vue.inVolume,
    occluded: vue.occluded,
    occludedBy: vue.occludedBy, // { kind, id, distance } | null
  },
);
```

`viewOf()` est synchrone et CPU. Toutes les familles de senseurs, y compris
`antenna` et `omni`, reçoivent les occulteurs enregistrés dans le manager :
`manager.addOccluder(wall)` invalide le volume et la requête suit le même
premier hit.

## 12. Matériau d’antenne

Le prototype `prototype/antennes.html` illustre un matériau **local** dont
l’alpha suit `1 / (1 + (r / r0)²)`. Il n’est pas exporté par la bibliothèque et
ne modifie ni le shader de production ni `viewOf()`. Le maillage publié est en
coordonnées monde, d’où la matrice identité sur l’instance.

```js
const vertexShaderSource = `
  in vec3 position3DHigh;
  in vec3 position3DLow;
  in vec4 color;
  in float batchId;
  uniform vec3 u_sensorOriginWC;
  out vec4 v_color;
  out float v_radius;
  void main() {
    vec4 position = czm_computePosition();
    vec4 positionEC = czm_modelViewRelativeToEye * position;
    vec4 originEC = czm_view * vec4(u_sensorOriginWC, 1.0);
    v_radius = length(positionEC.xyz - originEC.xyz);
    v_color = color;
    gl_Position = czm_modelViewProjectionRelativeToEye * position;
  }
`;

const fragmentShaderSource = `
  in vec4 v_color;
  in float v_radius;
  uniform float u_r0;
  uniform float u_attenuationEnabled;
  void main() {
    float ratio = v_radius / max(u_r0, 0.001);
    float attenuation = 1.0 / (1.0 + ratio * ratio);
    float alpha = v_color.a * mix(1.0, attenuation, u_attenuationEnabled);
    out_FragColor = vec4(v_color.rgb, alpha);
  }
`;

manager.addSensor(antenne);
manager.update(Number.POSITIVE_INFINITY, viewer.clock.currentTime);
const mesh = antenne.getMesh();
const geometry = new Cesium.Geometry({
  attributes: {
    position: new Cesium.GeometryAttribute({
      componentDatatype: Cesium.ComponentDatatype.DOUBLE,
      componentsPerAttribute: 3,
      values: mesh.positions,
    }),
  },
  indices: mesh.indices,
  primitiveType: Cesium.PrimitiveType.TRIANGLES,
  boundingSphere: Cesium.BoundingSphere.fromVertices(
    mesh.positions,
    undefined,
    3,
  ),
});
const instance = new Cesium.GeometryInstance({
  geometry,
  modelMatrix: Cesium.Matrix4.IDENTITY,
  attributes: {
    color: Cesium.ColorGeometryInstanceAttribute.fromColor(antenne.color),
  },
});
const appearance = new Cesium.Appearance({
  vertexShaderSource,
  fragmentShaderSource,
  renderState: Cesium.RenderState.fromCache({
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
appearance.uniforms = {
  u_sensorOriginWC: Cesium.Cartesian3.clone(antenne.origin),
  u_r0: 10000.0,
  u_attenuationEnabled: 1.0,
};
const primitive = new Cesium.Primitive({
  geometryInstances: instance,
  appearance,
  asynchronous: false,
});
viewer.scene.primitives.add(primitive);
```

La déclaration `in float batchId;` est requise par le pipeline Cesium même si
le shader ne l’utilise pas. `u_r0` et `u_attenuationEnabled` se modifient sans
reconstruire le maillage.

## 13. Table de couverture

| Export                          | Section | Export                            | Section |
| ------------------------------- | ------- | --------------------------------- | ------- |
| `configureCesium`               | 1       | `getCesium`                       | 1       |
| `resetCesium`                   | 1       | `OccluderRegistry`                | 4       |
| `isOccluderEntity`              | 4       | `OCCLUDER_GRAPHICS`               | 4       |
| `ellipsoidOcclusion`            | 5       | `entityToOccluder`                | 4, 5    |
| `clearModelBoundsCache`         | 10      | `configureModelBounds`            | 10      |
| `getModelBounds`                | 10      | `onModelBoundsLoaded`             | 10      |
| `parseGltfBounds`               | 10      | `requestModelBounds`              | 10      |
| `bakeTerrainHeightField`        | 8       | `createTerrainHeightField`        | 8       |
| `encodeTerrainHeightField`      | 8       | `sampleTerrainHeightField`        | 8       |
| `TERRAIN_HEIGHT_FIELD_DEFAULTS` | 8       | `buildTerrainHorizonMap`          | 8       |
| `createMaxPyramid`              | 8       | `createTerrainFirstHitSampler`    | 8       |
| `createTerrainSampler`          | 8       | `encodeTerrainHorizonTexture`     | 8       |
| `TERRAIN_HORIZON_ENCODING`      | 8       | `TERRAIN_OCCLUSION_DEFAULTS`      | 8       |
| `createTiles3DFirstHitSampler`  | 9       | `createTiles3DOcclusion`          | 9       |
| `createTiles3DProxyIndex`       | 9       | `getTiles3DSphere`                | 9       |
| `TILES3D_OCCLUSION_DEFAULTS`    | 9       | `segmentBox`                      | 5       |
| `segmentEllipsoid`              | 5       | `segmentCylinder`                 | 5       |
| `segmentPlane`                  | 5       | `segmentTriangles`                | 5       |
| `segmentOccluder`               | 5       | `segmentIntersectsSphere`         | 5       |
| `shapeContainsPoint`            | 5       | `createSensorPattern`             | 2, 3    |
| `createConicPattern`            | 3       | `samplePattern`                   | 3       |
| `computeSensorBounds`           | 3       | `cylinderIntersectsSphere`        | 3       |
| `cylinderIntersectsObb`         | 3       | `cylinderIntersectsAabb`          | 3       |
| `descriptorToLocal`             | 3       | `filterCandidates`                | 3       |
| `rayAabb`                       | 3       | `createSpatialHashGrid`           | 3       |
| `createAabbTree`                | 3       | `DetailedSensor`                  | 2, 11   |
| `SENSOR_LOD`                    | 2       | `DetailedSensorVolume`            | 6       |
| `RENDER_QUALITY`                | 6       | `SensorManager`                   | 4       |
| `createSensorFromGraphics`      | 7       | `resolveSensorType`               | 7       |
| `sensorModelMatrix`             | 7       | `sensorSignature`                 | 7       |
| `SENSOR_TYPES`                  | 7       | `segmentOccluderExcludingTangent` | 5       |
| `resolveTargetPosition`         | 7       | `targetHasPosition`               | 7       |
| `DetailedSensorGraphics`        | 7       | `DetailedSensorVisualizer`        | 7       |
| `initialize`                    | 7       | `processDetailedSensor`           | 7       |
| `processSensorManager`          | 7       | `getManagerOptions`               | 7       |
