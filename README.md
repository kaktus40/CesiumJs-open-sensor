# open-sensor (v2 — `feat/gpgpu-first`)

Bibliothèque **GPGPU-First** de volumes de senseurs 3D pour **CesiumJS `1.147.0`**
(scène 3D uniquement).

- **Archive v1.0.0 (CPU)** : tag `open-sensor-v1.0.0-cpu` (branches `master` /
  `open-sensor/bootstrap`).
- **Archive legacy (`cesium-sensors`)** : tag `legacy` (branche
  `legacy/cesium-sensors-legacy`).

## Architecture en bref

- **Calculs GPGPU multi-niveaux** : **WebGPU Compute (WGSL)** si disponible sur
  GPU matériel, sinon **WebGL2 GPGPU (GLSL ES 300)**, sinon repli **CPU** exact.
- **Sortie WebGL2 native pour CesiumJS `1.147.0`** :
  - **Méga-Atlas 2D `RGBA8`** (`Cesium.Texture`, 24 bits distance + 8 bits
    drapeaux, paliers `256/128/64`, projections angulaire et octaédrique).
  - **Rendu sol différé anti-overdraw** (`PostProcessStage` Clustered 16×16 sur
    `depthTexture` + `globeDepthTexture` : empreinte, liseré exact, **heatmap
    $N$-couverture**, viewshed).
  - **Enveloppes volumiques instanciées** (`InstancedSensorVolume` en **1 seul
    `DrawCommand` VTF**, atténuation physique `r²` native et picking natif
    `scene.pick()`).
- **Occlusion exacte unifiée** : Ellipsoïde WGS84 (`DF64`), entités analytiques
  & modèles glTF concaves (LBVH GPU au triangle près), relief terrain
  (Max-Pyramid Hi-Z VRAM) et **3D Tiles réels (`b3dm`/`glb` → LBVH)**.
- **Scène 3D uniquement** : court-circuit propre sans erreur en modes `2D`,
  `COLUMBUS_VIEW` et `MORPHING`.
- **Requêtes de visibilité GPGPU** : `await manager.queryVisibilityBatch()` et
  `await sensor.viewOf()` exécutés sur le même Méga-Atlas VRAM avec readback
  asynchrone (`PBO`/`fenceSync`, zéro `gl.finish()`, zéro miroir CPU requis en
  mode GPU).

## Documentation

- [Architecture, algorithmes & guide de maintenance (schémas & snippets)](docs/architecture-et-algorithmes.md)
- [Référence API publique V2](docs/api/open-sensor-api.md)
- [Schéma CZML V2 (`openSensor_sensor`, `openSensor_manager`)](docs/api/czml-schema.md)
- [Campagne de benchmarks v1 vs v2](docs/benchmarks/v1-vs-v2-gpgpu.md)
- [Spécification technique GPGPU-First](docs/spec-gpgpu-first.md)
- [Plan des lots et stratégie de tests (`L0` à `L8`)](docs/plan-lots-et-tests.md)
- [Suivi des lots (`TODO`)](docs/TODO.md)

## Prototypes locaux (`npm run start:prototype`)

- Accueil : `http://localhost:5173/`
- **Pylônes** (`100–500` pylônes, Écrins, 3D Tiles, mur, heatmap, batch GPU) :
  `http://localhost:5173/prototype/pylones.html`
- **Antennes** (`antenna`/`omni`, atténuation native `r²`, `await viewOf()`) :
  `http://localhost:5173/prototype/antennes.html`
- **Stress-500 & CZML** (`500` mobiles temps réel, batch 50k,
  `benchmark-500.czml`) : `http://localhost:5173/prototype/stress-500.html`

## Commandes

```bash
npm install
npm run preflight   # contrôle Node.js + formatage Prettier
npm test            # tests unitaires Node (48) + contrôle d'injection Cesium
npm run lint        # ESLint
npm run build       # bundle ESM -> dist/open-sensor.js
npm run docs        # génération JSDoc -> dist/docs/
npm run docs:pdf    # génération des PDF A4 (Mermaid SVG + MathML) dans docs/
npm run test:e2e    # tests Playwright WebGL2/CesiumJS (18)
npm run benchmark   # campagne de mesures -> docs/benchmarks/latest-results.json
```

## Licence

Apache 2.0. Voir [LICENSE.md](LICENSE.md).
