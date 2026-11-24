# Schéma CZML `openSensor_sensor`

## Objet canonique

`openSensor_sensor` (alias `openSensor_model`) décrit le senseur porté par une
`Entity`. La pose vient des champs CZML standards `position` et `orientation`.

```json
{
  "id": "satellite-001",
  "position": {
    "cartesian": [1266405.0, -4726289.0, 4078243.0]
  },
  "orientation": {
    "unitQuaternion": [0.0, 0.0, 0.0, 1.0]
  },
  "openSensor_sensor": {
    "id": "radar-front",
    "type": "conic",
    "outerHalfAngle": 0.35,
    "innerHalfAngle": 0.05,
    "zMin": 0.0,
    "zMax": 300000.0,
    "lod": 1,
    "showVolume": true,
    "showIntersection": true,
    "color": { "rgba": [255, 255, 255, 128] },
    "managerId": "principal",
    "excludedEntityIds": ["tour-7"],
    "show": true
  }
}
```

## Champs d’un senseur

| Champ                                    | Type                                                  | Description                                                           |
| ---------------------------------------- | ----------------------------------------------------- | --------------------------------------------------------------------- |
| `id`                                     | chaîne                                                | Identifiant du senseur ; l’identifiant de l’entité sert de repli      |
| `type`                                   | `detailed`, `conic`, `rectangular`, `antenna`, `omni` | Inféré des champs présents s’il est omis, sauf `omni` explicite       |
| `contours`                               | tableau de contours                                   | Motif `(clock, élévation)` ; force le type `detailed`                 |
| `zMin`                                   | nombre                                                | Borne inférieure projetée sur l’axe +Z (défaut `0`)                   |
| `zMax`                                   | nombre                                                | Borne supérieure projetée sur +Z                                      |
| `maximumRadius`                          | nombre                                                | Passerelle convertie en `zMax` pour les types spécialisés             |
| `outerHalfAngle`, `innerHalfAngle`       | nombres                                               | Demi-angles coniques depuis +Z, en radians                            |
| `xHalfAngle`, `yHalfAngle`               | nombres                                               | Demi-angles rectangulaires, en radians                                |
| `horizontalHalfAngle`                    | nombre                                                | Demi-largeur du lobe principal d’une antenne, en radians              |
| `verticalHalfAngle`                      | nombre                                                | Demi-ouverture verticale (`antenna` ou `omni`), en radians            |
| `sideLobeCount`                          | entier ≥ 0                                            | Nombre de paires de lobes secondaires                                 |
| `sideLobeRatio`, `frontToBackRatio`      | nombres dans `]0, 1[`                                 | Facteurs de dimension angulaire des lobes                             |
| `azimuth`, `tilt`                        | nombres                                               | Métadonnées d’orientation ; `modelMatrix` de l’entité est prioritaire |
| `lod`                                    | `0`, `1`, `2`                                         | Niveau de détail du maillage                                          |
| `showVolume`, `showIntersection`, `show` | booléens                                              | Affichage du volume, du liseré et du senseur                          |
| `color`, `intersectionColor`             | `rgba`                                                | Couleurs du volume et du liseré                                       |
| `intersectionWidth`                      | nombre                                                | Largeur du liseré en pixels                                           |
| `managerId`                              | chaîne                                                | Manager auquel le senseur est rattaché                                |
| `excludedEntityIds`                      | tableau de chaînes                                    | Entités exclues des occulteurs de ce senseur                          |
| `interval`                               | ISO 8601                                              | Intervalle temporel CZML du paquet                                    |

Les nombres, booléens, couleurs et chaînes acceptent les valeurs CZML
time-dynamic classiques (valeur simple ou valeur avec `epoch` / `interval`).
Les tableaux `contours` et `excludedEntityIds` sont affectés directement.

Le type est déduit dans cet ordre : présence de `contours` → `detailed`,
présence de `xHalfAngle` ou `yHalfAngle` → `rectangular`, présence de
`horizontalHalfAngle` ou `verticalHalfAngle` → `antenna`, sinon `conic`. Le type
`omni` doit être déclaré explicitement : il ne se déduit jamais d’un
`verticalHalfAngle`, qui continue de conduire à `antenna`. Aucune clé CZML
concurrente n’est introduite : les nouveaux champs restent sous
`openSensor_sensor` ou son alias `openSensor_model`.

## Conique

```json
{
  "id": "radar-front",
  "openSensor_sensor": {
    "type": "conic",
    "outerHalfAngle": 0.5,
    "innerHalfAngle": 0.0,
    "zMax": 900000.0
  }
}
```

`outerHalfAngle` doit être strictement compris entre `0` et `π/2`,
`innerHalfAngle` entre `0` et `outerHalfAngle`.

## Rectangulaire

```json
{
  "id": "camera-nadir",
  "openSensor_sensor": {
    "type": "rectangular",
    "xHalfAngle": 0.2,
    "yHalfAngle": 0.1,
    "zMax": 120000.0
  }
}
```

## Antenne secteur

```json
{
  "id": "site-1-secteur-a",
  "openSensor_sensor": {
    "type": "antenna",
    "horizontalHalfAngle": 1.047197551,
    "verticalHalfAngle": 0.56723201,
    "sideLobeCount": 1,
    "sideLobeRatio": 0.35,
    "frontToBackRatio": 0.25,
    "zMax": 25000.0
  }
}
```

Les angles sont en radians. `horizontalHalfAngle` et `verticalHalfAngle` sont
strictement compris entre `0` et `π/2`, `sideLobeCount` est un entier ≥ 0 et les
deux facteurs sont strictement compris entre `0` et `1`. Le volume est l’union
binaire d’un lobe principal, de paires de lobes secondaires de largeur constante
et d’un lobe arrière : `sideLobeRatio` et `frontToBackRatio` ne sont pas des
rapports de gain en dB. `zMax` ou `maximumRadius` est obligatoire, comme pour
les autres types spécialisés.

## Omnidirectionnel

```json
{
  "id": "emetteur-radio",
  "openSensor_sensor": {
    "type": "omni",
    "verticalHalfAngle": 0.523598776,
    "zMax": 25000.0
  }
}
```

Le motif couvre tout l’azimut et une bande d’élévation autour du plan X-Y,
bornée par `verticalHalfAngle` (π/6 par défaut). Aucun lobe secondaire ni
lobe arrière n’est généré. Le type doit être explicite.

## Motif détaillé

```json
{
  "id": "wide-pattern",
  "openSensor_sensor": {
    "type": "detailed",
    "contours": [
      [
        { "clock": 0.0, "elevation": 0.4 },
        { "clock": 1.57, "elevation": 0.6 },
        { "clock": 3.14, "elevation": 0.4 }
      ]
    ],
    "zMin": 0.0,
    "zMax": 90000.0
  }
}
```

`clock` est mesuré dans le plan X-Y depuis +X vers +Y ; `élévation` est mesurée
depuis ce plan vers +Z et doit rester strictement entre `0` et `π/2`. Chaque
contour comporte au moins trois couples et plusieurs contours décrivent des
lobes disjoints.

## Configuration du manager : `openSensor_manager`

Extension globale au data source. Les trois booléens sont mémorisés par
collection d’entités et appliqués aux managers créés par le visualizer, même si
le paquet arrive après la création de ceux-ci.

```json
{
  "id": "manager-config",
  "openSensor_manager": {
    "ellipsoid": true,
    "terrain": false,
    "tiles3D": false
  }
}
```

| Champ       | Type    | Défaut  | Description                                          |
| ----------- | ------- | ------- | ---------------------------------------------------- |
| `ellipsoid` | booléen | `true`  | Occlusion ellipsoïdale dans les requêtes issues de V |
| `terrain`   | booléen | `false` | Active l’utilisation du sampler terrain injecté      |
| `tiles3D`   | booléen | `false` | Active l’index de proxies 3D Tiles                   |

Les occulteurs d’entités restent enregistrés explicitement par l’application
via `SensorManager.addOccluder()` ; le CZML ne décrit que les exclusions par
identifiant.

## Initialisation

```js
import { initialize } from "open-sensor";
import { CzmlDataSource } from "cesium";

initialize(viewer); // une fois, avant le premier chargement
await viewer.dataSources.add(await CzmlDataSource.load("scene.czml"));
```

`initialize()` accepte désormais le viewer en argument optionnel. Quand il est
fourni, le visualizer CZML peut piloter `resolutionScale` pour les qualités
`RENDER_QUALITY.PERFORMANCE` et `RENDER_QUALITY.PERFORMANCE_MAX` ; sans viewer,
l'appel historique reste valide mais la résolution n'est pas modifiée.

`getManagerOptions(collection)` restitue la configuration lue dans
`openSensor_manager`. Les champs inconnus sont ignorés. Une définition de
senseur invalide est ignorée pour l’entité concernée sans empêcher le
traitement des autres paquets.
