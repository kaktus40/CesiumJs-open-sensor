# Dossier de décision — état du POC GPU au 24 novembre 2026

## Statut

**Document non décisionnel**, préparé à la demande de l’utilisateur une fois les
qualifications measure-only terminées. Il consolide les preuves existantes et
présente les arbitrages possibles. Il ne lance aucune campagne, n’adopte aucun
backend, ne modifie aucun fichier de production, aucun seuil, aucune tolérance
ni aucune résolution.

La consigne initiale a ensuite été levée par l’utilisateur (« rapatrie si on a
fait le tour de la question »). Le rapatriement a été effectué localement sur
`open-sensor/bootstrap` dans le worktree principal : preuves measure-only
uniquement (`docs/` et bancs `scripts/`), sans `src/`, sans `package.json`, sans
`run-tests.mjs`, sans `prototype/`, sans `Specs/` ni `tests/e2e/`, sans activation
du backend et sans push ni merge. Les bancs archivés sont des pièces historiques :
ils requièrent la branche POC et ses modules `src/` pour être rejoués ; ils ne
sont pas exécutables sur cette branche de référence.

## Décisions du 24 novembre 2026

À la suite du rapatriement des preuves dans `open-sensor/bootstrap` (commit local
`3a06970`), l’utilisateur a arbitré les points encore ouverts :

- **ADR-0018** : cadrer la révision, sans adopter le backend ni modifier `src/` ;
  le projet non décisionnel décrit désormais les prérequis d’une révision future.
- **G4** : aucune campagne visuelle ; le verdict KO du 23 novembre est conservé,
  seuils et revue humaine inchangés.
- **G5** : requalification avec rendu Cesium actif, protocole, résolution et
  seuil figés inchangés ; le verdict reste négatif avec un delta GPU/CPU de
  −5,91 %. Voir la
  [synthèse de requalification](runs/g5-query-verdict-render-active.md).
- **G6** : non ouverte, matrice des kernels restants non publiée.
- **ADR-0014** : maintenue en brouillon et non implémentée.

Aucune de ces décisions n’autorise l’adoption du backend, une nouvelle campagne
visuelle, un changement de production, un push ou un merge.

## État de l’arbre

- branche locale : `open-sensor/bootstrap` (worktree principal) ;
- arbre de travail propre après le commit local de suivi des décisions ;
- aucun push, aucun merge ; `README.md` non modifié ;
- signature GPG désactivée pour les commits locaux :
  `git -c commit.gpgsign=false commit --no-gpg-sign`.

## Ce qui est établi

| Volet                  | Preuve                                                                                                                 |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Noyau 3D Tiles         | 746 proxies, 12 288 rayons, 3 528 hits, 0 divergence, erreur max 0,00543 m, 9 exécutions bit-identiques sur 9          |
| Géométrie réelle       | 10 OBB extraits de `buildings.b3dm`, centres vérifiés à 8,2×10⁻⁵ m, 209 hits sur 2 048 rayons, 3 empreintes identiques |
| Intégration `viewOf()` | 12 scénarios G3, 6 senseurs GPU, 0 écart backend, 0 écart oracle, `gpuExercised: true`, `accepted: true`               |
| ADR-0019               | distance de sphère conservée pour les proxies sans OBB, validée matériellement                                         |
| Non-régression du banc | empreintes `extended` et `historical` inchangées après l’ajout de la source b3dm                                       |
| Validations            | 307 tests, `npm run lint`, `npm run preflight`, `npx prettier --check .`, `git diff --check`                           |

Toutes ces preuves sont **measure-only** : aucun rendu Cesium concurrent, aucun
changement du contrat `Promise<SensorView[]>`, `getTiles3DSampler()` reste CPU,
aucune API publique ajoutée. Le drapeau `_enableQueryRasterGpu` n’est activé que
dans la page de qualification, jamais dans `src/` ; sa valeur de production
reste `false`.

Références détaillées :
[ADR-0020](../decisions/ADR-0020-exactitude-noyau-3dtiles-ob.md),
[qualification b3dm](runs/tiles3d-gpu-obb-b3dm-qualification.md),
[requalification G3](runs/visibility-query-gpu-qualification-after-adr0019.md).

## Ce qui reste ouvert

| Point         | État figé                                                                                                                                                                              |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G5 — gain net | ❌ campagne initiale : 0,900 / 5 565,300 / 5 911,800 ms, delta −6,23 % ; requalification avec rendu actif : 2,800 / 5 554,600 / 5 882,800 ms, delta −5,91 % ; seuil ≥ 25 % non atteint |
| G4 — visuel   | ❌ PSNR 24,731231 dB, SSIM 0,611056, 81,32 % de pixels éloignés ; revue humaine défavorable                                                                                            |
| G6            | non ouverte, matrice des kernels restants non publiée                                                                                                                                  |
| ADR-0014      | brouillon, non implémentée                                                                                                                                                             |
| ADR-0018      | en attente ; adoption du backend non autorisée                                                                                                                                         |

L’exactitude du noyau ne lève aucun de ces points. Le coût intégré reste dominé
par le readback et le résidu CPU ; un réglage de marge, de batching ou de
résolution ne comblerait pas l’écart G5. Une adoption exigerait le portage GPU
de la predicate d’occlusion.

## Arbitrages

L’utilisateur a levé la consigne initiale une fois les qualifications terminées.
L’option 2 est celle qui a été appliquée ; les autres restent documentées à titre
de comparaison.

### 1. Rester en l’état

Conserver la branche locale et ne rien rapatrier. Aucune action supplémentaire.
Conséquence : les preuves restent hors de la branche principale ; G4, G5, G6 et
l’ADR-0018 conservent leur verdict. C’était la consigne initiale, désormais
levée.

### 2. Rapatrier uniquement les preuves — option retenue

Rapatriement local des éléments measure-only : ADR, oracle, bancs, rapports JSON
et synthèses. Conditions respectées : aucun fichier de `src/` modifié, aucun
backend activé, aucun seuil réécrit, G4 KO et G5 négative conservés tels quels.
L’option a été appliquée le 24 novembre 2026 sur `open-sensor/bootstrap`, sans
push ni merge.

### 3. Préparer la révision ADR-0018

Cadrer documentairement le portage GPU de la predicate d’occlusion et un
protocole G5 figé avant lecture. Prérequis : coût intégré mesuré avec rendu
Cesium actif, exactitude bout en bout maintenue, repli CPU conservé. Aucune
adoption n’en découle sans décision formelle séparée ; G5 reste figée et
négative. Voir le
[projet de révision non décisionnel](../decisions/projet-revision-ADR-0018.md).

### 4. Nouvelle campagne visuelle

Uniquement sur décision explicite. Les seuils arrêtés avant lecture sont
conservés (PSNR ≥ 30 dB, SSIM ≥ 0,95, ≤ 5 % de pixels éloignés), seule la
référence `HIGH` est renouvelée et la revue humaine reste requise. Tant que la
campagne n’est pas autorisée, G4 reste KO sur la preuve du 23 novembre.

## Ce que ce dossier ne fait pas

- aucun commit de production, aucun push, aucun merge ;
- aucun fichier de `src/`, `Specs/`, `tests/e2e/`, `prototype/`, `package.json`
  ni `run-tests.mjs` modifié ;
- aucune campagne visuelle ou matérielle officielle ;
- aucune modification de `README.md`, des seuils, de la tolérance ADR-0015, de
  la résolution 256 × 256 ou de `_enableQueryRasterGpu = false` ;
- aucune ouverture de G6, aucune adoption de l’ADR-0014 ou du backend GPU.

## Références

- [Passation G4/G5](g4-g5-handoff.md)
- [Journal du 24 novembre](../work-log/2026-11-24.md)
- [Projet de révision ADR-0018](../decisions/projet-revision-ADR-0018.md)
- [Cartographie du coût intégré G5](runs/g5-integrated-cost-mapping.md)
- [Requalification G5 avec rendu actif](runs/g5-query-verdict-render-active.md)
