# ADR-0016 — Critères d’adoption du pipeline GPU d’occlusion

## Statut

**Décision adoptée le 23 novembre 2026 par l’utilisateur : option A retenue et
commit local autorisé. L’ADR-0015 a été révisée en conséquence (révision 1).
Aucun push ni intégration au dépôt principal.** Cette ADR enregistre la décision.

> **Supersédance (ADR-0017).** Le contrat `ViewOf` figé en snapshot N-1 synchrone
> par cette ADR est **remplacé**, pour les requêtes, par
> l’[ADR-0017](ADR-0017-requete-visibilite-globale-exacte.md) :
> `SensorManager.viewOf()` en `Promise<SensorView[]>`, précis par rasterisation
> depuis l’origine du senseur, avec distance et angles NED de la cible. La
> `Promise` est ici retenue pour un motif de **précision**, non de gain. Le
> snapshot N-1 reste le contrat du maillage V. Les paragraphes ci-dessous
> conservent l’historique de la décision du 23 novembre.

Le POC isolé `poc/gpu-occlusion` a exécuté les six phases du
[plan](../technical/poc-gpu-occlusion-plan.md), puis la campagne matérielle
demandée par l’utilisateur. Les résultats logiciels sont archivés dans
[`poc-integrated.json`](../performance/runs/poc-integrated.json) et résumés dans
[`poc-integrated.md`](../performance/poc-integrated.md). Les résultats matériels
sont réunis dans
[`poc-hardware-qualification.md`](../performance/poc-hardware-qualification.md).

## Contexte

L’ADR-0015 a figé avant lecture deux critères :

- zéro désaccord de classification hit / null sur l’oracle ;
- `|d_gpu - d_cpu| ≤ max(1e-3 m, 1e-5 × d_cpu)` pour les hits ;
- gain net intégré ≥ 25 % sur `tiles3d` à 500 senseurs, readback et rendu
  Cesium actif inclus.

Le POC satisfait le premier critère et le troisième est mesuré, mais le deuxième
échoue sur 146 rayons sur 6 144. La cause est établie et documentée depuis la
phase 3 : le visiteur CPU de référence s’arrête dès qu’il ne peut plus améliorer
le minimum courant, tandis que le kernel GPU calcule le `min(t)` global sur tous
les proxies. Sur ces 146 rayons, le GPU renvoie un occulteur plus proche que
celui que le CPU a retenu. L’écart n’est pas numérique : il est sémantique. Le
GPU est cohérent avec le minimum exhaustif (0 écart), et l’oracle actuel ne
l’est pas avec ce minimum.

Une tentative antérieure de reproduction bit-à-bit du visiteur CPU en
double-float a échoué : 58 divergences de distance, gain isolé −58,2 % sous
SwiftShader, pour un écart de 9,09e-13 m à 6027,85 m, soit exactement 1 ULP
double, alors que la tolérance ADR y est de 0,0489 m. La voie est épuisée.

La campagne intégrée de la phase 6 donne, sous SwiftShader et avec rendu Cesium
actif :

- sampler CPU 3D Tiles : 582,91 ms à 500 senseurs ;
- occlusion POC complète : 3,59 ms (pipeline 3,30 ms, publication 0,09 ms,
  readback 0,20 ms) ;
- gain arithmétique : 99,38 % ;
- 0 désaccord de classification, 0 écart avec le minimum exhaustif, 146 écarts
  avec l’oracle tel que défini.

La qualification matérielle a ensuite été exécutée sur RTX 5060 avec WebGL2
ANGLE/NVIDIA, timer GPU actif et offload PRIME :

- pipeline kernels : 2,70 ms de médiane contre 3,30 ms sous SwiftShader ;
- occlusion POC complète : 3,11 ms (publication 0,11 ms, readback 0,30 ms) ;
- gain arithmétique : 99,47 % sur le même sampler de 582,91 ms ;
- mêmes 0 désaccord de classification, 0 écart avec le minimum exhaustif et 146
  écarts avec l’oracle ;
- 0 écart V/GPU et 0 écart requête/GPU sur les deux contrats ;
- banc e2e P12.0 : 500 volumes HIGH à 566,28 ms en 1920×1080, sans lien direct
  avec le pipeline POC non branché sur ce banc.

Le gain est donc confirmé sur matériel. Aucun gain n’est retenu pour autant :
l’exactitude échoue toujours au regard de la définition figée de `d_cpu`.

## Décision

Deux issues exclusives avaient été soumises à l’utilisateur. L’option A est
adoptée ; l’option B est écartée.

### Option A — étendre la définition de `d_cpu` (adoptée le 23 novembre 2026)

Modifier l’ADR-0015 par une ADR explicite qui précise :

- `d_cpu` désigne le **minimum exhaustif** sur tous les occulteurs candidats,
  tel que calculé par `computeExhaustiveMin`, et non la distance retournée par
  le visiteur CPU à arrêt anticipé ;
- l’arrêt anticipé du visiteur reste autorisé pour le rendu CPU actuel, mais il
  n’est plus une référence pour comparer un moteur qui ne l’implémente pas ;
- le compatible GPU doit conserver 0 désaccord de classification et 0 écart
  avec le minimum exhaustif ;
- la qualification matérielle P12.0 déjà exécutée, avec rendu Cesium actif et
  timer GPU, est versée au dossier : le gain net ≥ 25 % y est confirmé à 99,47 %
  sur le sampler remplacé ;
- le contrat `ViewOf` retenu est le snapshot N-1 avec fraîcheur explicite,
  sous réserve que `getSensorsSeeing()` et les visualizers soient migrés ou
  confirmés sans rupture.

Cette option ne modifie ni le code ni l’ADR avant acceptation. Elle transforme
une divergence sémantique en changement de spécification assumé : le comportement
CPU actuel deviendrait « non conforme au sens de l’oracle », ce qui peut exiger
une correction du visiteur CPU ou une documentation de son approximation.

### Option B — clore la piste GPU pour ce jalon (écartée)

Conserver l’ADR-0015 telle quelle, constater l’échec du critère de distance, et
ne pas engager d’implémentation. Le POC reste une exploration documentée. Cette
option est cohérente avec le principe de non-assouplissement après lecture des
résultats et évite de redéfinir la référence CPU pour rendre le GPU conforme.

L’utilisateur a également **figé le contrat `ViewOf` en snapshot N-1 synchrone**
avec fraîcheur explicite (`stale`/`inFlight`). La `Promise` reste éprouvée dans le
POC mais n’est pas retenue : le banc matériel ne montre pas d’avantage clair de
ce côté, malgré la réduction des synchronisations. **Cette décision de contrat est
depuis remplacée par l’ADR-0017**, qui retient la `Promise` pour la précision de
la requête globale (voir la note de supersédance en tête de cette ADR).

## Effets de la décision

L’utilisateur a retenu **l’option A**. Les 146 écarts sont expliqués,
reproductibles et ne correspondent pas à une erreur du kernel ; le gain
arithmétique est très au-dessus du seuil et confirmé sur matériel ; le coût
intégré mesuré est dominé par l’occlusion remplacée. La révision explicite de
l’ADR-0015 est enregistrée dans sa révision 1.

La tolérance numérique de 1e-3 m n’est pas rouverte : elle n’est pas en cause
ici. Seule la définition de la distance CPU de référence change.

## Conséquences de l’adoption de l’option A

- L’ADR-0015 a été révisée explicitement avant tout changement de `src/`.
- Le visiteur CPU et le kernel GPU doivent partager une définition documentée du
  premier hit ; l’arrêt anticipé devient une optimisation dont l’effet sur la
  distance doit être publié.
- Une nouvelle référence `HIGH` doit être archivée à partir de la campagne
  matérielle déjà exécutée, avant tout changement de production.
- Le budget 557 ms et le budget CPU 2 ms/image doivent être requalifiés avec
  rendu Cesium actif.
- Les kernels autres que 3D Tiles (ellipsoïde, OBB générique, cylindre, plan,
  triangles de mur, terrain/horizon) restent à implémenter avant adoption
  structurante.
- Le critère visuel automatique et la revue humaine restent conservés.
- Aucune assertion e2e de timing ni de première frame n’est ajoutée.
- Aucun push ni merge sans accord explicite distinct.

## Risques

- Changer la référence CPU après lecture peut être perçu comme un
  assouplissement déguisé : l’option A doit être justifiée sur la sémantique,
  pas sur le gain.
- Le gain SwiftShader (99,38 %) est désormais corroboré sur matériel (99,47 %),
  mais le banc e2e 500 volumes reste dominé par le remplissage : la qualification
  du gain d’occlusion ne règle pas le coût de rendu du volume.
- Le banc matériel de publication ne montre pas d’avantage clair à la `Promise`
  : readback limité 0,50 ms contre 0,30 ms pour le readback complet. L’arbitrage
  `ViewOf` n’est pas modifié par la qualification.
- Le snapshot N-1 peut différer d’une frame ; la fraîcheur doit rester explicite
  et les appelants synchrones doivent être identifiés.
- Un contexte WebGL2 par manager non encore implémenté peut introduire des coûts
  absents du POC.

## Hors périmètre

- Aucune modification de `src/`, du `README.md` racine, des specs e2e ni du
  dépôt principal. L’ADR-0015 a été révisée explicitement, comme prévu par la
  décision.
- Un commit local sur `poc/gpu-occlusion` est autorisé ; aucun push ni merge.
- Aucune invalidation du critère visuel automatique ni de la revue humaine.

## Références

- [Plan POC](../technical/poc-gpu-occlusion-plan.md)
- [Dossier d’implémentation](../technical/poc-gpu-implementation-dossier.md)
- [Impact ADR du POC](../technical/poc-gpu-occlusion-adr-impact.md)
- [Rapport intégré](../performance/poc-integrated.md)
- [Rapport de données](../performance/runs/poc-integrated.json)
- [Qualification matérielle](../performance/poc-hardware-qualification.md)
- [Rapport intégré matériel](../performance/runs/poc-integrated-hardware.json)
- [Banc e2e matériel](../performance/runs/poc-e2e-hardware.json)
- [Oracle POC](../performance/poc-oracle-contract.md)
- [Kernels 3D Tiles](../performance/poc-kernels.md)
- [Publication de V et contrats `ViewOf`](../performance/poc-view-contracts.md)
- [Variantes `ViewOf`](../performance/poc-view-variants.md)
- [ADR-0015](ADR-0015-contexte-gpu-independant-sensor-manager.md)
