# POC GPU d’occlusion — variantes `ViewOf`

> **Commandes historiques.** L'alias `benchmark:poc-view-variants` a été retiré de
> `package.json`. Ce rapport reste une archive de la campagne close ; aucun banc
> n'est relancé par défaut.

## Statut

Phase 5 du [plan POC](../technical/poc-gpu-occlusion-plan.md) exécutée le
23 novembre 2026. Les deux variantes (`ViewOf` synchrone sur snapshot N-1 et
`Promise` explicite) sont comparées sur les métriques demandées. Aucune variante
n’est adoptée.

Référence : commit `d12733a`, tag `reference-pre-poc`.

- Script : `scripts/poc-view-variants.mjs`
- Spec : `Specs/PocViewVariantsSpec.js`
- Rapport archivé : [`runs/poc-view-variants.json`](runs/poc-view-variants.json)
- Contrats éprouvés en phase 4 : [`poc-view-contracts.md`](poc-view-contracts.md)

## Commande

```bash
npm run benchmark:poc-view-variants
```

Variables possibles : `OPEN_SENSOR_POC_ORACLE`,
`OPEN_SENSOR_POC_VIEW_REPORT`, `OPEN_SENSOR_CPU_SCENARIOS`,
`OPEN_SENSOR_VISIBILITY_REPORT`, `OPEN_SENSOR_POC_VARIANTS_REPORT`.

## Protocole

- Les trois scénarios CPU de référence à 500 senseurs (`reference`, `terrain`,
  `tiles3d`) sont relus depuis le banc CPU archivé. Ils servent de contexte, pas
  de mesure intégrée.
- La latence jusqu’à la réponse est mesurée sur **500 snapshots indépendants**,
  12 requêtes par senseur, soit 6 000 vues par exécution et 3 exécutions. Le
  banc est CPU pur : aucun navigateur, aucune assertion de timing.
- Le nombre de synchronisations est **modélisé** : trois `gl.finish()` par passe
  du pipeline GPU, un readback complet par publication pour le snapshot, un
  readback groupé pour la variante `Promise`.
- La complexité d’intégration est estimée par le nombre de sites d’appel
  synchrone existants dans `Specs/` et `src/`.
- La cohérence est reprise de la phase 4 : zéro écart V/GPU et zéro écart
  requête/GPU.

## Scénarios CPU à 500 senseurs

| Scénario    | Médiane (ms) |  Rayons | Appels sampler 3D Tiles | Temps sampler 3D Tiles (ms) |
| ----------- | -----------: | ------: | ----------------------: | --------------------------: |
| `reference` |     1 012,43 | 148 500 |                       0 |                           0 |
| `terrain`   |     1 090,02 | 148 500 |                       0 |                           0 |
| `tiles3d`   |     1 615,35 | 148 500 |                 148 500 |                      582,91 |

Le banc `visibility` archivé donne 0,09 ms médianes pour 500 appels de
`viewOf()`, soit 0,18 µs par senseur, sans occulteur supplémentaire. Aucune de
ces valeurs ne mesure le pipeline POC avec rendu Cesium actif.

## Comparaison des variantes

| Métrique                            |                    Snapshot N-1 |                                             `Promise` explicite |
| ----------------------------------- | ------------------------------: | --------------------------------------------------------------: |
| Latence médiane jusqu’à la réponse  |                         2,36 ms |                                                         8,79 ms |
| Sites d’appel synchrones conservés  |                              34 |                                                               0 |
| Synchronisations GPU/CPU modélisées |                           2 000 |                                                           1 501 |
| Écarts de cohérence V/`viewOf()`    |                               0 |                                                               0 |
| Fraîcheur exposée                   |    version, `stale`, `inFlight` |                 `getFreshness()` + résolution après publication |
| Intégration                         | API conservée, ajout d’un champ | migration des 34 appelants, visualizers et `getSensorsSeeing()` |

La variante `Promise` réduit les synchronisations modélisées de 499 sur 500
senseurs, mais sa latence mesurée est environ 3,7 fois supérieure dans ce
banc CPU : l’attente de publication et les microtasks dominent. Le gain potentiel
en synchronisations n’est donc pas transformé en gain de latence ici.

Les 34 sites d’appel synchrone se trouvent dans les specs ; `src/` n’en contient
aucun directement. La variante `Promise` devrait néanmoins migrer les
visualizers et le chemin `getSensorsSeeing()`, qui consomment les mêmes résultats
sans appeler directement `viewOf()` dans ce décompte.

## Recommandation conditionnelle

Le banc recommande **le snapshot N-1 avec version de fraîcheur**, pour trois
raisons mesurées : latence plus faible (2,36 ms contre 8,79 ms), conservation de
l’API synchrone et cohérence sans écart. Cette recommandation est
**conditionnelle** : elle ne constitue ni une adoption ni une modification de
`src/`.

Inconvénients explicites :

- `viewOf()` peut renvoyer la version N-1 pendant une mise à jour ; l’appelant
  doit examiner `stale` et `inFlight` ;
- une désynchronisation entre V rendu et `viewOf()` reste possible pendant la
  fenêtre de publication ;
- le gain intégré avec rendu Cesium actif n’est pas mesuré.

La variante `Promise` redevient préférable si le banc matériel montre que la
réduction des synchronisations compense sa latence, ou si l’exigence de
cohérence stricte l’emporte sur la stabilité de l’API. Ce basculement devra être
écrit dans une ADR explicite, pas déduit d’une intuition.

## Critère de sortie

- recommandation produite avec ses inconvénients : **OK** ;
- aucune variante imposée par avance : **OK** ;
- cohérence V/`viewOf()` sans écart pour les deux : **OK** ;
- impact sur `getSensorsSeeing()`, visualizers et specs documenté : **OK** ;
- gain intégré ≥ 25 % : **non évalué** (phase 6).

## Limites

- La latence porte sur des snapshots partageant la même géométrie de V ; elle
  mesure le coût des contrats, pas le coût de calcul des 500 volumes.
- Le décompte des synchronisations est un modèle, pas une instrumentation du
  pilote GPU.
- SwiftShader reste exploratoire et exclu de la qualification matérielle.
- Aucune variante n’est intégrée au dépôt principal ; aucune ADR n’est modifiée.

## Validation

- `npm run benchmark:poc-view-variants` : rapport archivé, recommandation
  conditionnelle au snapshot.
- `npm test` : **262 passed, 0 failed**, dont 3 specs de la phase 5.
- `npx eslint scripts/poc-view-variants.mjs Specs/PocViewVariantsSpec.js` : OK.
