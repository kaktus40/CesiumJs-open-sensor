# Profilage CPU des volumes détaillés

> Banc de référence du 22 novembre 2026. Ce document mesure le coût CPU de la
> préparation des volumes ; il ne fixe pas de budget et ne préjuge d'aucune
> optimisation. Le budget GPU de 557 ms/img reste défini par
> [ADR-0008](../decisions/ADR-0008-budget-rendu-500-senseurs.md).

## Commande

```bash
OPEN_SENSOR_CPU_RENDERER="Node.js sans WebGL" \
OPEN_SENSOR_CPU_BROWSER="aucun (banc Node)" \
OPEN_SENSOR_CPU_RESOLUTION="non applicable" \
OPEN_SENSOR_CPU_REPORT=docs/performance/runs/cpu-baseline.json \
npm run benchmark:cpu
```

Le rapport brut est
[`docs/performance/runs/cpu-baseline.json`](runs/cpu-baseline.json).

## Protocole

- Node.js 27.0.0-alpha.0.0.0, module ESM, injection explicite de Cesium via
  `src/cesium.js`. Aucun navigateur ni contexte WebGL : les champs renderer,
  navigateur et résolution sont renseignés comme tels dans le rapport.
- 100 et 500 senseurs coniques LOD 2, 297 faisceaux par senseur, 20 occulteurs
  analytiques de type boîte répartis le long de l'axe.
- Un échauffement complet précède les trois exécutions comptées. Chaque
  exécution invalide les senseurs puis appelle `DetailedSensor.update()` ou
  `SensorManager.update()` avec un budget illimité afin de mesurer le calcul
  complet, pas une tranche de frame.
- `node --expose-gc` permet de forcer un ramassage avant chaque mesure. Les
  deltas de tas restent indicatifs : ils mesurent l'allocation nette observable,
  pas le nombre exact d'objets éphémères créés.

## Résultats

| Scénario                     | Runs (ms)                | Médiane (ms) | Delta de tas médian |
| ---------------------------- | ------------------------ | ------------ | ------------------- |
| `DetailedSensor.update`, 100 | 103,01 / 111,83 / 110,14 | 110,14       | 12,2 Mo             |
| `DetailedSensor.update`, 500 | 573,63 / 512,75 / 543,91 | 543,91       | 40,1 Mo             |
| `SensorManager.update`, 100  | 122,03 / 111,26 / 110,73 | 111,26       | 8,5 Mo              |
| `SensorManager.update`, 500  | 544,85 / 545,66 / 515,48 | 544,85       | 39,8 Mo             |

Le surcoût du manager est de l'ordre de 1 ms à 100 senseurs et du bruit de
mesure à 500 : la gestion des versions, le tri des senseurs sales et le
rafraîchissement des descripteurs ne dominent pas. Le coût est porté par le
balayage des faisceaux et la construction du maillage.

Pour 500 senseurs, le banc cumule 148 500 rayons, 9 000 occulteurs candidats
en phase large et 592 000 triangles. Sur un senseur témoin, chaque faisceau
visite 2,89 occulteurs dans le BVH ; la phase large n'en retient que 18 sur 20.
Le ratio global candidats/faisceau (0,061) n'est donc pas le coût par rayon :
les candidats sont partagés par tous les faisceaux du senseur.

## Index spatiaux

Mesures isolées sur 500 boîtes synthétiques, trois exécutions, médianes :

| Paramètre                    | Construction | Requête  |
| ---------------------------- | ------------ | -------- |
| Grille, `cellSize = 1`       | 35,59 ms     | 48,50 ms |
| Grille, `cellSize = 10`      | 0,191 ms     | 0,173 ms |
| Grille, `cellSize = 100`     | 0,098 ms     | 0,315 ms |
| Grille, `cellSize = 1000`    | 0,084 ms     | 1,653 ms |
| BVH, `leafSize = 1`          | 0,469 ms     | 0,251 ms |
| BVH, `leafSize = 4` (défaut) | 0,208 ms     | 0,226 ms |
| BVH, `leafSize = 16`         | 0,137 ms     | 0,165 ms |

Une cellule très petite fait insérer chaque boîte dans des centaines de
cellules ; une cellule très grande dégénère en un seul seau. La valeur par
défaut de la grille est `max(1, bounds.radius * 0.25)` et dépend donc du
senseur. Le BVH préfère une feuille plus large sur ce banc synthétique, mais
`raycast` visite les nœuds du plus proche au plus loin : ce micro-banc ne
remplace pas une mesure de bout en bout avec des occulteurs réels.

## Décomposition des phases (23 novembre 2026)

Le banc enregistre désormais une passe instrumentée supplémentaire dans
[`runs/cpu-phases.json`](runs/cpu-phases.json). Des wrappers locaux, posés sur
les instances puis retirés, mesurent `_beginScan`, `_firstHit`, `_finalizeMesh`
et `tree.raycast` : aucun hook n'a été ajouté à la production. Le surcoût des
wrappers est consigné (`wrapperOverhead`, 1,06 à 1,07×) ; les valeurs absolues
ne doivent donc pas être comparées au total propre, seulement entre phases et
entre scénarios.

| Phase (passe instrumentée)    | 100 senseurs | 500 senseurs |
| ----------------------------- | -----------: | -----------: |
| `_beginScan` (grille + BVH)   |      22,9 ms |     107,8 ms |
| Boucle de faisceaux, hors hit |      10,1 ms |      43,0 ms |
| `_firstHit`                   |      79,5 ms |     392,0 ms |
| dont `tree.raycast`           |      74,0 ms |     364,7 ms |
| `_finalizeMesh`               |      11,8 ms |      50,6 ms |
| Total instrumenté             |     124,4 ms |     593,5 ms |

Le premier hit représente environ 64 % de la passe instrumentée et le
`raycast` 93 % de ce premier hit. La préparation (`_beginScan`) pèse 18 % et la
finalisation 9 %. Ces proportions confirment que la piste de l'ADR-0013 porte
sur la bonne cible — le coût par faisceau — et que le transform feedback
WebGL2, s'il était étudié, devrait viser le `raycast` plutôt que la sélection
des candidats. Aucune optimisation n'est appliquée sur la foi de ces seules
mesures.

## Scénarios avec samplers réels, exclusions et `cellSize` (23 novembre 2026)

Le banc `scripts/benchmark-cpu.mjs` couvre désormais les chemins exclus du
banc initial. Le relief passe par la fabrique de production
`createTerrainSampler()` sur un champ 96×96 (9 121 cellules échantillonnées,
quelques tuiles `NaN`) ; les 200 proxies 3D Tiles sont ajoutés à l'index du
manager par `syncTiles3DVisibility()` et lus par le sampler de production ;
les exclusions utilisent `excludedEntities` du manager ; le `cellSize` effectif
est `max(1, bounds.radius * 0.25)`, ici 97 792 m, décliné à 0,5× et 2×.

La géométrie est celle d'un senseur nadiral à 12 km survolant un champ de
relief de 33 km de côté : les samplers produisent de vrais hits dans la portée.
Une seule carte d'horizon et un seul index de tuiles sont construits par
scénario, hors mesure. Le protocole reste identique : échauffement, trois
exécutions par rapport, trois rapports archivés, `global.gc()` avant chaque
mesure, passe instrumentée par wrappers locaux. Les valeurs ci-dessous sont les
médianes des trois rapports
([`cpu-scenarios{,-1,-2}.json`](runs/cpu-scenarios.json)).

| Scénario          | Médiane 100 | Médiane 500 | Sampler terrain 500 | Sampler 3D Tiles 500 |
| ----------------- | ----------: | ----------: | ------------------: | -------------------: |
| `reference`       |    217,7 ms |  1 059,7 ms |                   — |                    — |
| `terrain`         |    234,7 ms |  1 090,0 ms |             48,0 ms |                    — |
| `tiles3d`         |    364,6 ms |  1 615,4 ms |                   — |             541,0 ms |
| `combined`        |    361,1 ms |  1 717,8 ms |             48,7 ms |             585,9 ms |
| `exclusions`      |    292,4 ms |  1 344,0 ms |             48,6 ms |             541,1 ms |
| `cellSize-half`   |    285,7 ms |  1 475,5 ms |                   — |                    — |
| `cellSize-double` |    220,1 ms |  1 043,3 ms |                   — |                    — |

Chaque scénario à 500 senseurs exécute 148 500 rays et 148 500 appels au
sampler activé. Le surcoût d'instrumentation varie de 0,94 à 1,19× selon les
scénarios : seules les comparaisons internes à une passe instrumentée et les
comparaisons de scénarios entre eux sont significatives, pas l'addition des
phases.

Lecture :

- le relief coûte environ 3 % de temps en plus à 500 senseurs, soit 0,32 µs par
  appel : ce n'est pas le poste dominant ;
- les 3D Tiles ajoutent environ 52 % au total (541 ms de sampler sur 1 615 ms),
  avec un parcours BVH et un raffinement OBB par faisceau : c'est le premier
  coût réellement variable de la chaîne interactive ;
- exclure 10 occulteurs sur 20 divise les candidats de 10 000 à 5 000 et
  réduit le total d'environ 22 % par rapport à `combined`, mais ne touche pas
  aux samplers : l'exclusion des entités ne désactive ni le relief ni les tuiles ;
- diviser `cellSize` par deux porte `_beginScan` de 127,6 à 497,3 ms pour un
  gain de raycast de 4,8 % (928,2 → 883,3 ms) : le bilan est nettement
  défavorable. Le doubler ramène `_beginScan` à 58,0 ms sans changement du
  raycast (928,6 ms), pour un total quasi identique. Le raycast utilisant le
  BVH, la grille ne sert qu'à la sélection des candidats : aucun réglage de
  `cellSize` n'est recommandé.

## Conclusion

Aucune optimisation n'est engagée. Les scénarios réels montrent que le coût
variable dominant est le sampler 3D Tiles, pas la carte d'horizon ni la grille
de candidats. La piste du `cellSize` est désormais mesurée et écartée en l'état.
Restent ouvertes dans le [TODO](../TODO.md) : la réutilisation des vecteurs de
travail, la mise en cache des descripteurs, le réglage de `leafSize` en raycast
et l'élimination des faisceaux déjà couverts. Toute modification sera comparée
à ces rapports avec le même protocole et ne sera pas validée par une assertion
dépendante du timing.
