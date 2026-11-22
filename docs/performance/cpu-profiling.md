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

## Conclusion

Aucune optimisation n'est engagée. Les pistes restent ouvertes dans le
[TODO](../TODO.md) : réutilisation des vecteurs de travail, mise en cache des
descripteurs, réglage de `cellSize` et de `leafSize`, élimination des faisceaux
déjà couverts. Toute modification sera comparée à ce rapport avec le même
protocole et ne sera pas validée par une assertion dépendante du timing.
