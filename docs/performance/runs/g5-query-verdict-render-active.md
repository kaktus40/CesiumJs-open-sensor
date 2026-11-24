# G5 — requalification avec rendu Cesium actif

## Décision et périmètre

À la demande explicite de l’utilisateur du 24 novembre 2026, le gain G5 est
requalifié avec rendu Cesium actif. Le protocole figé le 23 novembre demeure
inchangé : 500 senseurs, cible ellipsoïde, occulteur opaque, 1920 × 1080, trois
exécutions, renderer NVIDIA, résolution interne 256 × 256, tolérance ADR-0015
révision 1 et seuil d’adoption ≥ 25 %. Le rendu est actif dans les deux chemins
et reste exclu comme poste commun, conformément à la méthodologie gelée ; aucun
dénominateur ni seuil n’est réécrit après lecture.

Aucun backend n’est adopté. Le drapeau interne `_enableQueryRasterGpu` reste
`false` hors qualification et `getTiles3DSampler()` reste CPU. G4 reste KO, G6
reste non ouverte et l’ADR-0018 reste en attente.

## Exactitude avant lecture

Le banc `scripts/qualify-query-gpu.mjs` est rejoué en mode matériel avec un
rapport séparé, avant tout calcul de gain :

- 12 scénarios, dont 7 volumiques ;
- 6 senseurs réellement traités par le GPU ;
- 0 écart GPU/CPU et 0 écart GPU/oracle ;
- `accepted: true`.

Rapport :
[`visibility-query-gpu-qualification-render-active.json`](visibility-query-gpu-qualification-render-active.json).

## Matériel

- renderer : `ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 5060 Laptop
GPU/PCIe/SSE2, OpenGL 4.5.0)` ;
- WebGL 2 et `EXT_disjoint_timer_query_webgl2` disponibles ;
- canvas effectif 1920 × 1080, Cesium 1.147.0, Chromium en mode matériel avec
  `--ozone-platform=x11` ;
- aucun SwiftShader, llvmpipe ou renderer logiciel.

## Résultats à 500 senseurs

| Poste                              | Rapport                                                | Médiane      | Min          | Max          |
| ---------------------------------- | ------------------------------------------------------ | ------------ | ------------ | ------------ |
| Baseline ancienne requête un-rayon | `query-benchmark-baseline-hardware-render-active.json` | 2,800 ms     | 0,900 ms     | 110,900 ms   |
| Contrôle CPU de la requête exacte  | `query-benchmark-hardware-render-active.json`          | 5 554,600 ms | 5 551,700 ms | 5 555,700 ms |
| Candidat rasterisation GPU         | `query-benchmark-gpu-hardware-render-active.json`      | 5 882,800 ms | 5 876,300 ms | 5 923,500 ms |

La médiane baseline diffère de celle du 23 novembre (0,900 ms) parce que la
distribution des trois exécutions est différente ; l’échantillon contient une
valeur froide à 110,900 ms. Le protocole exigeant la médiane de trois mesures,
le chiffre est publié tel quel, sans écartement de la valeur froide ni ajustement
ultérieur.

| Mesure                             | Résultat       |
| ---------------------------------- | -------------- |
| Gain baseline → candidat           | −210 000,00 %  |
| Gain baseline → contrôle CPU exact | −198 278,57 %  |
| Delta GPU/CPU                      | −5,91 %        |
| Seuil ≥ 25 %                       | ❌ non atteint |
| Exactitude GPU qualifiée           | ✅             |
| Backend adopté                     | ❌             |

À 500 senseurs, le candidat produisait 30 350 633 candidats GPU, avec 6,3 ms de
dispatch, 20,9 ms de synchronisation et 981,0 ms de readback. La conclusion du
23 novembre est confirmée : le gain du sampler isolé n’est pas transposable, le
coût intégré reste dominé par le readback et le résidu CPU, et l’early-exit CPU
échantillonne déjà trop peu de directions pour que la passe conservative GPU
apporte un bénéfice net.

Rapport consolidé :
[`g5-query-verdict-render-active.json`](g5-query-verdict-render-active.json).

## Ce qui reste figé

- G4 : ❌ KO sur la campagne officielle du 23 novembre, aucune nouvelle prise.
- G5 : ❌ négative sur les deux campagnes, sans adoption du backend.
- G6 : non ouverte.
- ADR-0014 : brouillon, non implémentée.
- ADR-0018 : en attente ; seule une révision formelle peut modifier ce statut.
- Aucune assertion e2e de timing ni de première frame n’a été ajoutée.
