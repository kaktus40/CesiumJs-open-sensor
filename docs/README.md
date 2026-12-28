# Documentation `cesiumjs-open-sensor` v2.8.5 (`CesiumJs-open-sensor`)

Ce dépôt implémente **`cesiumjs-open-sensor` v2.8.5** en architecture
**GPGPU-First**, compatible avec **CesiumJS `1.147.0`** (WebGL2) en scène 3D
uniquement.

L'historique initial `cesium-sensors` est conservé sous le tag git **`legacy`**.

## Documents de référence (Markdown & PDF A4)

- [Architecture, algorithmes & guide de maintenance (schémas & pseudo-code)](architecture-et-algorithmes.md) · [PDF](architecture-et-algorithmes.pdf)
- [Référence API publique V2](api/open-sensor-api.md) · [PDF](api/open-sensor-api.pdf)
- [Schéma CZML V2](api/czml-schema.md) · [PDF](api/czml-schema.pdf)
- [Benchmarks comparatifs v1 vs v2](benchmarks/v1-vs-v2-gpgpu.md) · [PDF](benchmarks/v1-vs-v2-gpgpu.pdf)
- [Spécification technique GPGPU-First](spec-gpgpu-first.md) · [PDF](spec-gpgpu-first.pdf)
- [Plan des lots et stratégie de tests (`L0` à `L8`)](plan-lots-et-tests.md) · [PDF](plan-lots-et-tests.pdf)
- [Suivi des lots (`TODO`)](TODO.md) · [PDF](TODO.pdf)

## Qualification v2.x

- **Tests unitaires Node (`npm test`)** : **104 / 104** verts + contrôle
  d'injection Cesium (`injected` & `fallback`).
- **Tests E2E Playwright WebGPU+WebGL2/Cesium (`npm run test:e2e`)** : **26 / 26**
  verts couvrant `L0` à `L9` (dont WebGPU Compute vs WebGL2 vs CPU, le bundle ESM `dist/open-sensor.js`,
  `analyzeShadowZones()`, les prototypes V2, `/api/`, `/snippets.html`, le
  relief réel des Alpes et les 3D Tiles locaux).
- **Documentation JSDoc (`npm run docs`)** : générée sans erreur dans
  `dist/docs/` et servie localement sur `/api/`.
- **Snippets illustrés (`npm run docs:screenshots`)** : 7 recettes copiables et
  captures WebGL2 réelles dans `docs/screenshots/`, servies sur `/snippets.html`.
- **Paquet npm (`cesiumjs-open-sensor`)** : prêt pour `npm publish --access public`.
