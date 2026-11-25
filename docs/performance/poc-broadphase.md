# POC GPU d’occlusion — passe 1 conservative

> **Commandes historiques.** L'alias `benchmark:poc-broadphase` a été retiré de
> `package.json`. Ce rapport reste une archive de la campagne close ; aucun banc
> n'est relancé par défaut.

## Statut

Phase 2 du [plan POC](../technical/poc-gpu-occlusion-plan.md) exécutée le
23 novembre 2026. Première implémentation shader du POC : un noyau WebGL2 de
broad phase, **sans aucune décision d’occlusion**.

Référence : commit `d12733a`, tag `reference-pre-poc`.

- Script : `scripts/poc-broadphase.mjs`
- Spec : `Specs/PocBroadPhaseSpec.js`
- Rapport archivé : [`runs/poc-broadphase.json`](runs/poc-broadphase.json)
- Oracle consommé : [`poc-oracle-contract.md`](poc-oracle-contract.md)

## Contrat

La passe 1 reçoit tous les proxies de l’oracle et produit, par rayon :

- un compteur de candidats ;
- un masque de bits de 16 mots 32 bits, soit jusqu’à 512 proxies ;
- **jamais** de classification hit/null, jamais d’arrêt anticipé, jamais de tri
  par distance.

Un candidat est retenu si le rayon traverse la boîte englobante de la sphère du
proxy, élargie de **2 m**. Cette marge vaut plus de 30 ULP float32 à 1 000 km :
elle absorbe les erreurs de représentation sans employer d’arithmétique
double-float. Un faux négatif est une erreur bloquante ; un faux positif est
attendu et sera éliminé par la passe 2.

En cas de dépassement de la capacité de 512 candidats, le contrat impose un
repli CPU explicite. Aucun dépassement ne s’est produit sur les trois jeux.

## Commande

```bash
npm run benchmark:poc-broadphase
```

Variables possibles : `OPEN_SENSOR_POC_ORACLE`,
`OPEN_SENSOR_POC_BROADPHASE_REPORT`, `OPEN_SENSOR_POC_BROADPHASE_RUNS`,
`OPEN_SENSOR_POC_BROADPHASE_WARMUP`, `PLAYWRIGHT_CHROMIUM_EXECUTABLE`.

## Architecture du banc

- Une texture `RGBA32F` 2×N contient les bornes minimale et maximale des boîtes,
  exprimées dans le repère local du premier rayon.
- Une texture `RGBA32F` 2×N contient l’origine locale, la portée maximale et la
  direction de chaque rayon.
- Un vertex par rayon balaye les `uProxyCount` boîtes avec un test de slabs,
  sans sortie anticipée hors de la boucle de proxies.
- La sortie est envoyée en transform feedback `INTERLEAVED_ATTRIBS` : 1 flottant
  de compteur puis 16 flottants de masque, soit 17 flottants par rayon.
- Le miroir CPU `cpuBroadPhaseCandidates()` reproduit le même test. Il sert de
  contrôle dans les specs, indépendamment du navigateur.

## Résultats

| Jeu                     | Proxies | Rayons | Candidats | Faux négatifs | Faux positifs | GPU médian (ms) |
| ----------------------- | ------: | -----: | --------: | ------------: | ------------: | --------------: |
| `synthetique-200`       |     200 |  2 048 |      3862 |             0 |          2767 |            5,70 |
| `synthetique-400-dense` |     400 |  2 048 |      8665 |             0 |          7369 |           13,80 |
| `fixture-derivee-72`    |      72 |  2 048 |      4044 |             0 |          3868 |            3,20 |

Totaux : **16 571 candidats**, **0 faux négatif**, **0 repli**, **14 004 faux
positifs** (84,5 % des candidats). Le taux élevé de faux positifs est attendu :
les boîtes de sphères élargies sont volontairement grossières. Il donne une
borne supérieure du travail de la passe 2.

La construction CPU des textures prend **0,99 ms** en médiane, l’upload **0,10
ms**, et le total GPU médian par jeu est **5,70 ms** (dispatch + `gl.finish()` +
readback). Ces chiffres sont **exploratoires** : le navigateur utilise ANGLE /
Vulkan SwiftShader, exclu de la qualification matérielle.

## Critère de sortie

- zéro faux négatif sur les 6 144 rayons : **OK** ;
- zéro faux négatif du miroir CPU : **OK** ;
- aucun repli nécessaire : **OK** ;
- compteur et masque cohérents pour chaque rayon : **OK** ;
- gain intégré avec rendu Cesium actif : **non évalué**.

## Limites

- La passe 1 ne touche que les proxies 3D Tiles de l’oracle. Les autres familles
  d’occluders devront alimenter la même texture ou une texture équivalente en
  phase 3.
- Le masque 512 proxies suffit aux jeux archivés, mais la règle de repli devra
  être implémentée réellement avant tout scénario plus dense.
- Aucune conclusion de performance matérielle n’est tirée de SwiftShader.
- Les faux positifs ne sont pas des erreurs : ils mesurent le coût que la passe 2
  devra absorber.

## Validation

- `npm run benchmark:poc-broadphase` : critère passe 1 **OK**, rapport archivé.
- `npm test` : **253 passed, 0 failed**, dont 3 specs de la passe 1.
- `npx eslint scripts/poc-broadphase.mjs Specs/PocBroadPhaseSpec.js` : OK.
- `npm run preflight` : OK.
