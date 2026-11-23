# Oracle CPU du sampler 3D Tiles (ADR-0015)

## Statut

Oracle **measure-only exécuté le 23 novembre 2026**. Aucun GPU, aucun prototype
dans `src/`, aucune modification du sampler de production. Les jeux produits
servent de référence au futur micro-banc GPU décrit dans l'
[ADR-0015](../decisions/ADR-0015-contexte-gpu-independant-sensor-manager.md).

Rapport archivé : [`tiles3d-cpu-oracle.json`](runs/tiles3d-cpu-oracle.json).
Script : `scripts/tiles3d-cpu-oracle.mjs`.

## Commande

```bash
OPEN_SENSOR_TILES3D_ORACLE_REPORT=docs/performance/runs/tiles3d-cpu-oracle.json \
node scripts/tiles3d-cpu-oracle.mjs
```

## Protocole

- Injection explicite de Cesium via `src/cesium.js`, aucun navigateur.
- Générateur déterministe `mulberry32`, trois graines distinctes.
- Le sampler CPU de production `createTiles3DFirstHitSampler()` calcule la
  distance de premier hit pour chaque rayon.
- Le rapport contient les proxies sérialisés, les rayons, l'ordre d'insertion
  des proxies, les distances attendues et un hash SHA256 couvrant proxies +
  rayons, hors résultats. Deux exécutions consécutives donnent des hashes et des
  distances identiques. L'ordre d'insertion est nécessaire pour rejouer le BVH
  CPU dans le micro-banc GPU, car la construction de l'arbre en dépend.
- Tolérance figée avant lecture :
  **aucun désaccord hit / pas de hit toléré** et
  `|d_gpu - d_cpu| ≤ max(1e-3 m, 1e-5 × d_cpu)` pour les hits. Le p95 et l'écart
  maximal seront archivés même si le critère est respecté.

## Jeux archivés

| Jeu                     | Proxies | Rayons |  Hits | Hash (12 premiers) |
| ----------------------- | ------: | -----: | ----: | ------------------ |
| `synthetique-200`       |     200 |  2 048 | 1 095 | `7d9d725a050a`     |
| `synthetique-400-dense` |     400 |  2 048 | 1 296 | `cb19d9473c86`     |
| `fixture-derivee-72`    |      72 |  2 048 |   176 | `55ed1750a79f`     |

Total : **2 567 hits sur 6 144 rayons** (41,8 %). Le jeu `fixture-derivee-72`
est construit à partir de la boîte racine de
`terrain/3dtiles/tileset.json`, subdivisée en 6×3×4 proxies ; le contenu
`buildings.b3dm` n'est pas chargé, ce qui garantit la reproductibilité Node.

## Interprétation

Les trois jeux couvrent densités et origines différentes. Le taux de hits non
nul est indispensable : un oracle sans hits ne pourrait pas détecter une
divergence de distance. Le jeu dérivé de la fixture a volontairement moins de
hits ; il vérifie surtout le comportement sur la géométrie du prototype.

Le futur micro-banc GPU devra consommer exactement ces rapports : mêmes proxies,
mêmes rayons, même ordre d'insertion, même portée de 900 km. Toute régénération
du jeu doit être archivée sous un nouveau nom, avec nouveau hash.

Le micro-banc a mis en évidence une limite du sampler de production : l'arrêt
anticipé du visiteur BVH n'est pas ordonné globalement par le `near` des
feuilles, si bien qu'un hit plus proche peut être ignoré (rayon 663 de
`synthetique-200` : 10 547,38 m renvoyés contre 9 802,23 m en balayage
exhaustif). Ce comportement est conservé comme référence ; il est détaillé dans
[tiles3d-gpu-microbench.md](tiles3d-gpu-microbench.md).

## Validation

- `npm test` : **246 passed, 0 failed** (dont 2 tests de reproductibilité),
- `npx eslint scripts/tiles3d-cpu-oracle.mjs Specs/Tiles3DOracleSpec.js` : OK,
- deux exécutions consécutives : hashes et distances identiques.
