# Plan des lots et stratégie de tests — `open-sensor` v2 (`feat/gpgpu-first`)

Ce document détaille les **9 lots ordonnés (`L0` à `L8`)** pour reconstruire
`open-sensor` depuis une feuille blanche selon
[spec-gpgpu-first.md](spec-gpgpu-first.md).

> **Règle d'achèvement** : un lot est clos uniquement lorsque ses tests
> unitaires (`npm test`), ses tests GPU/e2e Playwright (`npm run test:e2e`),
> ses benchmarks (si le lot touche un chemin chaud), `npm run lint`,
> `npm run preflight` et `npm run build` sont tous verts.

---

## Vue d'ensemble

| Lot | Périmètre                                                       | Dépendances | Jalon vérifié                                                 |
| --- | --------------------------------------------------------------- | ----------- | ------------------------------------------------------------- |
| L0  | Socle GPGPU (`GpuDeviceManager`, `RTC`/`DF64`, `AsyncReadback`) | —           | Runtime multi-backend + polling `requestRenderMode` + oracle  |
| L1  | Modèle 5 formes, Méga-Atlas 2D `RGBA8` & pont WebGPU→WebGL2     | L0          | Atlas `Cesium.Texture` opérationnel (angulaire + octaédrique) |
| L2  | Kernels d'occlusion : Ellipsoïde `DF64`, Entités & glTF         | L1          | LBVH GPU (analytique + triangles glTF concaves)               |
| L3  | Occlusion Terrain GPGPU (Max-Pyramid Hi-Z VRAM)                 | L1          | Ray-marching Hi-Z GPU, divergence rendu/query < 0,5 %         |
| L4  | Occlusion 3D Tiles réels (LBVH géométrie/OBB + option pass)     | L1, L2      | Occlusion exacte sur fixture + vrai jeu b3dm                  |
| L5  | Rendu 3D anti-overdraw (`PostProcessStage` + VTF + picking)     | L1..L4      | **500 senseurs < 16 ms en 1080p**, skip propre hors 3D        |
| L6  | Requêtes GPGPU (`queryVisibilityBatch` + `viewOf`)              | L2..L4      | 50 000 paires < 2 ms asynchrone + compatibilité `viewOf()`    |
| L7  | Intégration Cesium (`Entity`, CZML) & Prototypes                | L5, L6      | Parité Entity/CZML + Pylônes, Antennes & Stress-500           |
| L8  | Qualification finale, benchmarks comparatifs v1/v2 & release    | L7          | Chrome/Firefox/Safari, rapport vs `open-sensor-v1.0.0-cpu`    |

---

## Lot L0 — Socle GPGPU, précision `RTC`/`DF64` et harnais de tests

### Livrables

- `src/gpu/GpuDeviceManager.js` : détection unique (`WebGPU` matériel non
  logiciel → `WebGL2` → `CPU` secours), gestion `device.lost` et
  `webglcontextlost`, cycle de vie strict (`destroy()` sans fuite).
- `src/gpu/PrecisionRtcDf64.js` + sources `src/gpu/shaders/df64.wgsl.js` et
  `src/gpu/shaders/df64.glsl.js` : split `Float64 → (hi, lo)` et arithmétique
  `TwoSum` / `Dekker` identiques en JS, WGSL et GLSL ES 300.
- `src/gpu/AsyncReadback.js` : lecture asynchrone non bloquante (`mapAsync`
  double-buffer en WebGPU ; `PIXEL_PACK_BUFFER` + `gl.fenceSync` en WebGL2,
  **zéro `gl.finish()`**), avec boucle de polling autonome compatible
  `requestRenderMode: true` et déclenchement `scene.requestRender()`.
- `src/gpu/AtlasEncoding.js` : encodage/décodage canonique `RGBA8` (distance
  24 bits `0..16 777 215` + 8 bits `valid` / `inPattern` / `occludedKind`)
  partagé entre JS, WGSL et GLSL.

### Tests & validations

- **Unitaires Node** (`Specs/GpuDeviceManagerSpec.js`, `Specs/PrecisionRtcDf64Spec.js`, `Specs/AtlasEncodingSpec.js`) :
  - Précision `DF64` sur coordonnées ECEF WGS84 (erreur < `1e-5 m` sur 10 000 km).
  - Précision d'encodage `RGBA8` 24 bits (< 6 mm à 100 km) et restitution exacte
    des drapeaux `valid`, `inPattern`, `occludedKind`.
  - Chaîne de repli `WebGPU → WebGL2 → CPU` et récupération sur perte de device.
- **Playwright GPU/WebGL2** (`tests/e2e/l0-gpu-runtime.spec.js`) :
  - Exécution d'un kernel `DF64` en WGSL et GLSL ES 300, résultat comparé au
    `Float64` JS.
  - Validation `AsyncReadback` sous `requestRenderMode: true` (résolution de la
    promesse même quand la caméra est immobile).

---

## Lot L1 — Modèle 5 formes, Méga-Atlas 2D `RGBA8` & pont WebGPU → WebGL2

### Livrables

- `src/core/SensorPattern.js`, `src/core/SensorBounds.js`, `src/core/DetailedSensor.js` :
  - Réécriture propre des 5 familles (`arbitrary`, `conic`, `rectangular`,
    `antenna`, `omni`), validation stricte des angles et bornes `zMin`/`zMax`,
    BDV cylindrique, propriétés visuelles (couleurs, liseré, atténuation `r0`).
- `src/gpu/OctahedralMapping.js` : bijection $\mathbb{S}^2 \leftrightarrow [0, 1]^2$
  en JS, WGSL et GLSL ES 300 pour les senseurs `omni` / grand angle.
- `src/gpu/SensorVisibilityAtlas.js` :
  - Allocateur de pages (`64×64`, `128×128`, `256×256`) dans un **Méga-Atlas
    2D** `Cesium.Texture` (`PixelFormat.RGBA`, `PixelDatatype.UNSIGNED_BYTE`,
    marge anti-bavure 1 px ou bornage `NEAREST`).
  - File _dirty-only_, budget de pages par frame et double-buffering de page.
- `src/gpu/SensorMetadataTexture.js` : texture `RGBA32F` packant pour chaque
  senseur sa pose RTC `(hi, lo)`, matrices inverses, rectangle d'atlas, bornes
  et paramètres de rendu.
- `src/gpu/WebGpuToWebGl2Bridge.js` :
  - Voie A : blit GPU `OffscreenCanvas` WebGPU (`rgba8unorm`) → `gl.texSubImage2D`
    dans la sous-région de la `Cesium.Texture`.
  - Voie B : staging `Uint8Array` asynchrone double-buffer → `texture.copyFrom`.

### Tests & validations

- **Unitaires Node** (`Specs/SensorTypesSpec.js`, `Specs/OctahedralMappingSpec.js`, `Specs/SensorVisibilityAtlasSpec.js`) :
  - Validation complète des 5 formes, lobes `antenna`, `omni` explicite,
    rejet des angles hors domaine.
  - Erreur aller-retour octaédrique < `1e-5` y compris aux pôles et arêtes.
  - Allocation/libération de 500 pages multi-tiers sans fuite après `destroy()`.
- **Playwright WebGL2/WebGPU** (`tests/e2e/l1-atlas-bridge.spec.js`) :
  - Écriture d'une page en WebGPU, transfert dans la `Cesium.Texture` WebGL2
    et relecture exacte dans un shader Cesium.
  - Micro-benchmark des voies A vs B sur 1, 16, 64 et 500 pages.

---

## Lot L2 — Kernels GPGPU d'occlusion : Ellipsoïde `DF64`, Entités & glTF concaves

### Livrables

- `src/core/OccluderRegistry.js` & `src/core/GltfTriangles.js` :
  - Enregistrement explicite d'entités + suivi opt-in d'`EntityCollection`
    (rejet atomique des collisions d'identifiants).
  - Extraction des primitives analytiques (boîte/OBB, ellipsoïde, cylindre,
    mur, polygone) et des **triangles réels des modèles glTF concaves** (avec
    repli boîte englobante pendant le chargement asynchrone).
- `src/gpu/LbvhBuilder.js` : construction d'un LBVH plat (codes de Morton 30
  bits, nœuds 32 octets alignés) + sérialisation vers `GPUBuffer` (WebGPU) et
  `DataTexture` `RGBA32F` (WebGL2).
- Kernels de remplissage d'atlas (parité fonctionnelle) :
  - `src/gpu/shaders/occlusionEntities.wgsl.js` (WebGPU Compute) et
  - `src/gpu/shaders/occlusionEntities.glsl.js` (WebGL2 render-to-texture),
    intégrant ellipsoïde `DF64`, traversée LBVH itérative (pile fixe 32 `u32`),
    filtrage tangence `tangencyEpsilon` et exclusions par senseur.

### Tests & validations

- **Oracle mathématique CPU (`Float64`)** (`Specs/OcclusionOracleSpec.js` + `tests/e2e/l2-occlusion-entities.spec.js`) :
  - Comparaison WebGPU vs WebGL2 vs Oracle CPU sur tous les types d'entités,
    tangences rasantes, exclusions, senseur interne et portées jusqu'à 1 200 km.
  - **Critère** : tolérance distance `max(1e-2 m, 1e-4 × d)` et 0 désaccord de
    classification hors frange de tangence.
- **Test glTF concave** (arche / bâtiment en U) :
  - Rayon passant dans l'arche = non occulté ; rayon touchant un pilier =
    occulté à la distance exacte du triangle.

---

## Lot L3 — Occlusion Terrain GPGPU (Max-Pyramid Hi-Z VRAM)

### Livrables

- `src/gpu/TerrainGpuField.js` :
  - Cuisson / upload du champ de hauteurs en texture `R32F` (sentinelle pour
    zones non chargées).
  - Génération sur GPU de la **Max-Pyramid Hi-Z** (réduction `max(4 texels)`).
  - Abonnement `manager.attachGlobe(viewer.scene.globe)` avec invalidation
    spatiale par zone chargée.
- Kernels terrain Hi-Z :
  - `src/gpu/shaders/occlusionTerrain.wgsl.js` (WebGPU Compute) et
  - `src/gpu/shaders/occlusionTerrain.glsl.js` (WebGL2), fusionnant par
    `min(t)` dans le Méga-Atlas 2D.

### Tests & validations

- **Oracle terrain** sur champ synthétique de crêtes + MNT réel Alpes
  (`terrain/alps_100km_wgs84.tif`) :
  - Propriété conservative vérifiée (aucune crête manquée), erreur angulaire
    p95 < 0,2°.
  - **Divergence rendu vs requête < 0,5 %** (même atlas GPU).
- **Playwright e2e** (`tests/e2e/l3-terrain-occlusion.spec.js`) :
  - Chargement progressif du terrain Alpes, bascule relief ON/OFF, aucune
    occlusion fantôme sur cellules non échantillonnées.

---

## Lot L4 — Occlusion 3D Tiles réels (LBVH géométrie/OBB + option pass WebGL2)

### Livrables

- `src/gpu/Tiles3DOcclusionGpu.js` :
  - Abonnement `manager.attachTileset(tileset)` (`tileLoad`, `tileUnload`,
    `tileVisible`) avec invalidation ciblée par `boundingSphere`.
  - **Chemin principal portable** : extraction des maillages / OBB fins des
    tuiles chargées (`b3dm` / `glb`) injectés dans le **LBVH GPU** (compatible
    WebGPU et WebGL2, actif aussi hors frustum caméra, zéro dépendance aux
    internes `ShadowMap`).
  - **Chemin optionnel** : adaptateur WebGL2 shadow-pass isolé si un gain net
    est mesuré sur très grandes scènes, avec repli transparent vers le LBVH.

### Tests & validations

- **Playwright e2e sur fixture locale** (`terrain/3dtiles/tileset.json`,
  `tests/e2e/l4-tiles3d-occlusion.spec.js`) :
  - Bascule « Bâtiments 3D : ON/OFF », découpage exact derrière les tours,
    nettoyage complet au `detach()`.
- **Validation b3dm complexe** : vérification qu'une rue / cour intérieure
  reste visible tandis que les façades occultent à la distance exacte du
  triangle.

---

## Lot L5 — Rendu 3D anti-overdraw (`PostProcessStage` + VTF + picking)

### Livrables

- `src/render/ScreenTileClusterer.js` : clustering des BDV de senseurs sur
  grille écran `16 × 16` px → `DataTexture` WebGL2 (`u_tileMeta`,
  `u_tileIndices`).
- `src/render/SensorDeferredStage.js` :
  - `Cesium.PostProcessStage` unique lisant `uniform sampler2D depthTexture;`
    via `czm_readDepth` + `czm_windowToEyeCoordinates` + `czm_inverseView`.
  - Modes `RENDER_MODE` : `FOOTPRINT` + liseré exact, `HEATMAP` ($N$-couverture),
    `VIEWSHED` (visible/occulté).
  - Désactivation automatique sans erreur hors `SceneMode.SCENE3D`.
- `src/render/InstancedSensorVolume.js` :
  - Primitive custom émettant un seul `Cesium.DrawCommand` instancié avec
    _Vertex Texture Fetch_ dans `SensorVisibilityAtlas`.
  - Atténuation physique $\alpha(r) = \alpha_0 / (1 + (r / r_0)^2)$ native.
  - Picking instancié complet (`context.createPickId(sensor)` dans
    `SensorMetadataTexture` + support `frameState.passes.pick`).
  - Court-circuit propre lorsque `frameState.mode !== SceneMode.SCENE3D`.

### Tests & validations

- **Playwright visuels & fonctionnels** (`tests/e2e/l5-rendering-and-occlusion.spec.js`) :
  - A/B occlusion visible pour les 3 familles (entité, terrain, 3D Tiles) :
    0 pixel coloré derrière l'obstacle, liseré présent au bord.
  - Validation visuelle des 5 formes, de la heatmap $N$-couverture et de
    l'atténuation antenne.
  - Validation `scene.pick()` sur un lot instancié (retourne le bon senseur).
  - Validation du **non-affichage propre** lors du passage en `2D`,
    `COLUMBUS_VIEW` et `MORPHING`, puis reprise correcte au retour en `3D`.
  - Test de non-fuite GPU sur 100 cycles ajout/suppression.
- **Benchmark matériel 1920 × 1080 (500 senseurs)** :
  - 3 exécutions consolidées avec rendu Cesium actif : **cible < 16 ms/frame**.

---

## Lot L6 — Requêtes GPGPU (`queryVisibilityBatch` + `viewOf`)

### Livrables

- `src/queries/GpuVisibilityQuery.js` :
  - `manager.queryVisibilityBatch(targets, options)` en WebGPU (`storage buffer`
    - `mapAsync`), WebGL2 (render-to-texture + `PIXEL_PACK_BUFFER` + `fenceSync`)
      et repli CPU.
  - Gestion `targetId` (auto-exclusion), `show: false`, `includeOccludedVolume`,
    `time`.
- `DetailedSensor.prototype.viewOf(target, options)` (asynchrone) :
  - Délègue directement à `GpuVisibilityQuery` en VRAM (parité bit-à-bit avec
    `queryVisibilityBatch()`, zéro miroir CPU requis en mode GPU).

### Tests & validations

- **Unitaires & e2e** (`Specs/VisibilityQuerySpec.js`, `tests/e2e/l6-visibility-queries.spec.js`) :
  - Parité stricte entre `queryVisibilityBatch()` et `viewOf()` sur 1 000 cibles
    × 50 senseurs couvrant les 4 sources d'occlusion.
  - Fonctionnement vérifié sous `requestRenderMode: true`.
- **Benchmark requêtes** :
  - 100, 1 000, 10 000 et **50 000 paires < 2 ms** sans gel de frame.

---

## Lot L7 — Intégration CesiumJS (`Entity`, CZML) & Prototypes

### Livrables

- `src/dataSources/DetailedSensorGraphics.js`,
  `src/dataSources/DetailedSensorVisualizer.js`, `src/dataSources/czml.js` :
  - Support complet `openSensor_sensor`, `openSensor_model`,
    `openSensor_manager`, propriétés temporelles, multi-`DataSource`.
  - Mise à jour **en place** des métadonnées et pages _dirty_ lors d'un
    déplacement d'entité (zéro destruction/recréation de primitive).
- Mise à jour de `src/index.js` avec la surface publique V2 complète.
- Réécriture / branchement des prototypes sur l'API V2 :
  - **Pylônes** (`/prototype/pylones.html`) : 100 à 500 pylônes, bascules
    Relief / Bâtiments 3D / Mur / **Heatmap $N$-couverture**, indicateur du
    backend actif (`WebGPU` / `WebGL2` / `CPU`) et latence GPU, requêtes batch.
  - **Antennes** (`/prototype/antennes.html`) : types `antenna`/`omni`,
    atténuation physique native de la bibliothèque (plus de shader local),
    orientation/déplacement fluide 60 FPS, statut `viewOf()`.
  - **Stress-500** (`/prototype/stress-500.html`) : 500 senseurs mobiles en
    temps réel 1080p.

### Tests & validations

- **Unitaires Node** (`Specs/CzmlModelSpec.js`, `Specs/DetailedSensorVisualizerSpec.js`) :
  - Paquets CZML complets, propriétés dynamiques, collisions d'identifiants,
    absence de recréation de primitive sur changement de position.
- **Playwright e2e** (`tests/e2e/l7-prototypes-and-czml.spec.js`) :
  - Accueil `/` → Pylônes / Antennes / Stress-500, redirections historiques,
    fixture 400 satellites / 500 senseurs CZML (`Specs/fixtures/benchmark-500.czml`),
    0 erreur console/shader.

---

## Lot L8 — Qualification finale, benchmarks v1/v2 & publication

### Livrables

- Campagne comparative archivée dans `docs/benchmarks/` :
  `open-sensor-v1.0.0-cpu` (tag d'archive) vs `feat/gpgpu-first` sur GPU
  matériel en 1920 × 1080 (rendu 1/100/500 senseurs, requêtes 1k/10k/50k,
  mémoire RAM & VRAM).
- Qualification multi-navigateurs : **Chromium (WebGPU + WebGL2)**, **Firefox
  (WebGPU + WebGL2)**, **Safari / WebKit (WebGL2 + WebGPU)**.
- Documentation finale V2 : `README.md`, `docs/api/open-sensor-api.md`,
  `docs/api/czml-schema.md`, `CHANGELOG.md`, JSDoc (`npm run docs`) et bundle
  `dist/open-sensor.js`.

### Critères de sortie

1. `npm test`, `npm run test:e2e`, `npm run lint`, `npm run preflight`,
   `npm run build` **100 % verts**.
2. Rendu 500 senseurs **< 16 ms/frame** en 1080p sur GPU matériel.
3. `queryVisibilityBatch` 50 000 paires **< 2 ms** asynchrone.
4. Scènes 2D / Columbus / Morph silencieusement ignorées sans erreur.
5. Zéro fuite mémoire / ressources GPU sur 100 cycles de vie.
