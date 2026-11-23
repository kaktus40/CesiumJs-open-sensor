# Mesure de la carte d’horizon à résolution adaptative

> Campagne de cadrage du 22 novembre 2026. Ce document mesure le palier
> `azimuthCount` de l’horizon map. Le levier est écarté. La piste reformulée vers
> le précalcul des positions a ensuite été qualifiée par
> [ADR-0013](../decisions/ADR-0013-precalcul-positions-horizon.md) et écartée à
> son tour : voir [horizon-precompute.md](horizon-precompute.md).

## Commande

```bash
for i in 1 2 3; do
  OPEN_SENSOR_HORIZON_REPORT=docs/performance/runs/horizon-resolution-$i.json \
    node --expose-gc scripts/benchmark-horizon-resolution.mjs
done
```

Les rapports bruts sont
[`horizon-resolution-{1,2,3}.json`](runs/horizon-resolution-1.json).

## Protocole

- Node.js 27.0.0-alpha.0.0.0, sans WebGL ni navigateur : seule la passe CPU est
  mesurée. Le script n’importe aucun module de production modifié.
- Champ synthétique 96×96 sur un rectangle de 0,013 rad de côté, soit environ
  730 m par cellule, avec une crête sinusoïdale et un pic local : même échelle
  que la fixture du prototype (disque de 35 km).
- 100 et 500 origines de senseurs réparties en spirale dorée, à 120 m
  d’altitude, avec une base ENU locale et une portée de 120 km.
- Une max-pyramid est construite une fois, puis une horizon map par senseur est
  produite pour chaque palier `16`, `32` et `64`. Trois exécutions comptées après
  échauffement, avec `global.gc()` avant chaque mesure.
- La précision est comparée au palier `64` sur deux plans : élévation de
  l’horizon par azimut (erreur angulaire) et distance du premier hit sur 64
  azimuts × 3 élévations par senseur (erreur de distance et désaccords
  hit / pas de hit).

## Résultats

Médianes des trois exécutions sur 500 senseurs. Les temps sont stables à
quelques dizaines de millisecondes près ; les erreurs angulaires et les
désaccords sont Strictement identiques d’une exécution à l’autre.

| Palier | Construction | Gain sur `64` | Erreur angulaire p95 | Erreur de hit p95 | Désaccords | Texture 500 senseurs |
| ------ | -----------: | ------------: | -------------------: | ----------------: | ---------: | -------------------: |
| `16`   |     1 224 ms |          15 % |               13,86° |          13 196 m |      5,7 % |                32 Ko |
| `32`   |     1 310 ms |           9 % |                5,76° |           4 499 m |      3,2 % |                64 Ko |
| `64`   |     1 445 ms |     référence |                    — |                 — |          — |               128 Ko |

À 100 senseurs, les durées sont de 743 / 715 / 752 ms pour `16` / `32` / `64` :
le gain est du bruit de mesure, ce qui confirme que le coût dominant ne dépend
pas du nombre de secteurs.

## Interprétation

- Le nombre de secteurs azimuthaux n’est **pas** le poste dominant de la
  construction : le balayage des 9 216 cellules du champ et les vérifications
  d’ancêtres de la max-pyramid coûtent beaucoup plus cher que le remplissage des
  tableaux de 16, 32 ou 64 entrées. Diviser le nombre de secteurs par quatre ne
  fait gagner que 15 %.
- La précision se dégrade vite. Même le palier `32` produit une erreur angulaire
  de 5,76° au 95ᵉ percentile et une erreur de distance de 4,5 km, avec 3,2 % de
  directions qui changent de classification (hit contre aucun hit). Les valeurs
  extrêmes atteignent 77° lorsqu’une crête tombe entre deux secteurs.
- L’économie de texture est négligeable : 96 Ko seulement entre `64` et `16`
  pour 500 senseurs. Elle se paierait en revanche par plus de variantes de clés
  de cache (`DetailedSensorVolume.js:66`), donc moins de partage de texture.
- Cette construction intervient lors d’un changement ou d’un raffinement du
  terrain, pas à chaque image. Un gain de 9 à 15 % sur une passe peu fréquente
  ne compense pas une erreur de visibilité de plusieurs degrés.

## Décision

Le levier « faire varier `azimuthCount` selon la taille projetée et la distance »
est **écarté** : 9 à 15 % de gain sur une passe peu fréquente ne compensent pas
5,76° d’erreur angulaire au p95 et 3,2 % de directions reclassées au palier `32`.
`azimuthCount` reste à 64.

L’utilisateur a choisi de **reformuler** la piste sur un axe qui attaque le coût
réellement dominant : la relecture de `buildTerrainHorizonMap()` montre jusqu’à
70 000 conversions géodétiques redondantes par senseur, alors que la géométrie du
champ est identique pour tous. Le nouvel axe est le précalcul interne de ces
positions, avec exigence de résultats identiques et cache transparent. Il est
cadré dans l’[ADR-0013](../decisions/ADR-0013-precalcul-positions-horizon.md).

Le banc de cette seconde piste a depuis mesuré un gain de 14,1 % seulement à
500 senseurs, avec des cartes bit-à-bit identiques : sous le seuil de 25 % fixé
après lecture, le levier est écarté. Voir
[horizon-precompute.md](horizon-precompute.md). Aucun code de production n’a été
modifié par ces campagnes.
