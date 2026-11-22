# Repères d’adoption de l’API actuelle

## Principe

La seule API prise en charge est celle décrite dans
[l’API publique](api/open-sensor-api.md) : `DetailedSensor` (avec ses fabriques
`conic()` et `rectangular()`), `SensorManager`, `DetailedSensorVolume`,
`DetailedSensorGraphics` et `DetailedSensorVisualizer`. Il n’existe pas de couche de compatibilité
automatique : les scènes doivent être exprimées avec ces noms et ces formats.

## Correspondances de concepts

| Besoin                         | API actuelle                                                                                                   |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| Senseur autonome               | `DetailedSensor.conic({ modelMatrix, outerHalfAngle, zMax })` ou `new DetailedSensor({ pattern, zMin, zMax })` |
| Senseur attaché à une `Entity` | `entity.detailedSensor = new DetailedSensorGraphics({...})` + `DetailedSensorVisualizer`                       |
| Portée du volume               | `zMin` / `zMax`, bornes projetées sur l’axe local +Z ; `maximumRadius` est accepté passerelle vers `zMax`      |
| Motif angulaire                | `createSensorPattern([[{ clock, elevation }, …]])` ou `contours` en CZML                                       |
| Cône / pyramide rectangulaire  | `DetailedSensor.conic()` / `DetailedSensor.rectangular()` (`outerHalfAngle`, `xHalfAngle`, `yHalfAngle`)       |
| Regroupement et occulteurs     | `SensorManager`, `addSensor()`, `addOccluder()`, booléens `ellipsoid` / `terrain` / `tiles3D`                  |
| Rendu du volume                | `DetailedSensorVolume({ sensor, scene })` + `sync()`                                                           |
| Requête de visibilité          | `sensor.viewOf(target, options)`                                                                               |
| CZML                           | `openSensor_sensor` (alias `openSensor_model`) et `openSensor_manager`                                         |

## Points d’attention

- Les demi-angles coniques et rectangulaires sont mesurés depuis +Z. Les
  contours détaillés utilisent une élévation mesurée depuis le plan X-Y ; la
  conversion est `élévation = π/2 − demiAngle`.
- `zMin` et `zMax` ne sont pas des rayons : ce sont des distances le long de
  l’axe local +Z. Un rayon à élévation nulle n’atteint pas un plan `zMin > 0`.
- Un senseur n’appartient qu’à un seul `SensorManager`. Une double appartenance
  lève une erreur.
- Les entités occultantes sont déclarées explicitement avec
  `manager.addOccluder()` ; seules les exclusions par senseur sont exprimées par
  `excludedEntities` (ou `excludedEntityIds` en CZML).
- Le relief nécessite un sampler injecté via `sensor.setTerrainSampler()` et un
  appel à `manager.setTerrainOcclusion(true)` ; la caméra ne pilote que la
  priorité des recalculs.
- Les exclusions 3D Tiles portent sur les tuiles visibles du cache ; le manager
  les maintient avec `attachTileset()` et `syncTiles3DVisibility()`.

## Vérification

Après conversion, valider avec :

```bash
npm test          # 208 tests unitaires
npm run test:e2e  # 35 tests Playwright
```
