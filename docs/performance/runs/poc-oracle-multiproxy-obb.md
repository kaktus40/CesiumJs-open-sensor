# Oracle multi-proxies et OBB orientés — extension measure-only (24 novembre 2026)

Statut : **prérequis d’exactitude rempli**, sans GPU, sans campagne et sans
modification de production. Ce rapport ne réouvre ni G4, ni G5, ni le seuil
visuel, ni la tolérance ADR-0015 révision 1, ni la résolution 256 × 256.

## Commande

```sh
node scripts/poc-oracle-multiproxy-obb.mjs
```

Sortie archivée :
[`poc-oracle-multiproxy-obb.json`](poc-oracle-multiproxy-obb.json). La variable
`OPEN_SENSOR_POC_ORACLE_OBB_REPORT` permet d’écrire ailleurs sans écraser
l’archive.

## Pourquoi cette extension

Les trois jeux historiques de
[`poc-oracle-revised.json`](poc-oracle-revised.json) contiennent 200, 400 et 72
proxies, mais leurs OBB sont construits par `Matrix3.fromScale` : ils sont
**axis-alignés**. Deux angles morts restaient donc avant toute nouvelle
campagne matérielle :

1. le chemin `Matrix3.inverse(halfAxes)` du raffinement OBB n’était pas
   exercé par des matrices non diagonales ;
2. le cas multi-proxies recouvrants, où le visiteur CPU à arrêt anticipé et le
   `min(t)` exhaustif GPU peuvent désigner des occulteurs différents, n’était
   pas isolé sur des OBB réellement orientés.

Le script ajoute deux jeux déterministes, sans toucher aux jeux archivés :

| Jeu                           | Proxies | OBB orientés |    Rayons |    Hits |
| ----------------------------- | ------: | -----------: | --------: | ------: |
| `obb-rotatifs-48`             |      48 |           48 |     2 048 |     690 |
| `obb-rotatifs-recouvrants-16` |      16 |           16 |     2 048 |      62 |
| **Total**                     |  **64** |       **64** | **4 096** | **752** |

Les matrices combinent rotations Y, X et Z puis mise à l’échelle. Le second jeu
place quatre groupes de tuiles dont les sphères se recouvrent le long d’une
même direction avec des OBB distincts.

## Résultats

| Mesure                                                             |        Valeur |
| ------------------------------------------------------------------ | ------------: |
| Instrumentation conforme au sampler de production, ordre d’origine | 4 096 / 4 096 |
| Référence révisée conforme au minimum exhaustif                    | 4 096 / 4 096 |
| Identifiants d’occulteur conformes au minimum exhaustif            | 4 096 / 4 096 |
| Évaluation ADR-0015 révision 1 sur la référence révisée            |   0 désaccord |
| Cellules de matrice inverse transmises au payload GPU              |           576 |
| Drapeaux OBB transmis au payload                                   |            64 |
| Erreurs d’encodage Float32                                         |             0 |
| Critère global                                                     |      **pass** |

Écart entre l’ancienne référence CPU (visiteur à arrêt anticipé) et la
référence ADR-0015 révision 1 :

| Mesure                                 |     Valeur |
| -------------------------------------- | ---------: |
| Rayons dont la distance change         |        882 |
| Changements de classification hit/null |        245 |
| Changements d’identifiant d’occulteur  |        300 |
| Écart maximal                          | 3 730,22 m |

Ces écarts sont **diagnostiques** : depuis l’ADR-0015 révision 1, `d_cpu` est
le minimum exhaustif calculé par `computeExhaustiveTrace`, pas la distance du
visiteur à arrêt anticipé.

## Découverte : sensibilité à l’ordre du BVH

Le script rejoue l’instrumentation deux fois : dans l’ordre d’insertion des
proxies utilisé par la production, puis dans l’ordre sérialisé (trié par
identifiant). Les deux ordres produisent des distances différentes sur
**882 rayons**, exactement le nombre de changements de distance relevés.

Autrement dit, sur ces jeux, la divergence historique CPU/GPU n’est pas une
erreur de géométrie de l’OBB : elle est induite par l’arrêt anticipé du
visiteur CPU, dont le résultat dépend de l’ordre de visite du BVH. Le minimum
exhaustif, lui, est indépendant de cet ordre et reste stable sur 4 096 rayons.
Un exemple : rayon 12 de `obb-rotatifs-48`, 5 658,65 m dans l’ordre d’origine
contre 5 642,60 m après réordonnancement, pour le même occulteur.

Ce résultat renforce le choix de l’ADR-0015 révision 1. Il n’autorise pas à
modifier le visiteur de production : l’instrumentation historique reste
conservée telle quelle dans `scripts/poc-oracle.mjs`.

## Périmètre conservé

- ce script n’utilise aucun GPU : le contrôle porte sur l’encodage `Float32` du
  payload, pas sur l’exécution du noyau, laquelle est qualifiée séparément ;
- aucune géométrie b3dm réelle n’est chargée : la fixture 3D Tiles reste la
  référence archivée et les OBB orientés sont synthétiques mais non
  axis-alignés ;
- aucun seuil, aucune tolérance, aucune résolution, aucune API publique et
  aucun rapport de campagne officielle ne sont modifiés ;
- aucune campagne visuelle ou matérielle n’est lancée.

## Références

- [Oracle révisé ADR-0015](../runs/poc-oracle-revised.json)
- [Qualification GPU/OBB](tiles3d-gpu-obb-qualification.md)
- [Qualification des jeux historiques](tiles3d-gpu-obb-historical-qualification.md)
- [ADR-0019](../../decisions/ADR-0019-distance-sphere-proxies-sans-obb.md)
- [ADR-0020](../../decisions/ADR-0020-exactitude-noyau-3dtiles-ob.md)
- [Journal du 24 novembre](../../work-log/2026-11-24.md)
