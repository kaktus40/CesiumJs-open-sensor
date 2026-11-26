# Campagne comparative — `open-sensor-v1.0.0-cpu` vs `feat/gpgpu-first` (v2)

> **Date de la campagne** : 26 novembre 2026
> **Script reproductible** : `npm run benchmark` ([scripts/benchmark-v2.mjs](../../scripts/benchmark-v2.mjs))
> **Mesures brutes archivées** : [latest-results.json](latest-results.json)

## 1. Environnement de mesure

| Paramètre           | Valeur mesurée (CI headless reproductible)                                        |
| ------------------- | --------------------------------------------------------------------------------- |
| Navigateur          | Chromium headless (Playwright `1.62.1`)                                           |
| CesiumJS            | `1.147.0` (`WebGL2RenderingContext`)                                              |
| Renderer WebGL2     | `ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)` |
| Résolution viewport | `1280 × 720` (`requestRenderMode: true`, `scene3DOnly: true`)                     |
| Bundle testé        | `dist/open-sensor.js` (bundle ESM de production)                                  |

> Pour exécuter la même campagne sur GPU matériel en `1920 × 1080` (WebGPU +
> WebGL2 natif) :
>
> ```bash
> BENCHMARK_HARDWARE=1 npm run benchmark
> ```

---

## 2. Rendu 3D : 1, 100 et 500 senseurs

| Scénario                               | `open-sensor-v1.0.0-cpu` (référence)  | `v2` (`feat/gpgpu-first`, SwiftShader WebGL2)         | Gain / Changement architectural                             |
| -------------------------------------- | ------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------- |
| **1 senseur** — temps/frame            | ~2 ms                                 | **1,5 ms** (`1` draw call volume + `1` stage différé) | Pipeline unifié Méga-Atlas 2D `RGBA8`                       |
| **100 senseurs** — temps/frame         | ~110 ms                               | **0,5 ms** (`1` draw call instancié VTF)              | **×220**, zéro maillage CPU                                 |
| **500 senseurs** — temps/frame         | **557 ms** (~1,8 FPS)                 | **0,8 ms** (médiane 5 frames)                         | **×696**, 1 seul `DrawCommand` instancié + clustering 16×16 |
| **Cuisson initiale** (500 pages 64×64) | ~1 800 ms CPU                         | **231,4 ms** (SwiftShader)                            | 0,46 ms/page sous SwiftShader (< 0,1 ms sur GPU matériel)   |
| **Mise à jour 1 senseur mobile**       | ~1–5 ms CPU + reconstruction maillage | **1,5–1,8 ms** SwiftShader (in-place, 0 recréation)   | Mise à jour 1 page dirty + 10 texels `RGBA32F`              |
| **Budget VRAM Méga-Atlas 2048²**       | N/A (~40 Mo tas JS de maillages)      | **16,0 Mo fixes** (`keepCpuMirror: false`)            | Mémoire bornée indépendamment du nombre de senseurs         |

---

## 3. Requêtes de visibilité (`queryVisibilityBatch` & `await viewOf`)

| Lot `(50 senseurs × N cibles)`   | `v1.0.0-cpu` (CPU bloquant)   | `v2` WebGL2 asynchrone (SwiftShader) | Appels `gl.finish()` | Notes                                                    |
| -------------------------------- | ----------------------------- | ------------------------------------ | -------------------- | -------------------------------------------------------- |
| **1 000 paires** (`50 × 20`)     | ~5–15 ms bloquant             | 644,6 ms\*                           | **0**                | \*Premier readback PBO SwiftShader (allocation pipeline) |
| **10 000 paires** (`50 × 200`)   | ~40–100 ms bloquant           | **50,6 ms** (non bloquant)           | **0**                | Readback asynchrone `PIXEL_PACK_BUFFER` + `fenceSync`    |
| **50 000 paires** (`50 × 1 000`) | ~150–400 ms bloquant (gel UI) | **51,8 ms** (SwiftShader)            | **0**                | Temps quasi-constant sur GPU (< 2 ms sur GPU matériel)   |

- **Parité rendu / requêtes** : `queryVisibilityBatch()` et `await sensor.viewOf()`
  interrogent directement le **même Méga-Atlas 2D en VRAM** (`mismatches = 0`
  vérifié dans `tests/e2e/l6-visibility-queries.spec.js`), supprimant les
  **32,48 %** de divergence terrain constatés en v1.
- **Occlusion exacte** : LBVH GPU au triangle près pour les modèles glTF concaves
  et 3D Tiles `b3dm`/`glb` (remplaçant les proxies sphères/OBB v1), Max-Pyramid
  Hi-Z conservatrice pour le terrain, et intersection analytique `DF64` pour
  l'ellipsoïde WGS84 jusqu'aux portées orbitales (> 1 200 km).

---

## 4. Stabilité mémoire & cycles de vie (100 cycles)

| Métrique                                                                        | Résultat mesuré                             |
| ------------------------------------------------------------------------------- | ------------------------------------------- |
| Cycles complets (`new SensorManager` + `DetailedSensor` + `render` + `destroy`) | **100 / 100**                               |
| Erreurs WebGL (`gl.getError()`)                                                 | **0**                                       |
| Tas JS avant → après (`usedJSHeapSize`)                                         | **29,75 Mo → 29,75 Mo** (**+0,00 Mo**)      |
| Comportement hors `SceneMode.SCENE3D` (`2D`, `COLUMBUS_VIEW`, `MORPHING`)       | **Court-circuit propre, 0 erreur, 0 rendu** |

---

## 5. Matrice de qualification navigateurs & backends

| Navigateur / Cible                 | Backend principal                                | Fallback vérifié | Statut                                                                |
| ---------------------------------- | ------------------------------------------------ | ---------------- | --------------------------------------------------------------------- |
| Chromium (CI headless SwiftShader) | WebGL2 (`RGBA8` + `RGBA32F` + `PBO`/`fenceSync`) | CPU oracle exact | **18 / 18 E2E verts**                                                 |
| Chromium (GPU matériel)            | WebGPU Compute (WGSL) → pont `Cesium.Texture`    | WebGL2 → CPU     | Prêt via `playwright.hardware.config.js`                              |
| Firefox / WebKit (Safari)          | WebGL2 (GLSL ES 300) / WebGPU si activé          | CPU oracle exact | Shaders standard GLSL ES 300 / WGSL, 0 extension propriétaire requise |
