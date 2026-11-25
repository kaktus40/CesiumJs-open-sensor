# Divergence du snapshot 3D Tiles — cause identifiée (24 novembre 2026)

> **Commandes historiques.** L'alias `diagnose:tiles3d:g4` a été retiré de
> `package.json` ; le script `scripts/diagnose-g4-tiles3d.mjs` subsiste et
> s'invoque directement via `node scripts/...`. Ce rapport reste une archive de
> la campagne close.

Statut : **diagnostic en lecture seule, non décisionnel**. Aucun verdict de la
porte G4 n’est réévalué, aucun seuil ni tolérance n’est modifié, aucun fichier de
production n’est changé. La porte G4 reste KO et la porte G5 reste négative.

## Question posée

Le 24 novembre 2026, l’utilisateur a arbitré en faveur de l’investigation de la
divergence visuelle du snapshot 3D Tiles avant toute porte G6. Le témoin sans
tuiles étant pixel-stable, l’écart est localisé au changement de backend du
snapshot 3D Tiles. Deux diagnostics complémentaires ont été exécutés :

1. localisation spatiale de la divergence dans les captures archivées, par
   `scripts/analyze-g4-pixel-diff.py` → [`g4-pixel-diff-localization.json`](g4-pixel-diff-localization.json) ;
2. comparaison cellule par cellule des distances CPU et GPU sur la grille V
   réelle de la scène G4, par `scripts/diagnose-g4-tiles3d.mjs` →
   [`g4-tiles3d-distance-diagnosis.json`](g4-tiles3d-distance-diagnosis.json).

## Localisation dans l’image

La divergence n’est pas une fine bande d’horizon ni un artefact isolé : elle est
diffuse sur presque toute l’image.

| Jeu                    | Pixels éloignés | PSNR      | Écart maximal |
| ---------------------- | --------------- | --------- | ------------- |
| Campagne officielle    | 81,3159 %       | 24,731231 | 72/255        |
| Capture complémentaire | 89,8664 %       | 17,875761 | 139/255       |

Dans la campagne officielle, une bande continue de 1 063 lignes sur 1 080
contient 99,13 % de tous les pixels éloignés. Le coin inférieur gauche atteint
100 % de pixels éloignés. Ce profil est compatible avec des distances de
maillage différentes sur un grand nombre de volumes, pas avec un défaut de
quelques directions.

## Protocole du diagnostic de distances

Une seule page Chromium en mode matériel, backend GPU actif, renderer
`ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 5060 Laptop GPU/PCIe/SSE2, OpenGL 4.5.0)`.
Après `globe.tilesLoaded` et stabilisation de la version de maillage, le script
compare, pour chaque senseur et chaque cellule de la grille V figée :

- la distance du sampler CPU public (visiteur BVH à arrêt anticipé) ;
- la distance locale lue dans le snapshot N-1 publié par le backend GPU ;
- la distance d’entrée de sphère calculée côté CPU avec l’algèbre du noyau GPU ;
- `tMaxLocal = zMax / sin(élévation)`, portée maximale de la cellule.

Aucune assertion ne porte sur le timing ni sur le contenu de la première
frame. Le script n’appelle aucune méthode publique nouvelle et ne modifie ni la
production ni le harnais G4 officiel.

## Résultats

| Mesure                                    | Valeur        |
| ----------------------------------------- | ------------- |
| Senseurs avec grille / snapshot valide    | 100 / 100     |
| Cellules comparées                        | 29 700        |
| Désaccords hit/null                       | 0             |
| Comparaisons de distance                  | 6 699         |
| Écarts > 1 mm                             | 6 699         |
| Écarts > 1 m                              | 6 699         |
| Écart moyen                               | 16 193,96 m   |
| Écart maximal                             | 49 960,26 m   |
| Proxy 3D Tiles / proxies avec OBB         | 1 / 0         |
| Distances GPU égales à `tMaxLocal`        | 6 699 / 6 699 |
| Distances CPU égales à la distance sphère | 6 699 / 6 699 |
| Distances CPU égales à `tMaxLocal`        | 0             |

Exemple représentatif (senseur 0, cellule 145, ligne 4) : CPU `24 901,081963 m`,
GPU `28 867,521484 m`, `tMaxLocal = 28 867,521793 m`, distance sphère CPU
`24 901,081963 m`. La valeur GPU diffère de `tMaxLocal` de 0,00031 m, soit
l’arrondi `Float32`, et correspond exactement à la portée maximale de la ligne.
Les cellules 145, 146 et 147 ont la même valeur GPU malgré trois directions
différentes, parce qu’elles partagent la même élévation.

## Cause identifiée

Le proxy unique de la fixture G4 n’a pas d’OBB. Dans
`src/core/Tiles3DOcclusion.js`, le sampler CPU n’affine que lorsque `proxy.obb`
est défini (lignes 304‑315) ; sinon il renvoie la distance d’entrée de sphère
calculée par `raySphereDistance()` (lignes 187‑209). Le retour `maximumRadius`
de `refineWithObb()` (lignes 219‑223) est un repli interne lorsque la matrice
inverse est invalide, **pas** un contrat « sans OBB ».

Le noyau GPU fait l’hypothèse inverse dans
`src/core/Tiles3DGpuOcclusion.js`, lignes 220‑224 :

```glsl
// Sans OBB, le visiteur CPU renvoie maximumRadius : on conserve exactement
// ce contrat plutôt que d'inventer une géométrie plus précise.
float hasObb = proxyRow(proxy, 1).w;
float distance =
  hasObb > 0.5 ? obbDistance(origin, direction, proxy, maximumRadius) : maximumRadius;
```

Avec `hasObb = 0`, le GPU renvoie donc `maximumRadius` alors que le CPU renvoie
la distance de sphère. `_prepareTiles3DGpuSnapshot()` convertit ce hit en
`min(tMax, hit × tMax / rayonMonde)`, ce qui donne exactement `tMax`. Puis
`_finalizeMesh()` (`DetailedSensor.js`, lignes 816‑822) pose la surface externe
à `min(tMax, hit)` : le volume GPU s’étend jusqu’au plan `zMax` au lieu d’être
découpé à l’entrée de la tuile. C’est la divergence diffuse observée.

Le mécanisme est donc une **erreur de sémantique de distance pour les proxies
sans OBB**, et non un défaut de géométrie ou de précision.

## Hypothèses écartées par la mesure

- **Premier hit / arrêt anticipé** : aucun désaccord hit/null ; les deux chemins
  voient le même proxy comme occulteur. L’écart révisé de 146 rayons sur jeu
  synthétique n’est pas en cause ici.
- **`nearestGridCell` et remise à l’échelle `maxT / tMaxGrid`** : la comparaison
  porte directement sur `distancesLocal[cell]`, sans relecture par cellule
  voisine ; les valeurs GPU sont déjà égales à `tMaxLocal` dans le snapshot.
- **Snapshot N‑1 et fraîcheur** : les 100 snapshots publiés sont valides et
  stables ; le motif est déterministe par ligne d’élévation, pas une frame
  transitoire.
- **`Float32`** : il explique seulement l’écart résiduel d’environ 0,00031 m
  entre `tMax` CPU et la valeur GPU, pas les 16 km d’écart moyen.
- **Marge de broad phase de 2 m** : elle n’agit que sur la liste de candidats ;
  avec un seul proxy elle ne peut pas produire un `tMax` systématique.
- **Horizon terrain** : la divergence horizon est commune aux deux pages G4 et
  le témoin sans tuiles est pixel-stable ; elle n’explique pas l’écart localisé
  au backend 3D Tiles.

## Conséquences pour la suite

Aucune correction n’est appliquée : le contrat GPU, l’empreinte de maillage et la
production restent figés. Une modification du noyau GPU (renvoyer la distance de
sphère lorsque l’OBB est absent) changerait le rendu et le protocole de
qualification ; elle doit être décidée explicitement, par ADR, avant toute mise
en œuvre ou nouvelle campagne G4/G6.

Les preuves archivées pour la reprise sont :

- `docs/performance/runs/g4-pixel-diff-localization.json` ;
- `docs/performance/runs/g4-tiles3d-distance-diagnosis.json` ;
- `scripts/analyze-g4-pixel-diff.py` ;
- `scripts/diagnose-g4-tiles3d.mjs` (`npm run diagnose:tiles3d:g4`).
