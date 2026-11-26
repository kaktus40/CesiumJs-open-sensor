# Spécification technique — `open-sensor` v2 (GPGPU-First)

> **Branche** : `feat/gpgpu-first`
> **Archive v1 CPU** : tag `open-sensor-v1.0.0-cpu`
> **Cible** : CesiumJS `1.147.0` (renderer WebGL2), **scène 3D uniquement**
> **Cadre** : feuille blanche complète (documentation et code source). Les
> anciennes ADR de la v1 ne s'appliquent plus sur cette branche.

---

## 1. Objectif et principes directeurs

`open-sensor` v2 est une réécriture **GPGPU-First** des volumes de senseurs
pour CesiumJS `1.147.0`. Elle reprend toutes les fonctionnalités métier et les
prototypes de la v1 en supprimant les deux murs structurels mesurés sur la v1
(`open-sensor-v1.0.0-cpu`) :

1. **Le mur du surdraw fragment** (557 ms/frame pour 500 `Primitive`
   translucides superposées sur RTX 5060 en 1080p).
2. **Le mur du maillage CPU** (construction de 500 maillages 3D sur CPU et
   readbacks bloquants).

Principes structurants :

- **Le GPU est la source de vérité primaire** : le volume `V` d'un senseur est
  représenté par une **page dans un Méga-Atlas 2D WebGL2** résident en VRAM,
  et non plus par un maillage triangulé calculé sur CPU.
- **Calculs internes libres, sortie WebGL2 parlante pour CesiumJS** : les
  calculs lourds exploitent **WebGPU Compute (WGSL)** lorsque le navigateur et
  le GPU matériel le permettent, avec un chemin **WebGL2 GPGPU (GLSL ES 300)**
  en second niveau et un **repli CPU minimal** (tests Node / environnement sans
  GPU matériel). Dans tous les cas, le résultat est livré sous forme
  d'artefacts natifs WebGL2 directement consommables par CesiumJS (`Cesium.Texture`,
  `PostProcessStage`, `DrawCommand` instancié).
- **Scène 3D uniquement (`SceneMode.SCENE3D`)** : aucun volume, liseré ni
  heatmap n'est affiché en modes `2D`, `COLUMBUS_VIEW` ou `MORPHING`. Les
  passes de rendu se court-circuitent proprement sans erreur lorsque
  `scene.mode !== SceneMode.SCENE3D`.
- **Compatibilité `requestRenderMode: true`** : toutes les lectures asynchrones
  et mises à jour de pages réveillent la scène via `scene.requestRender()` sans
  dépendre d'un rendu continu.

---

## 2. Périmètre fonctionnel et API publique V2

### 2.1 Fonctionnalités métier (parité v1 + améliorations GPGPU)

- **5 familles de senseurs** :
  - arbitraire (`new DetailedSensor({ pattern })`),
  - conique (`DetailedSensor.conic(options)`),
  - rectangulaire (`DetailedSensor.rectangular(options)`),
  - antenne secteur multi-lobes (`DetailedSensor.antenna(options)`),
  - omnidirectionnel 360° (`DetailedSensor.omni(options)`).
- **4 sources d'occlusion** :
  - ellipsoïde WGS84 analytique (`DF64`),
  - entités (boîte, ellipsoïde, cylindre, mur, polygone, **modèles glTF
    concaves exacts au triangle près**),
  - terrain (Max-Pyramid Hi-Z en VRAM + ray-marching hiérarchique GPU),
  - 3D Tiles réels (LBVH GPU de géométrie/OBB + passe profondeur optionnelle).
- **Rendu enrichi** :
  - volumes aériens translucides déformés directement sur GPU (VTF instancié),
  - empreinte au sol / sur bâtiments et **liseré d'intersection exact**,
  - **heatmap de $N$-couverture** multi-senseurs native,
  - **atténuation physique / antennes** $\alpha(r) = \alpha_0 / (1 + (r / r_0)^2)$
    intégrée au shader de production (fin du matériau dupliqué en prototype),
  - picking Cesium (`scene.pick`) identifiant chaque instance.
- **Intégration CesiumJS** : `Entity`, `DetailedSensorGraphics`,
  `DetailedSensorVisualizer`, CZML (`openSensor_sensor`, `openSensor_model`,
  `openSensor_manager`), propriétés temporelles, suivi opt-in
  d'`EntityCollection`.
- **Prototypes** : **Pylônes** (`/prototype/pylones.html`), **Antennes**
  (`/prototype/antennes.html`) et nouveau banc interactif **Stress-500**
  (`/prototype/stress-500.html`).

### 2.2 Surface de l'API publique V2 (`src/index.js`)

L'API publique V2 conserve les symboles métier majeurs et **retire tous les
anciens exports bas niveau CPU** (`createSpatialHashGrid`, `createAabbTree`,
`createMaxPyramid`, `segmentOccluder`, `entityToOccluder`, `rayAabb`, etc.) :

| Export                                                       | Rôle                                                              |
| ------------------------------------------------------------ | ----------------------------------------------------------------- |
| `configureCesium`, `getCesium`, `resetCesium`                | Injection explicite de CesiumJS + repli `window.Cesium`           |
| `DetailedSensor` (`conic`, `rectangular`, `antenna`, `omni`) | Modèle de senseur, pose, bornes, options visuelles et `viewOf()`  |
| `createSensorPattern`                                        | Construction d'un motif arbitraire `(clock, élévation)`           |
| `SensorManager`                                              | Registre senseurs/occulteurs, atlas GPU, `queryVisibilityBatch()` |
| `RENDER_MODE`                                                | Modes visuels (`VOLUME`, `FOOTPRINT`, `HEATMAP`, `VIEWSHED`)      |
| `DetailedSensorGraphics`, `DetailedSensorVisualizer`         | Intégration `Entity` CesiumJS                                     |
| `initialize`                                                 | Enregistrement des updaters et visualizers CZML                   |

---

## 3. Architecture GPGPU et pont WebGPU → WebGL2

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                   COUCHE MÉTIER & SCÈNE (CPU < 1 ms/frame)                 │
│  DetailedSensor (5 formes) · SensorManager · OccluderRegistry · CZML       │
│  Gestion dirty-only · Origines RTC (Float64) · Priorité par caméra         │
└────────────────────────────────────┬───────────────────────────────────────┘
                                     │ Pages dirty + descripteurs compacts
                                     ▼
┌────────────────────────────────────────────────────────────────────────────┐
│               MOTEUR DE CALCUL INTERNE (3 niveaux transparents)            │
│                                                                            │
│  Niveau 1 — WebGPU Compute (WGSL)      Niveau 2 — WebGL2 GPGPU (GLSL 300)  │
│  • LBVH GPU (entités, glTF, 3D Tiles)  • Render-to-texture WebGL2          │
│  • Hi-Z Ray-Marching terrain           • Passes WebGL2 dans le contexte    │
│  • Ellipsoïde DF64                     • Readback PBO + fenceSync          │
│  • Batch queries (storage buffers)     • Zéro transfert inter-API          │
│                                                                            │
│  Niveau 3 — Repli CPU minimal (tests Node / absence de GPU matériel)       │
└────────────────────────────────────┬───────────────────────────────────────┘
                                     │ Pont WebGPU → WebGL2 (si Niveau 1)
                                     │ ou écriture directe VRAM (si Niveau 2)
                                     ▼
┌────────────────────────────────────────────────────────────────────────────┐
│              ARTEFACTS WEBGL2 NATIFS POUR CESIUMJS 1.147.0                 │
│                                                                            │
│  1. SensorVisibilityAtlas : Méga-Atlas 2D (Cesium.Texture RGBA8)           │
│     • RGB = distance 24 bits (< 6 mm à 100 km) · A = flags (inPattern,     │
│       occludedKind, valid)                                                 │
│  2. SensorMetadataTexture : DataTexture 2D (RGBA32F)                       │
│     • Pose RTC, matrices inverses, rect d'atlas, motif, couleurs, pickId   │
│  3. Rendu CesiumJS (SceneMode.SCENE3D uniquement) :                        │
│     • SensorDeferredStage (PostProcessStage Clustered/Tiled + depthTexture)│
│     • InstancedSensorVolume (1 DrawCommand instancié + VTF + picking)      │
│  4. Requêtes :                                                             │
│     • manager.queryVisibilityBatch() (mapAsync / PBO+fenceSync)            │
│     • sensor.viewOf() (snapshot N-1 ou rayon unitaire)                     │
└────────────────────────────────────────────────────────────────────────────┘
```

### 3.1 Pourquoi un Méga-Atlas 2D `RGBA8` (et non `TEXTURE_2D_ARRAY` `RG32F`)

Deux contraintes réelles de CesiumJS `1.147.0` et des navigateurs dictent ce
choix :

1. **CesiumJS `1.147.0` n'expose pas `TEXTURE_2D_ARRAY`** dans ses wrappers
   `Texture` / `UniformMap`, alors que `Cesium.Texture` (`TEXTURE_2D`) est
   supporté partout (`PostProcessStage`, `DrawCommand`, `copyFrom`). Un
   **Méga-Atlas 2D** (ex. `2048×2048` ou `4096×4096`) permet en outre de
   cohabiter des pages `64×64`, `128×128` et `256×256` dans un **seul
   `sampler2D`**.
2. **Encodage canonique `RGBA8` (4 octets/texel)** :
   - `R`, `G`, `B` (24 bits entiers `0..16 777 215`) : distance normalisée
     $t_{\text{hit}} / t_{\max}$ → précision de **$6 \times 10^{-8} \cdot t\_{\max}$**,
     soit **< 6 mm à 100 km**.
   - `A` (8 bits) :
     - bit 7 (`0x80`) : `valid` (texel calculé),
     - bit 6 (`0x40`) : `inPattern` (direction appartenant au motif du senseur),
     - bits 2..0 (`0x07`) : `occludedKind` (`0` = libre, `1` = ellipsoïde,
       `2` = entité, `3` = terrain, `4` = 3D Tiles).
   - **Avantages décisifs** :
     - compatible **100 % WebGL2 / WebGPU / Firefox / Safari / SwiftShader**
       sans dépendre de `EXT_color_buffer_float`,
     - transférable directement côté GPU via le pont **WebGPU `OffscreenCanvas`
       → WebGL2 `gl.texSubImage2D`** (blit Dawn ↔ ANGLE sans sérialisation JS),
       avec repli staging asynchrone compact `Uint8Array`,
     - 2× moins de bande passante VRAM qu'un format `RG32F`.

### 3.2 Paramétrisation angulaire dans chaque page

Chaque page occupe un rectangle `[u0, v0, uSpan, vSpan]` dans le Méga-Atlas 2D
(avec 1 texel de garde ou échantillonnage `NEAREST` borné pour éviter tout
débordement entre pages voisines) :

- **`conic`, `rectangular`, `arbitrary`, `antenna`** : grille `(clock, élévation)`
  ajustée au domaine utile du motif (le bit `inPattern` encode directement
  l'appartenance au polygone multi-lobes, évitant tout test point-dans-polygone
  au rendu).
- **`omni`** (et tout motif couvrant > 180° en azimut et grand angle) :
  **projection octaédrique** $\mathbb{S}^2 \leftrightarrow [0, 1]^2$, continue
  sur toute la sphère en une seule page 2D sans coutures ni 6 passes cubemap.

---

## 4. Précision géospatiale : RTC et Double-Float (`DF64`)

Les coordonnées ECEF WGS84 (~6,378 × 10⁶ m) dépassent la résolution d'un
`float32` brut (~0,5 m). L'architecture combine systématiquement :

1. **RTC (_Relative-To-Center_)** : toutes les primitives (occulteurs,
   triangles glTF, cellules terrain, cibles) sont exprimées relativement à
   l'origine `O` du senseur (ou du cluster de scène) par soustraction `Float64`
   avant upload GPU. Jusqu'à ~100 km, `f32` garantit une précision
   sub-centimétrique.
2. **Émulation Double-Float (`DF64` = `vec2<f32>`, `TwoSum` / `Dekker`)** :
   utilisée en WGSL et GLSL ES 300 pour l'intersection analytique avec
   l'ellipsoïde WGS84 et les portées orbitales (> 50 km), avec les mêmes
   fonctions de conversion `(hi, lo)` en JS, WGSL et GLSL.

---

## 5. Chaîne d'occlusion GPGPU

| Source d'occlusion   | Implémentation GPGPU retenue                                                                                                                                                                                                                                                                                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Ellipsoïde WGS84** | Intersection analytique en `DF64` dans le kernel de remplissage d'atlas et dans les requêtes.                                                                                                                                                                                                                                                                                         |
| **Entités & glTF**   | **LBVH plat** (codes de Morton 30 bits, nœuds 32 octets, pile itérative fixe de 32 `u32`) couvrant boîtes/OBB, ellipsoïdes, cylindres, murs, polygones et **triangles réels des modèles glTF concaves** (fallback AABB pendant le chargement). Exclusions par senseur transmises en table compacte.                                                                                   |
| **Terrain**          | Champ de hauteurs en texture `R32F` + **Max-Pyramid Hi-Z** générée sur GPU ; **ray-marching hiérarchique (Hi-Z / cone-stepping)** écrivant directement dans la page d'atlas ($O(\log R)$, zéro divergence rendu/requête).                                                                                                                                                             |
| **3D Tiles réels**   | **Chemin principal portable** : extraction des buffers géométriques (ou OBB fins) des tuiles `b3dm`/`glb` chargées vers le **LBVH GPU** partagé (fonctionne en WebGPU et WebGL2, y compris hors frustum caméra, sans couplage interne `ShadowMap`). **Chemin optionnel** : adaptateur WebGL2 shadow-pass isolé si besoin sur très grandes scènes, avec repli automatique sur le LBVH. |

---

## 6. Rendu CesiumJS anti-overdraw (`SceneMode.SCENE3D`)

### 6.1 Empreinte sol/bâtiments, liseré et heatmap : `SensorDeferredStage`

- **Court-circuit hors 3D** : si `scene.mode !== SceneMode.SCENE3D`, le stage
  est désactivé (`enabled = false`), zéro coût et aucun affichage.
- **Clustering écran `16 × 16` px** (`ScreenTileClusterer`) : projette les BDV
  des senseurs actifs contre la grille de tuiles écran (120 × 68 tuiles en
  1080p) et produit deux `DataTexture` WebGL2 (`u_tileMeta`, `u_tileIndices`)
  listant uniquement les $k$ senseurs recouvrant chaque tuile (typiquement 0 à 8
  au lieu de 500).
- **Passe unique `Cesium.PostProcessStage`** :
  - Lit `uniform sampler2D depthTexture;` (profondeur complète : globe + 3D
    Tiles + entités opaques) via `czm_readDepth(depthTexture, v_textureCoordinates)`.
  - Rejette le ciel (`depth >= 1.0`), reconstruit la position monde via
    `czm_windowToEyeCoordinates` + `czm_inverseView`.
  - Boucle uniquement sur les senseurs du cluster de la tuile : 1 lookup dans
    `SensorVisibilityAtlas`.
  - Produit selon `RENDER_MODE` : empreinte translucide + **liseré exact au
    pixel près**, **heatmap de $N$-couverture**, ou **viewshed visible/occulté**.

### 6.2 Volumes aériens 3D : `InstancedSensorVolume` (VTF + picking)

- **Court-circuit hors 3D** : dans `update(frameState)`, si
  `frameState.mode !== SceneMode.SCENE3D`, aucune `DrawCommand` n'est émise.
- **1 seule géométrie gabarit paramétrique `(u, v)` en VRAM** rendue via un
  **`Cesium.DrawCommand` instancié** (`instanceCount = N`).
- Le **vertex shader** lit `SensorMetadataTexture` via `gl_InstanceID` et
  échantillonne `SensorVisibilityAtlas` (_Vertex Texture Fetch_) pour placer
  chaque sommet à `min(t_bound, t_hit)` en repère RTC.
  - **Zéro maillage reconstruit sur CPU**, **zéro recréation de `Primitive`**
    lors des mouvements ou changements d'occlusion.
- **Matériau d'atténuation intégré** : l'atténuation $\alpha(r) = \alpha_0 /
  (1 + (r / r_0)^2)$ est une propriété native par instance (utilisée par les
  antennes/omni et configurable sur tout senseur).
- **Picking natif (`scene.pick`)** : chaque senseur possède une couleur de
  picking unique (`context.createPickId(sensor)`) stockée dans
  `SensorMetadataTexture` et émise lors de `frameState.passes.pick`.

---

## 7. Requêtes de visibilité et compatibilité `requestRenderMode`

### 7.1 `manager.queryVisibilityBatch(targets, options)` (chemin GPGPU principal)

```ts
interface VisibilityBatchResult {
  sensorCount: number;
  targetCount: number;
  inVolume: Uint8Array; // 0 | 1
  occluded: Uint8Array; // 0 | 1
  occludedKind: Uint8Array; // 0=none, 1=ellipsoid, 2=entity, 3=terrain, 4=tiles3D
  distance: Float32Array; // distance à la surface de V (m)
  hitDistance: Float32Array; // premier occulteur (m), NaN si dégagé
  backend: "webgpu" | "webgl2" | "cpu";
}
```

- Exécuté en 1 dispatch compute WebGPU (ou 1 passe render-to-texture WebGL2)
  directement sur l'atlas et/ou le LBVH en VRAM.
- Readback strictement **asynchrone et non bloquant** (`GPUBuffer.mapAsync` en
  WebGPU ; `PIXEL_PACK_BUFFER` + `gl.fenceSync` en WebGL2, **zéro `gl.finish()`**).
- Polling autonome (`AsyncReadback`) indépendant de `scene.preRender`, afin de
  fonctionner de manière fiable avec **`requestRenderMode: true`**, et appel de
  `scene.requestRender()` à complétion.

### 7.2 `await sensor.viewOf(target, options)` (requête unitaire asynchrone GPGPU)

- Retourne une `Promise<{ sensor, distance, inVolume, occluded, occludedBy, occludedKind, hitDistance, backend } | null>`.
- Délègue directement au pipeline VRAM `GpuVisibilityQuery` (dispatch `1×1` sur
  le même atlas GPU et la même file `AsyncReadbackQueue` que
  `queryVisibilityBatch()`), garantissant une parité bit-à-bit exacte sans
  nécessiter de miroir CPU de l'atlas en mode GPU.
- En mode autonome (senseur non attaché à un `SensorManager`), évalue
  directement la géométrie analytique du volume.

---

## 8. Budgets cibles (GPU matériel 1920 × 1080, rendu Cesium actif)

| Métrique                                            | Référence `open-sensor-v1.0.0-cpu` | Cible v2 `feat/gpgpu-first`   |
| --------------------------------------------------- | ---------------------------------- | ----------------------------- |
| Rendu 500 senseurs (volumes + liseré + occlusion)   | 557 ms/frame (~1,8 FPS)            | **< 16 ms/frame (≥ 60 FPS)**  |
| Temps CPU par frame (500 senseurs statiques)        | ~1–2 ms + GC (~40 Mo tas)          | **< 1 ms, zéro allocation**   |
| Mise à jour 1 senseur mobile (page 128×128)         | ~1–5 ms CPU                        | **< 0,2 ms GPU**              |
| Batch 50 000 requêtes `(cible, senseur)`            | ~150–400 ms CPU bloquant           | **< 2 ms asynchrone**         |
| Occlusion 3D Tiles réels & glTF concaves            | Proxies sphères/OBB & AABB         | **Exacte au triangle près**   |
| Divergence terrain rendu vs requête                 | 32,48 %                            | **< 0,5 % (même atlas GPU)**  |
| Comportement en modes 2D / Columbus / Morph         | Non qualifié                       | **Aucun affichage, 0 erreur** |
| Fuites VRAM/RAM sur 100 cycles création/destruction | 0                                  | **0 (vérifié en CI)**         |
