# Micro-banc WebGL2 indépendant du sampler 3D Tiles (ADR-0015)

## Statut

Micro-banc **measure-only exécuté le 23 novembre 2026**, sans aucune modification de `src/`. Un contexte WebGL2 indépendant de Cesium a été créé dans un onglet Chromium nu ; il exécute le sampler 3D Tiles par transform feedback sur les trois jeux de l'oracle CPU.

Deux variantes ont été mesurées : d'abord une arithmétique `float32`, puis une arithmétique **double émulée en double-float** (deux `float32` par valeur) retenue pour la suite annoncée. Le rapport archivé correspond à cette seconde variante.

Rapport archivé : [`tiles3d-gpu-microbench.json`](runs/tiles3d-gpu-microbench.json). Script : `scripts/tiles3d-gpu-microbench.mjs`. Commande : `npm run benchmark:tiles3d-gpu`.

**Résultat final : oracle échoué.** Le double-float supprime les désaccords de classification mais laisse **58 divergences de distance sur 6 144 rayons**. Sous SwiftShader, le gain isolé du sampler devient négatif (-58,2 %). Aucune implémentation GPU n'est engagée.

## Protocole

- Les proxies, rayons, distances CPU et l'ordre d'insertion sont lus tels quels dans [`tiles3d-cpu-oracle.json`](runs/tiles3d-cpu-oracle.json) ; aucune tolérance n'a été ajustée après lecture.
- Les coordonnées ECEF sont translatées en double par rapport à l'origine du premier rayon, puis chaque composante locale est encodée en paire haute/basse avant upload en `RGBA32F`. Le noyau n'utilise que des opérations double-float (`dfAdd`, `dfSub`, `dfMul`, `dfDiv`, `dfSqrt`), sans FMA.
- Le BVH de production est reconstruit avec `createAabbTree()` dans l'ordre d'insertion archivé, sérialisé en textures, puis rejoué dans le vertex shader : pile bornée, tri par `near`, arrêt anticipé du visiteur. Un vertex traite un rayon ; la sortie est capturée par transform feedback.
- Le rasterizer est désactivé ; aucun framebuffer n'est rendu. Le rendu Cesium n'est pas présent dans ce banc.
- Cinq exécutions mesurées par jeu, plus une exécution d'échauffement exclue. Le rapport contient séparément l'upload, le dispatch, `gl.finish()`, le readback, l'horloge GPU `EXT_disjoint_timer_query_webgl2` et les divergences hit/null et distance.

Critères figés avant lecture, identiques à l'ADR-0015 :

- zéro désaccord de classification hit / pas de hit ;
- `|d_gpu - d_cpu| ≤ max(1e-3 m, 1e-5 × d_cpu)` ;
- gain net intégré ≥ 25 % avec rendu Cesium actif — **non mesuré ici**.

## Résultats (double-float)

| Jeu                     | Rayons | Divergences classification | Divergences distance | CPU médian | GPU médian (total) |
| ----------------------- | -----: | -------------------------: | -------------------: | ---------: | -----------------: |
| `synthetique-200`       |  2 048 |                          0 |                   11 |    6,39 ms |            9,10 ms |
| `synthetique-400-dense` |  2 048 |                          0 |                   47 |    6,23 ms |            8,80 ms |
| `fixture-derivee-72`    |  2 048 |                          0 |                    0 |    1,48 ms |            4,40 ms |

Total : **58 divergences de distance sur 6 144 rayons**, zéro divergence de classification. Le pire écart absolu atteint 3 510,75 m pour une tolérance de 0,099 m ; le pire rapport erreur/tolérance est 48 898. Le jeu dérivé de la fixture respecte la tolérance (écart maximal/tolérance 0,0046).

Le gain du sampler isolé est **négatif** dans cet environnement : les médianes agrégées sont 14,10 ms côté CPU contre 22,30 ms côté GPU, soit -58,2 %. La variante `float32` avait montré un gain brut de 18 % à 46 %, mais 44 divergences de distance ; le double-float supprime l'avantage mesuré sans satisfaire l'oracle. Aucun de ces deux gains isolés ne qualifie le critère intégré de l'ADR-0015.

Environnement : Chromium Playwright 1255, ANGLE/Vulkan SwiftShader, WebGL 2.0, timer query disponible, 5 exécutions par jeu. Le coût mesuré est dominé par `getBufferSubData` : le dispatch et `gl.finish()` restent proches de la résolution de `performance.now()`. La qualification matérielle de l'ADR-0015 exclut explicitement SwiftShader.

## Causes identifiées

### 1. Arrêt anticipé non global du BVH CPU

Le visiteur CPU s'arrête quand `near >= closest`, mais l'ordre de traversal est ordonné par le `near` des nœuds, pas par le `near` global des feuilles. Un hit plus proche peut donc être ignoré. Exemple sur `synthetique-200`, rayon 663 : le sampler de production renvoie 10 547,38 m alors qu'un balayage exhaustif des proxies donne 9 802,23 m.

Un noyau GPU qui calculerait le vrai premier hit divergerait donc de l'oracle. Le micro-banc rejoue fidèlement le BVH CPU, y compris cette limite, car le CPU est la référence fonctionnelle de l'ADR-0015.

### 2. Décisions de visiteur sensibles à environ 1e-12 m

Le rejeu double-float rapproche les distances calculées de doubles JavaScript, mais ne les rend pas bit-à-bit identiques. Sur `synthetique-200`, rayon 50, le CPU visite d'abord le proxy 126 (`near ≈ 6027,854761294324 m`), calcule sa distance raffinée (`≈ 6027,854761294325 m`), puis poursuit vers le proxy 101 (`near ≈ 4889,776712219858 m`) parce que `near < closest` par environ 1e-12 m. Il renvoie finalement 4 889,78 m.

Le noyau double-float inverse cette comparaison sur le proxy 126 : l'écart entre le `near` de la boîte et la distance raffinée est d'environ 4e-11 m dans l'autre sens. Il s'arrête donc trop tôt et renvoie environ 6 027,85 m. La classification reste correcte ; c'est la décision d'arrêt, et donc la distance retenue, qui divergent.

Deux epsilons ont été essayés sans modifier l'oracle : +1e-3 m et +1e-9 m sur la comparaison d'arrêt. Ils font continuer le GPU là où le CPU s'arrête et produisent respectivement 12 et 88 divergences de distance, contre 58 sans epsilon. Aucun des deux n'est retenu : corriger l'arrêt par un seuil ad hoc modifierait la sémantique de référence sans la déclarer.

### 3. Banc non intégré

Le readback domine le coût total sur SwiftShader. Le gain brut du noyau ne dit rien du gain intégré exigé par l'ADR-0015, qui inclut création/soumission GPU, synchronisation, upload du résultat N-1, consommation par `viewOf()` et rendu Cesium actif. Ce critère reste non évalué.

## Décision

La voie double-float measure-only, choisie après le premier échec `float32`, est **épuisée et non retenue** : elle échoue à l'oracle et augmente le coût isolé dans l'environnement mesuré. Aucune modification de `src/`, aucune activation automatique, aucune réouverture effective de `viewOf()` / V ou `HIGH` n'a été faite. L'ADR-0015 n'est pas adoptée en l'état.

La suite nécessite un arbitrage explicite : réviser l'oracle et la sémantique du visiteur, ou clore la piste. Le banc matériel avec rendu Cesium actif n'est pas lancé tant que l'oracle échoue.

## Validation du banc

- `npm run benchmark:tiles3d-gpu` : exécuté, rapport double-float archivé, oracle échoué.
- `npx prettier --check .`, `npx eslint` et `node --check` sur le script : OK.
- `npm test` : 246 tests unitaires, 0 échec ; l'oracle CPU reste reproductible.
- `git diff --check` : OK.
