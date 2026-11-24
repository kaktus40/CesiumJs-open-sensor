# ADR-0020 — Exactitude du noyau 3D Tiles sur OBB orientés

## Statut

**Brouillon ouvert le 24 novembre 2026.** Aucune adoption de backend, aucun
changement de production et aucune nouvelle campagne officielle ne sont
autorisés par ce document. Il prépare une décision distincte de l’ADR-0018,
laquelle reste en attente après le verdict G5 négatif.

## Contexte

L’[ADR-0019](ADR-0019-distance-sphere-proxies-sans-obb.md) a corrigé la distance
rendue par le noyau GPU pour les proxies sans OBB : elle est restée la distance
de sphère, comme dans le sampler CPU, au lieu de `maximumRadius`. La validation
matérielle sur la scène G4 a donné 0 désaccord hit/null, 0 distance GPU égale à
`tMaxLocal`, 0 écart hors tolérance ADR-0015 et un écart moyen de 0,00255 m.

Restait un angle mort : les jeux historiques de l’oracle utilisaient des OBB
axis-alignés. L’extension measure-only
([`poc-oracle-multiproxy-obb.md`](../performance/runs/poc-oracle-multiproxy-obb.md))
a ajouté 64 OBB réellement orientés et des groupes recouvrants. Elle a montré
que la divergence historique du visiteur CPU venait de son arrêt anticipé et de
l’ordre du BVH : 882 rayons sensibles à l’ordre, jusqu’à 3 730,22 m d’écart,
tandis que le minimum exhaustif restait stable sur 4 096 rayons.

L’utilisateur a ensuite précisé que **l’exactitude est le critère important** et
que `viewOf()` est un calcul lourd d’analyse, hors chemin temps réel. Il a
autorisé une qualification NVIDIA du noyau seul, sans `SensorManager`, sans
snapshot N‑1 et sans rendu Cesium concurrent. Le gain net G5 reste figé et non
atteint ; la latence n’est pas un objectif d’optimisation dans cette ADR.

## Question

Le noyau GPU 3D Tiles, tel qu’exécuté directement par
`buildTiles3DGpuPayload`, `createTiles3DGpuPipeline` et
`decodeTiles3DGpuResult`, produit-il le même minimum exhaustif que l’oracle
ADR-0015 révision 1 sur des OBB orientés et des proxies recouvrants, sans
modifier la production ni les seuils ?

## Protocole de qualification

Le banc `scripts/qualify-tiles3d-gpu-obb.mjs` est exécuté avec
`OPEN_SENSOR_POC_GPU=hardware`. Il exige :

- renderer NVIDIA détecté via `WEBGL_debug_renderer_info`, sans SwiftShader,
  llvmpipe ni renderer logiciel ;
- WebGL 2 et `EXT_disjoint_timer_query_webgl2` ;
- canvas Chromium 1920 × 1080 ;
- contexte de calcul dédié, pipeline libéré en fin d’exécution ;
- aucun rendu Cesium concurrent, aucun `SensorManager`, aucun snapshot N‑1.

Deux jeux déterministes sont repris de l’oracle étendu : 48 OBB orientés puis
16 proxies recouvrants, soit 64 proxies et 4 096 rayons. Chaque résultat GPU
`(t, type, id, candidats)` est comparé à `computeExhaustiveTrace`. Les critères
sont arrêtés avant lecture :

- aucun désaccord hit/null ;
- distance dans `max(10⁻³ m, 10⁻⁵ × d_cpu)`, tolérance ADR-0015 révision 1
  inchangée ;
- identifiant d’occulteur identique ;
- aucun faux négatif de passe large, c’est-à-dire occulteur CPU absent des
  candidats GPU ;
- en cas de rejeu multiple, empreinte SHA-256 identique des quadruplets
  `(t, type, id, candidats)` sur toutes les exécutions.

Le rapport est archivé dans
[`runs/tiles3d-gpu-obb-qualification.json`](../performance/runs/tiles3d-gpu-obb-qualification.json)
et synthétisé dans
[`runs/tiles3d-gpu-obb-qualification.md`](../performance/runs/tiles3d-gpu-obb-qualification.md).
Aucun timing du rapport n’est utilisé comme critère d’adoption.

## Résultat de qualification (24 novembre 2026)

Sur `ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 5060 Laptop GPU/PCIe/SSE2,
OpenGL 4.5.0)` :

| Critère                      |  Résultat |
| ---------------------------- | --------: |
| Rayons qualifiés             |     4 096 |
| Hits CPU / GPU               | 752 / 752 |
| Désaccords hit/null          |         0 |
| Distances hors tolérance     |         0 |
| Identifiants divergents      |         0 |
| Faux négatifs de passe large |         0 |
| Erreur absolue maximale      | 0,00543 m |
| Critère d’exactitude         |  **pass** |

Un rejeu de trois exécutions consécutives dans le même contexte donne 0 divergence
cumulée et trois empreintes SHA-256 identiques (`a53cfc12…e4a4bd`). Le
protocole et les critères étaient figés avant lecture. Rapport archivé :
[`runs/tiles3d-gpu-obb-repeatability.json`](../performance/runs/tiles3d-gpu-obb-repeatability.json).

Les trois jeux historiques ADR-0015 ont ensuite été qualifiés avec le même
noyau, sans modifier les jeux ni les critères : 672 proxies axis-alignés,
6 144 rayons, 2 567 hits, 0 divergence et trois empreintes identiques
(`71fa07df…d5714`). Rapport :
[`runs/tiles3d-gpu-obb-historical-qualification.md`](../performance/runs/tiles3d-gpu-obb-historical-qualification.md).
La couverture measure-only consolidée est de 736 proxies et 10 240 rayons, avec
une erreur absolue maximale de 0,00543 m et 6 exécutions bit-identiques sur 6.

Le dernier angle mort — la géométrie réelle — est ensuite couvert par
`scripts/b3dm-real-oracle.mjs`, qui parse directement
`terrain/3dtiles/buildings.b3dm` : 10 lots, 360 sommets, centres vérifiés contre
`manifest.json` à 0,0000817 m près. Les 10 OBB et 2 048 rayons donnent 209 hits
CPU/GPU, 0 divergence et une erreur maximale de 0,00275 m, avec trois empreintes
identiques (`9dc2dac3…c0504bb6`). Rapport :
[`runs/tiles3d-gpu-obb-b3dm-qualification.md`](../performance/runs/tiles3d-gpu-obb-b3dm-qualification.md).
La couverture consolidée passe à 746 proxies, 12 288 rayons, 3 528 hits et 9
exécutions bit-identiques sur 9. Le fichier b3dm est analysé par ses accesseurs,
sans viewer Cesium ni rendu concurrent.

Les timings de la passe ne couvrent que l’exécution directe du noyau. Ils ne
mesurent ni `viewOf()`, ni le coût intégré d’un senseur, ni le gain G5. Aucune
conclusion de performance n’est donc tirée de cette qualification.

## Portée de la décision à venir

Une adoption future resterait strictement interne à `viewOf()` et subordonnée à
une décision explicite révisant l’ADR-0018. Elle ne pourrait pas :

- modifier l’API publique ni ajouter une option d’immersion ou de résolution ;
- exposer un `reset()` ou `dispose()` CZML public ;
- modifier `getTiles3DSampler()`, qui reste CPU ;
- modifier `_enableQueryRasterGpu = false` sans décision formelle ;
- rouvrir les seuils G4 (PSNR ≥ 30 dB, SSIM ≥ 0,95, ≤ 5 % de pixels éloignés),
  la tolérance ADR-0015 révision 1 ou la résolution 256 × 256 ;
- remplacer la revue humaine ou ajouter une assertion e2e dépendante du timing
  ou de la première frame ;
- relancer une campagne visuelle avec des seuils réécrits après lecture : si une
  campagne est un jour autorisée, les mêmes seuils arrêtés avant lecture sont
  conservés et seule la référence `HIGH` est renouvelée ;
- changer le CZML figé (`openSensor_sensor`, `openSensor_model`,
  `openSensor_manager`).

## Conséquences possibles, non autorisées

Le noyau est désormais qualifié sur trois familles : 64 OBB orientés ou
recouvrants, 672 proxies historiques axis-alignés et 10 OBB issus du b3dm réel,
soit 746 proxies et 12 288 rayons. Ce résultat peut servir de prérequis
d’exactitude à une révision future de l’ADR-0018. Il ne constitue pas en soi une
adoption : le backend GPU reste désactivé par défaut, le chemin CPU exact reste
la référence de production, G4 reste KO, G5 reste négative, G6 n’est pas ouverte
et l’ADR-0014 reste en brouillon non implémenté.

Toute extension du périmètre — intégration dans `SensorManager` au-delà de la
requalification G3 déjà archivée, changement du contrat de snapshot ou adoption —
exigera une qualification distincte, avec protocole figé avant lecture et
validation `npm test`, `npm run lint`, `npm run preflight`,
`npx prettier --check .` et `git diff --check` avant commit.

## Références

- [ADR-0018 — rasterisation GPU de la requête](ADR-0018-rasterisation-gpu-requete.md)
- [ADR-0019 — distance de sphère sans OBB](ADR-0019-distance-sphere-proxies-sans-obb.md)
- [Oracle multi-proxies/OBB](../performance/runs/poc-oracle-multiproxy-obb.md)
- [Qualification GPU/OBB](../performance/runs/tiles3d-gpu-obb-qualification.md)
- [Répétabilité GPU/OBB](../performance/runs/tiles3d-gpu-obb-repeatability.json)
- [Qualification des jeux historiques](../performance/runs/tiles3d-gpu-obb-historical-qualification.md)
- [Qualification sur b3dm réel](../performance/runs/tiles3d-gpu-obb-b3dm-qualification.md)
- [Cartographie du coût intégré G5](../performance/runs/g5-integrated-cost-mapping.md)
