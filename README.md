# CesiumJs-open-sensor (`cesiumjs-open-sensor` v2.0.0)

Bibliothèque **GPGPU-First** de volumes de senseurs 3D et d'antennes RF pour
**CesiumJS `1.147.0`** (scène 3D uniquement).

- **Paquet npm** : `cesiumjs-open-sensor` (`npm install cesiumjs-open-sensor`)
- **Dépôt GitHub** : `https://github.com/kaktus40/CesiumJs-open-sensor`
- **Archive legacy (`cesium-sensors`)** : tag `legacy`

## Architecture & fonctionnalités clés

- **Calculs GPGPU multi-niveaux** : **WebGPU Compute (WGSL)** si disponible sur
  GPU matériel, sinon **WebGL2 GPGPU (GLSL ES 300)**, sinon repli **CPU** exact
  — avec forçage explicite possible (`backend: "webgl2" | "webgpu" | "cpu" | "auto"`
  et bascule dynamique `await manager.setBackend(...)`).
- **11 fabriques de senseurs & antennes RF (`DetailedSensor`)** :
  - Géométries génériques : `conic`, `rectangular`, `new DetailedSensor({ pattern, projection })`
  - Antennes RF complètes : `antenna` (panneau sectoriel), `omni` (360° octaédrique),
    `beamforming` (enveloppe 5G balayant les orientations maximales), `parabolic`
    (FH point-à-point / satellite), `bidirectional` (dos-à-dos / tunnel), `yagi`,
    `cardioid` (`> 180°` avec encoche arrière) et `fromRadiationPattern` (tables
    constructeur H + V type MSI/NSMA).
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
- **Requêtes & analyse spatiale GPGPU** :
  - `await manager.queryVisibilityBatch(targets)` (50 000 paires asynchrones,
    zéro `gl.finish()`) ;
  - `await sensor.viewOf(target)` (directement sur le Méga-Atlas VRAM, zéro
    miroir CPU requis en mode GPU) ;
  - `await manager.analyzeShadowZones(polygon, { height, resolution })`
    (cartographie raster + extraction de polygones vectoriels de zones d'ombre
    avec trous intérieurs, tous occulteurs et relief inclus).
- **Scène 3D uniquement** : court-circuit propre sans erreur en modes `2D`,
  `COLUMBUS_VIEW` et `MORPHING`.

## Installation rapide

```bash
npm install cesiumjs-open-sensor cesium
```

```js
import * as Cesium from "cesium";
import {
  configureCesium,
  DetailedSensor,
  SensorManager,
  RENDER_MODE,
} from "cesiumjs-open-sensor";

configureCesium(Cesium);

const manager = new SensorManager(viewer.scene, {
  backend: "webgl2",
  renderMode: RENDER_MODE.FOOTPRINT,
});
await manager.initializeGpu();

const sector = DetailedSensor.beamforming({
  id: "5g-north",
  modelMatrix: Cesium.Transforms.eastNorthUpToFixedFrame(origin),
  zMax: 12000,
  attenuationRadius: 6000,
});
manager.add(sector);
```

## Documentation (Markdown, PDF A4 & JSDoc)

- [Architecture, algorithmes & guide de maintenance (schémas & pseudo-code)](docs/architecture-et-algorithmes.md) ([PDF](docs/architecture-et-algorithmes.pdf))
- [Référence API publique V2](docs/api/open-sensor-api.md) ([PDF](docs/api/open-sensor-api.pdf))
- [Schéma CZML V2 (`openSensor_sensor`, `openSensor_manager`)](docs/api/czml-schema.md) ([PDF](docs/api/czml-schema.pdf))
- [Campagne de benchmarks v1 vs v2](docs/benchmarks/v1-vs-v2-gpgpu.md) ([PDF](docs/benchmarks/v1-vs-v2-gpgpu.pdf))
- [Spécification technique GPGPU-First](docs/spec-gpgpu-first.md) ([PDF](docs/spec-gpgpu-first.pdf))
- [Plan des lots et stratégie de tests (`L0` à `L8`)](docs/plan-lots-et-tests.md) ([PDF](docs/plan-lots-et-tests.pdf))
- [Suivi des lots (`TODO`)](docs/TODO.md) ([PDF](docs/TODO.pdf))

## Prototypes & pages locales (`npm run start:prototype`)

- Accueil : `http://localhost:5173/`
- **Snippets de code & captures WebGL2** : `http://localhost:5173/snippets.html`
- **API JSDoc générée** : `http://localhost:5173/api/`
- **Pylônes** (Écrins, 3D Tiles, mur, heatmap, analyse zones d'ombre) :
  `http://localhost:5173/prototype/pylones.html`
- **Antennes** (`antenna`, `omni`, `5G beamforming`, `parabolic`, `bidirectional`, `yagi`, `cardioid`) :
  `http://localhost:5173/prototype/antennes.html`
- **Stress-500 & CZML** (`500` mobiles temps réel, batch 50k, `benchmark-500.czml`) :
  `http://localhost:5173/prototype/stress-500.html`

## Commandes

```bash
npm install
npm run preflight        # contrôle Node.js + formatage Prettier
npm test                 # tests unitaires Node (55) + contrôle d'injection Cesium
npm run lint             # ESLint
npm run build            # bundle ESM -> dist/open-sensor.js
npm run docs             # génération JSDoc -> dist/docs/ (servie sur /api/)
npm run docs:pdf         # génération des 8 PDF A4 (Mermaid SVG + MathML) dans docs/
npm run docs:screenshots # captures WebGL2 -> docs/screenshots/ (pour snippets.html)
npm run test:e2e         # tests Playwright WebGL2/CesiumJS (19)
npm run benchmark        # campagne de mesures -> docs/benchmarks/latest-results.json
npm pack --dry-run       # vérifie le contenu du tarball npm avant `npm publish`
```

## Publication npm

Le paquet est configuré pour être publié sous le nom **`cesiumjs-open-sensor`** :

```bash
npm login
npm publish --access public
```

Le script `prepublishOnly` exécute automatiquement `preflight`, `lint`, `test` et `build` avant l'envoi.

## Licence

Apache 2.0. Voir [LICENSE.md](LICENSE.md).
