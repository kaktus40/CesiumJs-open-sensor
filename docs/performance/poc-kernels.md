# POC GPU d’occlusion — passe 2 et synthèse `min(t)`

> **Commandes historiques.** L'alias `benchmark:poc-kernels` a été retiré de
> `package.json`. Ce rapport reste une archive de la campagne close ; aucun banc
> n'est relancé par défaut.

## Statut

Phase 3 du [plan POC](../technical/poc-gpu-occlusion-plan.md) exécutée le
23 novembre 2026. Premier enchaînement complet des passes GPU du POC : la passe 1
produit les candidats, un kernel 3D Tiles les évalue, puis une réduction calcule
le minimum global `min(t)`.

Référence : commit `d12733a`, tag `reference-pre-poc`.

- Script : `scripts/poc-kernels.mjs`
- Spec : `Specs/PocKernelsSpec.js`
- Rapport archivé : [`runs/poc-kernels.json`](runs/poc-kernels.json)
- Passe 1 réutilisée : [`poc-broadphase.md`](poc-broadphase.md)

## Contrat

Chaque kernel produit, par rayon, un quadruplet `(t, type, id, candidats)` avec
`t > 0` pour un hit. La synthèse finale applique `min(t)` sur tous les kernels,
**sans arrêt anticipé**. Le type `2` est réservé à 3D Tiles ; les autres familles
d’occluders sont à implémenter.

Le noyau 3D Tiles enchaîne deux tests :

1. intersection sphère, avec l’inverse de l’OBB calculé côté CPU et stocké en
   texture float32 ;
2. intersection OBB unité dans le repère local du proxy.

Seuls les proxies proposés par la passe 1 sont évalués. Le nombre de candidats
est renvoyé pour mesurer le travail réellement effectué.

## Commande

```bash
npm run benchmark:poc-kernels
```

Variables possibles : `OPEN_SENSOR_POC_ORACLE`,
`OPEN_SENSOR_POC_KERNEL_REPORT`, `OPEN_SENSOR_POC_KERNEL_RUNS`,
`OPEN_SENSOR_POC_KERNEL_WARMUP`, `PLAYWRIGHT_CHROMIUM_EXECUTABLE`.

## Architecture du banc

Trois programmes WebGL2 chaînés, chacun avec transform feedback
`INTERLEAVED_ATTRIBS` :

| Programme       | Entrées                                     | Sortie                                         |
| --------------- | ------------------------------------------- | ---------------------------------------------- |
| Passe 1         | boîtes (unité 0), rayons (1)                | compteur + masque 512 bits, 17 flottants/rayon |
| Kernel 3D Tiles | rayons (1), masques (2), paramètres OBB (3) | `(t, type, id, candidats)`                     |
| Réduction       | sorties des kernels (unités 5 à 8)          | `(t, type, id)`                                |

Les textures d’entrée sont ré-liées explicitement à chaque exécution : la
texture de réduction occupe les unités 5 à 8 et ne peut écraser les entrées de la
passe 1 entre deux runs. Chaque étape GPU vérifie `gl.getError()` et lève une
erreur plutôt que de publier un résultat vide.

Deux comparaisons sont publiées :

- contre l’**oracle ADR-0015**, qui conserve l’arrêt anticipé du visiteur CPU ;
- contre un **minimum exhaustif CPU sans arrêt**, référence géométrique
  indépendante.

## Résultats

| Jeu                     | Rayons | Oracle hit/null | Oracle distance | IDs | Exhaustif hit/null | Exhaustif distance | Pipeline médian |
| ----------------------- | -----: | --------------: | --------------: | --: | -----------------: | -----------------: | --------------: |
| `synthetique-200`       |  2 048 |               0 |              12 |  12 |                  0 |                  0 |         1,60 ms |
| `synthetique-400-dense` |  2 048 |               0 |             131 | 131 |                  0 |                  0 |         2,40 ms |
| `fixture-derivee-72`    |  2 048 |               0 |               3 |   3 |                  0 |                  0 |         3,40 ms |

Totaux sur 6 144 rayons :

- **0 divergence de classification** avec l’oracle et avec le minimum
  exhaustif ;
- **0 divergence de distance** avec le minimum exhaustif ; erreur absolue max
  `0,00248 m`, dans la tolérance ADR-0015 ;
- **146 divergences de distance** avec l’oracle, accompagnées des 146 mêmes
  divergences d’identifiant ; écart maximum `3 510,76 m` ;
- pipeline GPU médian **2,40 ms** par jeu, upload **0,10 à 0,30 ms**.

### Pourquoi l’oracle diverge

Le visiteur CPU de référence s’arrête sur le premier hit rencontré dans son
ordre de traversée, qui n’est pas l’ordre spatial. La synthèse GPU calcule le
Minimum réel sur tous les candidats. Lorsque plusieurs proxies intersèctent un
rayon, l’oracle renvoie donc un occluder plus lointain. Les 146 divergences de
distance et d’identifiant sont exactement ces cas : **classification identique,
choix d’occluder différent**. Elles sont publiées telles quelles, sans modifier
l’oracle ni masquer l’écart, conformément à la décision de ne pas corriger
silencieusement le visiteur.

Ce résultat confirme la divergence structurelle déjà documentée entre la
sémantique d’arrêt anticipé de l’ADR-0015 et une synthèse `min(t)` globale. Il
devra être arbitré explicitement dans une ADR avant toute adoption.

## Critère de sortie

- réduction `min(t)` exécutée sur tous les candidats : **OK** ;
- zéro divergence de classification : **OK** ;
- zéro divergence de distance contre le minimum exhaustif : **OK** ;
- divergences oracle documentées : **OK** ;
- gain intégré avec rendu Cesium actif : **non évalué** ;
- construction de V et variantes de `ViewOf` : **phase 4**.

## Limites

- Un seul kernel est implémenté : 3D Tiles. Ellipsoïde, OBB générique,
  cylindre, plan, triangles de mur et terrain/horizon restent à écrit.
- Les paramètres de kernel sont en float32 ; les temps ne couvrent ni la
  construction de V, ni le readback vers l’API publique, ni le rendu Cesium.
- Les temps sont **exploratoires** : ANGLE / Vulkan SwiftShader, exclu de la
  qualification matérielle.
- Le gain intégré ≥ 25 % sur `tiles3d` à 500 senseurs reste non mesuré.

## Validation

- `npm run benchmark:poc-kernels` : critère phase 3 **OK**, rapport archivé.
- `npm test` : **256 passed, 0 failed**, dont 3 specs de la phase 3.
- `npx eslint scripts/poc-kernels.mjs Specs/PocKernelsSpec.js` : OK.
