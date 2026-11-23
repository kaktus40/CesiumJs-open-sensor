# Banc direct / précalculé de la carte d’horizon (ADR-0013)

> Qualification du 23 novembre 2026. Aucune modification de production : le
> chemin précalculé est répliqué dans le banc. Le levier est écarté au regard du
> gain mesuré. Décision consignée dans
> [ADR-0013](../decisions/ADR-0013-precalcul-positions-horizon.md).

## Commande

```bash
for i in "" -1 -2; do
  OPEN_SENSOR_HORIZON_REPORT=docs/performance/runs/horizon-precompute$i.json \
    node --expose-gc scripts/benchmark-horizon-resolution.mjs
done
```

Les rapports bruts sont
[`horizon-precompute.json`](runs/horizon-precompute.json),
[`horizon-precompute-1.json`](runs/horizon-precompute-1.json) et
[`horizon-precompute-2.json`](runs/horizon-precompute-2.json). Le même script
produit aussi les mesures de résolution décrites dans
[horizon-resolution.md](horizon-resolution.md).

## Protocole

- Node.js 27.0.0-alpha.0.0.0, sans WebGL ni navigateur ; aucune assertion de
  timing dans les tests unitaires ou e2e.
- Même champ synthétique 96×96 et mêmes origines que la campagne de résolution.
- `azimuthCount = 64` est conservé : les deux variantes ne diffèrent que par
  l’origine des positions monde.
- Le chemin direct appelle `buildTerrainHorizonMap()` tel quel. Le chemin
  précalculé lit des tableaux `Float64Array` construits une fois par
  max-pyramid : 9 216 positions fines et 7 × 9 216 positions de borne, soit
  73 728 points. La suite des opérations (soustraction, projection locale,
  `atan2`, comparaisons, mise à jour des tableaux) est identique.
- 100 et 500 senseurs, trois exécutions par scénario et par rapport, avec
  échauffement et `global.gc()` avant chaque mesure. Un gc est fait avant chaque
  mesure des deux variantes pour ne pas imputer une collection déclenchée par la
  série précédente à la suivante.
- Le delta de tas est mesuré séparément, avant la constitution des cartes
  conservées des autres paliers. Les tableaux typés étant comptés dans
  `arrayBuffers` et non dans `heapUsed`, les deux grandeurs sont enregistrées.

## Résultats

Médianes des trois rapports ; chaque rapport contient trois exécutions.

| Senseurs |     Direct | Précalculé |  Gain | Désaccords |
| -------- | ---------: | ---------: | ----: | ---------: |
| 100      |   294,7 ms |   257,9 ms | 1,17× |          0 |
| 500      | 1 464,6 ms | 1 222,0 ms | 1,16× |          0 |

Le précalcul unique coûte 4,7 à 5,6 ms et alloue 1 769 472 octets (1,77 Mo),
soit 73 728 points × 24 octets. Le delta `arrayBuffers` mesuré varie de 0,8 à
1,8 Mo selon l’état du GC ; la taille théorique est la valeur de référence.

Les cartes des deux chemins sont bit-à-bit identiques : erreur maximale
d’élévation et de distance nulle, tolérance de `1e-12` non sollicitée, aucun
désaccord de classification sur 6 400 secteurs à 100 senseurs et 32 000 à 500,
et mêmes compteurs `visitedCells` / `skippedCells`.

## Interprétation

- Le gain est d’environ **14 %** dans les deux scénarios. Il est cohérent avec
  les 9 à 15 % obtenus en réduisant `azimuthCount` : dans les deux cas, on ne
  touche pas au poste réellement dominant, qui est la boucle de balayage des
  cellules et des ancêtres avec ses appels à `atan2`, `hypot` et aux produits
  scalaires.
- L’estimation initiale de 70 000 conversions par senseur était un plafond : la
  borne de la max-pyramid interrompt tôt le parcours des ancêtres. Une sonde
  locale a compté 25 975 conversions réelles par senseur sur ce champ, soit
  environ trois fois moins. Le précalcul ne supprime donc qu’une fraction du
  travail géodétique.
- Le seuil de 25 % de gain à 500 senseurs a été arrêté **après** lecture du
  rapport, conformément au protocole de l’ADR. Le levier est en dessous : le
  cache interne avec table faible, signature de conversion et contrat
  d’immuabilité ne se justifie pas. Aucune implémentation n’est engagée.

## Limites

Le champ est synthétique et entièrement échantillonné. Un champ réel avec des
cellules `NaN`, un `cellSize` différent ou des samplers injectés pourrait
donner un gain autre. Une nouvelle mesure serait nécessaire avant toute
réouverture, avec en plus la vérification de l’upload de texture et du budget
`HIGH` prévue par l’ADR.
