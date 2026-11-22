# Fixtures de benchmark

Les fixtures de ce répertoire sont générées et ne doivent pas contenir de token
Cesium ion.

## Générer le scénario de référence

```bash
npm run generate:benchmark-fixture
```

Le fichier produit est :

```text
Specs/fixtures/benchmark-500.czml
```

Il est régénéré avec la clé CZML actuelle `openSensor_sensor` (alias reconnu :
`openSensor_model`). Il contient 500 satellites animés avec un senseur conique
déclaré par entité. La configuration éventuelle du manager utilise
`openSensor_manager`.

## Usage prévu

Le scénario sert à mesurer :

- le chargement CZML via `initialize()` ;
- la mise à jour des positions et orientations ;
- le coût de 500 `DetailedSensor` et de leurs maillages V ;
- le budget CPU de `SensorManager.update()` et l’affichage progressif ;
- le rendu des volumes par `DetailedSensorVisualizer` sous
  `requestRenderMode`.

Les données géométriques du terrain et des 3D Tiles sont ajoutées dans les tests
Playwright, séparément du fichier CZML, afin de garder la fixture déterministe
et sans dépendance réseau.
