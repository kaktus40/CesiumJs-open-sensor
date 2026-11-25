# Extension de qualification GPU aux jeux historiques ADR-0015 (24 novembre 2026)

Statut : **exactitude du noyau confirmée sur les trois jeux archivés**, en mesure
seule. Cette extension ne remplace pas la qualification sur OBB orientés, elle
la complète. Elle ne réouvre ni G4, ni G5, ni le seuil visuel, ni la tolérance
ADR-0015 révision 1. Aucun backend n’est adopté et la production n’est pas
modifiée.

## Commande

```sh
OPEN_SENSOR_POC_GPU=hardware \
  OPEN_SENSOR_TILES3D_OBB_DATASETS=historical \
  OPEN_SENSOR_TILES3D_OBB_RUNS=3 \
  OPEN_SENSOR_TILES3D_OBB_REPORT=docs/performance/runs/tiles3d-gpu-obb-historical-qualification.json \
  node scripts/qualify-tiles3d-gpu-obb.mjs
```

Sortie archivée :
[`tiles3d-gpu-obb-historical-qualification.json`](tiles3d-gpu-obb-historical-qualification.json).

Les critères étaient figés avant lecture : aucun désaccord hit/null, distance
dans `max(10⁻³ m, 10⁻⁵ × d_cpu)`, identifiant d’occulteur identique, aucun faux
négatif de passe large et empreinte SHA-256 identique des sorties décodées sur
les trois exécutions.

## Périmètre

Les trois jeux sont ceux de
[`poc-oracle-revised.json`](poc-oracle-revised.json) : 200, 400 et 72 proxies,
soit 672 proxies et 6 144 rayons. Leurs OBB sont axis-alignés, contrairement
aux 64 OBB orientés de la qualification précédente. Les jeux, la tolérance, la
résolution et les seuils ne sont pas modifiés.

Matériel et protocole identiques à la qualification OBB : renderer NVIDIA, WebGL
2, timer `EXT_disjoint_timer_query_webgl2`, canvas 1920 × 1080, aucun
SwiftShader, aucun `SensorManager`, aucun snapshot N‑1 et aucun rendu Cesium
concurrent. Le renderer observé est :

> ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 5060 Laptop GPU/PCIe/SSE2,
> OpenGL 4.5.0)

## Résultats

| Jeu                     | Proxies |    Rayons |  Hits CPU |  Hits GPU | Hit/null | Distance | Identifiant | Faux négatifs phase large |    Erreur max |
| ----------------------- | ------: | --------: | --------: | --------: | -------: | -------: | ----------: | ------------------------: | ------------: |
| `synthetique-200`       |     200 |     2 048 |     1 095 |     1 095 |        0 |        0 |           0 |                         0 |     0,00242 m |
| `synthetique-400-dense` |     400 |     2 048 |     1 296 |     1 296 |        0 |        0 |           0 |                         0 |     0,00131 m |
| `fixture-derivee-72`    |      72 |     2 048 |       176 |       176 |        0 |        0 |           0 |                         0 |     0,00228 m |
| **Total**               | **672** | **6 144** | **2 567** | **2 567** |    **0** |    **0** |       **0** |                     **0** | **0,00242 m** |

Trois exécutions consécutives donnent 0 divergence cumulée et trois empreintes
SHA-256 identiques (`71fa07df…d5714`). Le critère de répétabilité est
**pass**.

## Couverture consolidée

| Famille                         | Proxies |     Rayons |      Hits |    Erreur max | Répétabilité |
| ------------------------------- | ------: | ---------: | --------: | ------------: | ------------ |
| 64 OBB orientés / recouvrants   |      64 |      4 096 |       752 |     0,00543 m | 3 / 3        |
| 3 jeux historiques axis-alignés |     672 |      6 144 |     2 567 |     0,00242 m | 3 / 3        |
| **Total measure-only**          | **736** | **10 240** | **3 319** | **0,00543 m** | **6 / 6**    |

Le noyau GPU produit le minimum exhaustif ADR-0015 révision 1 sur les deux
familles, avec une erreur maximale qui reste de l’ordre de l’arrondi `Float32`.

## Interprétation

Cette extension élimine le dernier angle mort d’exactitude du noyau sur les jeux
d’oracle : les OBB axis-alignés historiques et les OBB orientés synthétiques sont
tous deux conformes. Elle ne dit rien du coût intégré de `viewOf()`, du gain G5,
des seuils visuels de G4 ni d’une géométrie b3dm réelle.

Le backend reste désactivé par défaut, `getTiles3DSampler()` reste CPU, aucune
campagne visuelle n’est lancée et l’ADR-0018 reste en attente.

## Références

- [Qualification OBB orientés](tiles3d-gpu-obb-qualification.md)
- [Répétabilité OBB orientés](tiles3d-gpu-obb-repeatability.json)
- [Oracle multi-proxies/OBB](poc-oracle-multiproxy-obb.md)
- [ADR-0020](../../decisions/ADR-0020-exactitude-noyau-3dtiles-ob.md)
