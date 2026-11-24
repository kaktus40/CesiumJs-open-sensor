# API publique `open-sensor`

## Statut

Référence de l’API actuelle (v1.0.0), validée avec CesiumJS `1.147.0`.

```bash
npm install cesium open-sensor
```

La bibliothèque résout Cesium via un point d'injection centralisé. Deux usages
sont possibles (voir [ADR-0010](../decisions/ADR-0010-injection-cesium.md)) :

```js
// Recommandé avec un bundler, et obligatoire hors navigateur :
import * as Cesium from "cesium";
import { configureCesium } from "open-sensor";

configureCesium(Cesium); // avant tout autre import de la bibliothèque
```

```html
<!-- Usage historique avec une balise <script> : le repli suffit -->
<script src="/node_modules/cesium/Build/Cesium/Cesium.js"></script>
<script type="module">
  import { DetailedSensor } from "/dist/open-sensor.js";
</script>
```

## Résolution de Cesium

| Export            | Rôle                                                                      |
| ----------------- | ------------------------------------------------------------------------- |
| `configureCesium` | Injecte explicitement l'espace de noms Cesium, avant l'import des modules |
| `getCesium`       | Retourne l'objet injecté, sinon `window.Cesium`, sinon un objet vide      |
| `resetCesium`     | Efface l'injection courante (réservé aux tests)                           |

Les modules captent la référence Cesium lors de leur première évaluation :
`configureCesium()` doit donc être appelé avant d'importer le reste de la
bibliothèque. Le repli sur `window.Cesium` préserve les pages qui chargent
Cesium par balise `<script>` ; il ne couvre pas `window.CESIUM_BASE_URL`, qui
reste à configurer par la page hôte pour les ressources statiques.

## Modèle en bref

| Élément                                                  | Rôle                                                                           |
| -------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `DetailedSensor`                                         | Volume V calculé sur CPU, motif arbitraire, bornes `zMin`/`zMax`               |
| `DetailedSensor.conic()`, `DetailedSensor.rectangular()` | Fabriques pour les motifs conique et rectangulaire                             |
| `DetailedSensor.antenna()`, `DetailedSensor.omni()`      | Fabriques pour les lobes d’antenne et les émetteurs omnidirectionnels          |
| `SensorManager`                                          | Registre des occulteurs, booléens globaux, invalidations, budget de calcul     |
| `DetailedSensorVolume`                                   | Primitive qui rend le maillage de V et le liseré                               |
| `RENDER_QUALITY`                                         | Qualité de rendu (`HIGH` par défaut, `AUTO`, `PERFORMANCE`, `PERFORMANCE_MAX`) |
| `DetailedSensorGraphics`, `DetailedSensorVisualizer`     | Pont déclaratif avec les `Entity` Cesium                                       |
| `initialize([viewer])`                                   | Enregistrement de l’intégration CZML, avec pilotage optionnel de la résolution |

Un senseur appartient à un seul manager. La caméra ne sert qu’à prioriser les
recalculs : elle n’exclut aucun senseur d’une requête.

## Création d’un senseur

```js
import { createSensorPattern, DetailedSensor } from "open-sensor";

const conique = DetailedSensor.conic({
  id: "radar",
  modelMatrix,
  outerHalfAngle: 0.35, // depuis +Z, radians
  innerHalfAngle: 0.05,
  zMin: 0.0,
  zMax: 300000.0,
  lod: 1,
});

const rectangulaire = DetailedSensor.rectangular({
  modelMatrix,
  xHalfAngle: 0.2,
  yHalfAngle: 0.1,
  zMax: 120000.0,
});

const antenne = DetailedSensor.antenna({
  id: "site-1-secteur-a",
  modelMatrix,
  horizontalHalfAngle: Math.PI / 3.0,
  verticalHalfAngle: (32.5 * Math.PI) / 180.0,
  sideLobeCount: 1,
  sideLobeRatio: 0.35,
  frontToBackRatio: 0.25,
  zMax: 25000.0,
});

const radio = DetailedSensor.omni({
  id: "emetteur-radio",
  modelMatrix,
  verticalHalfAngle: Math.PI / 6.0,
  zMax: 25000.0,
});

const detaille = new DetailedSensor({
  pattern: createSensorPattern([
    [
      { clock: 0.0, elevation: 0.35 },
      { clock: 1.57, elevation: 0.5 },
      { clock: 3.14, elevation: 0.35 },
    ],
  ]),
  modelMatrix,
  zMin: 0.0,
  zMax: 90000.0,
});
```

Les quatre fabriques statiques — `conic()`, `rectangular()`, `antenna()` et
`omni()` — sont les seules façons publiques de créer ces motifs : elles renvoient
un `DetailedSensor` sans `new`, avec la même validation que le constructeur de
base. Les types spécialisés qui calculent les motifs sont internes à la
bibliothèque.

Pour `antenna()`, le volume est l’union binaire d’un lobe principal, de paires
de lobes secondaires et d’un lobe arrière. `sideLobeRatio` et
`frontToBackRatio` sont des facteurs de dimension angulaire, pas des rapports de
gain en dB. `omni()` couvre tout l’azimut dans une bande d’élévation bornée par
`verticalHalfAngle` (π/6 par défaut), sans lobes secondaires. Quand
`modelMatrix` est absent, `azimuth` et `tilt` orientent l’axe +Z ; fourni, le
`modelMatrix` est prioritaire et ces deux champs ne sont que des métadonnées.
`viewOf()` interroge ces deux motifs comme les précédents, sans API distincte.

`clock` est mesuré dans le plan X-Y depuis +X vers +Y ; `élévation` est mesurée
depuis le plan X-Y vers +Z et doit rester dans `]0, π/2[`. Pour les fabriques
conique et rectangulaire, les demi-angles sont fournis depuis +Z et convertis en
élévation (`élévation = π/2 − demiAngle`).

### Options communes

| Option              | Défaut           | Description                                                               |
| ------------------- | ---------------- | ------------------------------------------------------------------------- |
| `id`                | —                | Identifiant métier du senseur                                             |
| `modelMatrix`       | identité         | Matrice local → monde ; origine et axe +Z en sont extraits                |
| `pattern` / `conic` | —                | Motif explicité ou raccourci `{ elevationMin, elevationMax }`             |
| `zMin`              | `0`              | Borne inférieure projetée sur +Z                                          |
| `zMax`              | —                | Borne supérieure projetée sur +Z (obligatoire pour les types spécialisés) |
| `maximumRadius`     | —                | Passerelle de portée convertie en `zMax` quand `zMax` est absent          |
| `lod`               | `2`              | `0`, `1` ou `2` (voir `SENSOR_LOD`)                                       |
| `timeBudgetMs`      | `2`              | Budget par appel à `sensor.update()`                                      |
| `tangencyEpsilon`   | `1e-3`           | Rejet des contacts rasants ; `0` le désactive                             |
| `cellSize`          | déduit de la BDV | Taille de cellule de la grille spatiale                                   |
| `showVolume`        | `true`           | Affichage du volume                                                       |
| `showIntersection`  | `false`          | Affichage du liseré                                                       |
| `color`             | blanc à 0,35     | Couleur du volume                                                         |
| `intersectionColor` | blanc            | Couleur du liseré                                                         |
| `intersectionWidth` | `5`              | Largeur du liseré en pixels                                               |

`SENSOR_LOD` donne les résolutions `0: 128×32`, `1: 64×16`, `2: 32×8`
(clock × élévation).

### `DetailedSensor`

| Membre                                                   | Description                                                                   |
| -------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `getMesh()`                                              | Dernier maillage complet `{ positions, indices, vertexCount, triangleCount }` |
| `getMeshVersion()`                                       | Version du maillage publié, `-1` avant le premier calcul                      |
| `update(budgetMs?)`                                      | Avance le balayage des faisceaux ; `true` si le maillage a été publié         |
| `viewOf(target, options?)`                               | Vue d’une cible, dérivée du même volume V                                     |
| `setOccluders(descriptors)`                              | Remplace les descripteurs d’occulteurs fournis par le manager                 |
| `setTerrainSampler(sampler)`                             | Injecte le sampler terrain (`undefined` le désactive)                         |
| `getTerrainHorizonMap()`                                 | Carte d’horizon partagée avec le sampler                                      |
| `setTiles3DSampler(sampler)`                             | Injecte le sampler des proxies 3D Tiles                                       |
| `setOcclusionOptions({ ellipsoid, terrain, tiles3D })`   | Applique les booléens du manager                                              |
| `setVersions({ entities, terrain, tiles3D, ellipsoid })` | Déclare les versions externes dont dépend V                                   |
| `dirty`, `version`, `stats`, `bounds`, `origin`, `axis`  | État et statistiques en lecture seule                                         |
| `destroy()`, `isDestroyed()`                             | Libération des références                                                     |

Le calcul est paresseux et incrémental : un maillage partiel n’est jamais
publié. Changer de LOD, d’occulteurs ou de sampler invalide V.

## `SensorManager`

```js
import { SensorManager } from "open-sensor";

const manager = new SensorManager({
  ellipsoid: true, // défaut
  terrain: false, // défaut
  tiles3D: false, // défaut
  occluderFilter: isOccluderEntity, // défaut ; filtre des collections attachées
});
manager.addSensor(sensor, { excludedEntities: [cibleEntity] });
manager.setCamera(viewer.camera);
const publies = manager.update(2, viewer.clock.currentTime);
```

| Méthode / membre                                                               | Description                                                                                                                                   |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `addSensor(sensor, { excludedEntities })`                                      | Attache le senseur ; `registerSensor` est un alias. Double appartenance → `Error`                                                             |
| `removeSensor(sensor)`                                                         | Détache le senseur                                                                                                                            |
| `getSensors(result?)`                                                          | Liste des senseurs attachés                                                                                                                   |
| `addOccluder(entity)` / `removeOccluder(entity)`                               | Registre explicite des entités occultantes ; outrepasse `occluderFilter`                                                                      |
| `attachEntityCollection(entities)` / `detachEntityCollection(entities)`        | Suivi optionnel d’une `EntityCollection` ; `true` si l’état a changé, `Error` si la valeur n’est pas une collection ou si un `id` collisionne |
| `setEllipsoidOcclusion(v)`, `setTerrainOcclusion(v)`, `setTiles3DOcclusion(v)` | Booléens globaux, avec invalidation                                                                                                           |
| `getOcclusionOptions()`                                                        | Copie des trois booléens                                                                                                                      |
| `setCamera(camera)`                                                            | Priorité d’affichage uniquement                                                                                                               |
| `notifyTerrainChanged(sphere?)`                                                | Invalide tout le relief, ou seulement les senseurs croisant la sphère                                                                         |
| `notifyTiles3DChanged(sphere?)`                                                | Invalide les proxies 3D Tiles                                                                                                                 |
| `attachGlobe(globe)`                                                           | Abonnement à `tileLoadProgressEvent` et `terrainProviderChanged` ; retourne le désabonnement                                                  |
| `attachTileset(tileset)`                                                       | Abonnement à `tileLoad` / `tileUnload` ; retourne le désabonnement                                                                            |
| `syncTiles3DVisibility(tile, visible)`                                         | Ajoute/retire un proxy quand `tileVisible` change                                                                                             |
| `getTiles3DSampler()`                                                          | Sampler des proxies, ou `undefined` si désactivé                                                                                              |
| `tiles3DProxyCount`                                                            | Nombre de proxies dans l’index                                                                                                                |
| `update(timeBudgetMs?, time?)`                                                 | Recalcule les senseurs sales dans le budget ; retourne le nombre de maillages publiés                                                         |
| `changed`                                                                      | Événement Cesium émis quand le registre ou les booléens changent                                                                              |
| `version`                                                                      | `{ entities, terrain, tiles3D, ellipsoid }`                                                                                                   |
| `destroy()`, `isDestroyed()`                                                   | Détache les senseurs et libère les abonnements                                                                                                |

Les exclusions `excludedEntities` sont comparées par référence d’`Entity`. Celles
issues de CZML (`excludedEntityIds`) sont résolues dans la collection du
visualizer. Les senseurs ne sont pas retirés d’une requête pour cause de caméra.

### Collections d’entités

Le suivi des collections est **opt-in** : ni le constructeur, ni le visualizer,
ni `initialize()` n’attachent automatiquement `viewer.entities`. L’application
décide quelles collections alimentent chaque manager, ce qui permet à une scène
multi-sources de relier ses occulteurs sans partager les managers :

```js
const visualizer = /* visualizer CZML ou Entity */;
const manager = visualizer.getManager("principal");
manager.attachEntityCollection(viewer.entities);
manager.attachEntityCollection(czmlDataSource.entities); // au besoin
manager.detachEntityCollection(viewer.entities);
```

`occluderFilter` ne s’applique qu’aux entités issues de collections attachées ;
`addOccluder()` l’outrepasse. Une même entité peut provenir à la fois d’un
enregistrement explicite et d’une ou plusieurs collections : détacher une source
ne retire ni les autres ni l’enregistrement explicite. En revanche, deux
entités **distinctes** partageant le même `id` lèvent une `Error` ; la collection
est validée entièrement avant tout abonnement, donc une collision n’a aucun
effet sur le registre.

## Rendu : `DetailedSensorVolume`

```js
const volume = new DetailedSensorVolume({ sensor, scene: viewer.scene });
volume.sync(); // à appeler après manager.update()
volume.destroy();
```

Le `Primitive` n’est reconstruit que lorsque `getMeshVersion()` change. Les
basculements `showVolume`, `showIntersection` et les couleurs ne modifient que
les uniforms. Quand une carte d’horizon est disponible, elle est encodée dans
la texture du volume, sans échantillonnage du relief par fragment.

### Qualité de rendu (P12.1)

```js
import { DetailedSensorVolume, RENDER_QUALITY } from "open-sensor";

const volume = new DetailedSensorVolume({
  sensor,
  scene: viewer.scene,
  renderQuality: RENDER_QUALITY.AUTO,
});
volume.renderQuality = RENDER_QUALITY.HIGH; // uniforms uniquement
```

`RENDER_QUALITY.HIGH` est la valeur par défaut et reproduit exactement le
rendu P11.11d. `RENDER_QUALITY.AUTO` dégrade seulement les volumes de faible
priorité écran : le rayon de la BDV est projeté sur la hauteur du canvas avec le
champ de vision vertical de la caméra ; en dessous de 8 pixels, le liseré est
désactivé (`u_showIntersection = false`) et le lot d’occulteurs GPU est plafonné
à 4, les plus proches de l’apex étant conservés. Sans caméra perspective ni
canvas exploitables, aucun volume n’est dégradé.

`RENDER_QUALITY.PERFORMANCE` et `RENDER_QUALITY.PERFORMANCE_MAX` ajoutent une
réduction globale de résolution (ADR-0012) : le visualiseur applique
`viewer.resolutionScale = 0.5` ou `0.25` et appelle `viewer.resize()`. Le shader
reste complet dans les deux cas ; seul le canvas WebGL est réduit. Le retour à
`HIGH` ou `AUTO` restaure `1.0`. La résolution étant globale au viewer, les
bâtiments 3D, le terrain et l’imagerie perdent aussi en définition ; les éléments
DOM restent nets. Ces deux valeurs sont réservées aux scènes denses où le gain
de remplissage prime sur la netteté.

Le visualiseur ne pilote la résolution que si un `viewer` lui est fourni :

```js
const visualizer = new DetailedSensorVisualizer(viewer.scene, viewer.entities, {
  viewer: viewer,
  renderQuality: RENDER_QUALITY.PERFORMANCE,
});
```

Avec CZML, `initialize(viewer)` enregistre le viewer : le visualizer ajouté à
chaque `DataSourceDisplay` reçoit alors le viewer correspondant à sa scène.
L’appel historique `initialize()` sans argument reste valide, mais ne permet pas
de modifier la résolution. Si un viewer a été enregistré pour une autre scène,
le visualizer expose `viewerMissingForScene = true` à titre de diagnostic ; le
repli reste silencieux et aucune résolution n’est appliquée.

La valeur de `viewer.resolutionScale` visible avant le premier écrit est
mémorisée et restaurée par `destroy()`, à condition que cette instance possède
encore la propriété et que le viewer n’ait pas été modifié entre-temps. Si
plusieurs visualizers écrivent la même résolution, la restauration n’intervient
qu’après la destruction du dernier.

La visibilité du volume (`u_volumeAlpha`) n’est jamais modifiée par `AUTO`, ni
par `PERFORMANCE` / `PERFORMANCE_MAX`, et `viewOf()` continue d’utiliser le volume
V CPU exact. Le changement de qualité ne touche ni `sensor.lod`, ni
`sensorSignature`, ni `getMeshVersion()`, n’appelle pas `_invalidate()` et ne
recrée pas le `Primitive`.

Le seuil visuel de `PERFORMANCE` porte sur la scène sans 3D Tiles : au moins
30 dB de PSNR, 0,95 de SSIM et au plus 5 % de pixels dont un canal diffère de
plus de 10 sur 255. Les captures et les trois métriques sont produites par
`tests/e2e/performance-visual-metrics.spec.js`. `PERFORMANCE_MAX` ne respecte pas
ce seuil et est une dégradation assumée.

## Intégration Entity

### `DetailedSensorGraphics`

Propriétés (valeur simple ou `Property` Cesium) : `type`, `contours`, `zMin`,
`zMax`, `outerHalfAngle`, `innerHalfAngle`, `xHalfAngle`, `yHalfAngle`,
`horizontalHalfAngle`, `verticalHalfAngle`, `sideLobeCount`, `sideLobeRatio`,
`frontToBackRatio`, `azimuth`, `tilt`, `maximumRadius`, `lod`, `showVolume`,
`showIntersection`, `intersectionColor`, `intersectionWidth`, `color`,
`managerId`, `excludedEntityIds`, `show`, `id`.

`type` vaut `detailed`, `conic`, `rectangular`, `antenna` ou `omni`. Quand il est
omis, `resolveSensorType()` l’infère de `contours`, puis de `xHalfAngle` /
`yHalfAngle`, puis de `horizontalHalfAngle` / `verticalHalfAngle`, sinon de
`outerHalfAngle`. Le type `omni` reste explicite. `createSensorFromGraphics()`
construit le senseur correspondant ; `sensorSignature()` évite une
reconstruction quand les entrées n’ont pas changé.

### `DetailedSensorVisualizer`

```js
const visualizer = new DetailedSensorVisualizer(viewer.scene, viewer.entities, {
  timeBudgetMs: 2,
  viewer: viewer,
  renderQuality: RENDER_QUALITY.AUTO,
});
visualizer.update(viewer.clock.currentTime); // une fois par frame
visualizer.getManager("principal");
visualizer.getSensors();
visualizer.getVolumes();
visualizer.renderQuality = RENDER_QUALITY.HIGH; // propage aux volumes existants
visualizer.destroy();
```

Le visualizer crée un `SensorManager` par `managerId`, résout
`excludedEntityIds` en entités, met à jour les volumes et réagit aux
suppressions d’entités. `changed` est émis à chaque création de senseur. Avec
CZML, `initialize()` installe ce visualizer automatiquement. L’option
`renderQuality` est transmise à chaque volume créé ; son setter propage la
nouvelle valeur aux volumes existants sans recréer les senseurs. Quand `viewer`
est fourni, le setter applique aussi le facteur de résolution correspondant.

## CZML

`initialize()` enregistre les updaters et le visualizer pour la collection ;
appelez-le avant tout chargement. `getManagerOptions(collection)` restitue la
configuration déclarée par `openSensor_manager`. Voir
[le schéma CZML](czml-schema.md).

## Occlusion

### Entités

`OccluderRegistry`, `isOccluderEntity(entity, { models })` et
`OCCLUDER_GRAPHICS` exposent le filtre et le suivi des entités occultantes. Le
registre suit les ajouts, retraits et changements de définition ; `version`
permet d’invalider les caches. Pour un usage applicatif, `addOccluder()` couvre
les entités isolées et `attachEntityCollection()` les collections entières (voir
la section précédente).

### Terrain

```js
import {
  createMaxPyramid,
  buildTerrainHorizonMap,
  createTerrainFirstHitSampler,
  createTerrainSampler,
  encodeTerrainHorizonTexture,
  TERRAIN_OCCLUSION_DEFAULTS,
} from "open-sensor";

const sampler = createTerrainSampler(field, sensor.origin, {
  modelMatrix: sensor.modelMatrix,
  maximumRadius: Math.hypot(sensor.bounds.radius, sensor.bounds.zMax),
});
sensor.setTerrainSampler(sampler);
```

`createTerrainSampler` enchaîne `createMaxPyramid(field)`,
`buildTerrainHorizonMap(pyramid, origin, options)` et
`createTerrainFirstHitSampler(map, options)`. Le constructeur de carte accepte
`azimuthCount` (64 par défaut), `horizonEpsilon` (`1e-4`),
`modelMatrix` / `basis`, `maximumRadius` et `cartographicToCartesian`. Le
sampler vérifie que son origine est à moins de `originTolerance` (1 m) de celle
du senseur.

### 3D Tiles

`createTiles3DProxyIndex({ leafSize })`, `getTiles3DSphere(tile)`,
`createTiles3DFirstHitSampler(index)` et `createTiles3DOcclusion(options)`
forment l’index de proxies. `leafSize` vaut 4 par défaut
(`TILES3D_OCCLUSION_DEFAULTS`). `SensorManager` utilise cet index
internement ; les tuiles non chargées n’y apparaissent pas.

Le contrat commun des samplers est
`(apexWC, directionWC, maximumRadius) => distance | null`. Le premier hit est
partagé entre `update()` (maillage) et `viewOf()` (requête).

## `viewOf(target, options?)`

```js
const view = sensor.viewOf(targetEntity, {
  time: viewer.clock.currentTime,
  inverseRadii: viewer.scene.globe.ellipsoid.oneOverRadii,
  targetId: "cible",
  includeOccludedVolume: false,
});
```

| Option                  | Description                                                           |
| ----------------------- | --------------------------------------------------------------------- |
| `time`                  | Instant d’évaluation des propriétés temporelles                       |
| `inverseRadii`          | Inverses des rayons ellipsoïdiques ; sans eux, pas de test ellipsoïde |
| `targetId`              | Identifiant de la cible, exclu de ses propres occulteurs              |
| `includeOccludedVolume` | Conserve les vues occultées (défaut `false`)                          |

Retourne `null` si la cible est hors de V, si sa position est indisponible ou si
la vue est occultée et que `includeOccludedVolume` est faux. Sinon :

```ts
{
  sensor: DetailedSensor;
  distance: number;   // mètres, jusqu’à la surface de V
  inVolume: boolean;  // toujours true ici
  occluded: boolean;
  occludedBy: { kind: "ellipsoid" | "entity" | "terrain" | "tiles3D";
                id: string | null; distance: number | null } | null;
}
```

La méthode est synchrone. Voir
[la doc de requête](../queries/visibility-query.md).

## Erreurs

Les erreurs de configuration sont levées à la construction ou à la création
depuis graphiques : angle hors domaine, `zMax` absent, LOD inconnu, motif
invalide, senseur sans `pattern` ni `conic`. Le visualizer ignore l’entité
concernée et continue à traiter les autres. Il n’existe pas de bus d’erreurs
global dans cette API.
