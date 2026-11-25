# Validation de l’ADR-0019 — distance de sphère sans OBB (24 novembre 2026)

Statut : **rapport de validation non décisionnel**. La campagne G4 officielle
n’est pas relancée, son verdict KO n’est pas réévalué, son seuil n’est pas
réouvert, et la porte G6 n’est pas ouverte.

## Implémentation

Deux fichiers seulement sont modifiés :

- `src/core/Tiles3DGpuOcclusion.js` : dans le noyau GPU, le proxy sans OBB
  conserve désormais `sphereT`, la distance d’entrée de sphère déjà calculée,
  au lieu de `maximumRadius`. Un commentaire explicite rappelle l’ADR-0019 et
  l’artefact du plan `zMax`.
- `Specs/Tiles3DGpuOcclusionSpec.js` : test de garde qui capture la source réelle
  du shader transmise à `gl.shaderSource()` via un contexte factice, et vérifie
  que la branche sans OBB utilise `sphereT` et non `maximumRadius`.

Aucune API publique, aucun format de texture, aucun uniform, aucun contrat CPU,
aucun seuil, aucune tolérance et aucune résolution ne changent.

## Commande de validation matérielle

```sh
OPEN_SENSOR_POC_GPU=hardware \
OPEN_SENSOR_DIAG_PHASE="ADR-0019 — validation du noyau GPU après correction" \
OPEN_SENSOR_DIAG_REPORT=docs/performance/runs/g4-tiles3d-distance-diagnosis-after-adr0019.json \
node scripts/diagnose-g4-tiles3d.mjs
```

Renderer mesuré : `ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 5060 Laptop GPU/PCIe/SSE2, OpenGL 4.5.0)`.
Le script n’écrase pas la preuve d’avant correction, archivée dans
[`g4-tiles3d-distance-diagnosis.json`](g4-tiles3d-distance-diagnosis.json).

## Résultats comparés

| Mesure                                    | Avant correction | Après correction |
| ----------------------------------------- | ---------------- | ---------------- |
| Senseurs avec snapshot valide             | 100 / 100        | 100 / 100        |
| Cellules comparées                        | 29 700           | 29 700           |
| Désaccords hit/null                       | 0                | 0                |
| Comparaisons de distance                  | 6 699            | 6 699            |
| Distances GPU égales à `tMaxLocal`        | 6 699 / 6 699    | 0                |
| Distances CPU égales à la distance sphère | 6 699 / 6 699    | 6 699 / 6 699    |
| Distances CPU égales à `tMaxLocal`        | 0                | 0                |
| Écarts > 1 mm                             | 6 699            | 3 587            |
| Écarts > 10 cm                            | —                | 2                |
| Écarts > 1 m                              | 6 699            | 0                |
| Écart moyen                               | 16 193,96 m      | 0,00255 m        |
| Écart maximal                             | 49 960,26 m      | 0,14956 m        |
| Hors tolérance ADR-0015 révision 1        | —                | 0 / 6 699        |

La tolérance ADR-0015 révision 1, inchangée, est
`max(1 mm, 1e-5 × distance CPU)`. Elle est appliquée ici comme borne de
diagnostic sur le résidu CPU/GPU, sans modifier sa définition ni son usage
dans l’oracle. Les 6 699 comparaisons rentrent dans cette borne.

Le résidu maximal de 0,14956 m est cohérent avec l’arrondi `Float32` des
positions translatées par l’origine du premier rayon : la sphère est évaluée en
précision simple dans le noyau GPU et en double côté CPU. L’écart moyen est de
2,55 mm et deux cellules seulement dépassent 10 cm. Il n’y a plus aucun hit
ramené à la portée maximale de sa ligne d’élévation.

## Non-régression

- `npm test` : 307 tests réussis, 0 échec ;
- `npm run lint` : OK ;
- `npm run preflight` : OK ;
- `npx prettier --check .` : OK ;
- `git diff --check` : OK.

## Périmètre conservé

La campagne G4 officielle reste KO avec PSNR 24,73 dB, SSIM 0,6111 et 81,32 %
de pixels éloignés. Le seuil arrêté le 23 novembre 2026 n’est pas réouvert. La
revue humaine défavorable et la capture complémentaire restent non décisionnelles.
G5 reste négative, `_enableQueryRasterGpu` reste `false`, la résolution interne
reste 256 × 256, `getTiles3DSampler()` reste public et CPU, et aucune méthode
d’immersion ni option publique de résolution n’est ajoutée.

Une nouvelle campagne visuelle, si elle est décidée, devra fixer son seuil avant
lecture des résultats et conserver la revue humaine comme critère complémentaire.

## Références

- [ADR-0019](../../decisions/ADR-0019-distance-sphere-proxies-sans-obb.md)
- [Rapport détaillé après correction](g4-tiles3d-distance-diagnosis-after-adr0019.json)
- [Cause identifiée avant correction](g4-tiles3d-snapshot-divergence.md)
- [Localisation pixel](g4-pixel-diff-localization.json)
