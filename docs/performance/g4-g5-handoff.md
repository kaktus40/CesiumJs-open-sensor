# Passation — fin de session du 23 novembre 2026 (G4 / G5)

> **Commandes historiques.** Les aliases npm cités ci-dessous (`qualify:*`,
> `review:*`) ont été retirés de `package.json`. Ce rapport reste une archive de
> la campagne close ; aucun banc n'est relancé par défaut.

## Objet

Ce document fixe l’état exact du POC à la fin de la session du 23 novembre 2026
pour que la prochaine session reprenne au même point, sans réinterpréter les
résultats ni réouvrir un seuil. Il est non décisionnel : il ne choisit pas
l’arbitrage encore ouvert entre l’investigation de la divergence visuelle et la
porte G6.

## État de l’arbre

- branche locale : `feat/gpu-occlusion-3dtiles` ;
- HEAD : `26c0219` ; arbre de travail propre ;
- aucun push, aucun merge ; `README.md` non modifié ;
- la signature GPG échoue dans cet environnement : committer avec
  `git -c commit.gpgsign=false commit --no-gpg-sign`.

Commits de cette séquence, du plus ancien au plus récent :

| Commit    | Objet                                                           |
| --------- | --------------------------------------------------------------- |
| `7d34edc` | backend GPU de requête qualifié mais non adopté (G5)            |
| `e579e17` | campagne visuelle G4 archivée avec verdict automatique KO       |
| `be46a81` | revue humaine défavorable de G4                                 |
| `c50a2ea` | capture de revue complémentaire 12 senseurs opaques             |
| `60a7657` | retour favorable sur la lisibilité de la capture complémentaire |
| `26c0219` | document de passation de fin de session                         |

## Reprise du 24 novembre 2026

L’utilisateur a choisi d’**investiguer la divergence visuelle du snapshot 3D
Tiles** avant la porte G6. Le travail démarre par des diagnostics en lecture
seule : aucun changement de production, de protocole, de seuil, de tolérance ni
de résolution sans décision explicite et documentée. Les preuves sont archivées
dans `docs/performance/runs/` ; le suivi est tenu dans
[`../work-log/2026-11-24.md`](../work-log/2026-11-24.md).

## Portes de sortie

| Porte | État                                                                |
| ----- | ------------------------------------------------------------------- |
| G0    | ✅ accord pour modifier `src/`                                      |
| G1    | ✅ oracle révisé vert                                               |
| G2    | ✅ contexte GPU et repli CPU validés                                |
| G3    | ✅ requête globale exacte, 12 scénarios sans écart                  |
| G4    | ❌ critères automatiques KO et revue humaine officielle défavorable |
| G5    | ❌ gain net intégré < 25 % en faveur du candidat GPU                |
| G6    | ouverte : matrice des kernels restants à publier                    |

## Faits figés

- ADR-0015 révision 1 : `d_cpu` est le minimum exhaustif de
  `computeExhaustiveMin`, tolérance `max(1e-3 m, 1e-5 × d_cpu)`, zéro désaccord
  hit/null, gain net intégré ≥ 25 %.
- Seuil G4 arrêté **avant** lecture, le 23 novembre 2026 : PSNR ≥ 30 dB, SSIM ≥
  0,95, au plus 5 % de pixels dont un canal diffère de plus de 10 sur 255.
  Comparaison CPU stabilisé / GPU stabilisé après `globe.tilesLoaded`.
- Matériel : RTX 5060 Laptop GPU, renderer `ANGLE (NVIDIA Corporation, NVIDIA
GeForce RTX 5060 Laptop GPU/PCIe/SSE2, OpenGL 4.5.0)`, WebGL 2, timer
  `EXT_disjoint_timer_query_webgl2`, canvas 1920 × 1080, aucun renderer logiciel.
- G4 officielle, 3D Tiles actifs : PSNR 24,73 dB, SSIM 0,6111, 81,32 % de pixels
  éloignés ; `verdict.automatic` = KO, `gateG4` = KO.
- Témoin sans 3D Tiles : PSNR 107,62 dB, SSIM ~1, 0,00 % de pixels éloignés,
  états `idle` / `idle`, zéro proxy : le harnais est pixel-stable et la divergence
  est localisée au backend du snapshot 3D Tiles.
- G5 : baseline 0,900 ms, contrôle CPU 5 565,300 ms, candidat GPU 5 911,800 ms ;
  gain baseline→candidat −656766,67 %, delta GPU/CPU −6,23 %.
- Résolution interne de rasterisation : 256 × 256, modifiable seulement par
  révision d’ADR.

## Revues humaines

1. Officielle, [`runs/g4/human-review.md`](runs/g4/human-review.md) :
   **défavorable**. Artefacts d’horizon ou de masque de terrain ; palette et
   transparence peu lisibles avec 100 senseurs. Recommandation : pas de
   transparence, ou moins de senseurs.
2. Complémentaire, 12 senseurs opaques,
   [`runs/g4-review-12-opaque/human-review.md`](runs/g4-review-12-opaque/human-review.md)
   : **favorable sur la lisibilité** (« c’est validé pour moi »). Cette aide est
   explicitement **non décisionnelle** : elle ne remplace pas la revue
   défavorable, ne rend pas G4 réussie, n’adopte pas `HIGH` et ne réajuste aucun
   seuil. La page a été ouverte dans Firefox ; les captures sont
   [`review.html`](runs/g4-review-12-opaque/review.html).

Les rapports JSON générés conservent `verdict.humanReview: "en attente"` : les
traces `.md` postérieures font foi pour les revues effectuées.

## Contraintes à respecter

- ne pas réajuster le seuil G4, la tolérance ADR-0015 ni la résolution 256 × 256
  sans décision explicite et documentée ;
- ne pas masquer la divergence ni présenter le témoin ou la capture
  complémentaire comme une réussite de G4 ;
- ne pas activer `_enableQueryRasterGpu` par défaut : le backend de requête est
  exact mais plus lent et reste « en attente » (ADR-0018) ;
- `getTiles3DSampler()` public reste CPU ; aucune méthode publique d’immersion,
  aucune option publique de résolution ;
- CZML retenu : `openSensor_sensor`, `openSensor_model`, `openSensor_manager` ;
  aucun `reset()` / `dispose()` public CZML ;
- aucune assertion e2e dépendante du timing ni du contenu de la première frame ;
  revue humaine et critère visuel automatique conservés ;
- échanges, documentation et commentaires en français.

## Points d’entrée

| Sujet                    | Référence                                                                                                            |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| Dossier d’implémentation | [`../technical/poc-gpu-implementation-dossier.md`](../technical/poc-gpu-implementation-dossier.md)                   |
| Synthèse G4              | [`g4-visual-qualification.md`](g4-visual-qualification.md)                                                           |
| Rapport G4 officiel      | [`runs/g4-visual-qualification.json`](runs/g4-visual-qualification.json)                                             |
| Témoin sans tuiles       | [`runs/g4-visual-qualification-no-tiles.json`](runs/g4-visual-qualification-no-tiles.json)                           |
| Capture complémentaire   | [`runs/g4-visual-review-12-opaque.json`](runs/g4-visual-review-12-opaque.json)                                       |
| Protocole G5 figé        | [`g5-query-protocol.md`](g5-query-protocol.md)                                                                       |
| Verdict G5               | [`runs/g5-query-verdict.json`](runs/g5-query-verdict.json)                                                           |
| ADR-0014                 | [`../decisions/ADR-0014-alignement-horizon-gpu-sur-cpu.md`](../decisions/ADR-0014-alignement-horizon-gpu-sur-cpu.md) |
| ADR-0018                 | [`../decisions/ADR-0018-rasterisation-gpu-requete.md`](../decisions/ADR-0018-rasterisation-gpu-requete.md)           |
| Journal du 23/11         | [`../work-log/2026-11-23.md`](../work-log/2026-11-23.md)                                                             |

Commandes rejouables :

- `npm run qualify:visual:g4` — campagne officielle, échoue sur les seuils ;
- `npm run qualify:visual:g4:witness` — témoin sans 3D Tiles ;
- `npm run review:visual:g4` — capture complémentaire 12 senseurs opaques, non
  décisionnelle ;
- `npm test`, `npm run lint`, `npm run preflight`, `npx prettier --check .`,
  `git diff --check`.

Pièges de l’environnement : utiliser `npm run lint` (pas `npx eslint .`, qui
échoue sur `vite.config.js`) ; le runner local n’a pas `toBeUndefined()` (
utiliser `.toBe(undefined)`) ; ne pas figer `Float64Array` / `Uint8Array` avec
`Object.freeze()`.

## Reprise — ordre conseillé

1. Lire ce document, la synthèse G4 et la fin du dossier d’implémentation ;
   vérifier `git status --short` et `git log --oneline -5`.
2. Faire trancher l’**arbitrage encore ouvert** par l’utilisateur :
   - **investiguer la divergence du snapshot 3D Tiles** : comparer les chemins
     de référence CPU et de candidat GPU, en s’appuyant sur le témoin sans tuiles
     comme point stable ; archiver toute nouvelle preuve dans
     `docs/performance/runs/` avec un rapport daté ; ne rien changer au seuil,
     au protocole ni à la production sans ADR explicite ;
   - **passer à G6** : publier la matrice des kernels restants et leur état, sans
     adoption structurante préjugée ; G4 et G5 restent close sur leur verdict.
3. Après toute modification, rejouer les cinq commandes de validation ci‑dessus.
4. Commiter localement avec la commande GPG désactivée ; ne pas pousser, ne pas
   merger, ne pas toucher `README.md`.

## Note de reprise du 24 novembre 2026

Le tableau « Portes de sortie » et l’« ordre conseillé » ci-dessus décrivent
l’état du 23 novembre. L’utilisateur a depuis tranché l’arbitrage : la divergence
du snapshot 3D Tiles est investiguée en premier et **la porte G6 n’est pas
ouverte**. L’ADR-0019 a été acceptée et implémentée, puis l’ADR-0020 a qualifié
le noyau 3D Tiles sur 736 proxies et 10 240 rayons, avec six exécutions
bit-identiques. Ces preuves restent measure-only.

État courant au 24 novembre : G4 reste KO, G5 reste figée et non atteinte, G6
reste non ouverte, ADR-0014 reste en brouillon, le backend GPU n’est pas adopté
et `_enableQueryRasterGpu` reste `false`. Aucun seuil, aucune tolérance ni aucune
résolution n’a été modifiée. Références :
[`../work-log/2026-11-24.md`](../work-log/2026-11-24.md),
[`../decisions/ADR-0020-exactitude-noyau-3dtiles-ob.md`](../decisions/ADR-0020-exactitude-noyau-3dtiles-ob.md)
et
[`runs/tiles3d-gpu-obb-qualification.md`](runs/tiles3d-gpu-obb-qualification.md).

La qualification s’est depuis étendue à 10 OBB issus du b3dm réel de la fixture
: couverture consolidée de 746 proxies, 12 288 rayons et 9 exécutions
bit-identiques sur 9, sans changer l’état des portes ni le périmètre measure-only.
Rapport :
[`runs/tiles3d-gpu-obb-b3dm-qualification.md`](runs/tiles3d-gpu-obb-b3dm-qualification.md).

Les preuves et les arbitrages restant à trancher sont consolidés dans le
[dossier de décision du 24 novembre](dossier-decision-poc-gpu.md), lui aussi non
décisionnel.

## Questions ouvertes

- Arbitrage non tranché : investigation de la divergence 3D Tiles ou porte G6.
- Cause exacte de la divergence visuelle du snapshot 3D Tiles : non expliquée.
- La validation de la capture complémentaire ne modifie aucun verdict ; toute
  nouvelle lecture en ce sens doit être explicitement décidée et documentée.
