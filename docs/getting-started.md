# Guide de démarrage `open-sensor`

Guide pratique de l’API actuelle (v1.0.0) : installation, premier senseur,
requête de visibilité, intégration Entity/CZML et occlusion de scène.

## 1. Installation et prérequis

```bash
npm install cesium open-sensor
```

Les modules lisent `window.Cesium` au moment de leur évaluation : le global doit
exister avant le premier import de `open-sensor`.

```html
<script src="/node_modules/cesium/Build/Cesium/Cesium.js"></script>
<script type="module">
  import {
    DetailedSensor,
    DetailedSensorVolume,
    SensorManager,
  } from "open-sensor";
  // …
</script>
```

Avec un bundler ESM :

```js
import * as Cesium from "cesium";

window.Cesium = Cesium;

const { DetailedSensor, SensorManager } = await import("open-sensor");
```

La version de CesiumJS validée est `1.147.0` (`peerDependencies`).

## 2. Premier senseur (sans Entity)

Le senseur porte son motif et ses bornes ; le `SensorManager` fournit les
occulteurs et pilote le calcul incrémental ; le `DetailedSensorVolume` dessine le
maillage résultant.

```js
import { Cartesian3, Color, Ellipsoid, Transforms, Viewer } from "cesium";
import {
  DetailedSensor,
  DetailedSensorVolume,
  SensorManager,
} from "open-sensor";

const viewer = new Viewer("cesiumContainer", {
  animation: false,
  timeline: false,
  baseLayer: false,
  baseLayerPicker: false,
  geocoder: false,
});

const origin = Cartesian3.fromDegrees(-75.0, 40.0, 1200000.0);
const modelMatrix = Transforms.eastNorthUpToFixedFrame(origin);

const sensor = DetailedSensor.conic({
  id: "senseur-principal",
  modelMatrix,
  outerHalfAngle: 0.32, // demi-angle depuis +Z, en radians
  innerHalfAngle: 0.0,
  zMax: 900000.0, // borne projetée sur l’axe Z du senseur
  color: Color.CYAN.withAlpha(0.35),
  showVolume: true,
  showIntersection: true,
  lod: 2,
});

const manager = new SensorManager({
  ellipsoid: true,
  terrain: false,
  tiles3D: false,
});
manager.addSensor(sensor);
manager.setCamera(viewer.camera); // priorité d’affichage uniquement

const volume = new DetailedSensorVolume({ sensor, scene: viewer.scene });

viewer.scene.preRender.addEventListener(() => {
  manager.update(2, viewer.clock.currentTime); // budget CPU par frame
  volume.sync(); // publie le maillage quand sa version change
});
```

`DetailedSensor.conic()`, `DetailedSensor.rectangular()`,
`DetailedSensor.antenna()` et `DetailedSensor.omni()` créent les spécialisations
courantes sans `new`. Elles renvoient un `DetailedSensor` dont le motif est
calculé à partir des paramètres fournis. Les types spécialisés sont internes à
la bibliothèque. `antenna()` décrit un secteur à lobes (lobe principal, lobes
secondaires et lobe arrière) et `omni()` un émetteur à couverture azimutale
complète. Les deux fonctionnent avec `viewOf()` comme les autres fabriques.

`zMin` et `zMax` sont des distances **le long de l’axe local +Z**, pas des
rayons depuis l’origine. Pour un cône, `zMax` remplace la notion de portée
radiale ; `maximumRadius` reste accepté comme passerelle et est converti en
`zMax`.

## 3. Requête de visibilité

`viewOf()` est synchrone et dérive de la même géométrie que le volume affiché.

```js
const target = viewer.entities.add({
  id: "cible",
  position: Cartesian3.fromDegrees(-75.0, 40.0, 1300000.0),
});

const view = sensor.viewOf(target, {
  time: viewer.clock.currentTime,
  inverseRadii: viewer.scene.globe.ellipsoid.oneOverRadii,
  targetId: "cible", // exclut la cible de ses propres occulteurs
  includeOccludedVolume: true,
});

if (view) {
  console.log(view.sensor.id, view.distance, view.occluded, view.occludedBy);
}
```

La réponse contient `sensor`, `distance` (mètres jusqu’à la surface de V),
`inVolume`, `occluded` et `occludedBy` (`ellipsoid`, `entity`, `terrain` ou
`tiles3D`). Sans `inverseRadii`, l’ellipsoïde n’est pas testé dans la requête.
Voir [la requête de visibilité](queries/visibility-query.md).

Plusieurs senseurs : interrogez ceux du visualizer ou du manager.

```js
const views = visualizer
  .getSensors()
  .map((sensor) =>
    sensor.viewOf(target, { inverseRadii: Ellipsoid.WGS84.oneOverRadii }),
  )
  .filter(Boolean)
  .sort((a, b) => a.distance - b.distance);
```

## 4. Intégration Entity et CZML

### Entité pilotée

```js
import { Color, HeadingPitchRoll } from "cesium";
import { DetailedSensorGraphics, DetailedSensorVisualizer } from "open-sensor";

const satellitePosition = Cartesian3.fromDegrees(-75.0, 40.0, 1200000.0);

const satellite = viewer.entities.add({
  id: "satellite-001",
  position: satellitePosition,
  orientation: Transforms.headingPitchRollQuaternion(
    satellitePosition,
    new HeadingPitchRoll(0.0, 0.0, 0.0),
  ),
  detailedSensor: new DetailedSensorGraphics({
    type: "conic",
    outerHalfAngle: 0.32,
    zMax: 900000.0,
    color: Color.CYAN.withAlpha(0.35),
    showVolume: true,
    showIntersection: true,
    managerId: "principal",
  }),
});

const visualizer = new DetailedSensorVisualizer(viewer.scene, viewer.entities);
const manager = visualizer.getManager("principal");
manager.setCamera(viewer.camera);

viewer.scene.preRender.addEventListener(() => {
  visualizer.update(viewer.clock.currentTime);
});
```

Chaque propriété de `DetailedSensorGraphics` accepte une valeur simple ou une
`Property` Cesium. `managerId` regroupe les senseurs par `SensorManager` ;
`excludedEntityIds` exclut des occulteurs par identifiant d’entité. Le cycle de
vie (ajout, retrait, destruction) est géré par le visualizer via
`visualizer.destroy()`.

### Chargement CZML

```js
import { initialize } from "open-sensor";
import { CzmlDataSource } from "cesium";

initialize(); // avant le premier chargement CZML
await viewer.dataSources.add(await CzmlDataSource.load("scene.czml"));
```

Les clés reconnues sont `openSensor_sensor` (alias `openSensor_model`) sur
l’entité porteuse et `openSensor_manager` pour la configuration globale de la
collection. Le schéma complet est décrit dans
[le schéma CZML](api/czml-schema.md).

## 5. Occlusion de scène

### Entités opaques

Les occulteurs sont enregistrés explicitement sur le manager. Le filtre par
défaut retient les graphismes volumiques opaques (`box`, `ellipsoid`,
`cylinder`, `plane`, `wall`, `corridor`, `polygon`, `polylineVolume`, `model`)
et ignore les entités translucides, les contours seuls et les entités porteuses
d’un senseur.

```js
manager.addOccluder(batimentEntity);
manager.removeOccluder(batimentEntity);
manager.addSensor(senseurSecondaire, {
  excludedEntities: [target],
});
```

### Relief

Le relief est représenté par une max-pyramid puis une carte d’horizon par
senseur. Le sampler CPU et la texture du volume lisent la même carte. Dans les
exemples ci-dessous, `manager` est celui obtenu avec `visualizer.getManager()`
ou construit directement.

```js
import { bakeTerrainHeightField, createTerrainSampler } from "open-sensor";

const field = await bakeTerrainHeightField(
  viewer.terrainProvider,
  rectangle, // { west, south, east, north } en radians
  { width: 96, height: 96, level: 10 },
);
const sampler = createTerrainSampler(field, sensor.origin, {
  modelMatrix: sensor.modelMatrix,
  maximumRadius: Math.hypot(sensor.bounds.radius, sensor.bounds.zMax),
});
sensor.setTerrainSampler(sampler);

manager.setTerrainOcclusion(true);
manager.attachGlobe(viewer.scene.globe);
manager.notifyTerrainChanged();
```

`buildTerrainHorizonMap`, `createMaxPyramid`, `createTerrainFirstHitSampler` et
`encodeTerrainHorizonTexture` permettent de construire ce pipeline étape par
étape. Le contrat d’un sampler est
`(apexWC, directionWC, maximumRadius) => distance | null`.

### 3D Tiles

Le manager indexe les proxies des tuiles chargées (`boundingSphere`, puis OBB du
contenu quand il est disponible) dans un BVH.

```js
manager.setTiles3DOcclusion(true);
const detacher = manager.attachTileset(tileset);

// `tileVisible` est émis à chaque frame : comparez les tuiles vues d’une frame
// à l’autre, puis appelez :
manager.syncTiles3DVisibility(tile, true); // ou false à la disparition
console.log(manager.tiles3DProxyCount);
```

Seules les tuiles vivantes dans le cache participent à l’occlusion. Voir
[l’API publique](api/open-sensor-api.md) pour les signatures complètes.

## 6. Vérification

```bash
npm test          # 313 tests unitaires
npm run test:e2e  # 46 tests Playwright
```
