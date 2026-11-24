# Qualification GPU du noyau sur OBB issus d’un b3dm réel (24 novembre 2026)

Statut : **exactitude du noyau confirmée sur la géométrie réelle de la fixture**,
en mesure seule. Ce rapport complète les qualifications sur OBB orientés
synthétiques et sur les jeux historiques. Il ne réouvre ni G4, ni G5, ni G6,
n’adopte pas le backend GPU et ne modifie aucun fichier de `src/`, aucun seuil,
aucune tolérance ni aucune résolution.

## Commande

```sh
OPEN_SENSOR_POC_GPU=hardware \
  OPEN_SENSOR_TILES3D_OBB_DATASETS=b3dm \
  OPEN_SENSOR_TILES3D_OBB_RUNS=3 \
  OPEN_SENSOR_TILES3D_OBB_PORT=5192 \
  OPEN_SENSOR_TILES3D_OBB_REPORT=docs/performance/runs/tiles3d-gpu-obb-b3dm-qualification.json \
  node scripts/qualify-tiles3d-gpu-obb.mjs
```

Rapport archivé :
[`tiles3d-gpu-obb-b3dm-qualification.json`](tiles3d-gpu-obb-b3dm-qualification.json).
Les critères étaient figés avant lecture : aucun désaccord hit/null, distance
dans `max(10⁻³ m, 10⁻⁵ × d_cpu)` (tolérance ADR-0015 révision 1 inchangée),
identifiant d’occulteur identique, aucun faux négatif de passe large et
empreinte SHA-256 identique des sorties décodées sur les trois exécutions.

## Extraction de la géométrie réelle

`scripts/b3dm-real-oracle.mjs` analyse directement
`terrain/3dtiles/buildings.b3dm` : en-tête b3dm, table de lots, puis accesseurs
`POSITION` (VEC3 float32) et `_BATCHID` (SCALAR uint16) du GLB intégré. Les
offsets ECEF sont reconstruits depuis la convention du générateur `(x, z, -y)`,
ramenés dans le repère ENU du centre du tileset, puis transformés en OBB ECEF.
Le fichier n’est pas chargé par un viewer Cesium : seuls ses accesseurs sont
lus, sans rendu ni contexte de scene.

| Contrôle d’extraction           |              Valeur |
| ------------------------------- | ------------------: |
| Lots annoncés / extraits        |             10 / 10 |
| Sommets analysés                |                 360 |
| Erreur maximale sur les centres |         0,0000817 m |
| Demi-axes ENU                   | 500 × 500 × 2 000 m |
| Rayons                          |               2 048 |
| Hits du sampler CPU / exhaustif |           209 / 209 |

Les centres et demi-axes reconstruits correspondent au `manifest.json`
(`BATIMENT_FICTIF_01` à `BATIMENT_FICTIF_10`, rangée à 6 200 m au nord,
espacement 1 200 m). La sérialisation de l’oracle transposant `halfAxes`, les
proxies sont réencodés après `buildDataset()` pour que le sampler CPU embarqué,
le minimum exhaustif et le payload GPU reçoivent exactement le même OBB. Les
deux chemins CPU donnent alors 209 hits, comme le montre le champ
`b3dmExtraction.consistency` du rapport.

## Protocole et matériel

Identiques aux qualifications précédentes : renderer NVIDIA détecté via
`WEBGL_debug_renderer_info`, WebGL 2, timer
`EXT_disjoint_timer_query_webgl2`, canvas Chromium 1920 × 1080, aucun
SwiftShader/llvmpipe, pipeline exécuté directement sans `SensorManager`, sans
snapshot N‑1 et sans rendu Cesium concurrent.

> ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 5060 Laptop GPU/PCIe/SSE2,
> OpenGL 4.5.0)

## Résultats

| Mesure                            |       Valeur |
| --------------------------------- | -----------: |
| OBB réels                         |           10 |
| Rayons                            |        2 048 |
| Hits CPU / GPU                    |    209 / 209 |
| Désaccords hit/null               |            0 |
| Écarts de distance hors tolérance |            0 |
| Identifiants divergents           |            0 |
| Faux négatifs de passe large      |            0 |
| Erreur absolue maximale           | 0,00275134 m |
| Critère d’exactitude              |     **pass** |

Trois exécutions consécutives dans le même contexte donnent 0 divergence
cumulée et trois empreintes identiques
(`9dc2dac3a7c2b2fb64f095b295606a0dd5253482a4a18c811115bc99c0504bb6`). La
répétabilité est **pass**.

## Couverture measure-only consolidée

| Famille                         | Proxies |     Rayons |      Hits |    Erreur max | Répétabilité |
| ------------------------------- | ------: | ---------: | --------: | ------------: | ------------ |
| 64 OBB orientés / recouvrants   |      64 |      4 096 |       752 |     0,00543 m | 3 / 3        |
| 3 jeux historiques axis-alignés |     672 |      6 144 |     2 567 |     0,00242 m | 3 / 3        |
| 10 OBB extraits du b3dm réel    |      10 |      2 048 |       209 |     0,00275 m | 3 / 3        |
| **Total measure-only**          | **746** | **12 288** | **3 528** | **0,00543 m** | **9 / 9**    |

Le noyau GPU reproduit le minimum exhaustif ADR-0015 révision 1 sur les trois
familles, y compris sur une géométrie issue du b3dm de la fixture. L’erreur
maximale reste de l’ordre de l’arrondi `Float32`.

## Périmètre conservé

- aucun fichier de `src/` n’est modifié ;
- `_enableQueryRasterGpu` reste `false` par défaut et le backend n’est pas adopté ;
- `getTiles3DSampler()` reste CPU ;
- aucun seuil, aucune tolérance ni la résolution 256 × 256 ne sont modifiés ;
- aucune campagne visuelle ou matérielle officielle n’est relancée ;
- aucun timing de passe n’est utilisé pour conclure sur G5.

Cette preuve élimine le dernier angle mort d’exactitude du noyau. Elle ne couvre
ni le coût intégré de `viewOf()` avec rendu Cesium, ni G4, ni G5, ni une
décision d’adoption.

## Références

- [Rapport JSON](tiles3d-gpu-obb-b3dm-qualification.json)
- [Qualification OBB orientés](tiles3d-gpu-obb-qualification.md)
- [Qualification des jeux historiques](tiles3d-gpu-obb-historical-qualification.md)
- [Requalification G3 intégrée](visibility-query-gpu-qualification-after-adr0019.md)
- [ADR-0020](../../decisions/ADR-0020-exactitude-noyau-3dtiles-ob.md)
- [Journal du 24 novembre](../../work-log/2026-11-24.md)
