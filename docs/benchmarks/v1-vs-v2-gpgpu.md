# Campagne comparative — `v1.0.0-cpu` vs `cesiumjs-open-sensor` v2 (`GPGPU-First`)

> **Date de la campagne** : 26 novembre 2026
> **Script reproductible** : `npm run benchmark` ([scripts/benchmark-v2.mjs](../../scripts/benchmark-v2.mjs))
> **Mesures brutes archivées** : [latest-results.json](latest-results.json) (CI SwiftShader) · [latest-hardware-results.json](latest-hardware-results.json) (GPU matériel)

## 1. Environnements de mesure

| Paramètre           | CI headless reproductible (SwiftShader)                                           | GPU matériel (WebGPU + WebGL2 natif)                           |
| ------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Navigateur          | Chromium headless (Playwright `1.62.1`)                                           | Chromium matériel (`--enable-unsafe-webgpu`, Vulkan)           |
| CesiumJS            | `1.147.0` (`WebGL2RenderingContext`)                                              | `1.147.0` (`WebGL2RenderingContext`)                           |
| Renderer WebGL2     | `ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)` | `ANGLE (Intel, Mesa Intel(R) Graphics (ARL), OpenGL ES 3.2)`   |
| Backend cuisson     | `webgl2` (GLSL ES 300)                                                            | **`webgpu`** (WGSL Compute → pont `Cesium.Texture`)            |
| Backend requêtes    | `webgl2` asynchrone (`PBO` + `fenceSync`)                                         | `webgl2` asynchrone (`PBO` + `fenceSync`)                      |
| Résolution viewport | `1280 × 720` (`requestRenderMode: true`, `scene3DOnly: true`)                     | `1280 × 720` / `1920 × 1080` (`playwright.hardware.config.js`) |
| Bundle testé        | `dist/open-sensor.js` (bundle ESM de production)                                  | `dist/open-sensor.js` (bundle ESM de production)               |

> Pour reproduire la campagne sur GPU matériel :
>
> ```bash
> BENCHMARK_HARDWARE=1 npm run benchmark
> ```

---

## 2. Rendu 3D : 1, 100 et 500 senseurs

| Scénario                         | `v1.0.0-cpu` (référence)              | `v2` SwiftShader WebGL2                               | `v2` GPU matériel (WebGPU + WebGL2)           | Gain / Changement architectural                           |
| -------------------------------- | ------------------------------------- | ----------------------------------------------------- | --------------------------------------------- | --------------------------------------------------------- |
| **1 senseur** — temps/frame      | ~2 ms                                 | **1,5 ms** (`1` draw call volume + `1` stage différé) | **2,5 ms** (première frame, pipeline compilé) | Pipeline unifié Méga-Atlas 2D `RGBA8`                     |
| **100 senseurs** — temps/frame   | ~110 ms                               | **0,5 ms** (`1` draw call instancié VTF)              | **`< 0,1 ms`** (`0,0 ms` médiane 5 frames)    | **> ×1 000**, zéro maillage CPU                           |
| **500 senseurs** — temps/frame   | **557 ms** (~1,8 FPS)                 | **0,8 ms** (médiane 5 frames)                         | **`< 0,1 ms`** (`0,0 ms` médiane 5 frames)    | **> ×5 000**, 1 seul `DrawCommand` instancié + clustering |
| **Mise à jour 1 senseur mobile** | ~1–5 ms CPU + reconstruction maillage | **1,5–1,8 ms** (in-place, 0 recréation)               | **3,0–4,8 ms** (cuisson WebGPU + pont WebGL2) | Mise à jour 1 page dirty + 10 texels `RGBA32F`            |
| **Budget VRAM Méga-Atlas 2048²** | N/A (~40 Mo tas JS de maillages)      | **16,0 Mo fixes** (`keepCpuMirror: false`)            | **16,0 Mo fixes** (`keepCpuMirror: false`)    | Mémoire bornée indépendamment du nombre de senseurs       |

---

## 3. Requêtes de visibilité (`queryVisibilityBatch` & `await viewOf`)

| Lot `(50 senseurs × N cibles)`   | `v1.0.0-cpu` (CPU bloquant)   | `v2` SwiftShader WebGL2    | `v2` GPU matériel WebGL2 | Appels `gl.finish()` | Notes                                                    |
| -------------------------------- | ----------------------------- | -------------------------- | ------------------------ | -------------------- | -------------------------------------------------------- |
| **1 000 paires** (`50 × 20`)     | ~5–15 ms bloquant             | 644,6 ms\*                 | **4,8 ms**               | **0**                | \*Premier readback PBO SwiftShader (allocation pipeline) |
| **10 000 paires** (`50 × 200`)   | ~40–100 ms bloquant           | **50,6 ms** (non bloquant) | **5,4 ms**               | **0**                | Readback asynchrone `PIXEL_PACK_BUFFER` + `fenceSync`    |
| **50 000 paires** (`50 × 1 000`) | ~150–400 ms bloquant (gel UI) | **51,8 ms** (SwiftShader)  | **7,8 ms**               | **0**                | **×20–50** vs CPU, zéro gel d'interface                  |

- **Parité rendu / requêtes** : `queryVisibilityBatch()`, `await sensor.viewOf()` et `await manager.analyzeShadowZones()` interrogent directement le **même Méga-Atlas 2D en VRAM** (`mismatches = 0` vérifié dans `tests/e2e/l6-visibility-queries.spec.js`), supprimant les **32,48 %** de divergence terrain constatés en v1.
- **Occlusion exacte** : LBVH GPU au triangle près pour les modèles glTF concaves et 3D Tiles `b3dm`/`glb` (remplaçant les proxies sphères/OBB v1), Max-Pyramid Hi-Z conservatrice pour le terrain, et intersection analytique `DF64` pour l'ellipsoïde WGS84 jusqu'aux portées orbitales (> 1 200 km).

---

## 4. Stabilité mémoire & cycles de vie (100 cycles)

| Métrique                                                                        | SwiftShader CI                         | GPU matériel                            |
| ------------------------------------------------------------------------------- | -------------------------------------- | --------------------------------------- |
| Cycles complets (`new SensorManager` + `DetailedSensor` + `render` + `destroy`) | **100 / 100**                          | **100 / 100**                           |
| Erreurs WebGL (`gl.getError()`)                                                 | **0**                                  | **0**                                   |
| Tas JS avant → après (`usedJSHeapSize`)                                         | **29,75 Mo → 29,75 Mo** (**+0,00 Mo**) | **39,58 Mo → 43,73 Mo** (GC différé V8) |
| Comportement hors `SceneMode.SCENE3D` (`2D`, `COLUMBUS_VIEW`, `MORPHING`)       | **Court-circuit propre, 0 erreur**     | **Court-circuit propre, 0 erreur**      |

---

## 5. Matrice de qualification navigateurs & backends

| Navigateur / Cible                 | Backend principal                                | Fallback vérifié | Statut                                                                |
| ---------------------------------- | ------------------------------------------------ | ---------------- | --------------------------------------------------------------------- |
| Chromium (CI headless SwiftShader) | WebGL2 (`RGBA8` + `RGBA32F` + `PBO`/`fenceSync`) | CPU oracle exact | **19 / 19 E2E verts**                                                 |
| Chromium (GPU matériel)            | WebGPU Compute (WGSL) → pont `Cesium.Texture`    | WebGL2 → CPU     | **19 / 19 E2E verts** (`playwright.hardware.config.js`, ~27 s total)  |
| Firefox / WebKit (Safari)          | WebGL2 (GLSL ES 300) / WebGPU si activé          | CPU oracle exact | Shaders standard GLSL ES 300 / WGSL, 0 extension propriétaire requise |
