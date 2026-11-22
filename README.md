# open-sensor

Volumes de senseurs pour CesiumJS : cônes, rectangles et motifs arbitraires,
rendus sous forme de maillages translucides, avec occlusion par l’ellipsoïde, le
terrain, les 3D Tiles et les entités de la scène. Chaque senseur expose aussi une
requête de visibilité `viewOf()`, calculée à partir du **même volume** que celui
qui est affiché.

La version `1.0.0` rompt avec l’ancien plugin `cesium-sensors`. L’ancienne
implémentation reste consultable sur la branche `legacy/cesium-sensors-legacy` et
sur le tag `legacy`.

## Installation

Le projet cible CesiumJS `1.147.0` et Node.js `26.13.0` (voir `.nvmrc`).

```bash
nvm use
npm install
npm run preflight
```

En consommation, le paquet expose un module ESM et déclare CesiumJS comme
dépendance pair :

```bash
npm install cesium@1.147.0 open-sensor
```

### Prérequis : `window.Cesium`

Les modules de la bibliothèque lisent le global `window.Cesium` au moment de
leur évaluation. Avec une balise `<script>`, chargez Cesium avant le module :

```html
<script src="/node_modules/cesium/Build/Cesium/Cesium.js"></script>
<script type="module">
  import { DetailedSensor } from "/dist/open-sensor.js";
</script>
```

Avec un bundler qui importe Cesium en ESM, affectez le global **puis** importez
la bibliothèque dynamiquement :

```js
import * as Cesium from "cesium";

window.Cesium = Cesium;
const { DetailedSensor, SensorManager } = await import("open-sensor");
```

Cet accès implicite au global est une dette technique connue : voir
[le TODO](docs/TODO.md).

## Premier senseur

L’exemple complet ci-dessous crée un cône, le rend dans la scène et interroge une
cible. Il suppose un élément `#cesiumContainer` dans la page.

```js
import * as Cesium from "cesium";

window.Cesium = Cesium;
const { Cartesian3, Color, Ellipsoid, HeadingPitchRange, Transforms, Viewer } =
  Cesium;
const { DetailedSensor, DetailedSensorVolume, SensorManager } =
  await import("open-sensor");

const viewer = new Viewer("cesiumContainer", {
  animation: false,
  baseLayerPicker: false,
  geocoder: false,
  timeline: false,
  baseLayer: false,
});

// Le +Z local est l’axe du senseur : un repère ENU le fait pointer vers le haut.
const origin = Cartesian3.fromDegrees(2.3522, 48.8566, 300.0);
const modelMatrix = Transforms.eastNorthUpToFixedFrame(origin);

const sensor = DetailedSensor.conic({
  id: "radar-paris",
  modelMatrix,
  outerHalfAngle: 0.32, // radians depuis +Z
  innerHalfAngle: 0.05,
  zMin: 0.0,
  zMax: 9000.0, // portée projetée sur +Z, en mètres
  lod: 2,
  color: Color.CYAN.withAlpha(0.45),
  showIntersection: true,
  intersectionColor: Color.WHITE,
});

// Un senseur appartient à un seul manager.
const manager = new SensorManager();
manager.addSensor(sensor);
manager.setCamera(viewer.camera); // priorité des recalculs uniquement

// Le volume ajoute et retire sa Primitive dans scene.primitives.
const volume = new DetailedSensorVolume({ sensor, scene: viewer.scene });

const removeListener = viewer.scene.preUpdate.addEventListener(() => {
  manager.update(2, viewer.clock.currentTime); // budget CPU par frame
  volume.sync(); // reconstruit la Primitive seulement si le maillage change
});

const target = Cartesian3.fromDegrees(2.3522, 48.8566, 1300.0);
const view = sensor.viewOf(target, {
  time: viewer.clock.currentTime,
  inverseRadii: Ellipsoid.WGS84.oneOverRadii,
  targetId: "cible",
});

console.log(view && { distance: view.distance, occluded: view.occluded });

viewer.camera.lookAt(origin, new HeadingPitchRange(0.0, -0.6, 15000.0));

// Nettoyage :
// removeListener();
// volume.destroy();
// manager.removeSensor(sensor);
// sensor.destroy();
```

`viewOf()` est synchrone. Elle retourne `null` si la cible est hors du volume,
si sa position est indisponible, ou si la ligne de visée est occultée. Passez
`includeOccludedVolume: true` pour obtenir quand même la vue et savoir ce qui
bloque :

```ts
interface SensorView {
  sensor: DetailedSensor;
  distance: number; // mètres jusqu’à la surface du volume V
  inVolume: true;
  occluded: boolean;
  occludedBy: {
    kind: "ellipsoid" | "entity" | "terrain" | "tiles3D";
    id: string | null;
    distance: number | null;
  } | null; // null si la ligne de visée est dégagée
}
```

## API publique en bref

| Symbole                                              | Rôle                                                       |
| ---------------------------------------------------- | ---------------------------------------------------------- |
| `DetailedSensor.conic(options)`                      | Fabrique d’un senseur conique                              |
| `DetailedSensor.rectangular(options)`                | Fabrique d’un senseur rectangulaire                        |
| `new DetailedSensor(options)`                        | Motif arbitraire `(clock, élévation)`                      |
| `SensorManager`                                      | Registre des occulteurs, invalidations et budget de calcul |
| `DetailedSensorVolume`                               | Rendu du maillage et du liseré                             |
| `DetailedSensorGraphics`, `DetailedSensorVisualizer` | Pont déclaratif avec les `Entity` Cesium                   |
| `initialize()`                                       | Installation des updaters et visualizers CZML              |
| `OccluderRegistry`, samplers terrain/3D Tiles        | Briques d’occlusion avancées                               |

Les types spécialisés conique et rectangulaire sont internes : utilisez les
fabriques statiques. La référence complète se trouve dans
[l’API publique](docs/api/open-sensor-api.md).

### Créer les trois formes

```js
import { createSensorPattern, DetailedSensor } from "open-sensor";

const conique = DetailedSensor.conic({
  modelMatrix,
  outerHalfAngle: 0.35,
  innerHalfAngle: 0.05,
  zMax: 300000.0,
});

const rectangulaire = DetailedSensor.rectangular({
  modelMatrix,
  xHalfAngle: 0.2,
  yHalfAngle: 0.1,
  zMax: 120000.0,
});

const arbitraire = new DetailedSensor({
  modelMatrix,
  pattern: createSensorPattern([
    [
      { clock: 0.0, elevation: 0.35 },
      { clock: 1.57, elevation: 0.5 },
      { clock: 3.14, elevation: 0.35 },
    ],
  ]),
  zMin: 0.0,
  zMax: 90000.0,
});
```

`clock` est mesuré dans le plan X-Y depuis +X vers +Y ; l’élévation est mesurée
depuis ce plan vers +Z. Pour les fabriques, les demi-angles sont fournis depuis
+Z et convertis en élévation. `zMax` ou `maximumRadius` est obligatoire. Les LOD
`0`, `1` et `2` correspondent à des grilles de `128×32`, `64×16` et `32×8`.

## Fonctionnement interne

```
Entity.detailedSensor ──▶ DetailedSensorVisualizer ──▶ SensorManager
                                   │                        │
                                   ▼                        ▼
                          DetailedSensor (volume V + BDV)
                                   │                        │
                                   ▼                        ▼
                       DetailedSensorVolume          viewOf(target)
                       (maillage + liseré)            (même volume V)
```

1. **Motif et BDV.** Le motif `(clock, élévation)` est converti en borne de
   visibilité (BDV), puis en grille spatiale. Les faisceaux sont lancés depuis
   l’origine du senseur vers chaque cellule.
2. **Calcul incrémental.** `sensor.update(budgetMs)` avance le balayage par
   tranches de 2 ms par défaut. Aucun maillage partiel n’est publié : le volume
   rendu et les requêtes voient toujours un `V` complet. `getMeshVersion()`
   permet de détecter un nouveau maillage.
3. **Invalidations.** Le `SensorManager` surveille les occulteurs et trois
   booléens globaux (`ellipsoid`, `terrain`, `tiles3D`). Un changement incrémente
   une version et rend les senseurs concernés sales. La caméra sert uniquement à
   prioriser les recalculs : elle n’exclut aucune requête.
4. **Samplers.** Terrain et 3D Tiles sont exposés sous le contrat
   `(apexWC, directionWC, maximumRadius) => distance | null`. Le même sampler
   alimente le maillage CPU et `viewOf()` ; il n’y a qu’une source de vérité.
5. **Rendu.** `DetailedSensorVolume.sync()` ne reconstruit la `Primitive` que
   quand `getMeshVersion()` change. Couleurs, `showVolume` et
   `showIntersection` ne modifient que des uniforms. La carte d’horizon du
   terrain est encodée en texture, sans ray-marching par fragment ; le shader
   teste jusqu’à 8 occulteurs analytiques.

Changer le LOD, les occulteurs ou un sampler invalide le volume et déclenche un
nouveau calcul.

## Intégration Entity

Les entités portent la pose et les propriétés du senseur ; le visualizer crée
les senseurs, les volumes et les managers, puis remplace les primitives quand le
maillage change. N’ajoutez pas vous-même ces primitives à la scène.

```js
const { DetailedSensorGraphics, DetailedSensorVisualizer } =
  await import("open-sensor");

const position = Cartesian3.fromDegrees(-75.0, 40.0, 1200000.0);
const entity = viewer.entities.add({
  id: "satellite-001",
  position,
  orientation: Transforms.headingPitchRollQuaternion(
    position,
    new HeadingPitchRoll(0.0, -0.1, 0.0),
  ),
});

entity.addProperty("detailedSensor");
entity.detailedSensor = new DetailedSensorGraphics({
  id: "radar-avant",
  type: "conic",
  outerHalfAngle: 0.32,
  zMax: 900000.0,
  lod: 2,
  color: Color.CYAN.withAlpha(0.45),
  showVolume: true,
  showIntersection: true,
  managerId: "principal",
});

const visualizer = new DetailedSensorVisualizer(viewer.scene, viewer.entities, {
  timeBudgetMs: 2,
});
const removeListener = viewer.scene.preUpdate.addEventListener(() => {
  visualizer.update(viewer.clock.currentTime);
});

const manager = visualizer.getManager("principal");
manager.setCamera(viewer.camera);
const sensors = visualizer.getSensors();
```

Les propriétés temporelles Cesium sont acceptées. Modifier `entity.position`,
`entity.orientation` ou `entity.detailedSensor` suffit : le prochain `update()`
reconstruit le senseur si sa signature change. Retirer l’entité détruit son
senseur et son volume. En fin de vie :

```js
removeListener();
visualizer.destroy();
```

## CZML

Appelez `initialize()` avant tout chargement : il enregistre les updaters
`openSensor_sensor` / `openSensor_manager` et installe un visualizer sur chaque
`DataSourceDisplay`. Ne créez pas de second visualizer pour ces mêmes entités.

```js
const { CzmlDataSource } = Cesium;
const { initialize } = await import("open-sensor");

initialize();

const dataSource = await CzmlDataSource.load("sensors.czml");
await viewer.dataSources.add(dataSource);
```

Paquet minimal :

```json
{
  "id": "satellite-001",
  "position": { "cartesian": [1266405.0, -4726289.0, 4078243.0] },
  "orientation": { "unitQuaternion": [0.0, 0.0, 0.0, 1.0] },
  "openSensor_sensor": {
    "id": "radar-front",
    "type": "conic",
    "outerHalfAngle": 0.35,
    "zMax": 300000.0,
    "showVolume": true,
    "showIntersection": true,
    "color": { "rgba": [255, 255, 255, 128] },
    "managerId": "principal"
  }
}
```

Un paquet `openSensor_manager` configure les trois booléens globaux :
`{ "id": "manager-config", "openSensor_manager": { "ellipsoid": true, "terrain": false, "tiles3D": false } }`.
`openSensor_model` est un alias de `openSensor_sensor`. Voir
[le schéma CZML](docs/api/czml-schema.md).

## Occlusion

### Entités

Le manager tient un registre explicite d’entités occultantes ; il n’ajoute rien
automatiquement. `OccluderRegistry` et `isOccluderEntity()` fournissent le filtre
des entités volumiques opaques si vous souhaitez le prolonger. Un mur translucide
ou une entité hors collection est déclaré à la main :

```js
manager.addOccluder(wall);
manager.removeOccluder(wall);
```

`excludedEntities` (ou `excludedEntityIds` côté Entity/CZML) exclut une entité
des occulteurs d’un senseur. La cible ne s’occulte jamais elle-même.

### Terrain

```js
const { createTerrainSampler } = await import("open-sensor");

const sampler = createTerrainSampler(field, sensor.origin, {
  modelMatrix: sensor.modelMatrix,
  maximumRadius: Math.hypot(sensor.bounds.radius, sensor.bounds.zMax),
});
sensor.setTerrainSampler(sampler);
manager.setTerrainOcclusion(true);
```

`createTerrainSampler()` enchaîne la max-pyramid, la carte d’horizon (64
azimuts par défaut) et le sampler de premier hit. La même carte est encodée dans
la texture du volume. `manager.attachGlobe(viewer.scene.globe)` abonne le
manager aux événements de chargement du relief.

### 3D Tiles

`SensorManager` indexe les sphères englobantes des tuiles vivantes dans un BVH
de proxies conservatifs. Aucun `pickFromRay` n’est lancé par faisceau.

```js
manager.setTiles3DOcclusion(true);
const detach = manager.attachTileset(tileset);
// … plus tard :
detach();
```

Les proxies suivent `tileLoad` / `tileUnload` et l’état de visibilité des tuiles.
Le prototype fournit une fixture 3D Tiles locale et un bouton « Bâtiments 3D :
ON/OFF » pour explorer ce comportement.

## Limites actuelles

- `window.Cesium` doit être défini avant l’import de la bibliothèque.
- WebGPU n’est pas pris en charge.
- Le shader teste au plus 8 occulteurs analytiques par senseur.
- Les proxies 3D Tiles sont conservatifs ; le comportement avec un vrai jeu de
  tuiles reste à valider au-delà de la fixture locale.
- Les modèles concaves sont approchés par leur boîte englobante pour la requête.
- Les vues 2D / Columbus / morph et les navigateurs autres que Chromium ne sont
  pas encore qualifiés.
- Les benchmarks automatiques tournent sous Chromium headless + SwiftShader :
  ils décrivent une tendance relative, pas une mesure de GPU matériel.

## Développement

```bash
npm run build        # bundle esbuild -> dist/open-sensor.js
npm test             # runner Node : 208 tests unitaires
npm run test:e2e     # Playwright : 35 tests, environ 3 minutes
npm run lint         # ESLint
npm run docs         # JSDoc -> dist/docs
npm run preflight    # contrôle de l’environnement
```

```bash
npm run start:prototype
# http://127.0.0.1:5173/prototype/index.html
```

Le prototype simule un réseau de pylônes sur 100 km, avec terrain, occlusion
3D Tiles et requête `viewOf()`. Mesures CPU :

```bash
npm run benchmark         # visibilité : 1, 100, 400 et 500 senseurs
npm run benchmark:shader  # lot d’occulteurs analytiques
```

La suite complète avant modification est documentée dans
[le TODO](docs/TODO.md) : build, tests unitaires, lint, e2e, docs, pré-vol et
`git diff --check`. Le formatage global reste une dette connue
(`npm run format:check` échoue sur des fichiers non touchés par la reprise).

## Aller plus loin

- [Spécification du modèle de senseur](docs/technical/spec-modele-senseur.md)
- [Référence de l’API publique](docs/api/open-sensor-api.md)
- [Schéma CZML](docs/api/czml-schema.md)
- [Requête de visibilité](docs/queries/visibility-query.md)
- [Protocole de benchmark](docs/performance/benchmark-protocol.md)
- [Décisions architecturales](docs/decisions/)
- [TODO et état courant](docs/TODO.md)
- [Journal de travail](docs/work-log/)

## Licence

Apache 2.0. Voir [LICENSE.md](LICENSE.md).
