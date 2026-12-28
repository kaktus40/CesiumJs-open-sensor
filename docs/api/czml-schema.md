# Schéma CZML V2 — `cesiumjs-open-sensor`

Avant de charger un document CZML contenant des senseurs, appelez une fois :

```js
import { configureCesium, initialize } from "cesiumjs-open-sensor";

configureCesium(Cesium);
initialize(viewer);
const ds = await Cesium.CzmlDataSource.load("/chemin/scene.czml");
await viewer.dataSources.add(ds);
```

---

## 1. Paquet global `openSensor_manager`

Déclaré dans un paquet dédié (distinct du paquet `id: "document"`, conformément
au traitement des updaters `Cesium.CzmlDataSource`) :

```json
{
  "id": "openSensor-manager",
  "openSensor_manager": {
    "ellipsoid": true,
    "terrain": true,
    "tilesets": [
      { "id": "bati", "url": "/terrain/3dtiles/tileset.json", "enabled": true },
      { "id": "ouvrages", "assetId": 96188, "enabled": true }
    ],
    "renderMode": "footprint",
    "heatmapMax": 6,
    "atlasSize": 2048
  }
}
```

| Champ        | Type                                      | Défaut        | Description                                                                          |
| ------------ | ----------------------------------------- | ------------- | ------------------------------------------------------------------------------------ |
| `ellipsoid`  | `boolean`                                 | `true`        | Active l'occlusion par l'ellipsoïde WGS84 (`DF64`).                                  |
| `terrain`    | `boolean`                                 | `false`       | Indicateur d'occlusion terrain souhaitée.                                            |
| `tilesets`   | `Array<string \| CzmlTilesetSpec>`        | `[]`          | Liste des 3D Tilesets à attacher (par `id`, `url` ou `assetId` Cesium Ion).          |
| `tiles3D`    | `boolean`                                 | `false`       | Raccourci rétrocompatible : si `true`, suit tous les tilesets de `scene.primitives`. |
| `renderMode` | `"footprint" \| "heatmap" \| "viewshed"`  | `"footprint"` | Mode de rendu du `PostProcessStage` différé.                                         |
| `heatmapMax` | `number`                                  | `5`           | Seuil de saturation de la rampe heatmap $N$-couverture.                              |
| `atlasSize`  | `number`                                  | `2048`        | Dimension du Méga-Atlas 2D `RGBA8`.                                                  |
| `backend`    | `"auto" \| "webgpu" \| "webgl2" \| "cpu"` | `"auto"`      | Force un backend GPGPU (`"webgl2"` pour désactiver WebGPU).                          |

---

## 2. Paquet senseur `openSensor_sensor` (alias `openSensor_model`)

Peut être soit un **objet unique**, soit un **tableau d'objets** (plusieurs
senseurs portés par une même entité, comme dans
[`Specs/fixtures/benchmark-500.czml`](../../Specs/fixtures/benchmark-500.czml)).

Toutes les propriétés scalaires et couleurs supportent les intervalles et
échantillons temporels CZML natifs (`CzmlDataSource.processPacketData`).

```json
[
  { "id": "document", "version": "1.0" },
  {
    "id": "satellite-001",
    "availability": "2026-01-01T00:00:00Z/2026-01-01T01:00:00Z",
    "position": {
      "epoch": "2026-01-01T00:00:00Z",
      "cartographicDegrees": [0, 6.0, 45.0, 700000, 60, 6.5, 45.2, 700000]
    },
    "orientation": {
      "epoch": "2026-01-01T00:00:00Z",
      "unitQuaternion": [0, 0, 0, 0, 1, 60, 0, 0, 0, 1]
    },
    "openSensor_sensor": [
      {
        "id": "radar-front",
        "type": "conic",
        "innerHalfAngle": 0,
        "outerHalfAngle": 0.35,
        "zMin": 0,
        "zMax": 1000000,
        "lod": 2,
        "attenuationRadius": 0,
        "show": true,
        "showVolume": true,
        "showIntersection": true,
        "color": { "rgba": [89, 194, 255, 100] },
        "intersectionColor": { "rgba": [122, 231, 199, 255] },
        "intersectionWidth": 2.5
      }
    ]
  }
]
```

### 2.1 Propriétés supportées

| Propriété                                                                                                           | Types                                                                                                                                                              | Description                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                                                                                                                | `string`                                                                                                                                                           | Identifiant local du senseur sur l'entité (doit être unique au sein de l'entité).                                                                                                                                                                                          |
| `managerId`                                                                                                         | `string`                                                                                                                                                           | Permet de router le senseur vers un `SensorManager` nommé distinct.                                                                                                                                                                                                        |
| `type`                                                                                                              | `"conic" \| "rectangular" \| "antenna" \| "omni" \| "beamforming" \| "parabolic" \| "bidirectional" \| "yagi" \| "cardioid" \| "radiation_pattern" \| "arbitrary"` | Famille de géométrie ou modèle d'antenne RF du senseur.                                                                                                                                                                                                                    |
| `projection`                                                                                                        | `"angular" \| "octahedral"`                                                                                                                                        | Projection dans le Méga-Atlas (`"octahedral"` pour couverture 360° sans couture).                                                                                                                                                                                          |
| `zMin`, `zMax`, `maximumRadius`, `maxRadius`                                                                        | `number` (temporel)                                                                                                                                                | Bornes de portée (m).                                                                                                                                                                                                                                                      |
| `outerHalfAngle`, `innerHalfAngle`                                                                                  | `number`                                                                                                                                                           | Angles (rad) pour `conic`.                                                                                                                                                                                                                                                 |
| `xHalfAngle`, `yHalfAngle`                                                                                          | `number`                                                                                                                                                           | Demi-angles (rad) pour `rectangular`.                                                                                                                                                                                                                                      |
| `horizontalHalfAngle`, `verticalHalfAngle`, `sideLobeCount`, `sideLobeRatio`, `frontToBackRatio`, `azimuth`, `tilt` | `number`                                                                                                                                                           | Paramètres pour `antenna`, `omni`, `yagi`, `bidirectional` et `cardioid`.                                                                                                                                                                                                  |
| `maxHorizontalScan`, `maxVerticalScanUp`, `maxVerticalScanDown`, `beamHorizontalHalfAngle`, `beamVerticalHalfAngle` | `number`                                                                                                                                                           | Paramètres de balayage enveloppe pour `beamforming` (5G).                                                                                                                                                                                                                  |
| `beamHalfAngle`, `sideLobeHalfAngle`                                                                                | `number`                                                                                                                                                           | Ouverture pinceau et anneau secondaire pour `parabolic` (FH / satellite).                                                                                                                                                                                                  |
| `lobeSeparation`, `backLobeScale`                                                                                   | `number`                                                                                                                                                           | Écart angulaire et ratio du second lobe pour `bidirectional`.                                                                                                                                                                                                              |
| `horizontalPattern`, `verticalPattern`, `cutoffDb`                                                                  | `Array<{ angle, attenuationDb }>`, `number`                                                                                                                        | Tables constructeur H + V et seuil (dB) pour `radiation_pattern`.                                                                                                                                                                                                          |
| `contours`                                                                                                          | `Array<Array<{ clock, elevation }>>`                                                                                                                               | Contours angulaires pour `arbitrary`.                                                                                                                                                                                                                                      |
| `excludedEntityIds`                                                                                                 | `string[]`                                                                                                                                                         | Identifiants d'entités occultantes à exclure pour ce senseur.                                                                                                                                                                                                              |
| `lod`                                                                                                               | `0 \| 1 \| 2`                                                                                                                                                      | Palier de page dans le Méga-Atlas GPU.                                                                                                                                                                                                                                     |
| `attenuationRadius`                                                                                                 | `number`                                                                                                                                                           | Rayon `r0` (m) d'atténuation physique `1 / (1 + (r / r0)²)`.                                                                                                                                                                                                               |
| `userData`, `userData2`                                                                                             | `number`                                                                                                                                                           | Generic per-sensor 32-bit floats (`0.0` default) forwarded to `OpenSensorFieldSample.userData` / `userData2` for domain-specific `customField` hooks (e.g. frequency, band, power offset).                                                                                 |
| `weight`, `falloffExponent`, `falloffRefDist`, `occludedTransmission`, `angularFalloff`, `mediaAttenuationPerMeter` | `number`                                                                                                                                                           | Generic scalar field parameters for `RENDER_MODE.WEIGHTED_MAX` / `WEIGHTED_SUM` (`occludedTransmission=0` for strict blocking), smooth angular lobe roll-off (`angularFalloff=0` for sharp cutoff), and Beer-Lambert attenuation (`m⁻¹`) inside `attachAttenuationGrid()`. |
| `tangencyEpsilon`                                                                                                   | `number`                                                                                                                                                           | Tolérance de rejet rasant.                                                                                                                                                                                                                                                 |
| `show`, `showVolume`, `showIntersection`                                                                            | `boolean` (temporel)                                                                                                                                               | Drapeaux d'affichage.                                                                                                                                                                                                                                                      |
| `color`, `intersectionColor`                                                                                        | `Color` CZML (`rgba` / `rgbaf`, temporel)                                                                                                                          | Couleurs volume/empreinte et liseré.                                                                                                                                                                                                                                       |
| `intersectionWidth`                                                                                                 | `number`                                                                                                                                                           | Largeur du liseré d'intersection (px).                                                                                                                                                                                                                                     |

---

## 3. Mises à jour dynamiques sans recréation

Lorsque `position`, `orientation`, `show`, `color`, `intersectionColor`,
`attenuationRadius` ou `lod` évoluent au fil du `Cesium.Clock`,
`DetailedSensorVisualizer.update(time)` met à jour le `DetailedSensor` et sa
ligne `SensorMetadataTexture` **en place** (zéro destruction/recréation de
senseur ou de primitive WebGL).

---

## 4. Extended Types & Legacy AGI CZML Compatibility (English Reference)

### Additional `openSensor_sensor.type` Values & Fields

- **`"conic"`**: Optional `minimumClockAngle`, `maximumClockAngle` (radians) for conic wedges.
- **`"elliptical"`**: `xHalfAngle`, `yHalfAngle`, `samples`.
- **`"fan_beam"`**: `horizontalHalfAngle`, `verticalHalfAngle`, `innerVerticalHalfAngle`, `azimuth`, `tilt`.
- **`"torus"`**: `verticalHalfAngle`, `elevationMin`, `elevationMax`, `minimumClockAngle`, `maximumClockAngle`, `azimuth`, `tilt`.
- **`"lidar"`**: `lowerHalfAngle`, `upperHalfAngle`, `minimumClockAngle`, `maximumClockAngle`, `azimuth`, `tilt`.
- **`"dome"`**: `outerHalfAngle` (`(0, π]`), `innerHalfAngle`.

### Legacy AGI Packet Compatibility (`agi_*`)

`initialize(viewer)` automatically registers `processAgiSensors`, allowing existing STK / `cesium-sensors` / Ion SDK CZML files to load without rewriting:

- **`agi_conicSensor`**: Maps `outerHalfAngle`, `innerHalfAngle`, `minimumClockAngle`, `maximumClockAngle`, `radius` → `zMax`, `lateralSurfaceMaterial.solidColor.color` → `color`, `show`, `showIntersection`, `intersectionColor`, `intersectionWidth`.
- **`agi_rectangularSensor`**: Maps `xHalfAngle`, `yHalfAngle`, `radius` → `zMax`, material/intersection properties.
- **`agi_torusSensor`**: Maps `verticalHalfAngle`, `elevationMin`, `elevationMax`, `radius` → `zMax`, material/intersection properties.
- **`agi_customPatternSensor`**: Maps `directions` (`unitSpherical`, `spherical`, or `unitCartesian`) → `contours`, plus `radius` → `zMax` and display properties.
