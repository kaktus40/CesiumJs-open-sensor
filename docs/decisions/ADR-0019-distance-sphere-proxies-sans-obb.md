# ADR-0019 — Distance de sphère pour les proxies 3D Tiles sans OBB

## Statut

**Acceptée par l’utilisateur le 24 novembre 2026.** L’orientation est retenue et
l’implémentation du noyau GPU est autorisée. Aucun seuil, aucune tolérance,
aucune résolution, aucun rapport de campagne officielle et aucune API publique
ne sont modifiés par cette ADR.

L’orientation validée est la suivante :

- conserver la **distance d’entrée de sphère** comme premier hit 3D Tiles
  lorsque le proxy n’a pas d’OBB ;
- ne pas substituer un arrêt à un plan perpendiculaire à l’axe Z, qui est
  l’artefact observé et non un comportement choisi ;
- garder le sampler CPU comme référence et faire converger le backend GPU vers
  cette règle, sans nouvelle option publique ni changement de contrat
  `getTiles3DSampler()`.

## Contexte

Le diagnostic du 24 novembre 2026, archivé dans
[`runs/g4-tiles3d-snapshot-divergence.md`](../performance/runs/g4-tiles3d-snapshot-divergence.md),
a identifié la cause de la divergence visuelle de la campagne G4. Sur la grille
V réelle de la scène (100 senseurs, 29 700 cellules) :

| Mesure                                       | Valeur        |
| -------------------------------------------- | ------------- |
| Désaccords hit/null                          | 0             |
| Comparaisons de distance                     | 6 699         |
| Distances GPU égales à `tMaxLocal`           | 6 699 / 6 699 |
| Distances CPU égales à la distance de sphère | 6 699 / 6 699 |
| Proxy 3D Tiles / proxies avec OBB            | 1 / 0         |

Dans `src/core/Tiles3DGpuOcclusion.js`, le noyau GPU calcule `sphereT` puis
choisit `maximumRadius` lorsque `hasObb` est nul, en supposant à tort que le
visiteur CPU fait de même. Celui-ci, dans `src/core/Tiles3DOcclusion.js`,
n’appelle `refineWithObb()` que si `proxy.obb` est défini et renvoie sinon la
distance de `raySphereDistance()`. Le snapshot GPU vaut donc `tMax`, puis
`_finalizeMesh()` pose la surface externe sur le plan `zMax`. La divergence est
diffuse : 81,32 % de pixels éloignés en campagne officielle, 89,87 % sur la
capture complémentaire.

L’utilisateur a tranché en faveur de la distance de sphère, jugeant ce
comportement plus naturel — dispersion de l’énergie en sphère plutôt qu’arrêt
à un plan défini — à condition que ce soit le chemin le plus simple dans la
bibliothèque.

## Faisabilité dans la bibliothèque

La condition est remplie sans aucune nouvelle géométrie :

- `sphereDistance()` est déjà implémenté et appelé par le noyau GPU ; la
  correction consiste à conserver `sphereT` comme distance retenue quand
  l’OBB est absent, au lieu de `maximumRadius` ;
- `raySphereDistance()` est déjà la règle du sampler CPU ; aucun changement
  côté CPU n’est nécessaire ;
- les textures de proxies contiennent déjà la sphère en ligne 0 et le drapeau
  d’OBB en ligne 1 : aucun format de texture, aucun uniform, aucune capacité
  et aucune option publique ne changent ;
- le coût de calcul est inchangé : `sphereT` est déjà évalué pour tous les
  candidats, l’arrêt au plan ne fait que jeter ce résultat.

## Décision

Aligner le backend GPU sur le sampler CPU pour les proxies sans OBB : le
premier hit est la distance d’entrée de la sphère englobante, bornée par
`maximumRadius` comme aujourd’hui. Pour les proxies avec OBB, le raffinement
OBB existant reste la règle. Aucun plan perpendiculaire à l’axe Z n’est
introduit comme mécanisme d’occlusion.

Le sampler CPU public, `viewOf()`, le maillage V et la classification métier
restent la référence. Le pipeline GPU reste interne et contextuel, sans
sélection publique, conformément à l’ADR-0015.

## Conséquences

- **Rendu** : les volumes 3D Tiles cesseront de s’étendre jusqu’à `zMax` sur les
  directions touchées par un proxy sans OBB. La géométrie V changera donc
  volontairement sur ces cellules.
- **Versions et empreintes** : le changement de distance modifiera
  naturellement l’empreinte du snapshot et `getMeshVersion()` ; aucune
  désynchronisation de cache ne doit être tolérée.
- **Verdicts archivés** : la campagne G4 officielle reste KO avec ses métriques
  et sa revue humaine du 23 novembre. Le seuil PSNR ≥ 30 dB, SSIM ≥ 0,95 et
  ≤ 5 % de pixels éloignés n’est pas réouvert. Le témoin sans tuiles et la
  capture complémentaire restent non décisionnels. G5 reste négative.
- **Référence visuelle** : aucune campagne ne doit être relancée avant
  l’acceptation de cette ADR et la fixation d’une nouvelle référence. Le
  protocole d’une éventuelle nouvelle campagne devra arrêter son seuil avant
  lecture des résultats, comme le 23 novembre 2026.
- **API** : aucune méthode publique d’immersion, aucune option publique de
  résolution, aucun `reset()` / `dispose()` CZML, aucun changement de
  `getTiles3DSampler()`.
- **Configuration figée** : `_enableQueryRasterGpu` reste `false`, la
  résolution interne reste 256 × 256, la tolérance ADR-0015 révision 1 reste
  inchangée.

## Protocole de validation

1. **Oracle ciblé** : étendre l’oracle 3D Tiles avec des proxies sans OBB et
   vérifier que la distance retenue est celle de la sphère, avec une tolérance
   justifiée par l’arrondi `Float32`, avant tout résultat de campagne.
2. **Diagnostic rejoué** : `npm run diagnose:tiles3d:g4` doit montrer
   `gpuEqualsTMax = 0`, `cpuEqualsSphere = 6699 / 6699` et toujours zéro
   désaccord hit/null sur la scène G4. Le rapport doit être archivé sous
   `docs/performance/runs/` avec la commande et la date.
3. **Campagne matérielle** : si elle est décidée, elle doit utiliser le renderer
   NVIDIA, WebGL 2, le timer `EXT_disjoint_timer_query_webgl2`, un canvas
   1920 × 1080, avec rendu Cesium actif et seuil arrêté avant lecture. La revue
   humaine reste complémentaire et ne remplace pas les métriques.
4. **Non-régression** : rejouer `npm test`, `npm run lint`, `npm run preflight`,
   `npx prettier --check .` et `git diff --check` avant tout commit local.

## Validation exécutée le 24 novembre 2026

L’implémentation s’est limitée à la branche sans OBB du noyau GPU
(`src/core/Tiles3DGpuOcclusion.js`) et à un test de garde sur la source du shader
expédié (`Specs/Tiles3DGpuOcclusionSpec.js`). Le diagnostic matériel a été rejoué
sans écraser la preuve d’avant correction :

| Mesure                                    | Avant correction | Après correction |
| ----------------------------------------- | ---------------- | ---------------- |
| Désaccords hit/null                       | 0                | 0                |
| Distances GPU égales à `tMaxLocal`        | 6 699 / 6 699    | 0                |
| Distances CPU égales à la distance sphère | 6 699 / 6 699    | 6 699 / 6 699    |
| Écarts > 1 m                              | 6 699            | 0                |
| Écarts > 10 cm                            | —                | 2                |
| Écart maximal                             | 49 960,26 m      | 0,14956 m        |
| Écart moyen                               | 16 193,96 m      | 0,00255 m        |
| Hors tolérance ADR-0015 révision 1        | —                | 0 / 6 699        |

Le résidu maximal est compatible avec l’arrondi `Float32` des positions
translatées : la tolérance ADR-0015, non modifiée, couvre les 6 699 comparaisons.
La campagne G4 officielle n’a pas été relancée ; ses métriques, son seuil et sa
revue humaine restent archivés tels quels. Le détail est dans
[`runs/g4-tiles3d-adr0019-validation.md`](../performance/runs/g4-tiles3d-adr0019-validation.md).

## Risques

- **Résidu `Float32`** : la translation par l’origine du premier rayon limite la
  perte mais ne garantit pas l’égalité bit-à-bit. Une tolérance non nulle doit
  être justifiée par une cause mesurée, pas ajustée après lecture.
- **Contrat de premier hit** : avec plusieurs proxies, le `min(t)` exhaustif du
  GPU reste à confronter à l’arrêt anticipé du BVH CPU ; les jeux synthétiques
  documentent déjà 146 rayons divergents, mais la scène G4 n’en comporte qu’un.
- **Mesure de gain** : le coût du noyau ne doit pas augmenter puisque
  `sphereT` est déjà calculé ; le vérifier sur le banc G5 avant toute claim de
  performance. Un gain net intégré inférieur à 25 % reste un échec.
- **Régressions de cache** : une empreinte ou une version de maillage non
  migrée peut afficher une ancienne géométrie.

## Hors périmètre

- L’implémentation est limitée à la branche sans OBB du noyau GPU : aucun
  changement d’API publique, de format de texture, de contrat CPU, de seuil ou
  de campagne officielle.
- Aucune réouverture du seuil G4, de la tolérance ADR-0015 ni de la résolution
  interne.
- Aucune adoption de la référence `HIGH` sans campagne qualifiée.
- Aucun push ni merge ; commits locaux uniquement, sans modification de
  `README.md`.

## Références

- [Diagnostic de la divergence du snapshot 3D Tiles](../performance/runs/g4-tiles3d-snapshot-divergence.md)
- [Rapport de distances avant correction](../performance/runs/g4-tiles3d-distance-diagnosis.json)
- [Rapport de distances après correction](../performance/runs/g4-tiles3d-distance-diagnosis-after-adr0019.json)
- [Localisation pixel](../performance/runs/g4-pixel-diff-localization.json)
- [Synthèse visuelle G4](../performance/g4-visual-qualification.md)
- [ADR-0015 — Contexte GPU indépendant](ADR-0015-contexte-gpu-independant-sensor-manager.md)
- Code concerné : `src/core/Tiles3DGpuOcclusion.js`,
  `src/core/Tiles3DOcclusion.js`, `src/core/SensorManager.js`,
  `src/core/DetailedSensor.js`.
