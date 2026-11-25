# Qualification GPU 3D Tiles sur OBB orientés et multi-proxies (24 novembre 2026)

Statut : **exactitude du noyau confirmée sur le jeu d’oracle étendu**, en mesure
seule. Ce document ne réouvre ni G4, ni G5, ni le seuil visuel, ni la tolérance
ADR-0015 révision 1. Le backend GPU n’est pas adopté et la production n’est pas
modifiée.

## Commande

```sh
OPEN_SENSOR_POC_GPU=hardware node scripts/qualify-tiles3d-gpu-obb.mjs
```

Sortie archivée :
[`tiles3d-gpu-obb-qualification.json`](tiles3d-gpu-obb-qualification.json).
Les variables `OPEN_SENSOR_TILES3D_OBB_REPORT` et
`OPEN_SENSOR_TILES3D_OBB_PORT` permettent d’isoler la sortie sans écraser
l’archive.

La même commande peut rejouer le noyau plusieurs fois dans un seul contexte :

```sh
OPEN_SENSOR_POC_GPU=hardware OPEN_SENSOR_TILES3D_OBB_RUNS=3 \
  OPEN_SENSOR_TILES3D_OBB_REPORT=docs/performance/runs/tiles3d-gpu-obb-repeatability.json \
  node scripts/qualify-tiles3d-gpu-obb.mjs
```

Les critères restent figés avant lecture ; en plus de l’exactitude, les sorties
décodées doivent être bit-identiques entre exécutions.

## Matériel et protocole

Le banc exige le mode matériel, un contexte WebGL 2 et le timer
`EXT_disjoint_timer_query_webgl2`. Tout renderer logiciel est rejeté. Le renderer
observé est :

> ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 5060 Laptop GPU/PCIe/SSE2,
> OpenGL 4.5.0)

Le canvas Chromium est configuré en 1920 × 1080, sans rendu Cesium concurrent.
Les payloads des deux jeux de l’oracle étendu sont construits puis exécutés
directement par `createTiles3DGpuPipeline`. Aucun `SensorManager`, snapshot N-1,
changement de résolution ou chemin public d’immersion n’est impliqué. La sortie
`(t, type, id, candidats)` est décodée par `decodeTiles3DGpuResult` puis
comparée au minimum exhaustif `computeExhaustiveTrace`.

La tolérance est celle de l’ADR-0015 révision 1, inchangée :
`max(10⁻³ m, 10⁻⁵ × d_cpu)` et aucun désaccord hit/null.

## Résultats

| Jeu                           | Proxies |    Rayons | Hits CPU | Hits GPU | Hit/null | Distance | Identifiant | Faux négatifs phase large |    Erreur max |
| ----------------------------- | ------: | --------: | -------: | -------: | -------: | -------: | ----------: | ------------------------: | ------------: |
| `obb-rotatifs-48`             |      48 |     2 048 |      690 |      690 |        0 |        0 |           0 |                         0 |     0,00543 m |
| `obb-rotatifs-recouvrants-16` |      16 |     2 048 |       62 |       62 |        0 |        0 |           0 |                         0 |     0,00144 m |
| **Total**                     |  **64** | **4 096** |  **752** |  **752** |    **0** |    **0** |       **0** |                     **0** | **0,00543 m** |

Les 4 096 rayons produisent la même classification, le même occulteur et une
distance conforme dans les 64 OBB orientés, y compris les groupes recouvrants
qui départageaient l’arrêt anticipé CPU du minimum exhaustif.

## Répétabilité

Une seconde exécution rejoue trois fois le même pipeline dans le même contexte
WebGL 2, avec `OPEN_SENSOR_TILES3D_OBB_RUNS=3`. Rapport archivé :
[`tiles3d-gpu-obb-repeatability.json`](tiles3d-gpu-obb-repeatability.json).

| Mesure                                                     |                                   Valeur |
| ---------------------------------------------------------- | ---------------------------------------: |
| Exécutions consécutives                                    |                                        3 |
| Rayons par exécution                                       |                                    4 096 |
| Divergences cumulées (hit/null, distance, id, phase large) |                                        0 |
| Erreur absolue maximale sur les trois exécutions           |                                0,00543 m |
| Empreintes SHA-256 des sorties décodées                    | identiques sur 3 / 3 (`a53cfc12…e4a4bd`) |
| Critère de répétabilité                                    |                                 **pass** |

L’empreinte porte sur les quadruplets `(t, type, id, candidats)` de tous les
rayons. Elle est identique entre les trois exécutions : la réduction GPU ne
présente pas de nondéterminisme observable sur ces jeux, en plus de l’absence
de divergence par rapport à l’oracle.

## Extension aux jeux historiques

Les trois jeux archivés ADR-0015 ont ensuite été qualifier avec le même noyau,
sans modifier les jeux ni les critères (`OPEN_SENSOR_TILES3D_OBB_DATASETS=historical`).
Ils ajoutent 672 proxies axis-alignés et 6 144 rayons, tous conformes, avec une
empreinte identique sur 3 exécutions. Synthèse :
[`tiles3d-gpu-obb-historical-qualification.md`](tiles3d-gpu-obb-historical-qualification.md).

La couverture measure-only consolidée est donc de 736 proxies, 10 240 rayons et
3 319 hits, avec une erreur absolue maximale de 0,00543 m et 6 exécutions
bit-identiques sur 6. Une troisième famille, issue du b3dm réel, a depuis porté
cette couverture à 746 proxies et 12 288 rayons ; voir
[`tiles3d-gpu-obb-b3dm-qualification.md`](tiles3d-gpu-obb-b3dm-qualification.md).

## Interprétation

Cette qualification lève l’angle mort d’exécution qui restait après l’oracle
measure-only : l’encodage `Float32` des matrices inverses, la passe large et la
réduction GPU produisent bien le minimum exhaustif attendu sur ces jeux. Elle
ne valide pas pour autant le gain net G5, déjà figé comme non atteint, ni les
seuils visuels de G4, déjà figés comme KO.

Le noyau reste donc qualifié sur une famille synthétique définie, sans que
cela constitue une adoption du backend dans `SensorManager`, une modification
de `getTiles3DSampler()`, une nouvelle campagne visuelle ou une réouverture de
l’ADR-0018.

## Périmètre conservé

- aucun fichier de `src/` n’est modifié ;
- aucun seuil, tolérance, résolution, API publique ou option publique n’est
  modifié ;
- aucune campagne officielle n’est lancée et la revue humaine reste requise ;
- aucune conclusion de performance n’est tirée des timings du rapport : ceux-ci
  ne couvrent pas le coût intégré de `viewOf()`.

## Références

- [Rapport JSON de qualification](tiles3d-gpu-obb-qualification.json)
- [Rapport JSON de répétabilité](tiles3d-gpu-obb-repeatability.json)
- [Qualification des jeux historiques](tiles3d-gpu-obb-historical-qualification.md)
- [Oracle multi-proxies/OBB](poc-oracle-multiproxy-obb.md)
- [Cartographie du coût intégré G5](g5-integrated-cost-mapping.md)
- [ADR-0018](../../decisions/ADR-0018-rasterisation-gpu-requete.md)
