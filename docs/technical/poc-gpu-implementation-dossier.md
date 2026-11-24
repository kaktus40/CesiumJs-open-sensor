# Dossier d’implémentation — chemin GPU 3D Tiles

## Statut

Dossier préparé le 23 novembre 2026, puis ouvert pour implémentation sur la
branche `feat/gpu-occlusion-3dtiles`. Les lots 1 (oracle révisé), 2 (contexte
WebGL2), 3 (pipeline 3D Tiles), 4 (publication snapshot N-1) et 5 (volet code :
empreinte GPU et versions de maillage) sont terminés. La campagne visuelle G4 a
été exécutée avec 3D Tiles actifs : captures et métriques archivées, critères
automatiques KO et revue humaine défavorable. Le snapshot N-1 reste le contrat du
maillage V. L’ADR-0017 a remplacé la requête publique par
`SensorManager.viewOf()` en `Promise<SensorView[]>`, exacte par rasterisation CPU
depuis l’origine du senseur. L’ADR-0018 a ajouté un backend GPU interne de
sélection conservative des pixels, qualifié exact mais non adopté : la porte G5
est négative et le backend reste désactivé par défaut.

Références :

- branche d’implémentation : `feat/gpu-occlusion-3dtiles`, créée depuis `f9b8126`
  (elle-même depuis la référence POC `30a764c`) ;
- branche documentaire : `poc/gpu-occlusion` sur `f9b8126` ;
- référence avant POC : `d12733a`, tag `reference-pre-poc` ;
- [ADR-0015, révision 1](../decisions/ADR-0015-contexte-gpu-independant-sensor-manager.md) ;
- [ADR-0016 adoptée](../decisions/ADR-0016-proposition-criteres-gpu-poc.md) ;
- [ADR-0017 — Requête de visibilité globale exacte](../decisions/ADR-0017-requete-visibilite-globale-exacte.md) ;
- [ADR-0018 — Rasterisation GPU de la requête](../decisions/ADR-0018-rasterisation-gpu-requete.md) ;
- [Synthèse G4](../performance/g4-visual-qualification.md) ;
- [Passation de fin de session](../performance/g4-g5-handoff.md) ;
- [Rapport G4](../performance/runs/g4-visual-qualification.json) ;
- [Témoin G4 sans tuiles](../performance/runs/g4-visual-qualification-no-tiles.json) ;
- [Protocole G5 figé](../performance/g5-query-protocol.md) ;
- [Verdict G5](../performance/runs/g5-query-verdict.json) ;
- [Oracle révisé](../performance/poc-oracle-revised.md) ;
- [Qualification matérielle](../performance/poc-hardware-qualification.md) ;
- [Rapport intégré](../performance/poc-integrated.md).

## Décisions déjà acquises

| Sujet                      | Décision                                                                      |
| -------------------------- | ----------------------------------------------------------------------------- |
| Critère d’exactitude       | `d_cpu` = minimum exhaustif ; tolérance `max(1e-3 m, 1e-5 × d_cpu)` inchangée |
| Classification             | Zéro désaccord hit/null conservé                                              |
| Gain                       | ≥ 25 % sur `tiles3d` à 500 senseurs, rendu Cesium actif inclus                |
| Gain mesuré                | 99,47 % sur RTX 5060, sampler isolé ; non transposable tel quel en production |
| Gain G5 sur la requête     | −656 766,67 % baseline→GPU ; seuil 25 % non atteint, backend GPU non adopté   |
| Résultat G4                | 24,73 dB, 0,6111, 81,32 % de pixels éloignés ; critères automatiques KO       |
| Contrat de requête         | `SensorManager.viewOf()` → `Promise<SensorView[]>` (ADR-0017)                 |
| Maillage V                 | Snapshot N-1 synchrone, fraîcheur explicite `stale`/`inFlight` conservée      |
| `Promise`                  | Retenue pour les requêtes, écartée pour le maillage V                         |
| Seuil visuel `HIGH`        | PSNR ≥ 30 dB, SSIM ≥ 0,95, ≤ 5 % de pixels éloignés ; arrêté le 23/11/2026    |
| Première cible             | Sampler 3D Tiles uniquement                                                   |
| Surface publique           | `manager.viewOf()` ajoutée, `sensor.viewOf()` retirée (ADR-0017)              |
| CZML `reset()`/`dispose()` | Pas d’exposition sans accord distinct                                         |
| Git                        | Aucun push ni merge ; commits locaux uniquement                               |

Les 146 écarts observés avec l’oracle initial sont désormais classés comme
divergence entre le visiteur CPU à arrêt anticipé et le minimum exhaustif. Le
noyau GPU est à 0 écart avec la référence révisée. Ce reclassement est une
décision de spécification, pas une correction silencieuse du passé.

## Conditions d’entrée

Aucune modification de `src/` ne doit commencer avant que toutes les conditions
suivantes soient réunies :

1. accord explicite de l’utilisateur pour ouvrir l’implémentation ✅ ;
2. branche d’implémentation créée depuis `f9b8126`, sans push ✅ ;
3. ADR-0015 révision 1 et ADR-0016 adoptées et archivées ✅ ;
4. oracle révisé rejoué avec 0 désaccord de classification et 0 écart de
   distance contre `computeExhaustiveMin` ✅ ;
5. liste des 34 sites d’appel `viewOf()` et des visualizers concernés validée ✅
   (audit historique ; la migration vers `manager.viewOf()` est désormais
   spécifiée par l’ADR-0017) ;
6. seuil visuel de la nouvelle référence `HIGH` arrêté **avant** toute lecture
   de la campagne d’implémentation ✅.

Ces conditions ont permis d’ouvrir les lots 0 à 5. L’ADR-0017 ajoute une
condition pour le lot de requête : un accord explicite distinct est nécessaire
avant toute modification de `src/` pour `SensorManager.viewOf()`, car la
précision y est privilégiée et la surface publique change.

## Lots prévus

### Lot 0 — Isolement et reprise ✅

- Créer une branche d’implémentation depuis `f9b8126`, par exemple
  `feat/gpu-occlusion-3dtiles`.
- Conserver `poc/gpu-occlusion` comme branche de référence documentaire.
- Ne pas toucher au dépôt principal, ne pas pousser, ne pas merger.
- Garder les rapports POC archivés : aucune réécriture des mesures existantes.

**Sortie** : branche propre, références Git enregistrées, aucun changement de
production.

### Lot 1 — Oracle révisé et contrat de distance ✅

- Rendre la distance CPU de référence explicite : `computeExhaustiveMin` sur tous
  les occulteurs candidats.
- Conserver le visiteur CPU à arrêt anticipé pour le rendu actuel, mais ne plus
  l’utiliser comme référence d’oracle.
- Archiver séparément les 146 divergences visiteur/minimum avec leurs rayons,
  distances et identifiants.
- Écrire les tests unitaires du contrat révisé : classification, distance,
  `d_cpu` révisé, rejet de l’ancienne référence.
- Publier un rapport d’oracle révisé avant tout banc GPU d’implémentation.

**Sortie** : 0 désaccord hit/null, 0 écart de distance, divergence historique
archivée sans correction silencieuse. Voir
[le rapport dédié](../performance/poc-oracle-revised.md) et
[`runs/poc-oracle-revised.json`](../performance/runs/poc-oracle-revised.json).

**Risque** : confondre le gain de performance du visiteur CPU et la référence de
distance. Le premier reste une optimisation, le second une spécification.

### Lot 2 — Contexte WebGL2 propriété du manager ✅

- Création paresseuse d’un contexte WebGL2 par `SensorManager`, via
  `src/core/GpuComputeContext.js`.
- Aucun accès à `scene.context` ni aux contextes privés de Cesium ; aucun canvas
  partagé avec le rendu.
- Programmes, buffers, textures et staging de readback contrôlés par la
  bibliothèque via `track()` / `release()` / `dispose()`.
- Détection des capacités, timer GPU si disponible, gestion de la perte de
  contexte et destruction idempotente dans `SensorManager.destroy()`.
- Repli CPU complet sur document absent, WebGL2 indisponible, contexte invalide,
  méthode requise manquante ou perte de contexte.

**Sortie** : sept tests de cycle de vie et de repli dans
`Specs/GpuComputeContextSpec.js`, aucun changement de surface publique : les
nouvelles méthodes du manager sont internes (`_ensureGpuContext`,
`_gpuAvailable`, `_canUseGpuForTiles3D`) et le nouveau module n’est pas exporté
par `src/index.js`.

**Risque** : le coût d’un contexte par manager n’est pas mesuré dans le POC. Il
doit être inclus dans la campagne d’implémentation (lot 6). Le lot 2 ne branche
pas encore le sampler GPU : le chemin CPU reste seul actif.

### Lot 3 — Pipeline 3D Tiles ✅

- Reprendre le pipeline du POC dans `src/core/Tiles3DGpuOcclusion.js` : texture
  de boîtes englobantes, passe 1 conservative sans arrêt anticipé, kernel
  sphère/OBB, synthèse `min(t)`.
- Marge conservative de 2 m, capacité maximale de 512 proxies et lot de 2 048
  rayons ; débordement, compilation invalide ou readback invalide renvoient un
  repli CPU explicite.
- Contrat de sortie `(t, type, id, candidats)` documenté et décodé par
  `decodeTiles3DGpuResult`, avec les identifiants de candidats conservés pour
  diagnostic.
- Mesures par phase exposées à l’exécution : `buildMs`, `uploadMs`,
  `dispatchMs`, `syncMs`, `readbackMs`, `repackMs` et `totalMs`. L’archivage
  matériel de ces mesures reste au lot 6.
- Les proxies sans OBB conservent le contrat CPU : un hit de sphère renvoie
  `maximumRadius`, sans inventer de géométrie plus précise.
- Les autres familles de géométrie restent hors de ce lot.

**Sortie** : pipeline intégré au manager via `_computeTiles3DGpu()`, six tests
dans `Specs/Tiles3DGpuOcclusionSpec.js`, aucun classement final en dehors de la
synthèse. Le sampler public continue d’utiliser le chemin CPU : le lot 4 reprendra
les résultats GPU sans changer l’API.

**Risque** : l’exactitude des shaders reste qualifiée par les bancs POC
archivés ; ce lot valide le contrat CPU, le décodage et le repli, sans campagne
matérielle supplémentaire.

### Lot 4 — Publication snapshot N-1 ✅

- `src/core/Tiles3DSnapshot.js` double-tamponne les résultats par senseur : une
  frame remplit `pending`, la frame suivante publie ce lot avant d’ouvrir le
  nouveau. `viewOf()` ne peut donc lire que le résultat N-1 complet, jamais une
  écriture partielle. Le jeton de version porte `publishedVersion`,
  `currentVersion`, `inFlight` et le nombre de senseurs publiés/en attente.
- `DetailedSensor` héberge un lecteur GPU interne (`_setTiles3DGpuReader`) et une
  grille figée (`_getTiles3DGpuGrid`). L’identité de la grille est stable par
  comparaison de contenu : `_finalizeMesh()` libère `_scan`, mais un `viewOf()`
  ultérieur ne recrée pas une grille équivalente et n’invalide pas à tort un
  snapshot encore valide. Le sampler public `getTiles3DSampler()` reste CPU.
- `viewOf()` garde exactement sa signature synchrone et son type de retour
  `{ sensor, distance, inVolume, occluded, occludedBy }`. Un champ additif
  `freshness` porte `snapshotVersion`, `currentVersion`, `stale`, `inFlight`,
  `source` (`gpu`/`cpu`) et `usedGpu`. Un résultat sans hit conserve ce champ
  grâce à une sentinelle `Infinity` interne, reconvertie en `null` par
  `_firstHit()`. Aucune `Promise` n’est exposée.
- Invalidation : versions `entities`, `terrain`, `tiles3D`, `ellipsoid`, version
  du senseur et identité stable de la grille GPU. Une défaillance du backend ou
  une perte de contexte WebGL2 invalide tous les snapshots et déclenche un repli
  CPU ciblé sur la lecture concernée, sans toucher au maillage déjà publié.
- Audit des appelants : les **34 sites** de `viewOf()` restent synchrones et
  conservent leurs champs historiques ; aucun ne consomme `freshness` pour
  décider de son résultat. `getSensorsSeeing()` n’existe plus dans le code courant
  (seules subsistent des mentions historiques dans `CHANGELOG.md`, `docs/TODO.md`,
  `ADR-0005` et `ADR-0016`). Les visualizers passent par `manager.update()`, dont
  la signature n’a pas changé : ils consomment toujours `getMesh()` et
  `getMeshVersion()`. Aucune migration d’appelant n’a donc été nécessaire.

**Sortie** : `Specs/GpuSnapshotSpec.js` ajoute cinq tests sans GPU réel ni timing :
double tampon, invalidation par version, consommation N-1 dans `viewOf()`, repli
CPU sur version périmée, repli sur défaillance backend et compatibilité des
appelants. Au total **293 tests passent**. Aucune nouvelle méthode ni option
publique, aucun changement de CZML, ni de `README.md` racine.

**Risque** : une frame de latence peut être visible lors de mouvements rapides.
La revue humaine reste obligatoire ; le seuil visuel de la référence `HIGH` doit
être arrêté avant toute lecture de campagne (lot 5).

> **Supersédance (ADR-0017).** Le contrat synchrone décrit ci-dessus et le champ
> `freshness` ont été conservés pour le maillage V uniquement. Pour les requêtes,
> `DetailedSensor.viewOf()` est remplacé par `SensorManager.viewOf()` en
> `Promise<SensorView[]>` : plus de `nearestGridCell` ni de mise à l’échelle
> `maxT / tMaxGrid`, mais une rasterisation exacte depuis l’origine du senseur.
> Les 34 sites d’appel et `runQuery()` du prototype deviennent `await`. Les
> paragraphes ci-dessus décrivent l’état du lot 4, pas le contrat public retenu.

### Lot 5 — Maillage V, signatures et référence `HIGH`

- Intégrer le backend et une empreinte du contenu GPU dans `sensorSignature` et
  `getMeshVersion()`.
- Garantir la stabilité de version pour deux frames au résultat identique, et un
  changement de version dès que le résultat diffère.
- Éviter la recréation de primitive à chaque frame.
- Archiver une nouvelle référence `HIGH` après stabilisation, avec captures et
  métriques visuelles.
- Seuil visuel arrêté avant lecture le 23 novembre 2026, sur proposition de
  reprise explicite de l'ADR-0012 : **PSNR ≥ 30 dB, SSIM ≥ 0,95 et au plus 5 %
  de pixels dont un canal diffère de plus de 10 sur 255**. Il s'applique à la
  comparaison entre la référence CPU stabilisée et la candidate GPU stabilisée,
  après `globe.tilesLoaded`. Les anciens seuils pixel-identiques ne sont plus
  une non-régression directe puisque l'invariant est rouvert ; la revue humaine
  des captures reste obligatoire.

**État partiel (code)** : l’empreinte canonique est calculée sur le snapshot N-1
réellement consommé, quantifiée au millimètre et bornée par la portée de chaque
cellule. `getMeshVersion()` reste numérique : en mode CPU il conserve le compteur
d’invalidation, en mode GPU il dérive de l’empreinte, du backend, des versions
entités/terrain/ellipsoïde, du LOD et des bornes Z. `_version` reste le jeton de
validité du snapshot et n’est jamais modifié par l’empreinte. Le backend
(`gpu-<génération>` ou `cpu`) et l’empreinte forment une clé runtime maintenue
par le visualizer : elle complète `sensorSignature()` dans la clé de cache sans
changer la fonction publique ni recréer le senseur quand seul le contenu change.
Un changement d’empreinte déclenche un recalcul du maillage sans toucher au jeton
de snapshot ; deux frames au même résultat gardent la même version.

**Sortie visuelle** : la campagne officielle a été exécutée avec 3D Tiles actifs
et rendu Cesium actif. La référence CPU `HIGH` et la candidate GPU sont archivées
dans `runs/g4/`, avec le rapport `runs/g4-visual-qualification.json`. Les
critères automatiques sont KO : PSNR 24,73 dB, SSIM 0,6111 et 81,32 % de pixels
éloignés, contre 30 dB, 0,95 et 5 % exigés. Un témoin sans 3D Tiles donne
107,62 dB, SSIM ~1 et 0,00 % de pixels éloignés : le harnais est stable et la
divergence est localisée au backend du snapshot 3D Tiles. La revue humaine a été
effectuée via `runs/g4/review.html` et est défavorable : artefacts d’horizon ou
de masque de terrain, palette et transparence peu lisibles avec 100 senseurs.
Une capture complémentaire non décisionnelle a ensuite été générée avec
12 senseurs opaques et une palette contrastée, patchés uniquement dans le
navigateur par le banc (`npm run review:visual:g4`), sans changement de
production ni modification du rapport officiel ; ses métriques sont également
KO et elle ne remplace pas la campagne. L’utilisateur a validé cette aide pour sa
lisibilité, sans que cela ne réhabilite la revue officielle défavorable ni la
porte G4. Voir [la trace de revue officielle](../performance/runs/g4/human-review.md),
[la trace de la capture complémentaire](../performance/runs/g4-review-12-opaque/human-review.md)
et [la synthèse G4](../performance/g4-visual-qualification.md). Le seuil n’a pas
été réajusté après lecture.

### Lot 6 — Qualification d’implémentation et budgets

- Trois exécutions minimum sur le même GPU, le même pilote, la même résolution
  CSS et le même navigateur.
- Enregistrer renderer, timer GPU, création du contexte, coût CPU de soumission,
  temps GPU, synchronisation, readback, upload, rendu Cesium actif, canvas et
  `renderQuality`.
- Requalifier le budget 557 ms et le budget CPU 2 ms/image.
- Vérifier le gain net intégré ≥ 25 % sur `tiles3d` à 500 senseurs.
- Publier FPS moyen/minimum, nombre de résultats N-1 consommés et nombre de
  replis CPU.
- Aucune assertion e2e dépendante du timing ni du contenu de la première frame.

**Sortie** : rapport d’implémentation distinct du rapport POC, conclusion
explicite sur l’adoption production.

### Lot 7 — Kernels restants avant adoption structurante

Tant que ces kernels ne sont pas implémentés, le chemin GPU reste une première
brique ciblée, pas une adoption structurante :

- ellipsoïde ;
- OBB générique ;
- cylindre ;
- plan ;
- triangles de mur ;
- terrain/horizon.

**Sortie** : matrice de couverture des occulteurs et décision explicite sur
l’extension ou la limitation du chemin GPU.

### Lot 8 — Requête globale exacte (ADR-0017) — volet code terminé

- Remplacer `DetailedSensor.viewOf()` par `SensorManager.viewOf(target)` en
  `Promise<SensorView[]>`, triée par distance croissante, avec `distance`,
  `azimuth` et `elevation` dans le repère NED local de la cible.
- Réutiliser `Cesium.Transforms.northEastDownToFixedFrame()` pour le repère ;
  ellipsoïde des options, sinon `Ellipsoid.WGS84`.
- Rasterisation CPU depuis l’origine du senseur, 256 × 256, en réutilisant
  `_firstHitInfo()` comme oracle ; early exit à la première facette vue ; motif
  et `[zMin, zMax]` appliqués au point d’intersection.
- Extraire les facettes des entités : surfaces analytiques conservées telles
  quelles, triangles issus des descripteurs, `model` limité à l’AABB et entité
  sans graphisme volumique ramenée à une facette ponctuelle.
- Migration des specs, de `runQuery()`, des bancs et des huit appels e2e ; retrait
  de la méthode publique `DetailedSensor.viewOf()`.
- Aucune modification du chemin de rendu V, qui garde le snapshot N-1.

**Sortie** : requête exacte sans `nearestGridCell` implémentée et validée par
305 tests, ESLint et Prettier. G3 est requalifiée par oracle indépendant :
12 scénarios, 12 comparaisons, zéro écart d’implémentation et zéro écart de
convergence 256 × 256 → 512 × 512. G4 et G5 restaient fermées à ce stade.
Aucune campagne ni lecture de métriques visuelles effectuée.

### Lot 9 — Backend GPU de la requête (ADR-0018) — en attente

- Ajouter `src/core/QueryRasterGpu.js` : contexte WebGL2 dédié, passe conservative
  sur la grille 256 × 256, débordement et absence de WebGL2 renvoyant un repli
  CPU. Le pixel retenu reste validé par la predicate CPU exacte.
- Brancher le backend dans `SensorVisibilityQuery.js` et le cycle de vie du
  `SensorManager`, sans nouvelle méthode ni option publique : le drapeau interne
  `_enableQueryRasterGpu` vaut `false` par défaut.
- Qualifier l’exactitude GPU avant tout gain : `npm run qualify:query:gpu`,
  12 scénarios GPU/CPU/oracle, zéro écart, 6 senseurs réellement traités par le
  GPU, renderer NVIDIA vérifié.
- Exécuter le protocole G5 figé : baseline synchrone au commit `6543529`,
  contrôle CPU exact, candidat GPU, trois exécutions, rendu Cesium actif.

**Sortie** : backend exact mais **non adopté**. À 500 senseurs, la baseline est
à 0,900 ms, le contrôle CPU à 5 565,300 ms et le candidat GPU à 5 911,800 ms ;
le gain baseline→candidat est de −656 766,67 % et le delta GPU/CPU de −6,23 %.
La synchronisation et le readback par senseur s’ajoutent à un early-exit CPU qui
échantillonne déjà très peu de pixels. Conformément à l’ADR-0018, le backend
reste en attente et le chemin CPU demeure la référence. Voir
[le verdict](../performance/runs/g5-query-verdict.json) et
[le protocole](../performance/g5-query-protocol.md).

**Risque** : toute adoption relève d’une révision de l’ADR-0018 avec portage GPU
de la predicate d’occlusion ; ajuster le gain ou la résolution après lecture est
exclu.

## Portée hors lot

- Aucune exposition publique de `reset()` / `dispose()` CZML.
- Aucune modification du `README.md` racine.
- Aucune assertion e2e de timing ni de première frame.
- Aucun push, merge ou intégration au dépôt principal.
- Aucune réouverture de la tolérance numérique de 1e-3 m.
- Aucune méthode publique de niveau d’immersion ni option publique de
  résolution de rasterisation (ADR-0017) ; ces sujets demandent une ADR dédiée.

## Tests à prévoir

| Domaine              | Contrôle                                                                       |
| -------------------- | ------------------------------------------------------------------------------ |
| Oracle révisé        | `d_cpu` = minimum exhaustif, 0 désaccord, divergence archivée ✅               |
| Contexte GPU         | création paresseuse, destruction idempotente, perte de contexte, repli ✅      |
| Pipeline 3D Tiles    | passe 1 sans faux négatif, synthèse `min(t)`, débordement -> repli CPU ✅      |
| Snapshot N-1         | immuabilité, `stale`/`inFlight`, absence de lecture partielle ✅               |
| Appelants            | 34 sites `viewOf()`, `getSensorsSeeing()`, visualizers ✅                      |
| Versions de maillage | stabilité si résultat identique, changement si résultat différent ✅           |
| Requête globale      | `manager.viewOf()` async, NED Cesium, rasterisation 256 × 256, early exit ✅   |
| Oracle G3            | 12 scénarios, 0 écart d’implémentation et 0 écart de convergence ✅            |
| Backend GPU requête  | 12 scénarios GPU/CPU/oracle, 0 écart, 6 senseurs GPU, NVIDIA ✅                |
| Visuel               | captures archivées, seuil arrêté avant lecture, critères KO, revue défavorable |
| Performance          | 3 exécutions matériel, rendu actif, gain ≥ 25 %, budgets requalifiés           |
| Surface publique     | `manager.viewOf()` ajoutée (ADR-0017), pas de `reset()`/`dispose()` CZML       |

## Portes de sortie

| Porte | Condition                                                        | État |
| ----- | ---------------------------------------------------------------- | ---- |
| G0    | Accord explicite pour modifier `src/`                            | ✅   |
| G1    | Oracle révisé vert et divergence historique archivée             | ✅   |
| G2    | Contexte GPU et repli CPU validés                                | ✅   |
| G3    | Cohérence de la requête globale exacte (ADR-0017)                | ✅   |
| G4    | Nouvelle référence `HIGH` archivée et revue humaine effectuée    | ❌   |
| G5    | Gain net ≥ 25 % sur la requête, matériel et rendu Cesium actifs  | ❌   |
| G6    | Matrice des kernels restants publiée avant adoption structurante |      |

La porte G4 a été instruite sur matériel NVIDIA avec 3D Tiles actifs. Les
captures, les métriques et un témoin sans tuiles sont archivés ; les critères
automatiques figés avant lecture ne passent pas et la revue humaine, effectuée,
est défavorable. La porte est donc KO, sans réouverture du seuil ni masquage de
la divergence. Une capture complémentaire 12 senseurs opaques a été ouverte dans
Firefox et validée par l’utilisateur pour sa lisibilité ; elle est non
décisionnelle et ne change pas ce verdict. Voir
[la trace de revue officielle](../performance/runs/g4/human-review.md),
[la trace complémentaire](../performance/runs/g4-review-12-opaque/human-review.md)
et [la synthèse G4](../performance/g4-visual-qualification.md).

La porte G3, initialement fermée sur le snapshot N-1, a été **réouverte** par
l’ADR-0017 puis requalifiée sur la requête globale exacte. Le rapport
[`visibility-query-qualification.md`](../performance/visibility-query-qualification.md)
archive le protocole et le verdict : zéro écart d’implémentation et zéro écart
de convergence sur douze scénarios. G5 a porté sur la requête, le gain du
maillage V n’étant pas transposable à une rasterisation 256 × 256. Le protocole
a été figé avant lecture (baseline, dénominateur, candidat) ; le verdict est
négatif et le backend GPU non adopté. Le gain du sampler isolé ne compense pas
le surcoût de la requête complète.

L’accord G0 autorisait les modifications de `src/` sur la branche isolée pour les
lots 0 à 5. Le changement de surface publique décidé par l’ADR-0017 a fait l’objet
d’un accord explicite postérieur, qui a étendu le périmètre du lot 8 à `src/`,
`prototype/`, `scripts/` et `tests/e2e/`. Aucune assertion e2e dépendante du
timing ou du contenu de la première frame n’a été ajoutée.

## Mesures POC à ne pas surestimer

- Le gain de 99,47 % porte sur le **sampler 3D Tiles isolé**, pas sur les
  1 615 ms du scénario complet.
- Le coût du contexte WebGL2 par manager, la migration des appelants, la
  consommation N-1 et la nouvelle référence `HIGH` ne sont pas inclus dans ce
  chiffre.
- Le banc e2e matériel mesure 566,28 ms pour 500 volumes en 1920×1080, sans
  pipeline POC branché. Ce chiffre ne valide ni n’invalide le gain d’occlusion.
- Le remplissage reste dominant : le quart de résolution ramène 566,28 ms à
  39,10 ms. Le gain d’occlusion et le gain de résolution sont additifs par
  poste, pas substituables.

## Prochaine action

Le lot 8 est implémenté et G3 est qualifiée : `SensorManager.viewOf()` renvoie
un `Promise<SensorView[]>` trié par distance, calculé par rasterisation CPU
exacte depuis l’origine du senseur, et un oracle indépendant confirme
l’exactitude et la convergence de l’échantillonnage. Les documents courants sont
alignés : plus aucune section active ne présente le snapshot N-1 comme le
contrat des requêtes.

La qualification GPU est verte mais G5 est négative : le backend GPU reste
désactivé par défaut et en attente, sans ajustement du seuil ni de la
résolution. La campagne visuelle G4 a été exécutée : les captures et les métriques
sont archivées, le témoin sans tuiles prouve la stabilité du banc, mais les
critères automatiques sont KO avec 3D Tiles actifs. La revue humaine a été
effectuée sur `runs/g4/review.html` et est défavorable ; sa trace est archivée
dans `runs/g4/human-review.md`. Une capture complémentaire 12 senseurs opaques,
patchée uniquement dans le navigateur par le banc, a été ouverte dans Firefox et
validée par l’utilisateur pour sa lisibilité ; elle est non décisionnelle et ne
modifie ni le rapport officiel, ni la revue défavorable, ni la production.

L’arbitrage suivant porte sur l’investigation de la divergence visuelle du
snapshot 3D Tiles ou sur la porte G6 (matrice des kernels restants). G5 est
close sur un verdict négatif ; G4 est KO sur les critères automatiques ; G6
reste ouverte. Aucune modification de production n’est appliquée pour masquer
la divergence et aucun seuil n’est réécrit après lecture. Les lots 0 à 8 restent
verts avec 306 tests, `npm run preflight` et `git diff --check`.

L’état complet de fin de session, les points d’entrée et l’ordre de reprise sont
consignés dans [la passation G4/G5](../performance/g4-g5-handoff.md).

## Mise à jour du 24 novembre 2026

L’arbitrage évoqué ci-dessus est tranché : l’utilisateur a choisi d’investiguer
la divergence du snapshot 3D Tiles avant toute porte G6. **G6 n’est donc pas
ouverte.** L’[ADR-0019](../decisions/ADR-0019-distance-sphere-proxies-sans-obb.md)
a été acceptée et implémentée : le noyau GPU conserve la distance de sphère pour
les proxies sans OBB. Sa validation matérielle donne 0 désaccord hit/null, 0
distance égale à `tMaxLocal` et 0 écart hors tolérance ADR-0015.

L’[ADR-0020](../decisions/ADR-0020-exactitude-noyau-3dtiles-ob.md) qualifie
ensuite le noyau seul sur deux familles d’oracle : 64 OBB orientés ou
recouvrants et 672 proxies historiques axis-alignés, soit 736 proxies et 10 240
rayons conformes au minimum exhaustif, avec six exécutions bit-identiques sur
six. Ces preuves sont **measure-only et non décisionnelles**.

Une troisième famille a depuis été qualifiée le 24 novembre : 10 OBB extraits
des accesseurs de `terrain/3dtiles/buildings.b3dm`, sans viewer Cesium, avec
209 hits sur 2 048 rayons, 0 divergence et trois exécutions bit-identiques. La
couverture measure-only consolidée passe à 746 proxies, 12 288 rayons et 9
exécutions bit-identiques sur 9. Rapport :
[`../performance/runs/tiles3d-gpu-obb-b3dm-qualification.md`](../performance/runs/tiles3d-gpu-obb-b3dm-qualification.md).

L’état courant reste : G4 KO sur les critères automatiques et la revue humaine,
G5 figée avec un gain net non atteint, G6 non ouverte, ADR-0014 en brouillon,
backend GPU non adopté et `_enableQueryRasterGpu = false`. Aucun seuil, aucune
tolérance ni aucune résolution n’a été réécrit. Les validations du 24 novembre
portent sur 307 tests réussis, en plus de `npm run lint`, `npm run preflight`,
`npx prettier --check .` et `git diff --check`. Le suivi est dans
[le journal du 24 novembre](../work-log/2026-11-24.md).
