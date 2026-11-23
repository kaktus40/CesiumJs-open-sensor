# Qualification CPU/GPU du sampler d’horizon

## Statut

Qualification **fonctionnelle terminée le 23 novembre 2026**. Aucun correctif
n’est appliqué : le constat est antérieur à l’audit global et toute correction
heurte un invariant (`viewOf()` / maillage V ou `HIGH` pixel-identique). L’arbitrage
entre documentation d’une limite assumée et réouverture d’un contrat reste à
décider dans une ADR dédiée.

Rapport brut : [`horizon-cpu-gpu-divergence.json`](runs/horizon-cpu-gpu-divergence.json).
Contexte : [audit global](../technical/audit-global-logique.md), P0.

## Méthode

Le banc `scripts/qualify-horizon-divergence.mjs` est **Node uniquement** : aucun
GPU, aucun Playwright, aucun code de production modifié. Un oracle JavaScript
(`scripts/horizon-cpu-gpu-oracle.mjs`) reproduit la lecture du fragment shader :
prélèvement `NEAREST` à l’index `floor(u·N)`, alpha nul = aucun blocage, décodage
`(octet - 1)/254` et reconstruction depuis `minElevation` / `maximumRadius`. Il
est confronté au vrai `createTerrainFirstHitSampler()` direction par direction.

Sept cartes synthétiques isolent un mécanisme chacune (uniforme, rampe, crête,
un ou deux secteurs invalides, couture 0/2π, secteur unique) ; vingt-quatre
origines sur un champ synthétique 96×96 avec crête couvrent un cas réaliste.
Pour chaque azimut, huit fractions de secteur sont balayées et sept élévations
sont testées autour de l’horizon CPU, de l’horizon GPU et de leur milieu :
**322 336 directions comparées**.

Le test unitaire `Specs/TerrainHorizonCpuGpuSpec.js` verrouille les mécanismes
sans imposer une convergence qui n’existe pas encore.

## Résultats

| Scénario                | Désaccords       | Taux              | Horizon p95    | Distance max     |
| ----------------------- | ---------------- | ----------------- | -------------- | ---------------- |
| Carte uniforme          | 990 / 10 752     | 9,21 %            | 0,000°         | 0 m              |
| Rampe                   | 4 222 / 10 752   | 39,27 %           | 0,067°         | 0 m              |
| Crête isolée            | 1 069 / 10 752   | 9,94 %            | 0,000°         | 0 m              |
| Un secteur invalide     | 978 / 10 640     | 9,19 %            | 0,000°         | 0 m              |
| Deux secteurs invalides | 965 / 10 472     | 9,22 %            | 0,000°         | 0 m              |
| Couture 0 / 2π          | 1 059 / 10 752   | 9,85 %            | 0,000°         | 0 m              |
| Secteur unique          | 12 / 168         | 7,14 %            | 0,000°         | 0 m              |
| Champ réaliste (24 cas) | 88 413 / 258 048 | 22,01 % à 59,58 % | jusqu’à 8,396° | jusqu’à 37 027 m |

Total : **104 708 désaccords sur 322 336 directions (32,48 %)**. L’écart
angulaire maximal observé est de **28,53°** ; l’écart de distance dominante
maximal est de **37,0 km** sur une portée de quantification de 120 km.

Le taux de 9 % des cartes uniformes ne vient ni de l’interpolation ni de la
quantification — les horizons et les distances y coïncident exactement — mais
du seuil : le CPU teste `e + epsilon < horizon` et le shader teste
`e - horizon >= -epsilon`. Les deux formes sont algébriquement équivalentes,
mais pas bit-à-bit à la frontière. Ce mécanisme est présent même sans relief
variable.

## Interprétation

Cinq causes distinctes sont quantifiées :

1. **Décalage d’un demi-secteur.** Le CPU interpole entre les centres des
   secteurs (`azimuth / binWidth - 0,5`) ; le GPU lit le secteur contenant
   l’azimut. La rampe, avec 39 % de désaccords, isole cet effet.
2. **Repli sur voisin valide.** Le CPU remplace un secteur inconnu par un voisin
   fini ; le shader rejette tout secteur à alpha nul. L’effet est mesuré, mais
   reste localisé car le balayage ne retient que les directions où l’horizon CPU
   existe.
3. **Couture 0 / 2π.** Le CPU utilise des index modulo et interpole entre le
   dernier et le premier secteur ; le GPU utilise `CLAMP_TO_EDGE` et `NEAREST`.
4. **Seuil à epsilon.** Décrit ci-dessus, même sur carte uniforme.
5. **Quantification 1..255.** Bornes d’élévation et de distance locales à chaque
   senseur ; l’erreur de distance peut atteindre `maximumRadius / 508`, soit
   environ 236 m ici. Elle n’explique pas les écarts de 37 km, qui viennent du
   choix d’un secteur dominateur différent.

La promesse d’« unique source de vérité pour le premier hit »
([ADR-0007](../decisions/ADR-0007-occlusion-terrain-tuiles.md)) n’est donc pas
tenue dans l’état actuel. `viewOf()` et le maillage V partagent le sampler CPU,
tandis que le rendu utilise le shader : les deux chemins peuvent classer une
même direction différemment.

## Limites de la qualification

- L’arrondi `highp float` du driver et les dérivées de `isOnBoundary()` ne sont
  pas émus : l’oracle travaille en double JavaScript. Les chiffres qualifient la
  **logique** d’échantillonnage, pas les pixels finaux.
- Le coût GPU de la lecture d’horizon et la précision angulaire effective du
  liseré restent non mesurés sur le banc matériel (TODO § 3).
- Les scénarios synthétiques ne remplacent pas un vrai jeu de 3D Tiles ; la
  chaîne 3D Tiles est entièrement CPU et n’est pas concernée par cette
  divergence.

## Options sans implémentation

| Option                                            | Effet                            | Blocage                                                                                      |
| ------------------------------------------------- | -------------------------------- | -------------------------------------------------------------------------------------------- |
| Aligner le CPU sur le GPU (`NEAREST` + rejet)     | Une seule règle, shader inchangé | Change `viewOf()` et le maillage V ; perd la précision déjà jugée insuffisante à 32 secteurs |
| Aligner le GPU sur le CPU (interpolation + repli) | CPU, V et `viewOf()` inchangés   | Change les pixels `HIGH` et le budget 557 ms ; nouvelle campagne matérielle                  |
| Précuire l’interpolation dans la texture          | `NEAREST` retrouve la valeur CPU | Change le format, la clé de cache et les pixels `HIGH`                                       |
| Documenter comme limite assumée                   | Aucun invariant touché           | Assouplit officiellement l’ADR-0007 ; décision explicite requise                             |
| Supprimer les secteurs invalides                  | Supprime une des causes          | « Aucune altitude inventée » est un invariant ; palier `azimuthCount` déjà écarté            |

Aucune de ces options n’est retenue. Le passage à l’une d’elles nécessite une
ADR dédiée et un accord explicite sur la réouverture des invariants concernés.

## Commande de reprise

```bash
npm test
node scripts/qualify-horizon-divergence.mjs
```

La variable `OPEN_SENSOR_HORIZON_DIVERGENCE_REPORT` permet de déplacer le rapport
JSON, comme pour les autres bancs.
