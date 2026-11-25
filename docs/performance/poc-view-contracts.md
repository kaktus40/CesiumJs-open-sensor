# POC GPU d’occlusion — publication de V et contrats `ViewOf`

> **Commandes historiques.** L'alias `benchmark:poc-view-contracts` a été retiré
> de `package.json`. Ce rapport reste une archive de la campagne close ; aucun
> banc n'est relancé par défaut.

## Statut

Phase 4 du [plan POC](../technical/poc-gpu-occlusion-plan.md) exécutée le
23 novembre 2026. Deux stratégies de publication et deux contrats `ViewOf` sont
éprouvés sur le pipeline GPU des phases 2 et 3.

Référence : commit `d12733a`, tag `reference-pre-poc`.

- Script : `scripts/poc-view-contracts.mjs`
- Spec : `Specs/PocViewContractsSpec.js`
- Rapport archivé : [`runs/poc-view-contracts.json`](runs/poc-view-contracts.json)
- Pipeline GPU réutilisé : [`poc-kernels.md`](poc-kernels.md)

## Stratégies éprouvées

| Stratégie | Publication                                                                  | Consommation                                                               |
| --------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| **A**     | readback complet des `t`, construction CPU de V, snapshot immuable versionné | `viewOf()` synchrone sur le dernier snapshot complet                       |
| **B**     | données réduites maintenues côté GPU                                         | `viewOf()` retourne une `Promise` ; seul le résultat des requêtes est relu |

Dans les deux cas, une mise à jour en cours reste invisible. Le magasin
n'expose qu'un snapshot complet : `viewOf()` ne peut jamais lire un maillage
partiellement construit. Chaque résultat porte `currentVersion`,
`snapshotVersion`, `stale` et `inFlight`.

### Contrat A — snapshot N-1

Pendant une mise à jour, `viewOf()` renvoie la version N-1 avec
`stale: true` et `inFlight: true`. La version courante annoncée est déjà N. Le
snapshot est immuable : une publication ultérieure ne modifie pas le résultat
déjà obtenu.

### Contrat B — `Promise` explicite

`viewOf()` retourne une promesse fournie par la bibliothèque. Elle ne se résout
qu'après la publication complète de toutes les mises à jour en cours. Un
`getFreshness()` synchrone reste disponible pour les appelants qui veulent
décider sans attendre.

## Commande

```bash
npm run benchmark:poc-view-contracts
```

Variables possibles : `OPEN_SENSOR_POC_ORACLE`,
`OPEN_SENSOR_POC_VIEW_REPORT`, `OPEN_SENSOR_POC_VIEW_RUNS`,
`OPEN_SENSOR_POC_VIEW_WARMUP`, `PLAYWRIGHT_CHROMIUM_EXECUTABLE`.

## Protocole

- Les directions de rayons de l'oracle sont remplacées par une grille locale de
  24 azimuts × 8 élévations, dans un repère à colonne Z descendante : les
  élévations positives pointent vers les proxies, sous l'origine senseur.
- Les proxies, les boîtes conservatives et les shaders de la phase 3 sont inchangés.
- V est construit en reproduisant la topologie de
  `DetailedSensor._finalizeMesh` ; ses distances externes sont ensuite relues
  depuis les seules positions publiées, pas depuis le tableau source.
- Un rayon sans hit donne `tMax` dans V : c'est la surface attendue, pas une
  valeur nulle. La tolérance de **1 m** couvre le ULP float32 à 900 km.
- Le banc mesure séparément la construction de V, l'upload du maillage, le
  readback complet et le readback limité à 12 requêtes `viewOf()`.
- Les contrats sont éprouvés avec des mises à jour contrôlées : aucune assertion
  de timing, aucune dépendance à la première frame.

## Résultats

| Jeu                     | Rayons de grille | Hits GPU | V/GPU | Requêtes/GPU | Readback plein | Readback limité |
| ----------------------- | ---------------: | -------: | ----: | -----------: | -------------: | --------------: |
| `synthetique-200`       |              192 |       94 |     0 |            0 |        0,20 ms |         1,30 ms |
| `synthetique-400-dense` |              192 |      136 |     0 |            0 |        0,20 ms |         0,60 ms |
| `fixture-derivee-72`    |              192 |       12 |     0 |            0 |        0,00 ms |         1,00 ms |

Totaux :

- **0 écart** entre V relu depuis le maillage publié et la surface GPU attendue ;
- **0 écart** entre le readback limité et le résultat GPU complet ;
- **0 écart** avec le minimum exhaustif CPU ;
- publication d'un snapshot : **0,008 à 0,092 ms** ; upload du maillage :
  **0 à 0,10 ms** ; readback complet : **0,20 ms** médian pour 3 072 octets ;
  readback limité : **1,00 ms** médian pour 144 octets.

Le readback limité n'est pas plus rapide ici : sous SwiftShader, la mise en
place de la passe de requête coûte plus que les 3 Ko du readback complet. Ce
résultat est publié tel quel. Il ne présage pas du comportement sur GPU
matériel, où le rapport entre latence de synchronisation et volume de données
est différent.

## Contrats

| Contrat      | Version pendant mise à jour | Fraîcheur                       | Lecture partielle | Résultat                                   |
| ------------ | --------------------------- | ------------------------------- | ----------------- | ------------------------------------------ |
| Snapshot N-1 | snapshot 1, courante 2      | `stale: true`, `inFlight: true` | non               | distance inchangée avant/après publication |
| `Promise`    | publiée 2                   | résolue sur 2, `stale: false`   | non               | `getFreshness()` revient à 2               |

Les trois jeux satisfont les deux contrats. Aucune promesse ne se résout sur un
snapshot en cours de construction.

## Critère de sortie

- V publié cohérent avec le résultat GPU : **OK** ;
- réponses `viewOf()` cohérentes avec le readback complet : **OK** ;
- fraîcheur explicite sur les deux contrats : **OK** ;
- absence de lecture partielle : **OK** ;
- gain intégré avec rendu Cesium actif : **non évalué** ;
- adoption de l'un ou l'autre contrat : **arbitrage requis**.

## Limites

- La stratégie B est un **modèle** : les données réduites sont conservées en
  texture dans un contexte WebGL2 indépendant, et les requêtes sont résolues par
  un shader dédié. Ce n'est pas encore une intégration au rendu Cesium.
- Le gain intégré ≥ 25 % sur `tiles3d` à 500 senseurs reste non mesuré.
- Les temps sont **exploratoires** : ANGLE / Vulkan SwiftShader, exclu de la
  qualification matérielle.
- Les kernels non-3D Tiles restent à implémenter ; V ne contient donc pour
  l'instant que l'occlusion 3D Tiles.
- Le départage en cas d'égalité numérique de `t` n'a pas été spécifié davantage
  que la règle stricte du POC : le premier minimum rencontré est conservé.

## Validation

- `npm run benchmark:poc-view-contracts` : critère phase 4 **OK**, rapport
  archivé.
- `npm test` : **259 passed, 0 failed**, dont 3 specs des contrats.
- `npx eslint scripts/poc-view-contracts.mjs Specs/PocViewContractsSpec.js` : OK.
