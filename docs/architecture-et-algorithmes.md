# Guide pédagogique d'architecture, d'algorithmes, de structures de données et de maintenance — `cesiumjs-open-sensor` v2.0.0 (`GPGPU-First`)

Ce document est conçu pour permettre à **tout développeur logiciel — même sans
aucune expérience préalable en 3D ou en programmation GPU** — de comprendre
l'intégralité de **`cesiumjs-open-sensor` v2.0.0** (dépôt `CesiumJs-open-sensor`,
compatible **CesiumJS `1.147.0`**, scène 3D uniquement), d'en diagnostiquer les
comportements et de la maintenir en toute autonomie.

Chaque algorithme est présenté selon le même schéma :

1. **Explication littéraire** (l'intuition physique/informatique sans jargon) ;
2. **Structure de données & qualification** (format, taille, invariants, cycle de vie) ;
3. **Pseudo-code commenté** (fidèle à l'implémentation réelle dans `src/`) ;
4. **Sources scientifiques & standards officiels** (articles fondateurs et spécifications).

---

## 0. Glossaire express « 3D & GPU » pour développeur non-3D

Si vous venez du développement web/backend classique, voici les 10 notions
suffisantes pour lire tout ce dépôt :

| Notion 3D / GPU                   | Traduction simple pour développeur                                                                                                                                                                                                                                                          | Où la voir dans `open-sensor`                          |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| **ECEF / WGS84**                  | Repère cartésien 3D $(X, Y, Z)$ en mètres dont l'origine $(0, 0, 0)$ est le **centre de la Terre**. Un point au sol en France a des coordonnées autour de $(4\,500\,000,\; 500\,000,\; 4\,480\,000)\,\text{m}$.                                                                             | `PrecisionRtcDf64.js`, `DetailedSensor.js`             |
| **ENU (_East-North-Up_)**         | Repère local posé à la surface du sol : $+X$ = Est, $+Y$ = Nord, $+Z$ = Haut (verticale). Beaucoup plus intuitif qu'ECEF pour orienter un pylône.                                                                                                                                           | `prototype/main.js`, `prototype/antennes.js`           |
| **Matrice 4×4 (`modelMatrix`)**   | Un tableau de 16 nombres encodant **à la fois** la position (translation) et l'orientation (rotation) d'un objet dans l'espace. Multiplier un point local par `modelMatrix` donne sa position monde ; multiplier par `inverseModelMatrix` fait l'inverse.                                   | `DetailedSensor.js`                                    |
| **Rayon (_Ray_)**                 | Une demi-droite partant d'un point d'origine $\mathbf{o}$ dans une direction unitaire $\mathbf{d}$ : tout point du rayon s'écrit $\mathbf{p}(t) = \mathbf{o} + t\,\mathbf{d}$ où $t \ge 0$ est la **distance en mètres** depuis le senseur.                                                 | `occlusionEntities.*.js`, `occlusionTerrain.*.js`      |
| **GPU & Shader**                  | Une carte graphique exécute des milliers de petits programmes identiques en parallèle (**shaders**). Un **vertex shader** place des sommets 3D ; un **fragment shader** calcule la couleur de chaque pixel ; un **compute shader** (WebGPU) exécute un calcul généraliste sur des tableaux. | `src/gpu/shaders/*.js`, `src/render/*.js`              |
| **VRAM vs RAM**                   | La **VRAM** est la mémoire interne de la carte graphique (très rapide pour les shaders). La **RAM** est la mémoire JavaScript/CPU. Copier VRAM → RAM (**readback**) est coûteux si on bloque le GPU.                                                                                        | `AsyncReadback.js`, `SensorVisibilityAtlas.js`         |
| **Texture comme tableau 2D**      | En WebGL2 (qui n'a pas de _compute shaders_ natifs), on utilise une image 2D en VRAM (**texture**) comme un tableau matriciel `T[y][x]` contenant des nombres (`RGBA32F`, `R32F`, `RGBA8`) lus par les shaders via `texelFetch`.                                                            | `SensorVisibilityAtlas.js`, `SensorMetadataTexture.js` |
| **Depth Buffer (`depthTexture`)** | Image cachée calculée par CesiumJS contenant, pour chaque pixel de l'écran, la **distance** entre la caméra et la première surface solide visible (sol, montagne, bâtiment).                                                                                                                | `SensorDeferredStage.js`                               |
| **Overdraw**                      | Dessiner 500 volumes transparents superposés oblige le GPU à repeindre 500 fois les mêmes pixels : le débit s'effondre. Le rendu **différé clusterisé** évite cela en ne peignant chaque pixel écran qu'**une seule fois**.                                                                 | `ScreenTileClusterer.js`, `SensorDeferredStage.js`     |
| **Instancing (`DrawCommand`)**    | Au lieu d'envoyer 500 ordres de dessin au GPU (coûteux côté CPU), on envoie **1 seul ordre** en disant « dessine ce même modèle 500 fois, chaque copie $i$ lit ses propres paramètres à la ligne $i$ d'une texture ».                                                                       | `InstancedSensorVolume.js`                             |

---

## 1. Vue d'ensemble de l'architecture GPGPU-First

### 1.1 Le principe directeur : « Calculer une fois, consommer partout »

En v1 (CPU), chaque senseur générait des milliers de triangles en JavaScript
pour l'affichage, pendant qu'un autre algorithme recalculait les occlusions pour
`viewOf()`. Cela créait deux défauts majeurs : un effondrement des performances
à 500 senseurs (`557 ms/frame`) et des incohérences visuel vs requête (`32,48 %`
de divergence sur le relief).

En **v2 (`GPGPU-First`)**, chaque senseur possède une **petite image carrée de
visibilité** (une _page_ de `64×64`, `128×128` ou `256×256` pixels) rangée dans
un grand tableau commun en VRAM : le **Méga-Atlas 2D `RGBA8`**. Chaque pixel de
cette page correspond à une direction de visée sortant du senseur et mémorise :

- la **distance exacte du premier obstacle** rencontré dans cette direction ;
- le **type d'obstacle** (`ellipsoïde`, `entité/glTF`, `terrain`, `3D Tiles`, ou `aucun`).

Une fois cette page cuite sur GPU, **tous les usages consomment exactement la
même donnée VRAM** :

```mermaid
flowchart TD
  subgraph CPU["1. Entrées & Orchestration CPU (Float64)"]
    ENT["Entity / CZML<br/>(DetailedSensorVisualizer)"]
    SEN["DetailedSensor (11 fabriques / antennes RF)<br/>setModelMatrix() en place"]
    OCC["OccluderRegistry<br/>(Entités + glTF concaves)"]
    T3D["Tiles3DOcclusionGpu<br/>(b3dm / glb → triangles)"]
    GLB["Globe CesiumJS<br/>bakeTerrainFromGlobe()"]
  end

  subgraph PREP["2. Structures accélératrices en VRAM"]
    LBVH["LBVH plat Morton 30 bits<br/>Nodes 2×vec4 + Prims 5×vec4"]
    HIZ["TerrainGpuField<br/>Max-Pyramid Hi-Z (NaN préservé)"]
    META["SensorMetadataTexture<br/>RGBA32F (10 texels / senseur)"]
  end

  subgraph COMPUTE["3. Kernels GPGPU (WebGPU WGSL → WebGL2 GLSL → CPU)"]
    K2["Passe L2 : EntityOcclusionRunner<br/>Ellipsoïde DF64 + LBVH"]
    K3["Passe L3 : TerrainOcclusionRunner<br/>Ray-marching Hi-Z fusion min(t)"]
    ATLAS["SensorVisibilityAtlas<br/>Cesium.Texture 2D RGBA8 (24b dist + 8b flags)"]
  end

  subgraph CONSUME["4. Consommateurs uniques (Scène 3D uniquement)"]
    CLUST["ScreenTileClusterer (tuiles 16×16 px)"]
    DEF["SensorDeferredStage<br/>FOOTPRINT / HEATMAP / VIEWSHED"]
    INST["InstancedSensorVolume<br/>1 DrawCommand VTF + Picking + r²"]
    QRY["GpuVisibilityQuery & ShadowZoneAnalyzer<br/>queryVisibilityBatch() · viewOf() · analyzeShadowZones()"]
    RB["AsyncReadbackQueue<br/>PBO + fenceSync / mapAsync (0 gl.finish)"]
  end

  ENT --> SEN
  SEN --> META
  OCC --> LBVH
  T3D --> OCC
  GLB --> HIZ

  LBVH --> K2
  META --> K2
  K2 --> ATLAS
  HIZ --> K3
  ATLAS --> K3
  K3 --> ATLAS

  ATLAS --> DEF
  META --> DEF
  CLUST --> DEF
  ATLAS --> INST
  META --> INST
  ATLAS --> QRY
  META --> QRY
  QRY --> RB
```

### 1.2 Chaîne de sélection et forçage de backend (`GpuDeviceManager`)

```mermaid
flowchart LR
  START["GpuDeviceManager.init()<br/>options.backend"] --> FORCED{"backend forcé ?"}
  FORCED -- "cpu" --> L3["Niveau 3 : Oracle CPU Float64<br/>(Node.js / tests / repli)"]
  FORCED -- "webgl2 / webgl" --> L2["Niveau 2 : WebGL2 GPGPU (GLSL ES 300)<br/>rendu direct dans l'atlas Cesium (0 copie)"]
  FORCED -- "auto / webgpu" --> WEBGPU{"WebGPU matériel<br/>(non logiciel) ?"}
  WEBGPU -- Oui --> L1["Niveau 1 : WebGPU Compute (WGSL)<br/>+ WebGpuToWebGl2Bridge → Cesium.Texture"]
  WEBGPU -- Non --> WEBGL2{"WebGL2 disponible<br/>(contexte Cesium) ?"}
  WEBGL2 -- Oui --> L2
  WEBGL2 -- Non --> L3
```

- **Fichier** : [`src/gpu/GpuDeviceManager.js`](../src/gpu/GpuDeviceManager.js).
- Un adaptateur WebGPU logiciel (`SwiftShader`, `llvmpipe`, `Basic Render Driver`)
  est automatiquement rejeté. L'API expose `new SensorManager(scene, { backend: "webgl2" })`
  et `await manager.setBackend("webgl2" | "auto" | "webgpu" | "cpu")` pour
  forcer WebGL2 sans jamais interroger `navigator.gpu`.

---

## 2. Catalogue et qualification des structures de données

Cette section qualifie **chaque structure mémoire** manipulée par le moteur :
format binaire, empreinte mémoire exacte, invariants à ne jamais casser et
cycle de vie.

### 2.1 Vue synthétique des structures (pour 500 senseurs actifs)

| Structure                                       | Fichier                             | Mémoire                              | Format exact                                                                                       | Taille (500 senseurs)                                  | Invariants & Cycle de vie                                                                               |
| ----------------------------------------------- | ----------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| **Méga-Atlas 2D** (`SensorVisibilityAtlas`)     | `src/gpu/SensorVisibilityAtlas.js`  | VRAM (`Cesium.Texture`)              | `RGBA8` (`2048×2048`), 4 o/texel                                                                   | **16,0 Mo fixes** (0 Mo RAM si `keepCpuMirror: false`) | Aucun chevauchement entre pages ; padding demi-texel en lecture ; libération O(1) via `release(sensor)` |
| **Table métadonnées** (`SensorMetadataTexture`) | `src/gpu/SensorMetadataTexture.js`  | RAM + VRAM (`Cesium.Texture`)        | `RGBA32F` (`10 × capacity`), 160 o/senseur                                                         | **80 Ko** (500 × 160 o)                                | Ligne `sIdx` strictement alignée sur l'ordre de `SensorManager._sensors` ; jamais de `NaN`              |
| **LBVH plat** (`nodes` + `primitives`)          | `src/gpu/LbvhBuilder.js`            | RAM + VRAM (`RGBA32F` / `GPUBuffer`) | `nodes`: 8 floats (32 o) ; `prims`: 20 floats (80 o)                                               | Dépend des occulteurs (~1,1 Mo pour 10 000 triangles)  | Coordonnées **RTC** autour de `rtcOrigin` (`Float64`) ; feuilles `<= 4` prims ; profondeur pile <= 32   |
| **Pyramide Terrain Hi-Z** (`TerrainGpuField`)   | `src/gpu/TerrainGpuField.js`        | RAM + VRAM (`R32F` mipmapée)         | `R32F`, niveaux `W×H` → `1×1`, 4 o/texel                                                           | **87 Ko** (`128×128` + mips × 1,33)                    | Puissances de 2 ; cellule inconnue = `-1e20` (jamais `0`) ; niveau `k+1 = max` strict de `k`            |
| **Clusters écran** (`ScreenTileClusterer`)      | `src/render/ScreenTileClusterer.js` | RAM + VRAM (`RGBA32F`)               | `tileMeta`: `RGBA32F` (grille 16×16) ; `tileIndices`: `RGBA32F` (4 indices/texel)                  | **~120 Ko** en 1080p (`120×68` tuiles)                 | Tampons JS pré-alloués et réutilisés (0 GC/frame) ; max 64 senseurs/tuile                               |
| **Résultats batch** (`GpuVisibilityQuery`)      | `src/queries/GpuVisibilityQuery.js` | VRAM (`RGBA8`) → RAM (`TypedArray`)  | `Uint8Array` (`inVolume`, `occluded`, `occludedKind`) + `Float32Array` (`distance`, `hitDistance`) | **550 Ko** pour 50 000 paires                          | Readback PBO recyclé via `AsyncReadbackQueue`, **0 `gl.finish()`**                                      |
| **Modèle senseur** (`DetailedSensor`)           | `src/core/DetailedSensor.js`        | RAM CPU (`Float64`)                  | Pose `Matrix4`, `inverseModelMatrix`, `bounds` (BDV), `pattern`                                    | **~1 Ko / senseur**                                    | Muté **en place** via `setModelMatrix()` (`version++`, `dirty = true`), zéro maillage CPU               |

### 2.2 Détail binaire de `SensorMetadataTexture` (`10 × N`, `RGBA32F`)

Chaque ligne `y = sIdx` stocke 10 texels (`40 floats = 160 octets`). **Toute
modification d'un champ doit être répercutée dans les 3 consommateurs**
(`SensorDeferredStage.js`, `InstancedSensorVolume.js`, `GpuVisibilityQuery.js`) :

| Texel `x` | Canal `R` (`[0]`)   | Canal `G` (`[1]`)   | Canal `B` (`[2]`) | Canal `A` (`[3]`)             |
| --------- | ------------------- | ------------------- | ----------------- | ----------------------------- |
| `0`       | `originHi.x`        | `originHi.y`        | `originHi.z`      | `maxDistance` (m)             |
| `1`       | `originLo.x`        | `originLo.y`        | `originLo.z`      | `zMin` (m)                    |
| `2`       | `atlasU0` (`[0,1]`) | `atlasV0` (`[0,1]`) | `atlasUSpan`      | `atlasVSpan`                  |
| `3`       | `clockMin` (rad)    | `clockSpan` (rad)   | `elevMin` (rad)   | `elevSpan` (rad)              |
| `4`       | `invRotRow0.x`      | `invRotRow0.y`      | `invRotRow0.z`    | `zMax` (m)                    |
| `5`       | `invRotRow1.x`      | `invRotRow1.y`      | `invRotRow1.z`    | `attenuationRadius` (`r0`, m) |
| `6`       | `invRotRow2.x`      | `invRotRow2.y`      | `invRotRow2.z`    | `flags` (bitmask entier)      |
| `7`       | `color.r`           | `color.g`           | `color.b`         | `color.a`                     |
| `8`       | `interColor.r`      | `interColor.g`      | `interColor.b`    | `intersectionWidth` (px)      |
| `9`       | `pickColor.r`       | `pickColor.g`       | `pickColor.b`     | `pickColor.a`                 |

Drapeaux encodés dans `texel 6.A` (`flags`) :

- `bit 0` (`1`) : `show` (senseur actif) ;
- `bit 1` (`2`) : `showVolume` (affiche l'enveloppe 3D instanciée) ;
- `bit 2` (`4`) : `showIntersection` (affiche le liseré au sol) ;
- `bit 3` (`8`) : `isOctahedral` (`1` pour `omni`, `0` pour angulaire).

### 2.3 Détail binaire d'un nœud et d'une primitive LBVH

- **Nœud LBVH** (`LBVH_NODE_FLOATS = 8`, 2 texels `RGBA32F`) :
  - `vec4[0] = (aabbMin.x, aabbMin.y, aabbMin.z, leftChildOrFirstPrim)`
  - `vec4[1] = (aabbMax.x, aabbMax.y, aabbMax.z, rightChildOrNegCount)`
  - _Convention feuille_ : si `rightChildOrNegCount < 0`, le nœud est une
    **feuille** contenant `-rightChildOrNegCount` primitives à partir de
    l'indice `leftChildOrFirstPrim` ; sinon c'est un **nœud interne** pointant
    vers ses deux enfants.
- **Primitive LBVH** (`LBVH_PRIM_FLOATS = 20`, 5 texels `RGBA32F`) :
  - `vec4[0] = (primType, occludedKind, entityTag, extra)` où `primType` vaut
    `0 = TRIANGLE`, `1 = OBB`, `2 = ELLIPSOID`, `3 = CYLINDER`.
  - `vec4[1..4]` : sommets `(v0, e1, e2)` en RTC pour un triangle, ou repère
    local (centre RTC + 3 axes inverses/demi-dimensions) pour une forme analytique.

---

## 3. Algorithmes employés : explication littéraire, pseudo-code et sources

### 3.1 Algorithme 1 — Précision planétaire `RTC` + `DF64` (Double-Float)

#### Explication littéraire

Un ordinateur JavaScript stocke les nombres en **64 bits (`Float64`)**, précis à
15 chiffres significatifs : à la surface de la Terre (`6 378 137 m`), la
précision atteint le nanomètre. En revanche, les cartes graphiques WebGL2 et
WebGPU calculent nativement en **32 bits (`Float32`)**, qui n'offre que **7
chiffres significatifs**. À 6,3 millions de mètres, le plus petit écart
représentable entre deux `Float32` vaut environ **0,5 à 1 mètre** : les
faisceaux tremblent et les intersections lointaines échouent.

Pour résoudre ce problème sans sacrifier la vitesse du GPU, on combine deux
techniques :

1. **Décomposition `DF64` (`hi + lo`)** : tout nombre `Float64` $x$ est coupé en
   une partie principale arrondie en 32 bits ($x_{\text{hi}}$) et le **reste
   exact** ($x_{\text{lo}} = x - x_{\text{hi}}$). La paire $(x_{\text{hi}}, x_{\text{lo}})$
   porte ainsi **48 bits de précision** (sub-millimétrique sur toute l'orbite).
2. **Recentralisation `RTC` (_Relative To Center_)** : avant d'envoyer des
   coordonnées au GPU, on choisit un point d'origine local proche de la scène et
   on soustrait ce point en `DF64` (`(pHi - oHi) + (pLo - oLo)`). Les grands
   chiffres (`6 378 000 m`) s'annulent exactement et il ne reste que des petites
   distances locales (quelques kilomètres), parfaitement précises en `Float32`.

#### Pseudo-code (`src/gpu/PrecisionRtcDf64.js`, `src/gpu/shaders/df64.{wgsl,glsl}.js`)

```text
FONCTION splitDf64(x_f64):
  hi = float32(x_f64)
  lo = float32(x_f64 - float64(hi))
  RETOURNER (hi, lo)

FONCTION twoSum(a, b):           // Addition sans perte d'erreur (Knuth)
  s = a + b
  v = s - a
  err = (a - (s - v)) + (b - v)  // Bits perdus lors de l'arrondi de s
  RETOURNER (s, err)

FONCTION df64_add(A, B):         // A = (a.hi, a.lo), B = (b.hi, b.lo)
  (s, e) = twoSum(A.hi, B.hi)
  e = e + A.lo + B.lo
  RETOURNER quickTwoSum(s, e)

FONCTION diffRtc(pointHi, pointLo, originHi, originLo):
  // Annule d'abord les millions de mètres, puis ajoute les résidus millimétriques
  RETOURNER (pointHi - originHi) + (pointLo - originLo)
```

#### Sources

- **T. J. Dekker (1971)**, _"A Floating-Point Technique for Extending the Available Precision"_, _Numerische Mathematik_, Vol. 18, pp. 224–242.
- **D. E. Knuth (1997)**, _The Art of Computer Programming, Vol. 2: Seminumerical Algorithms_ (3e éd.), §4.2.2, Theorem B (`TwoSum`).
- **P. Cozzi & K. Ring (2011)**, _3D Engine Design for Virtual Globes_, CRC Press, Chapitre 5 : _"Vertex Transform Precision"_ (RTE / RTC).

---

### 3.2 Algorithme 2 — Encodage `RGBA8` 24 bits distance + 8 bits drapeaux

#### Explication littéraire

Une texture standard d'image (`RGBA8`) possède 4 octets par pixel (`R`, `G`,
`B`, `A`, chacun de `0` à `255`), garantie compatible sur **100 % des appareils**
WebGL2/WebGPU sans aucune extension matérielle. Plutôt que d'y stocker une
couleur, on découpe les 32 bits du pixel en deux champs :

- Les **24 bits des canaux `R`, `G`, `B`** forment un grand entier entre `0` et
  `16 777 215` ($2^{24}-1$) qui représente la distance normalisée `d / maxDistance`.
  Sur un radar de **100 km**, le pas de précision vaut $100\,000 / 16\,777\,215 \approx \mathbf{5{,}96\text{ mm}}$.
- Les **8 bits du canal `A`** stockent l'état logique du rayon : `bit 7` = texel
  calculé (`valid`), `bit 6` = direction dans le motif du senseur (`inPattern`),
  `bits 0..2` = nature de l'obstacle (`0` aucun, `1` ellipsoïde, `2` entité/glTF,
  `3` terrain, `4` 3D Tiles).

#### Pseudo-code (`src/gpu/AtlasEncoding.js`)

```text
FONCTION encodeAtlasTexel(distance, maxDistance, valid, inPattern, occludedKind):
  norm = clamp(distance / maxDistance, 0.0, 1.0)
  q    = round(norm * 16777215)          // Entier non signé sur 24 bits
  R    = (q >> 16) & 255
  G    = (q >>  8) & 255
  B    =  q        & 255
  A    = (valid ? 128 : 0) | (inPattern ? 64 : 0) | (occludedKind & 7)
  RETOURNER (R, G, B, A)

FONCTION decodeAtlasTexel(R, G, B, A, maxDistance):
  q            = (R << 16) | (G << 8) | B
  distance     = (q / 16777215.0) * maxDistance
  valid        = (A & 128) != 0
  inPattern    = (A &  64) != 0
  occludedKind =  A &   7
  RETOURNER { distance, valid, inPattern, occludedKind }
```

#### Sources

- **Khronos Group**, _WebGL 2.0 Specification_ & _OpenGL ES 3.0 Specification_ (format de texture `RGBA8` garanti _renderable_ et _filterable_).

---

### 3.3 Algorithme 3 — Projection octaédrique 360° (`OctahedralMapping`)

#### Explication littéraire

Un senseur omnidirectionnel (`omni`) rayonne dans toutes les directions autour de
lui (une sphère complète $S^2$). Si l'on rangeait ces directions dans une grille
latitude/longitude classique (comme un planisphère terrestre), les pixels près
des pôles nord et sud seraient extrêmement comprimés et gaspillés, et la couture
entre $0^\circ$ et $360^\circ$ créerait des artefacts.

La **projection octaédrique** imagine la sphère inscrite dans un diamant à 8
faces (un octaèdre), puis **déplie les 4 faces de l'hémisphère sud dans les 4
coins d'un carré $[0, 1]^2$**. Résultat : une bijection rapide (quelques
additions et divisions, aucune fonction trigonométrique `sin`/`cos`/`atan2`),
uniforme en surface et réversible à mieux que $10^{-5}$ près.

```mermaid
flowchart LR
  SPH["Direction 3D unitaire<br/>(x, y, z) sur la sphère S²"] --> L1["Projection sur l'octaèdre<br/>p = (x, y) / (|x| + |y| + |z|)"]
  L1 --> HEM{"z ≥ 0 ?"}
  HEM -- "Oui (hémisphère nord)" --> MAP["Carré central<br/>uv = p * 0.5 + 0.5"]
  HEM -- "Non (hémisphère sud)" --> FOLD["Repliement dans les 4 coins<br/>p' = (1 - |p.yx|) * signNotZero(p)"]
  FOLD --> MAP
```

#### Pseudo-code (`src/gpu/OctahedralMapping.js`)

```text
FONCTION octEncode(x, y, z):
  invL1 = 1.0 / (|x| + |y| + |z|)
  px = x * invL1
  py = y * invL1
  SI z < 0:
    // Déplie l'hémisphère sud dans les 4 triangles d'angle du carré
    oldX = px
    px = (1.0 - |py|)   * (oldX >= 0 ? 1 : -1)
    py = (1.0 - |oldX|) * (py   >= 0 ? 1 : -1)
  RETOURNER (px * 0.5 + 0.5, py * 0.5 + 0.5)

FONCTION octDecode(u, v):
  px = u * 2.0 - 1.0
  py = v * 2.0 - 1.0
  z  = 1.0 - |px| - |py|
  SI z < 0:
    // Replie les coins vers l'hémisphère sud
    oldX = px
    px = (1.0 - |py|)   * (oldX >= 0 ? 1 : -1)
    py = (1.0 - |oldX|) * (py   >= 0 ? 1 : -1)
  RETOURNER normalize(px, py, z)
```

#### Sources

- **Z. H. Cigolle, S. Donow, D. Evangelakos, M. Mara, M. McGuire & Q. Meyer (2014)**, _"A Survey of Efficient Representations for Independent Unit Vectors"_, _Journal of Computer Graphics Techniques (JCGT)_, Vol. 3, No. 2, pp. 1–30.
- **Q. Meyer, J. Süßmuth, G. Sußner, M. Stamminger & G. Greiner (2010)**, _"On Floating-Point Normal Vectors"_, _Eurographics Symposium on Rendering (EGSR)_, Vol. 29, No. 4.

---

### 3.4 Algorithme 4 — Allocateur multi-tiers du Méga-Atlas 2D

#### Explication littéraire

Plutôt que de créer 500 textures WebGL séparées (ce qui empêcherait de dessiner
tous les senseurs dans un seul shader), on découpe une grande texture carrée de
`2048 × 2048` en **64 macro-blocs** de `256 × 256` pixels. Comme un parking
modulable, chaque macro-bloc est affecté dynamiquement à l'un des 3 paliers de
résolution (_LOD_) :

- **Tier 0 (`256×256`)** : 1 senseur occupe tout le macro-bloc (haute définition) ;
- **Tier 1 (`128×128`)** : 4 senseurs partagent le macro-bloc (`2×2`) ;
- **Tier 2 (`64×64`)** : 16 senseurs partagent le macro-bloc (`4×4`) → jusqu'à
  **1 024 senseurs** simultanés dans 16 Mo fixes.

Quand tous les senseurs d'un macro-bloc sont retirés, le macro-bloc redevient
entièrement libre et peut être réaffecté à n'importe quel autre tier, éliminant
toute fragmentation mémoire.

#### Pseudo-code (`src/gpu/SensorVisibilityAtlas.js`)

```text
FONCTION allocate(sensor, tier):
  SI sensor déjà alloué au même tier: RETOURNER sa page
  chercher un macro-bloc du même tier ayant un slot libre
  SINON prendre un macro-bloc vierge et l'initialiser au tier demandé
  marquer le slot occupé et calculer (x, y, width, height, u0, v0, uSpan, vSpan)
  ajouter sensor à la file dirtyQueue
  RETOURNER page

FONCTION release(sensor):
  libérer le slot dans son macro-bloc
  SI le macro-bloc n'a plus aucun slot occupé:
    remettre le macro-bloc dans le pool de macro-blocs vierges
  retirer sensor de dirtyQueue
```

#### Sources

- **D. E. Knuth (1997)**, _The Art of Computer Programming, Vol. 1: Fundamental Algorithms_, §2.5 (_Buddy System / Dynamic Storage Allocation_).
- **J. M. P. van Waveren (2009)**, _"Real-Time Texture Streaming & Decompression / Virtual Texturing"_ (_id Software_, principe d'atlas paginé fixe en VRAM).

---

### 3.5 Algorithme 5 — Intersection analytique rayon–ellipsoïde WGS84 en `DF64`

#### Explication littéraire

La Terre n'est pas une sphère parfaite : elle est légèrement aplatie aux pôles
(rayon équatorial $a = 6\,378\,137\,\text{m}$, rayon polaire
$b = 6\,356\,752{,}314\,\text{m}$). Pour savoir si un faisceau (par exemple
depuis un satellite à 1 200 km) est bloqué par la courbure de la Terre, on
divise les axes $X$ et $Y$ par $a$ et l'axe $Z$ par $b$. Dans cet espace
normalisé, **la Terre devient une sphère exacte de rayon 1** !

L'intersection avec le rayon $\mathbf{o}_s + t\mathbf{d}_s$ devient une simple
équation du second degré $A t^2 + 2 B t + C = 0$. Le piège numérique : près du
sol, $\|\mathbf{o}_s\|^2 \approx 1{,}00003$, donc soustraire $1$ en `Float32`
détruit presque tous les chiffres significatifs (**annulation catastrophique**).
On calcule donc $\mathbf{o}_s$, $B = \mathbf{o}_s \cdot \mathbf{d}_s$ et
$C = \|\mathbf{o}_s\|^2 - 1$ en arithmétique **`DF64`**.

#### Pseudo-code (`src/gpu/shaders/occlusionEntities.{wgsl,glsl}.js`)

```text
FONCTION intersectEllipsoidWgs84Df64(originHi, originLo, dir, maxT):
  // Mise à l'échelle en DF64 : la Terre devient la sphère unité
  ox = df_mul((originHi.x, originLo.x), INV_A_DF64)
  oy = df_mul((originHi.y, originLo.y), INV_A_DF64)
  oz = df_mul((originHi.z, originLo.z), INV_B_DF64)
  ds = (dir.x * INV_A, dir.y * INV_A, dir.z * INV_B)

  // Termes quadratiques haute précision
  C_df = df_sub(df_add(df_add(df_mul(ox, ox), df_mul(oy, oy)), df_mul(oz, oz)), (1.0, 0.0))
  B_df = df_add(df_add(df_mul(ox, ds.x), df_mul(oy, ds.y)), df_mul(oz, ds.z))
  A    = dot(ds, ds)
  B    = B_df.hi + B_df.lo
  C    = C_df.hi + C_df.lo

  SI C <= 0: RETOURNER 0.0                // Origine sous la surface
  disc = B * B - A * C
  SI disc < 0: RETOURNER +INFINI          // Le rayon passe au-dessus de l'horizon
  t = (-B - sqrt(disc)) / A               // Première intersection (entrée)
  RETOURNER (t > 0 ET t < maxT) ? t : +INFINI
```

#### Sources

- **NGA / NIMA Technical Report TR8350.2 (2000)**, _Department of Defense World Geodetic System 1984 (WGS 84)_.
- **P. Cozzi & K. Ring (2011)**, _3D Engine Design for Virtual Globes_, §2.2 (« Ellipsoid Surface Normals & Ray-Ellipsoid Intersection »).

---

### 3.6 Algorithme 6 — LBVH Morton 30 bits & traversée itérative _front-to-back_

#### Explication littéraire

Si la scène contient **10 000 triangles** de bâtiments 3D et de modèles glTF,
tester chaque rayon contre les 10 000 triangles un par un prendrait des
secondes. Un **BVH (_Bounding Volume Hierarchy_)** fonctionne comme un système
de **boîtes en carton gigognes** :

1. **Construction rapide LBVH** : on remplace d'abord chaque triangle par un
   **code de Morton 30 bits** (on entrelace les bits binaires de ses coordonnées
   $x, y, z$, ce qui suit une courbe en « Z » dans l'espace 3D). En triant
   simplement les triangles par ce nombre entier, les objets proches dans l'espace
   se retrouvent côte à côte en mémoire. On regroupe ensuite récursivement les
   moitiés en boîtes englobantes (AABB) jusqu'à obtenir des feuilles de 4
   primitives maximum.
2. **Traversée GPU sans récursion** : les shaders GPU n'autorisent pas la
   récursion. On utilise une **petite pile locale de 32 entiers**. À chaque
   boîte, on teste si le rayon la traverse (_slab test_). Si les deux boîtes
   filles sont touchées, on **visite toujours la plus proche en premier**
   (_front-to-back_) : dès qu'on trouve un impact à distance `bestT`, on peut
   jeter immédiatement toutes les boîtes situées au-delà de `bestT` sans jamais
   les ouvrir !
3. **Test exact sur les feuilles** : pour un triangle, l'algorithme de
   **Möller–Trumbore** résout directement les coordonnées barycentriques
   $(u, v)$ et la distance $t$ — ce qui permet aux rayons de passer librement
   sous une **arche glTF concave** ou dans une **cour intérieure 3D Tiles**.

#### Pseudo-code (`src/gpu/LbvhBuilder.js`, `src/gpu/shaders/occlusionEntities.{wgsl,glsl}.js`)

```text
// --- Phase 1 : Construction LBVH sur CPU (à chaque changement d'occulteur) ---
FONCTION morton3D(nx, ny, nz):            // Entrées normalisées dans [0, 1]
  x = expandBits10(floor(nx * 1023))      // Étale 10 bits : b9..b0 → b9 0 0 b8 0 0 ...
  y = expandBits10(floor(ny * 1023))
  z = expandBits10(floor(nz * 1023))
  RETOURNER (x << 2) | (y << 1) | z       // Entier 30 bits préservant la proximité 3D

FONCTION buildLbvh(primitives, rtcOrigin):
  recenter(primitives, rtcOrigin)
  calculer morton3D(centroïde) pour chaque primitive
  trier primitives par code de Morton croissant
  construire récursivement nodes[] (feuilles de ≤ 4 primitives)
  RETOURNER { nodes, primitives, rtcOrigin }

// --- Phase 2 : Traversée GPU itérative (pour chaque pixel de l'atlas) ---
FONCTION raycastLbvh(originRtc, dir, bestT, excludedTags):
  stack[32]; sp = 0
  stack[sp++] = 0                         // Nœud racine
  TANT QUE sp > 0:
    node = nodes[stack[--sp]]
    SI node est une feuille:
      POUR chaque primitive p dans node:
        SI p.tag ∈ excludedTags: CONTINUER
        t = intersectPrimitive(p, originRtc, dir, bestT)  // Möller-Trumbore / OBB / Cyl / Ellip
        SI t < bestT: bestT = t; bestKind = p.kind
    SINON:
      (hitL, tL) = intersectAABB(node.left,  originRtc, invDir, bestT)
      (hitR, tR) = intersectAABB(node.right, originRtc, invDir, bestT)
      SI hitL ET hitR:
        // Empiler le plus LOINTAIN d'abord pour dépiler le plus PROCHE en premier !
        SI tL < tR: push(right); push(left)
        SINON:      push(left);  push(right)
      SINON SI hitL: push(left)
      SINON SI hitR: push(right)
  RETOURNER (bestT, bestKind)
```

#### Sources

- **C. Lauterbach, M. Garland, S. Sengupta, D. Luebke & D. Manocha (2009)**, _"Fast BVH Construction on GPUs"_, _Computer Graphics Forum (Eurographics 2009)_, Vol. 28, No. 2, pp. 375–384.
- **T. Karras (2012)**, _"Maximizing Parallelism in the Construction of BVHs, Octrees, and k-d Trees"_, _High-Performance Graphics (HPG 2012)_, pp. 33–37.
- **A. Williams, S. Barrus, R. K. Morley & P. Shirley (2005)**, _"An Efficient and Robust Ray–Box Intersection Algorithm"_, _Journal of Graphics Tools_, Vol. 10, No. 1, pp. 49–54 (_slab test_).
- **T. Möller & B. Trumbore (1997)**, _"Fast, Minimum Storage Ray-Triangle Intersection"_, _Journal of Graphics Tools_, Vol. 2, No. 1, pp. 21–28.

---

### 3.7 Algorithme 7 — Occlusion terrain par Max-Pyramid Hi-Z conservatrice

#### Explication littéraire

Un relief montagneux comme les Écrins est représenté par une grille d'altitudes
`128 × 128`. Si un rayon avançait bêtement mètre par mètre sur 25 km, il faudrait
25 000 étapes par pixel ! À l'inverse, s'il avançait par bonds fixes de 500 m, il
pourrait « sauter par-dessus » une crête étroite de 100 m de large sans la voir.

La **Max-Pyramid Hi-Z** résout ce dilemme de manière **mathématiquement sûre
(conservatrice)** :

1. On empile des versions de plus en plus grossières de la carte d'altitudes
   (`128×128` → `64×64` → `32×32` → ... → `1×1`), où chaque grosse case stocke le
   **maximum strict** des 4 cases fines qu'elle recouvre (en ignorant les zones
   non encore chargées `NaN`, codées `-1e20`, afin de ne jamais inventer un sol
   à `0 m`).
2. Le rayon avance avec un niveau de zoom `mip` adaptatif :
   - **Tant que le rayon passe au-dessus du maximum** de la grosse case courante
     ($z_{\text{ray,min}} > H_{\max}$), il est **prouvé** qu'aucune montagne de
     cette zone ne peut le toucher : le rayon **saute d'un seul bond** jusqu'au
     bord suivant de la grosse case et monte d'un niveau (`mip++`).
   - **Dès que le rayon passe sous le maximum**, il y a _peut-être_ collision :
     le rayon **n'avance pas** et zoome d'un niveau (`mip--`) pour vérifier les
     sous-cases plus fines.
   - Arrivé au niveau fin `mip = 0`, s'il y a impact entre `t` et `tNext`, **5
     itérations de dichotomie** affinent la distance exacte d'impact, qui est
     ensuite **fusionnée par `min(t_terrain, t_L2)`** avec les bâtiments/entités
     déjà présents dans l'atlas.

```mermaid
flowchart LR
  RAY["Rayon à distance t<br/>niveau courant mip"] --> READ["Lire H_max = pyramid[mip][cx, cy]"]
  READ --> SAFE{"H_max inconnu OU<br/>minAlt(t, tNext) > H_max ?"}
  SAFE -- "Oui (sûr)" --> JUMP["Sauter t = tNext<br/>Dézoomer mip = min(mip+1, maxMip)"]
  SAFE -- "Non (risque)" --> FINE{"mip == 0 ?"}
  FINE -- "Non" --> ZOOM["Zoomer mip = mip - 1<br/>(sans avancer t)"]
  FINE -- "Oui" --> BISECT["Test fin bilinéaire + 5 dichotomies<br/>→ fusion min(t_terrain, t_L2)"]
```

#### Pseudo-code (`src/gpu/TerrainGpuField.js`, `src/gpu/shaders/occlusionTerrain.{wgsl,glsl}.js`)

```text
FONCTION buildTerrainMaxPyramid(level0):
  POUR mip = 0 à maxMip - 1:
    POUR chaque cellule (x, y) du niveau mip + 1:
      // Maximum strict en ignorant les cellules inconnues (-1e20)
      next[y][x] = maxValide(prev[2y][2x], prev[2y][2x+1], prev[2y+1][2x], prev[2y+1][2x+1])

FONCTION raycastTerrainHiZ(origin, dir, tMax):
  mip = min(maxMip, 4); t = epsilon
  TANT QUE step < maxSteps ET t < tMax:
    (u, v) = lonLatToUv(origin + t * dir)
    SI hors [0, 1]²: sauter au bord d'entrée du rectangle MNT (ou arrêter si déjà sorti)
    tNext = prochain franchissement de bord de cellule (DDA) au niveau mip
    hMax  = fetchMip(mip, floor(u * w_mip), floor(v * h_mip))
    SI hMax < UNKNOWN_THRESHOLD OU minRayAlt(t, tNext) > hMax + eps:
      t = tNext; mip = min(mip + 1, maxMip)    // Saut conservatif garanti sans faux négatif
    SINON SI mip > 0:
      mip = mip - 1                            // Descente hiérarchique
    SINON:
      SI intersection détectée sur [t, tNext]:
        affiner hitT par 5 itérations de dichotomie
        RETOURNER (hit = true, distance = hitT, kind = TERRAIN)
      t = tNext
  RETOURNER (hit = false)
```

#### Sources

- **N. Greene, M. Kass & G. Miller (1993)**, _"Hierarchical Z-Buffer Visibility"_, _Proceedings of ACM SIGGRAPH '93_, pp. 231–238.
- **A. Tevs, I. Ihrke & H.-P. Seidel (2008)**, _"Maximum Mipmaps for Fast, Accurate, and Scalable Dynamic Height Field Rendering"_, _ACM Symposium on Interactive 3D Graphics and Games (I3D 2008)_, pp. 183–190.
- **J. Amanatides & A. Woo (1987)**, _"A Fast Voxel Traversal Algorithm for Ray Tracing"_, _Proceedings of Eurographics '87_, pp. 3–10 (calcul des franchissements de bord `dtU`/`dtV`).

---

### 3.8 Algorithme 8 — Extraction géométrique des 3D Tiles réels (`b3dm` / `glb`)

#### Explication littéraire

Dans CesiumJS, les bâtiments 3D sont chargés par tuiles binaires au format
**`b3dm` (Batched 3D Model)** ou **`glb` (3D Tiles 1.1)**. Un fichier `b3dm` est
une « enveloppe » qui contient :

1. un en-tête de 28 octets indiquant la taille des tables ;
2. une _Feature Table_ JSON qui peut contenir **`RTC_CENTER`** (le décalage en
   mètres permettant de garder les sommets du bâtiment en `Float32` précis) ;
3. un modèle 3D binaire **glTF (`GLB`)** standard à l'intérieur.

Pour obtenir la géométrie exacte au triangle près (y compris les rues, cours
intérieures et toitures concaves), `parseB3dmTriangles` ouvre l'enveloppe,
extrait les sommets et indices du GLB, applique la rotation d'axe vertical
(`Y-up` glTF → `Z-up` Cesium), ajoute `RTC_CENTER`, puis applique la matrice
monde `tile.computedTransform` de CesiumJS. Les triangles monde sont injectés
dans le même LBVH GPU que les entités, et seule la zone couverte par la
`boundingSphere` de la tuile est invalidée (`invalidateRegion`).

#### Pseudo-code (`src/gpu/Tiles3DOcclusionGpu.js`)

```text
FONCTION parseB3dmTriangles(buffer, tileTransform, upAxis):
  SI magic == "b3dm":
    lire featureTableJSON → extraire RTC_CENTER (si présent)
    extraire le sous-buffer GLB après FeatureTable + BatchTable
  SINON:
    utiliser buffer directement comme GLB (3D Tiles 1.1)

  mesh = parseGlbTriangles(glbBuffer)         // Triangles locaux glTF
  M_up = matriceConversionAxe(upAxis)         // Y_UP_TO_Z_UP par défaut
  POUR chaque sommet p de mesh:
    p1 = M_up * p
    p2 = p1 + RTC_CENTER
    pWorld = tileTransform * p2
  RETOURNER trianglesWorld
```

#### Sources

- **OGC Community Standard (2019 / 2023)**, _3D Tiles Specification 1.0_ (Batched 3D Model `b3dm`, `RTC_CENTER`, `asset.gltfUpAxis`) & _3D Tiles 1.1_ (contenu glTF/GLB direct).
- **Khronos Group (2017)**, _glTF 2.0 Specification_ (format conteneur binaire GLB, _Accessors_, _BufferViews_, hiérarchie de nœuds).

---

### 3.9 Algorithme 9 — Rendu 3D anti-overdraw : Clustering 16×16 + PostProcess différé + Instancing VTF

#### Explication littéraire

Dessiner 500 cônes sur le sol et dans l'air pose deux problèmes :

1. **Empreinte au sol & Heatmap (`SensorDeferredStage`)** :
   - Au lieu de dessiner 500 empreintes qui se recouvrent, on utilise un
     **`PostProcessStage`** (une seule passe plein écran après le rendu Cesium).
   - Avant cette passe, `ScreenTileClusterer` découpe l'écran en **carreaux de
     `16 × 16` pixels** et projette la sphère englobante de chaque senseur pour
     lister uniquement les quelques senseurs qui touchent chaque carreau.
   - Pour chaque pixel de l'écran, le shader lit la profondeur de la scène
     (`min(depthTexture, czm_unpackDepth(u_globeDepthTex))`), reconstruit la
     position 3D exacte du point au sol/sur un bâtiment, puis ne boucle **que
     sur les senseurs présents dans son carreau 16×16** !
   - Pour chaque senseur, il projette ce point 3D dans sa page du Méga-Atlas et
     compare sa distance à la distance d'obstacle stockée dans l'atlas :
     - en mode **`FOOTPRINT`** : applique la couleur (atténuée en $1/(1+(r/r_0)^2)$) et un liseré net calculé par dérivée écran `fwidth(dist)` ;
     - en mode **`HEATMAP`** : compte `coverageCount` (nombre de senseurs voyant ce pixel) et applique une rampe bleu → cyan → jaune → rouge ;
     - en mode **`VIEWSHED`** : colore en vert si au moins un senseur voit le pixel, en rouge si dans le volume mais occulté.
2. **Enveloppes volumiques 3D (`InstancedSensorVolume`)** :
   - Un seul maillage générique paramétrique `(u, v)` est envoyé au GPU en **1
     seul appel instancié** pour les 500 senseurs.
   - Le vertex shader lit la ligne `gl_InstanceID` dans `SensorMetadataTexture`
     et la distance d'occlusion dans `SensorVisibilityAtlas` (**Vertex Texture
     Fetch**) pour déformer automatiquement la coque sur l'obstacle exact,
     appliquer le fondu $r^2$ et alimenter le picking natif `scene.pick()` via
     `v_pickColor`.
3. **Politique 3D uniquement** : si `scene.mode !== SceneMode.SCENE3D`, les deux
   étages retournent immédiatement (0 rendu, 0 erreur).

```mermaid
sequenceDiagram
  participant Scene as Cesium.Scene (SCENE3D)
  participant Mgr as SensorManager
  participant Clust as ScreenTileClusterer (16×16)
  participant Inst as InstancedSensorVolume (1 DrawCall)
  participant Stage as SensorDeferredStage (PostProcess)

  Scene->>Mgr: preRender
  alt scene.mode !== SCENE3D
    Note over Mgr,Stage: Court-circuit propre (0 rendu, 0 erreur)
  else scene.mode === SCENE3D
    Mgr->>Mgr: updateDirtyPages(budget) + syncMetadata()
    Scene->>Inst: update() → 1 DrawCommand instancié VTF
    Note right of Inst: Déformation par l'atlas + fondu r² + picking natif
    Scene->>Clust: buildClusters(camera, sensors)
    Clust-->>Stage: u_tileMetaTex + u_tileIndicesTex
    Scene->>Stage: PostProcessStage sur depthTexture + u_globeDepthTex
    Note right of Stage: Boucle bornée aux senseurs du carreau 16×16 (≤ 64)<br/>FOOTPRINT / HEATMAP / VIEWSHED
  end
```

#### Pseudo-code (`src/render/ScreenTileClusterer.js`, `src/render/SensorDeferredStage.js`)

```text
// --- Clustering écran CPU (pré-alloué, zéro GC) ---
FONCTION buildClusters(camera, sensors, viewportW, viewportH):
  effacer compteurs par tuile (tilesX = ceil(W/16), tilesY = ceil(H/16))
  POUR chaque senseur s (s.show == true):
    projeter sa sphère englobante en rectangle écran [minTx..maxTx] × [minTy..maxTy]
    SI hors écran (frustum culled): CONTINUER
    POUR chaque tuile (tx, ty) touchée:
      ajouter sIdx dans la liste de la tuile (plafonné à 64)
  compacter toutes les listes dans tileIndices[] et écrire (start, count) dans tileMeta[]

// --- Fragment shader différé (exécuté 1 fois par pixel écran) ---
FONCTION mainFragment():
  rawDepth = min(depthTexture(uv), czm_unpackDepth(u_globeDepthTex(uv)))
  SI rawDepth >= 0.999999: RETOURNER baseColor   // Ciel
  posEC = czm_windowToEyeCoordinates(gl_FragCoord.xy, rawDepth)
  offsetWC = czm_inverseViewRotation * (posEC.xyz / posEC.w)

  (start, count) = tileMeta[floor(pixel / 16)]
  coverageCount = 0
  POUR k = 0 à count - 1:
    sIdx   = tileIndices[start + k]
    relWC  = ((camHi - originHi) + (camLo - originLo)) + offsetWC
    localP = invRot * relWC
    (u, v) = projectToSensorAtlas(localP)        // Angulaire ou Octaédrique
    tex    = decodeAtlas(atlasTex(pageUv(u, v)))
    SI tex.inPattern ET length(localP) <= tex.distance + bias:
      coverageCount++
      appliquer teinte / atténuation r² / liseré fwidth()
  composer selon RENDER_MODE (FOOTPRINT / HEATMAP / VIEWSHED)
```

#### Points critiques CesiumJS `1.147.0` à ne jamais régresser

> [!IMPORTANT]
>
> 1. **Double texture de profondeur** : par défaut (`globe.depthTestAgainstTerrain === false`), Cesium efface `depthTexture` après `Pass.GLOBE` et range la profondeur du globe dans `scene.context.uniformState.globeDepthTexture` (`czm_packDepth`). Toujours combiner `depthTexture` et `u_globeDepthTex` avec un repli `1×1` pour la frame 0.
> 2. **Pas de double inversion log-depth** : passer directement `rawDepth` à `czm_windowToEyeCoordinates(gl_FragCoord.xy, rawDepth)` (ne jamais pré-appeler `czm_readDepth`).
> 3. **Restauration WebGL2 complète** : toute passe GPGPU WebGL2 brute (`EntityOcclusionRunner`, `TerrainOcclusionRunner`, `GpuVisibilityQuery`) doit sauvegarder/restaurer `VERTEX_ARRAY_BINDING` (`gl.bindVertexArray(null)` avant `gl.drawArrays`), `CURRENT_PROGRAM`, `ACTIVE_TEXTURE` et `TEXTURE0..2`.

#### Sources

- **O. Olsson, M. Billeter & U. Assarsson (2012)**, _"Clustered Deferred and Forward Shading"_, _High-Performance Graphics (HPG 2012)_, pp. 87–96.
- **T. Harada, J. McKee & J. C. Yang (2012)**, _"Forward+: Bringing Deferred Lighting to the Next Level"_, _Eurographics 2012 Short Papers_.
- **CesiumGS (CesiumJS `1.147.0`)**, documentation interne `PostProcessStage`, `UniformState.globeDepthTexture`, `czm_windowToEyeCoordinates`, `DerivedCommand.createPickDerivedCommand`.

---

### 3.10 Algorithme 10 — Readback GPU asynchrone non bloquant & requêtes GPGPU

#### Explication littéraire

Pour savoir quelles cibles parmi 1 000 sont vues par 50 senseurs (`50 000`
paires), le GPU dessine une petite image de `1000 × 50` pixels où chaque pixel
`(t, s)` contient le résultat de la paire `(cible t, senseur s)` lu dans le
Méga-Atlas.

Le danger classique en WebGL2 est d'appeler `gl.readPixels` directement en RAM
CPU : cela force le CPU à **geler complètement le navigateur** en attendant que
le GPU finisse toute sa file de travail. À la place, `AsyncReadbackQueue` utilise
un mécanisme de **bipeur non bloquant** :

1. `gl.readPixels` écrit dans un **PBO (`PIXEL_PACK_BUFFER`)** en VRAM → retour
   instantané côté JavaScript.
2. On pose un jalon **`gl.fenceSync`** et `gl.flush()` (**jamais `gl.finish()`**).
3. Un minuteur léger (`setTimeout`) interroge `gl.clientWaitSync(sync, 0, 0)`
   sans bloquer : cela fonctionne même quand Cesium est en `requestRenderMode: true`
   sur une scène complètement figée.
4. Dès que le jalon passe à `SIGNALED`, on lit le PBO, on le recycle dans un
   pool, et on résout la `Promise`.

La méthode **`await sensor.viewOf(target, options)`** appelle exactement le même
moteur en taille `1 × 1` (avec `u_sensorOffset = sIdx`), garantissant **0
divergence** et **0 Mo de miroir CPU** en mode GPU.

#### Pseudo-code (`src/gpu/AsyncReadback.js`, `src/queries/GpuVisibilityQuery.js`)

```text
FONCTION readWebGl2Framebuffer(gl, fbo, width, height):
  pbo = prendreUnPboDuPool(width * height * 4)
  gl.bindFramebuffer(READ_FRAMEBUFFER, fbo)
  gl.bindBuffer(PIXEL_PACK_BUFFER, pbo)
  gl.readPixels(0, 0, width, height, RGBA, UNSIGNED_BYTE, 0)  // DMA asynchrone !
  sync = gl.fenceSync(SYNC_GPU_COMMANDS_COMPLETE, 0)
  gl.flush()                                                  // JAMAIS gl.finish()

  RETOURNER new Promise((resolve) => {
    ajouter { pbo, sync, resolve } dans pending[]
    planifier pollPending()
  })

FONCTION pollPending():
  POUR chaque tâche dans pending[]:
    status = gl.clientWaitSync(sync, 0, 0)                    // Timeout = 0 (non bloquant)
    SI status == ALREADY_SIGNALED OU CONDITION_SATISFIED:
      gl.getBufferSubData(PIXEL_PACK_BUFFER, 0, outputBytes)
      gl.deleteSync(sync); remettre pbo dans le pool
      resolve(outputBytes)
      appeler scene.requestRender()                           // Réveille Cesium si immobile
```

#### Sources

- **Khronos Group**, _WebGL 2.0 Specification_, §3.7.6 (_Pixel Pack Buffer Objects_) et §3.7.14 (_Sync Objects_ : `fenceSync`, `clientWaitSync`).
- **W3C GPU for the Web Working Group**, _WebGPU Specification_ (`GPUBuffer.mapAsync`, `GPUMapMode.READ`).

---

### 3.11 Algorithme 11 — Synchronisation `Entity` / CZML en place

#### Explication littéraire

Dans une simulation animée (ex. 500 satellites dans `benchmark-500.czml`),
Cesium appelle `DetailedSensorVisualizer.update(time)` à chaque image. Recréer
les objets `DetailedSensor` et leurs primitives WebGL à chaque déplacement
provoquerait des micro-gels et des fuites mémoire.

Le visualiseur calcule donc une **empreinte structurelle** (`structuralKey`)
contenant uniquement la forme géométrique (type, angles, portées, contours). Tant
que cette empreinte ne change pas, `update(time)` modifie l'objet existant **en
place** (`sensor.setModelMatrix()`, `sensor.color`, `sensor.show`,
`atlas.resize()`). Seules les pages réellement modifiées sont marquées `dirty`.

#### Pseudo-code (`src/dataSources/DetailedSensorVisualizer.js`)

```text
FONCTION update(time):
  POUR chaque entité dans entityCollection:
    POUR chaque DetailedSensorGraphics g sur l'entité:
      spec = evaluerProprietesTemporelles(g, time)
      key  = hashStructurel(spec.type, spec.angles, spec.zMin, spec.zMax, spec.contours)
      SI entry existe ET entry.key == key ET entry.managerId == spec.managerId:
        // Mise à jour EN PLACE (0 allocation de primitive, 0 recréation)
        entry.sensor.setModelMatrix(entity.computeModelMatrix(time))
        mettreAJourVisuelsEtLod(entry.sensor, spec)
      SINON:
        détruire ancienne entry (si présente)
        créer DetailedSensor selon spec.type et ajouter au manager
```

#### Sources

- **CesiumGS**, _CZML Guide_ (`CzmlDataSource.updaters`, `CzmlDataSource.processPacketData`, propriétés temporelles `Interval` / `SampledProperty`) et contrat `Cesium.Visualizer`.

---

## 4. Snippets pratiques (utilisation & maintenance)

### 4.1 Scène complète en WebGL2 forcé (Globe + 3D Tiles + Entité + Heatmap)

```js
import {
  DetailedSensor,
  RENDER_MODE,
  SensorManager,
  configureCesium,
} from "cesiumjs-open-sensor";

configureCesium(Cesium);

const viewer = new Cesium.Viewer("cesiumContainer", {
  scene3DOnly: true,
  requestRenderMode: true,
  maximumRenderTimeChange: Infinity,
});

// `backend: "webgl2"` force WebGL2 sans tenter WebGPU ("auto" par défaut)
const manager = new SensorManager(viewer.scene, {
  atlasSize: 2048,
  backend: "webgl2",
  ellipsoidOcclusion: true,
  renderMode: RENDER_MODE.FOOTPRINT, // "footprint" | "heatmap" | "viewshed"
  heatmapMax: 6,
});
await manager.initializeGpu();

// 1. Relief terrain (auto-rebake quand les tuiles Cesium finissent de charger)
const rect = Cesium.Rectangle.fromDegrees(5.58, 44.58, 6.82, 45.42);
manager.attachGlobe(viewer.scene.globe, rect, { width: 128, height: 128 });

// 2. Bâtiments 3D Tiles réels (b3dm / glb → LBVH triangles exacts)
const tileset = await Cesium.Cesium3DTileset.fromUrl(
  "/terrain/3dtiles/tileset.json",
);
viewer.scene.primitives.add(tileset);
manager.attachTileset(tileset);

// 3. Entité opaque occultante (box, ellipsoid, cylinder ou model glTF concave)
const wall = viewer.entities.add({
  id: "mur-est",
  position: Cesium.Cartesian3.fromDegrees(6.05, 45.05, 1000),
  box: { dimensions: new Cesium.Cartesian3(200, 1200, 600) },
});
manager.addOccluder(wall);

// 4. Antenne avec atténuation physique native r²
const origin = Cesium.Cartesian3.fromDegrees(6.03, 45.05, 1100);
const sensor = DetailedSensor.antenna({
  id: "antenne-01",
  modelMatrix: Cesium.Transforms.eastNorthUpToFixedFrame(origin),
  horizontalHalfAngle: Cesium.Math.toRadians(60),
  verticalHalfAngle: Cesium.Math.toRadians(30),
  sideLobeCount: 1,
  zMax: 25000,
  attenuationRadius: 10000, // alpha(r) = alpha0 / (1 + (r / 10 km)²)
  showIntersection: true,
  color: Cesium.Color.CYAN.withAlpha(0.35),
});
manager.add(sensor);

// 5. Bascule à chaud du rendu ou du backend
manager.renderMode = RENDER_MODE.HEATMAP;
await manager.setBackend("webgl2");
```

### 4.2 Requêtes de visibilité GPU : `await viewOf()` & `queryVisibilityBatch()`

```js
import { OCCLUDED_KIND } from "cesiumjs-open-sensor";

// Requête unitaire asynchrone (auto-exclusion de la cible par son ID)
const targetPos = Cesium.Cartesian3.fromDegrees(6.08, 45.05, 1050);
const hit = await sensor.viewOf(targetPos, { targetId: "vehicule-42" });
if (hit?.inVolume) {
  console.log(`Visible à ${hit.distance.toFixed(1)} m (${hit.backend})`);
} else if (hit?.occluded) {
  console.log(
    `Occulté par ${hit.occludedBy} à ${hit.hitDistance.toFixed(1)} m`,
  );
}

// Requête batch GPGPU (N senseurs × M cibles en 1 passe asynchrone)
const batch = await manager.queryVisibilityBatch([
  { id: "cible-1", position: targetPos },
  { id: "cible-2", position: Cesium.Cartesian3.fromDegrees(6.12, 45.06, 900) },
]);

for (let s = 0; s < batch.sensorCount; s++) {
  for (let t = 0; t < batch.targetCount; t++) {
    const idx = s * batch.targetCount + t;
    if (batch.inVolume[idx] === 1) {
      console.log(`Couple (${s}, ${t}) visible à ${batch.distance[idx]} m`);
    } else if (batch.occludedKind[idx] === OCCLUDED_KIND.TILES3D) {
      console.log(`Couple (${s}, ${t}) masqué par un bâtiment 3D Tiles`);
    }
  }
}
```

### 4.3 Chargement d'un document CZML dynamique

```js
import { configureCesium, initialize } from "cesiumjs-open-sensor";

configureCesium(Cesium);
initialize(viewer);

const ds = await Cesium.CzmlDataSource.load(
  "/Specs/fixtures/benchmark-500.czml",
);
await viewer.dataSources.add(ds);
viewer.clock.shouldAnimate = true; // Mises à jour en place, zéro recréation
```

### 4.4 Analyse des zones d'ombre sur un polygone plaqué au sol (`analyzeShadowZones`)

```js
import { SHADOW_HEIGHT_REFERENCE } from "cesiumjs-open-sensor";

const res = await manager.analyzeShadowZones(
  [
    [5.91, 44.97],
    [6.15, 44.97],
    [6.15, 45.13],
    [5.91, 45.13],
  ],
  {
    height: 50, // 50 m au-dessus du relief (AGL)
    heightReference: SHADOW_HEIGHT_REFERENCE.RELATIVE_TO_GROUND,
    resolution: 150,
    minCoverage: 1,
    extractPolygons: true, // contours fermés CCW + trous intérieurs CW
  },
);
console.log(res.summary, res.shadowZones.length);
```

---

## 5. Guide de maintenance : « Où intervenir pour chaque besoin ? »

| Besoin de maintenance                           | Fichiers à modifier                                                                                                                                                | Tests à lancer impérativement                                                       |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| **Ajouter une nouvelle forme de senseur**       | `src/core/DetailedSensor.js` (fabrique statique générant les contours `(clock, elevation)`), `DetailedSensorGraphics.js`, `DetailedSensorVisualizer.js`, `czml.js` | `Specs/SensorTypesSpec.js`, `l5-rendering-and-occlusion.spec.js`                    |
| **Ajouter une géométrie occultante analytique** | `OccluderRegistry.js` (extraction), `LbvhBuilder.js` (type + oracle CPU), `occlusionEntities.{wgsl,glsl}.js` (intersection GPU)                                    | `Specs/LbvhOcclusionOracleSpec.js`, `l2-occlusion-entities.spec.js`                 |
| **Modifier le ray-marching terrain**            | `TerrainGpuField.js` (oracle CPU), `occlusionTerrain.wgsl.js`, `occlusionTerrain.glsl.js` (garder les 3 strictement alignés)                                       | `Specs/TerrainGpuFieldSpec.js`, `l3-terrain-occlusion.spec.js` (< 0,5 % divergence) |
| **Modifier l'analyse des zones d'ombre**        | `src/queries/ShadowZoneAnalyzer.js` (échantillonnage sol, agrégation batch, traçage de contours + trous)                                                           | `Specs/ShadowZoneAnalyzerSpec.js`, `l6-visibility-queries.spec.js`                  |
| **Ajouter une métadonnée par senseur**          | `SensorMetadataTexture.js` (texel + capacité), puis lecture `texelFetch` dans `SensorDeferredStage.js`, `InstancedSensorVolume.js`, `GpuVisibilityQuery.js`        | `Specs/SensorMetadataTextureSpec.js`, `l5` + `l6` E2E                               |
| **Ajouter un mode de rendu (`RENDER_MODE`)**    | `SensorDeferredStage.js` (`RENDER_MODE` + branchement fragment shader)                                                                                             | `Specs/RenderPipelineSpec.js`, `l5-rendering-and-occlusion.spec.js`                 |
| **Déboguer une fuite GPU ou un gel d'UI**       | Vérifier `gl.getError() === 0`, absence totale de `gl.finish()` dans `src/`, et libération dans `destroy()`                                                        | `l5` (100 cycles), `l6` (`finishCalls === 0`), `npm run benchmark`                  |

### Commandes de contrôle qualité avant tout commit

```bash
npm run preflight   # Contrôle Node.js + formatage Prettier
npm run build       # Bundle ESM de production -> dist/open-sensor.js
npm run docs        # Génération JSDoc -> dist/docs/ (0 erreur)
npm run docs:pdf    # Génération des 8 PDF A4 -> docs/**/*.pdf
npm test            # 55 tests unitaires Node + contrôle injection Cesium
npm run lint        # ESLint strict
npm run test:e2e    # 19 tests Playwright WebGL2 / CesiumJS (L0 → L8)
npm pack --dry-run  # Vérification du tarball npm `cesiumjs-open-sensor`
```

---

## 6. Bibliographie récapitulative des sources

1. **Dekker, T. J. (1971)** — _"A Floating-Point Technique for Extending the Available Precision"_, _Numerische Mathematik_ 18(3), pp. 224–242. _(Arithmétique `DF64`)_
2. **Knuth, D. E. (1997)** — _The Art of Computer Programming_, Vol. 1 (§2.5 _Dynamic Storage Allocation_) & Vol. 2 (§4.2.2 Theorem B `TwoSum`), Addison-Wesley. _(Allocateur multi-tiers & `DF64`)_
3. **Cozzi, P. & Ring, K. (2011)** — _3D Engine Design for Virtual Globes_, CRC Press, Chap. 2 & 5. _(Ellipsoïde WGS84 & précision RTE/RTC)_
4. **NGA / NIMA TR8350.2 (2000)** — _Department of Defense World Geodetic System 1984 (WGS 84)_. _(Constantes géodésiques $a, b$)_
5. **Cigolle, Z. H. et al. (2014)** — _"A Survey of Efficient Representations for Independent Unit Vectors"_, _Journal of Computer Graphics Techniques (JCGT)_ 3(2), pp. 1–30 ; **Meyer, Q. et al. (2010)** — _"On Floating-Point Normal Vectors"_, _EGSR_. _(Projection octaédrique)_
6. **Lauterbach, C. et al. (2009)** — _"Fast BVH Construction on GPUs"_, _Eurographics / Computer Graphics Forum_ 28(2), pp. 375–384 ; **Karras, T. (2012)** — _"Maximizing Parallelism in the Construction of BVHs, Octrees, and k-d Trees"_, _HPG 2012_. _(LBVH Morton 30 bits)_
7. **Williams, A. et al. (2005)** — _"An Efficient and Robust Ray–Box Intersection Algorithm"_, _Journal of Graphics Tools_ 10(1), pp. 49–54. _(Slab test AABB)_
8. **Möller, T. & Trumbore, B. (1997)** — _"Fast, Minimum Storage Ray-Triangle Intersection"_, _Journal of Graphics Tools_ 2(1), pp. 21–28. _(Intersection triangle exacte glTF / 3D Tiles)_
9. **Greene, N., Kass, M. & Miller, G. (1993)** — _"Hierarchical Z-Buffer Visibility"_, _ACM SIGGRAPH '93_, pp. 231–238 ; **Tevs, A., Ihrke, I. & Seidel, H.-P. (2008)** — _"Maximum Mipmaps for Fast, Accurate, and Scalable Dynamic Height Field Rendering"_, _ACM I3D 2008_, pp. 183–190 ; **Amanatides, J. & Woo, A. (1987)** — _"A Fast Voxel Traversal Algorithm for Ray Tracing"_, _Eurographics '87_. _(Max-Pyramid Hi-Z terrain & traversée DDA)_
10. **Olsson, O., Billeter, M. & Assarsson, U. (2012)** — _"Clustered Deferred and Forward Shading"_, _HPG 2012_, pp. 87–96 ; **Harada, T. et al. (2012)** — _"Forward+"_, _Eurographics 2012_. _(Clustering écran 16×16 & rendu différé)_
11. **OGC 3D Tiles 1.0 / 1.1 & Khronos glTF 2.0 Specifications** — _Batched 3D Model (`b3dm`)_, `RTC_CENTER`, `GLB`. _(Occlusion 3D Tiles & glTF)_
12. **Khronos WebGL 2.0 Specification** (§3.7.6 PBO, §3.7.14 `fenceSync`) & **W3C WebGPU Specification** (`GPUBuffer.mapAsync`) & **CesiumJS `1.147.0`** (`PostProcessStage`, `CZML`). _(Readback asynchrone & intégration moteur)_
