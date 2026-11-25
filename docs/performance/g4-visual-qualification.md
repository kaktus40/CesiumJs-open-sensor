# G4 — campagne visuelle de la nouvelle référence `HIGH`

> **Commandes historiques.** L'alias `review:visual:g4` a été retiré de
> `package.json`. Ce rapport reste une archive de la campagne close ; aucun banc
> n'est relancé par défaut.

## Statut

Campagne officielle exécutée le 23 novembre 2026 sur matériel NVIDIA, avec rendu
Cesium actif et fixture 3D Tiles locale active. Le seuil a été arrêté **avant**
toute lecture de métrique, le même jour, par reprise explicite de l’ADR-0012 dans
le cadre de l’ADR-0014 et de l’ADR-0015.

**Verdict automatique : KO.** La référence CPU `HIGH` et la candidate GPU
`HIGH` sont archivées, mais les trois critères ne sont pas satisfaits
simultanément. La revue humaine a été effectuée le 23 novembre 2026 et est
**défavorable** : artefacts d’horizon ou de masque de terrain, palette et
transparence peu lisibles avec 100 senseurs. Elle ne compense pas les critères
automatiques. Aucune adoption, aucun ajustement de seuil, de résolution ou de
tolérance n’est prononcé.

| Seuil figé avant lecture | Valeur |
| ------------------------ | ------ |
| PSNR minimum             | 30 dB  |
| SSIM minimum             | 0,95   |
| Pixels éloignés maximum  | 5 %    |

Un pixel est compté comme éloigné lorsqu’au moins un canal diffère de plus de
10 sur 255. Les trois critères doivent passer ensemble.

## Rapports et captures

- Campagne officielle :
  [`runs/g4-visual-qualification.json`](runs/g4-visual-qualification.json) ;
- page de revue humaine : [`runs/g4/review.html`](runs/g4/review.html) ;
- trace de la revue effectuée : [`runs/g4/human-review.md`](runs/g4/human-review.md) ;
- référence CPU : [`runs/g4/reference-cpu.png`](runs/g4/reference-cpu.png) ;
- candidat GPU : [`runs/g4/candidate-gpu.png`](runs/g4/candidate-gpu.png) ;
- témoin sans 3D Tiles :
  [`runs/g4-visual-qualification-no-tiles.json`](runs/g4-visual-qualification-no-tiles.json)
  et [`runs/g4-no-tiles/review.html`](runs/g4-no-tiles/review.html) ;
- capture complémentaire de revue, 12 senseurs opaques :
  [`runs/g4-visual-review-12-opaque.json`](runs/g4-visual-review-12-opaque.json),
  [`runs/g4-review-12-opaque/review.html`](runs/g4-review-12-opaque/review.html)
  et [`runs/g4-review-12-opaque/human-review.md`](runs/g4-review-12-opaque/human-review.md).

Le banc est `scripts/qualify-visual-g4.mjs`, exposé par `npm run
qualify:visual:g4`. Le témoin est rejouable avec `npm run
qualify:visual:g4:witness`. La capture de revue complémentaire est rejouable avec
`npm run review:visual:g4`.

## Protocole

Le banc ouvre deux pages séparées dans le même navigateur matériel, en
1920 × 1080, `devicePixelRatio = 1`, `resolutionScale = 1`, `renderQuality =
"HIGH"` et boucle de rendu Cesium pilotée explicitement. Pour la référence CPU,
une interception Playwright du module interne `src/core/GpuComputeContext.js`
remplace la création du contexte WebGL2 par un repli CPU. Ce patch existe
uniquement dans le banc : aucune modification de production, aucune option
publique et aucun impact sur le WebGL utilisé par Cesium.

Chaque page attend successivement :

1. le chargement de la scène et des 100 senseurs ;
2. `tiles3dReady` et la présence d’un proxy 3D Tiles pour la campagne officielle ;
3. `globe.tilesLoaded` ;
4. l’immobilité de la caméra, sans délai fixe ;
5. deux observations consécutives de la même version de maillage.

Aucune assertion ne porte sur le temps d’exécution ni sur le contenu de la
première frame. Les métriques sont calculées dans le navigateur à partir des deux
canvas stabilisés.

## Matériel et validité du banc

| Élément                | Valeur observée                                                                          |
| ---------------------- | ---------------------------------------------------------------------------------------- |
| Renderer               | `ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 5060 Laptop GPU/PCIe/SSE2, OpenGL 4.5.0)` |
| WebGL 2                | disponible                                                                               |
| Timer GPU              | `EXT_disjoint_timer_query_webgl2` disponible                                             |
| Renderer logiciel      | absent ; SwiftShader, llvmpipe et équivalents rejetés                                    |
| Canvas                 | 1920 × 1080                                                                              |
| Proxy 3D Tiles         | 1 sur la référence, 1 sur la candidate                                                   |
| État backend référence | `unavailable` (`WebGL2 indisponible : repli CPU.`)                                       |
| État backend candidat  | `available`                                                                              |
| Erreurs de page        | aucune des deux côtés                                                                    |

Tous les contrôles de protocole sont verts : matériel NVIDIA, WebGL 2, timer,
patch CPU effectif, états backend conformes, proxy 3D Tiles présent des deux
côtés, absence d’erreur de page. Seul le contrôle `automaticThresholds` est rouge.

## Résultats de la campagne officielle

| Métrique        | Mesure   | Seuil   | Résultat |
| --------------- | -------- | ------- | -------- |
| PSNR            | 24,73 dB | ≥ 30 dB | échec    |
| SSIM            | 0,6111   | ≥ 0,95  | échec    |
| Pixels éloignés | 81,32 %  | ≤ 5 %   | échec    |

La comparaison porte sur 2 073 600 pixels. Les valeurs non arrondies sont
archivées dans le rapport JSON : PSNR `24.731229099866525` dB, SSIM
`0.6110564413076706`, pixels éloignés `81.31582754629629 %`.

Le verdict `gateG4` est `KO`. La revue humaine est explicitement en attente dans
le rapport et dans la page `review.html`.

## Témoin de stabilité sans 3D Tiles

Un second passage, sans fixture 3D Tiles (`?tiles3d=0`), donne les résultats
suivants :

| Métrique        | Mesure          | Interprétation                |
| --------------- | --------------- | ----------------------------- |
| PSNR            | 107,62 dB       | banc pixel-stable             |
| SSIM            | ~1,0000         | banc pixel-stable             |
| Pixels éloignés | 0,00 %          | aucune différence mesurée     |
| Proxy 3D Tiles  | 0 / 0           | aucun snapshot GPU attendu    |
| États backend   | `idle` / `idle` | aucun pipeline 3D Tiles actif |

Ce témoin est **non décisionnel** : son verdict `gateG4` indique « non applicable
— témoin sans 3D Tiles ». Il montre que la caméra, la stabilisation du maillage,
la résolution et le harnais de comparaison ne produisent pas l’écart observé dans
la campagne officielle. La divergence est localisée au changement de backend du
snapshot 3D Tiles entre la référence CPU et la candidate GPU. Ce résultat ne doit
pas être lu comme une réussite de G4.

## Revue humaine

La revue s’est faite sur [`runs/g4/review.html`](runs/g4/review.html), qui affiche
les deux captures côte à côte et les trois métriques. Elle est archivée dans
[`runs/g4/human-review.md`](runs/g4/human-review.md).

L’observation est défavorable : artefacts d’horizon ou de masque de terrain, et
palette / transparence des 100 volumes peu lisibles pour un humain. L’utilisateur
recommande de ne pas utiliser de transparence, ou de réduire le nombre de
senseurs pour la revue. Ces recommandations concernent la lisibilité de la revue ;
elles ne modifient ni le seuil arrêté avant lecture, ni la campagne officielle,
ni la production à ce stade.

La revue humaine ne remplace ni les métriques ni l’oracle, conformément à
l’ADR-0014. Avec les critères automatiques actuels, la porte G4 reste KO.

## Capture complémentaire de revue — 12 senseurs opaques

À la suite de cette revue défavorable, une capture complémentaire a été produite
pour améliorer la lisibilité : 12 senseurs (`?pylons=12`) et volumes opaques avec
une palette Okabe-Ito contrastée, 3D Tiles actifs. La réduction du nombre de
senseurs et le remplacement de la couleur sont appliqués **uniquement dans le
navigateur par le banc** (`scripts/qualify-visual-g4.mjs`, via `page.route`) :
aucun changement de production, aucune option publique, aucune modification du
rapport officiel ni du seuil figé. La résolution, la stabilisation et le protocole
restent identiques à la campagne officielle.

| Élément             | Valeur observée                         |
| ------------------- | --------------------------------------- |
| Senseurs            | 12 / 12                                 |
| Volumes             | opaques (alpha 0,92), palette Okabe-Ito |
| 3D Tiles            | actifs, proxy 1 / 1                     |
| PSNR                | 17,88 dB                                |
| SSIM                | 0,2368                                  |
| Pixels éloignés     | 89,87 %                                 |
| Verdict automatique | KO                                      |
| `gateG4`            | non applicable — revue complémentaire   |

Les contrôles de protocole sont verts, y compris le nombre de senseurs et
l’opacité forcée. Les trois métriques sont enregistrées à titre indicatif :
cette capture n’est **pas décisionnelle** et ne remplace pas la campagne
officielle. Elle ne doit pas être lue comme une réussite de G4, ni comme une
réouverture du seuil ou du protocole. La page
[`runs/g4-review-12-opaque/review.html`](runs/g4-review-12-opaque/review.html) a
été ouverte dans Firefox pour un retour humain. L’utilisateur a validé cette
capture complémentaire pour lui (« c’est validé pour moi ») : le retour est
favorable sur sa lisibilité, sans précision supplémentaire sur les artefacts
d’horizon ou de masque de terrain. La trace est archivée dans
[`runs/g4-review-12-opaque/human-review.md`](runs/g4-review-12-opaque/human-review.md).

Cette validation ne remplace pas la revue officielle défavorable, ne rend pas la
porte G4 réussie, n’adopte pas la référence `HIGH` et ne réajuste ni le seuil, ni
la tolérance, ni la résolution.

## Décision

- le seuil figé le 23 novembre 2026 n’est pas réajusté après lecture ;
- la référence CPU `HIGH` et la candidate GPU sont conservées telles quelles ;
- aucun changement de production n’est appliqué pour masquer la divergence ;
- la porte G4 est KO sur les critères automatiques, avec une revue humaine
  défavorable ;
- l’arbitrage reste ouvert entre l’investigation de la divergence du snapshot
  3D Tiles et la porte G6 (matrice des kernels restants).
