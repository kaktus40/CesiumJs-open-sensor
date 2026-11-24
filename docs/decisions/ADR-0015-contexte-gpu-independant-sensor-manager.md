# ADR-0015 — Contexte WebGL2 indépendant propriété du `SensorManager`

## Statut

**Rédigée le 23 novembre 2026, révisée le même jour par décision explicite de
l'utilisateur (option A de l'
[ADR-0016](ADR-0016-proposition-criteres-gpu-poc.md)).** Deux micro-bancs
measure-only ont été exécutés hors production (`float32`, puis double-float)
avant l'adoption. Le composant a depuis été implémenté dans `src/` par les lots 2
à 5 de la branche `feat/gpu-occlusion-3dtiles` (contexte WebGL2, pipeline 3D
Tiles, snapshot N-1, empreinte de maillage), sans push ni merge.

La révision 1 ci-dessous reste l’autorité pour la définition de `d_cpu`
(minimum exhaustif) et la tolérance `max(1e-3 m, 1e-5 × d_cpu)`. En revanche,
le **contrat de requête `viewOf()` en snapshot N-1 synchrone** décrit aux
paragraphes « Révision 1 » et « Stratégie asynchrone N-1 » est **remplacé par
l’[ADR-0017](ADR-0017-requete-visibilite-globale-exacte.md)** : requête globale
`SensorManager.viewOf()` en `Promise<SensorView[]>`, précise par rasterisation.
Le snapshot N-1 reste valable pour le maillage V uniquement. Le reste du document
conserve l’historique du cadrage initial.

Les choix validés lors du cadrage sont :

- cadrer d'abord le **composant GPU indépendant** avec le **sampler 3D Tiles**
  comme première cible, sans traiter dans cette ADR toutes les pistes GPU ;
- **rouvrir les deux invariants** `viewOf()` / maillage V et `HIGH`
  pixel-identique pour la qualification GPU ;
- retenir une stratégie **asynchrone N-1** : les résultats calculés sur GPU sont
  consommés à la frame suivante ;
- activer le chemin GPU **automatiquement quand WebGL2 est disponible**, avec
  repli CPU complet en cas d'échec ou de perte de contexte ;
- figer avant lecture le critère : **zéro désaccord de classification sur
  l'oracle** et **gain net intégré d'au moins 25 %**, readback et rendu Cesium
  actif inclus.

Cette ADR ne valait pas accord d'implémentation lors de sa rédaction. L'accord
explicite, l'oracle révisé et le banc matériel ont été obtenus ensuite et ont
permis les lots 2 à 5. Toute nouvelle modification de `src/` — en particulier le
changement de surface publique décidé par l'ADR-0017 — reste subordonnée à un
accord explicite distinct.

## Révision 1 — 23 novembre 2026

L'utilisateur a adopté l'
[option A de l'ADR-0016](ADR-0016-proposition-criteres-gpu-poc.md) après la
qualification matérielle du POC. Cette révision explicite remplace la définition
initiale de `d_cpu` et fixe le contrat `viewOf()` :

- `d_cpu` désigne le **minimum exhaustif** sur tous les occulteurs candidats, tel
  que calculé par `computeExhaustiveMin`, et non la distance retournée par le
  visiteur CPU à arrêt anticipé ;
- l'arrêt anticipé du visiteur CPU reste autorisé pour le rendu CPU actuel, mais
  il n'est plus la référence de comparaison pour un moteur qui ne l'implémente
  pas ;
- le critère de distance devient
  `|d_gpu - d_cpu| ≤ max(1e-3 m, 1e-5 × d_cpu)` avec cette définition révisée de
  `d_cpu` ; zéro désaccord hit/null reste exigé ;
- les 146 écarts mesurés dans le POC sont archivés comme divergence entre le
  visiteur CPU et le minimum exhaustif, et non comme échec du noyau GPU ;
- le contrat `viewOf()` alors retenu était le **snapshot N-1 synchrone** avec
  fraîcheur explicite (`stale`/`inFlight`), plutôt que la `Promise` explicite —
  **remplacé depuis par l’ADR-0017** pour les requêtes ;
- la campagne matérielle P12.0 déjà exécutée sur RTX 5060 confirme le gain net
  intégré à 99,47 % sur le sampler remplacé, avec rendu Cesium actif et timer
  GPU. Une nouvelle référence `HIGH` devra néanmoins être archivée avant toute
  modification de production.

Cette révision n'autorise pas encore d'implémentation dans `src/`, y compris
l'exigence d'un nouvel accord explicite avant modification de production, de la
revue humaine, du
critère visuel automatique et de l'absence d'assertion e2e dépendante du timing
ou de la première frame. Les autres dispositions de l'ADR restent en vigueur.

## Contexte

L'étude [etude-gpu-compute-independant.md](../technical/etude-gpu-compute-independant.md)
a classé les calculs CPU susceptibles d'être portés sur GPU. Le contexte doit
être indépendant de celui de Cesium et contrôlé par la bibliothèque, sur le
modèle de `kaktus40/shriveling_world`. Le `SensorManager` est le bon
propriétaire : il possède déjà l'index 3D Tiles, les versions, les senseurs
attachés et le cycle `destroy()`.

Le banc CPU archivé dans
[cpu-scenarios.json](../performance/runs/cpu-scenarios.json) donne à 500
senseurs :

| Scénario    |  Médiane | Sampler 3D Tiles |
| ----------- | -------: | ---------------: |
| `reference` | 1 012 ms |                — |
| `tiles3d`   | 1 615 ms |           541 ms |
| `combined`  | 1 810 ms |           592 ms |

Le sampler 3D Tiles est donc le premier coût variable de la chaîne. Le
`raycast` analytique est plus gros en valeur absolue, mais son hétérogénéité de
descripteurs et sa sensibilité à la tangence le rendent plus risqué. La carte
d'horizon a déjà été mesurée sans gain suffisant dans l'
[ADR-0013](ADR-0013-precalcul-positions-horizon.md).

L'audit [audit-compute-webgl2.md](../technical/audit-compute-webgl2.md) avait
initialement écarté la piste à cause du readback interactif et de la précision
double. Le présent cadrage rouvre volontairement ces contraintes.

## Décision

### Composant GPU

Un composant interne de calcul GPU sera associé au `SensorManager` :

- **Propriété** : un contexte WebGL2 par manager, créé paresseusement au premier
  besoin, détruit dans `SensorManager.destroy()` de façon idempotente ;
- **Indépendance** : aucun accès à `scene.context` ni aux contextes privés de
  Cesium ; aucun canvas partagé avec le rendu ;
- **Contrôle bibliothèque** : compilation unique des programmes, contrats
  explicites de buffers/textures, staging de readback, détection des capacités,
  gestion de la perte de contexte ;
- **Activation** : automatique dès que WebGL2 est disponible et que le contexte
  peut être créé ; repli CPU complet sinon ;
- **Surface publique** : aucune nouvelle méthode ni option publique. Le
  comportement de `destroy()` s'étend à la libération des ressources GPU.

Plusieurs managers pourront donc posséder plusieurs contextes. Le coût de cette
multiplication sera mesuré ; aucun contexte global implicite n'est introduit.

### Première cible

La première cible est le **sampler 3D Tiles** :

- entrées : proxies de tuiles (sphère, OBB optionnel), structure BVH, origine et
  direction de chaque rayon, portée maximale ;
- sortie : distance du premier hit ou `null`, pour chaque rayon ;
- chemin CPU existant : référence fonctionnelle unique ;
- les autres candidats (raycast analytique, carte d'horizon, sampler terrain,
  `beginScan`, `finalizeMesh`) restent classés dans l'étude et ne sont pas
  implémentés par cette ADR.

### Stratégie asynchrone N-1

Le résultat GPU calculé pendant la frame `N` est consommé pendant la frame
`N+1` par la construction du maillage V. La révision 1 avait fixé le contrat de
requête : `viewOf()` restait **synchrone en snapshot N-1** avec fraîcheur
explicite, et la `Promise` explicite n’était pas retenue. **Ce contrat de requête
est remplacé par l’ADR-0017** : la requête devient `SensorManager.viewOf()` en
`Promise<SensorView[]>`, calculée à la demande par rasterisation exacte. Le
snapshot N-1 et la latence d’une frame ci-dessous ne s’appliquent plus qu’au
maillage V.

Conséquences :

- une latence d'une frame sur l'occlusion 3D Tiles est **assumée et
  documentée** ;
- les résultats GPU sont double-tamponnés et associés à un jeton de version ;
- si une version d'entités, de terrain, de tuiles ou d'ellipsoïde change entre
  la production du résultat et sa consommation, le résultat est déclaré périmé
  et le chemin CPU reprend pour les senseurs concernés ;
- en scène statique, le résultat N-1 doit être identique au résultat CPU de
  référence selon l'oracle défini plus bas.

### Invariants rouverts

| Invariant               | Statut avant ADR            | Statut après acceptation                                                                    |
| ----------------------- | --------------------------- | ------------------------------------------------------------------------------------------- |
| `viewOf()` / maillage V | Figé par ADR-0012           | **Rouvert** : V peut refléter un résultat GPU N-1, donc une occlusion différée d'une frame. |
| `HIGH` pixel-identique  | Figé par ADR-0012           | **Rouvert** : le liseré/rendu issu du nouveau V devient la nouvelle référence `HIGH`.       |
| Budget 557 ms           | Référence de non-régression | **Requalifié** : nouvelle mesure avec rendu Cesium actif.                                   |
| Budget CPU 2 ms/image   | Référence ADR-0012          | **Requalifié** : le coût CPU inclut la soumission GPU et la consommation du résultat N-1.   |

Cette réouverture n'autorise pas une divergence fonctionnelle libre : elle
autorise uniquement les écarts induits par la stratégie N-1 et par la
quantification GPU, sous réserve de l'oracle.

### Migration des signatures et versions

Si l'implémentation est validée :

- `sensorSignature` et `getMeshVersion()` doivent intégrer le backend utilisé
  et une **empreinte du contenu du résultat GPU**, pas seulement un compteur de
  frame ;
- deux frames produisant le même résultat doivent conserver la même version de
  maillage, afin d'éviter une recréation de primitive à chaque frame ;
- deux résultats différents doivent produire des versions différentes, afin
  d'éviter un cache périmé ;
- l'activation automatique du GPU doit donc être visible dans les clés de cache
  dès la première frame concernée.

Si cette empreinte ne peut pas être calculée à un coût acceptable, le passage
GPU doit être arrêté et l'ADR révisée avant implémentation.

## Oracle CPU

Le CPU reste la référence. Depuis la révision 1, sa distance de référence `d_cpu`
est le minimum exhaustif, non la distance du visiteur à arrêt anticipé. L'oracle
doit être exécuté avant tout banc matériel et avant tout prototype dans `src/`.
Le volet measure-only est déjà produit :
[tiles3d-cpu-oracle.md](../performance/tiles3d-cpu-oracle.md) archive trois jeux
déterministes (6 144 rayons, 2 567 hits) et les distances calculées par le
sampler de production. Le micro-banc GPU consomme ces mêmes jeux.

### Jeux de données

- scène synthétique 3D Tiles de la fixture avec proxies contrôlés ;
- champ 3D Tiles réel échantillonné sur la scène de référence ;
- scène avec la fixture 3D Tiles locale complète.

Chaque jeu utilise les mêmes rayons, dans le même ordre, pour le CPU et le GPU.
Le nombre de directions, de proxies et de nœuds BVH est archivé.

### Critères figés avant lecture

- **Classification** : aucun désaccord hit / pas de hit sur toutes les
  directions comparées. Zéro désaccord toléré.
- **Distance (révision 1)** : `|d_gpu - d_cpu| ≤ max(1e-3 m, 1e-5 × d_cpu)`
  pour les hits, où `d_cpu` est le minimum exhaustif défini dans la révision 1.
  Le p95 et l'écart maximal sont archivés même si le critère est respecté.
- **Périmés** : en scène statique, aucun résultat ne doit être marqué périmé ;
  en scène mutée, le repli CPU doit reproduire exactement le résultat CPU de
  référence.
- **Repli** : perte de contexte, échec de compilation ou readback invalide
  doivent produire le même résultat que le chemin CPU actuel.

Toute tolérance supplémentaire ou tout assouplissement doit faire l'objet d'une
révision explicite de l'ADR, pas d'un ajustement après lecture des mesures.

### Résultat du micro-banc measure-only

Le micro-banc indépendant a été exécuté en deux variantes :
[tiles3d-gpu-microbench.md](../performance/tiles3d-gpu-microbench.md). Il rejoue
le BVH CPU dans un contexte WebGL2 isolé, avec transform feedback, upload,
synchronisation et readback. La variante `float32` donne 44 divergences de
distance sur 6 144 rayons ; la variante double-float, retenue pour la suite,
donne **zéro divergence de classification mais 58 divergences de distance**.
L'oracle échoue dans les deux cas, donc le critère d'adoption n'est pas atteint
et aucune implémentation n'est engagée.

Les causes sont documentées : l'arrêt anticipé non global du visiteur BVH CPU,
qui rend un calcul GPU « correct » divergent, et la sensibilité de ses décisions
à des écarts d'environ 1e-12 m. Le double-float réduit l'écart numérique sans
reproduire le signe de certaines comparaisons `near < closest` ; les epsilons
testés (+1e-3 m et +1e-9 m) déplacent le problème et échouent aussi. Le gain
isolé passe de +18 % à +46 % en `float32` à -58,2 % en double-float sous
SwiftShader ; aucun n'est retenu car le critère intégré avec rendu Cesium actif
n'a pas été mesuré.

La voie double-float measure-only est donc épuisée. Une décision structurante
est requise avant toute suite : réviser l'oracle/sémantique CPU, ou clore la
piste. Le banc matériel décrit ci-dessous reste non lancé.

## Banc matériel

Le banc doit être exécuté avec un **rendu Cesium actif**, trois fois minimum,
avec le même navigateur, le même GPU, le même pilote et la même résolution CSS
que le banc de l'ADR-0012.

Sont enregistrés :

- renderer WebGL, disponibilité de `EXT_disjoint_timer_query_webgl2` ;
- contexte WebGL2 indépendant : création, programmes, buffers/textures ;
- temps CPU de soumission, temps GPU, coût de `gl.finish()` ou de la
  synchronisation retenue, coût de readback, coût d'upload ;
- FPS moyen et minimum, nombre de senseurs recalculés, nombre de résultats
  N-1 consommés et nombre de replis CPU ;
- canvas effectif, `renderQuality` et scénario de 500 volumes ;
- métriques visuelles de la nouvelle référence `HIGH` après stabilisation
  `globe.tilesLoaded`.

Chromium headless avec SwiftShader est exclu de la qualification. Aucune
assertion e2e ne dépend du timing ni du contenu de la première frame. La revue
humaine des captures reste complémentaire.

Le **seuil visuel d'acceptation sera arrêté avant lecture** de la campagne
matérielle d'implémentation ; les seuils de l'ADR-0012 ne s'appliquent plus en
tant que non-régression pixel-identique, puisque l'invariant est rouvert.

## Critère d'adoption

Le passage GPU n'est adopté que si, sur le scénario `tiles3d` à 500 senseurs :

- l'oracle révisé donne **zéro désaccord de classification** et respecte la
  tolérance de distance ci-dessus avec `d_cpu` = minimum exhaustif ;
- le **gain net intégré est d'au moins 25 %** par rapport à la médiane CPU de
  1 615 ms, en incluant création/soumission GPU, synchronisation, readback,
  upload, consommation N-1 et rendu Cesium actif.

Le gain brut du noyau GPU seul ne suffit pas. Si le gain net est inférieur à
25 %, le composant reste en attente et aucune implémentation n'est engagée.

## Conséquences attendues

- Le comportement par défaut change sur les navigateurs WebGL2 : le sampler
  3D Tiles devient asynchrone et `viewOf()`/V peuvent différer d'une frame de
  l'état CPU instantané.
- Une nouvelle référence `HIGH` doit être archivée et documentée.
- Les versions de maillage doivent changer avec le backend et le contenu du
  résultat, sans churn inutile.
- Le budget 557 ms et le budget CPU 2 ms/image sont remplacés par de nouvelles
  mesures pour le chemin GPU.
- L'ADR-0014, qui rouvre les mêmes invariants pour l'alignement horizon, reste
  indépendante. Si les deux changements sont implémentés, une campagne visuelle
  commune devra redéfinir la référence globale.

## Risques

- **Asynchrone** : une frame de latence peut rendre l'occlusion visiblement
  retardée lors de mouvements rapides de caméra ou de tuiles.
- **Cohérence** : un jeton de version incorrect peut faire consommer un résultat
  périmé ; le repli CPU doit être systématique dans ce cas.
- **Versions** : une empreinte trop coarse fige un maillage obsolète, une
  empreinte trop fine recrée les primitives à chaque frame.
- **Contextes multiples** : un contexte par manager peut consommer des
  ressources GPU non négligeables si plusieurs managers coexistent.
- **Précision** : la tolérance de distance est vérifiée par l'oracle révisé ;
  elle n'est pas assouplie, seule la définition de `d_cpu` a changé.
- **Activation automatique** : le chemin GPU devient le comportement par défaut
  dès implémentation ; le repli CPU doit être silencieux, testé et sans
  régression fonctionnelle.

## Hors périmètre

- Pas d'implémentation dans cette ADR.
- Pas de port GPU du raycast analytique, de la carte d'horizon, du sampler
  terrain, de `beginScan` ou de `finalizeMesh`.
- Pas de modification de la chaîne 3D Tiles CPU hors résultat du sampler.
- Pas d'exposition publique de `reset()` / `dispose()` CZML.
- Pas de push ni de merge sans accord explicite ; le commit local du POC a été
  autorisé séparément et ne modifie pas `src/`.

## Références

- [Étude GPU contexte indépendant](../technical/etude-gpu-compute-independant.md)
- [Audit compute WebGL2](../technical/audit-compute-webgl2.md)
- [Profilage CPU](../performance/cpu-profiling.md)
- [ADR-0012 — Réduction globale de résolution](ADR-0012-resolution-globale-performances.md)
- [ADR-0013 — Précalcul des positions d'horizon](ADR-0013-precalcul-positions-horizon.md)
- [ADR-0014 — Alignement horizon GPU/CPU](ADR-0014-alignement-horizon-gpu-sur-cpu.md)
- [ADR-0016 — Critères d’adoption du POC](ADR-0016-proposition-criteres-gpu-poc.md)
- [Qualification matérielle du POC](../performance/poc-hardware-qualification.md)
- [Dossier d’implémentation du chemin GPU](../technical/poc-gpu-implementation-dossier.md)
