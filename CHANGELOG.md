# Changelog

Toutes les modifications notables de **`cesiumjs-open-sensor`** (`CesiumJs-open-sensor`) sont documentées ici.

## [2.2.0] — 2026-12-02

### Ajouté

- **Gestion multi-3D Tilesets unifiée comme entités occultantes** :
  - `SensorManager.addOccluder` / `removeOccluder` et `addOccluderCollection` / `removeOccluderCollection` acceptent désormais directement les `Cesium3DTileset` et `PrimitiveCollection` (détection via `isTileset` / `isPrimitiveCollection`), en plus de `attachTileset` / `detachTileset`.
  - Chaque tileset possède un `id` et un tag LBVH partagé pour toutes ses tuiles, permettant son exclusion par capteur via `sensor.excludedEntityIds` ou `sensor.excludedOccluderIds`.
  - Synchronisation automatique de `tileset.show` dans la boucle de rendu et `updateDirtyPages()`.
  - Schéma CZML `openSensor_manager.tilesets` (liste déclarative par `id`, `url` ou `assetId` Cesium Ion) et support rétrocompatible de `tiles3D: true` sur `scene.primitives`.

## [2.1.0] — 2026-11-26

### Ajouté

- **Déclarations TypeScript natives (`dist/open-sensor.d.ts`)** : typage complet de toute l'API publique (les 11 fabriques de `DetailedSensor`, `SensorManager`, `analyzeShadowZones`, `queryVisibilityBatch`, `viewOf`, Entity/CZML), validé en mode `strict` par `npm run typecheck`.
- **GitHub Actions CI & GitHub Pages** : `.github/workflows/ci.yml`, `.github/workflows/pages.yml` et `npm run docs:pages` (publication automatique de la JSDoc, des snippets illustrés et des guides PDF).
- **Qualification & benchmark sur GPU matériel (WebGPU + WebGL2)** : `19 / 19` E2E verts (`playwright.hardware.config.js`), `500` senseurs en `< 0,1 ms/frame` et `50 000` requêtes batch en `7,8 ms` (`docs/benchmarks/latest-hardware-results.json`).

### Corrigé

- **`GpuVisibilityQuery.queryBatch()` sous WebGPU matériel** : bascule désormais sur WebGL2 GPU (au lieu du repli CPU) lorsque l'atlas réside directement dans la `Cesium.Texture` WebGL2 sans tampon `atlasRgba8Buffer` séparé.

## [2.0.1] — 2026-11-26

### Modifié

- Suppression de la section interne « Publication npm » du `README.md` affiché sur npmjs.com.

## [2.0.0] — 2026-11-26

Première version stable **GPGPU-First** pour **CesiumJS `1.147.0`** (scène 3D uniquement), renommée en paquet npm **`cesiumjs-open-sensor`** (dépôt GitHub **`CesiumJs-open-sensor`**). L'historique legacy `cesium-sensors` est conservé sous le tag `legacy`.

### Ajouté

- **Socle GPGPU (`L0`)** : `GpuDeviceManager` (`WebGPU → WebGL2 → CPU`) avec forçage explicite `backend: "webgl2" | "webgpu" | "cpu" | "auto"` et bascule dynamique `await manager.setBackend(...)`, précision `RTC` / `DF64` (`PrecisionRtcDf64`, shaders WGSL & GLSL), encodage atlas `RGBA8` (24 bits distance + 8 bits drapeaux avec bornage `min(16777215u, ...)` anti-débordement float32) et `AsyncReadbackQueue` (`PBO` + `fenceSync` / `mapAsync`, zéro `gl.finish()`, compatible `requestRenderMode: true`).
- **Modèle de senseurs & catalogue complet d'antennes RF (`L1` + extensions)** :
  - Géométries génériques : `conic`, `rectangular`, `arbitrary` (`createSensorPattern`) avec exposition publique de `projection: "angular" | "octahedral"` et assouplissement `tilt ∈ [-π/2, π/2]`.
  - Antennes RF : `antenna` (secteur multi-lobes), `omni` (360° octaédrique), `beamforming` (enveloppe 5G balayant les orientations maximales asymétriques), `parabolic` (FH point-à-point `(origin, target)` ou satellite), `bidirectional` (dos-à-dos / tunnel), `yagi`, `cardioid` (`> 180°` avec encoche arrière) et `fromRadiationPattern` (diagrammes mesurés H + V type MSI/NSMA).
  - Méga-Atlas 2D `SensorVisibilityAtlas` (multi-tiers `256/128/64`), `SensorMetadataTexture` (`RGBA32F`) et `WebGpuToWebGl2Bridge`.
- **Occlusion LBVH GPU & Ellipsoïde `DF64` (`L2`)** : `GltfTriangles` / `GltfMeshCache` (maillages concaves au triangle près), `OccluderRegistry`, `LbvhBuilder` (Morton 30 bits), shaders `occlusionEntities.{wgsl,glsl}.js` et `EntityOcclusionRunner`.
- **Occlusion Terrain Hi-Z (`L3`)** : `TerrainGpuField` (Max-Pyramid conservatrice en VRAM), `bakeTerrainFromGlobe()`, `attachGlobe()` / `detachGlobe()`, `occlusionTerrain.{wgsl,glsl}.js` et `TerrainOcclusionRunner` fusionnant par `min(t)`.
- **Occlusion 3D Tiles réels (`L4`)** : `Tiles3DOcclusionGpu`, parser `b3dm`/`glb` (`parseB3dmTriangles`), gestion `RTC_CENTER`/`upAxis`, repli OBB et cycle de vie `attachTileset`/`detachTileset`.
- **Rendu 3D anti-overdraw (`L5`)** : `ScreenTileClusterer` (grille 16×16), `SensorDeferredStage` (`FOOTPRINT`, `HEATMAP`, `VIEWSHED`, liseré exact, compatible `globeDepthTexture` + MSAA), `InstancedSensorVolume` (1 seul `DrawCommand` VTF avec atténuation `r²` native et picking `scene.pick()`), désactivation silencieuse hors `SceneMode.SCENE3D`.
- **Requêtes GPGPU & analyse de zones d'ombre (`L6`)** :
  - `await manager.queryVisibilityBatch()` (50 000 paires asynchrones sans `gl.finish()`) ;
  - `await sensor.viewOf()` asynchrone directement sur le Méga-Atlas VRAM (zéro miroir CPU requis en mode GPU) ;
  - `await manager.analyzeShadowZones(polygon, options)` (`ShadowZoneAnalyzer`, `SHADOW_REASON`, `SHADOW_HEIGHT_REFERENCE`) : analyse des zones d'ombre sur un polygone plaqué au sol à hauteur AGL ou absolue avec tous les occulteurs actifs, produisant grille raster, statistiques et polygones vectoriels fermés avec trous.
- **Intégration `Entity` / CZML & Prototypes V2 (`L7`)** : `DetailedSensorGraphics`, `DetailedSensorVisualizer` (mise à jour en place sans recréation, support de tous les types d'antennes RF), `czml.js` (`openSensor_sensor`, `openSensor_model`, `openSensor_manager`), prototypes Pylônes (avec analyse zones d'ombre), Antennes (7 modèles interactifs) et Stress-500.
- **Documentation unifiée & qualification (`L8`)** :
  - Guide pédagogique d'architecture et d'algorithmes (sources scientifiques, qualification des structures, pseudo-code, schémas Mermaid), référence API V2, schéma CZML V2, benchmarks v1 vs v2 — tous générés en **PDF A4 vectoriels** (`npm run docs:pdf`).
  - JSDoc générée servie sur `/api/` (`npm run docs`) et page dédiée de snippets illustrés `/snippets.html` avec 7 captures WebGL2 réelles (`npm run docs:screenshots`).
  - Suite complète : **55 tests unitaires Node** + **19 tests E2E Playwright WebGL2/Cesium**.

### Changements cassants (v1 → v2)

- Nom du paquet npm : `open-sensor` → **`cesiumjs-open-sensor`**.
- `DetailedSensor.prototype.viewOf()` est désormais **asynchrone** (`Promise`).
- `new SensorManager(scene, options)` prend `viewer.scene` en premier paramètre.
- Les modes `2D`, `COLUMBUS_VIEW` et `MORPHING` sont ignorés proprement (scène 3D uniquement).
- Les anciens symboles internes CPU v1 sont supprimés de la surface publique.
