# Documentation `open-sensor` v2 (`feat/gpgpu-first`)

Cette branche implémente `open-sensor` v2 en architecture **GPGPU-First**,
compatible avec **CesiumJS `1.147.0`** (WebGL2) en scène 3D uniquement.

L'implémentation CPU v1.0.0 et ses anciennes ADR sont archivées sous le tag git
**`open-sensor-v1.0.0-cpu`**.

## Documents de référence

- [Architecture, algorithmes & guide de maintenance (schémas & snippets)](architecture-et-algorithmes.md)
- [Référence API publique V2](api/open-sensor-api.md)
- [Schéma CZML V2](api/czml-schema.md)
- [Benchmarks comparatifs v1 vs v2](benchmarks/v1-vs-v2-gpgpu.md)
- [Spécification technique GPGPU-First](spec-gpgpu-first.md)
- [Plan des lots et stratégie de tests (`L0` à `L8`)](plan-lots-et-tests.md)
- [Suivi des lots (`TODO`)](TODO.md)

## Qualification v2 (Lots `L0` à `L8` terminés)

- **Tests unitaires Node (`npm test`)** : **48 / 48** verts + contrôle
  d'injection Cesium (`injected` & `fallback`).
- **Tests E2E Playwright WebGL2/Cesium (`npm run test:e2e`)** : **18 / 18**
  verts couvrant `L0` à `L8` (dont le bundle ESM `dist/open-sensor.js`, les 3
  prototypes V2, le relief réel des Alpes et les 3D Tiles locaux).
- **Documentation JSDoc (`npm run docs`)** : générée sans erreur dans
  `dist/docs/`.
