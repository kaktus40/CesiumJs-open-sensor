# Cadrage — producteur de V, versions, cache et publication

> Cadrage documentaire du **24 novembre 2026**, demandé après la
> [revue algorithmique](revue-algorithmique-volume-v-gpu.md). Il répond à la
> question Q1 : **qui produit V, sous quelle forme, avec quelles versions et quel
> point de publication**. Aucun shader, aucun prototype, aucune modification de
> `src/`, d'ADR, de seuil ou d'API publique. Aucun résultat de mesure n'est produit
> ni exploité ici.
>
> **Les six décisions de cadrage ont été arrêtées le 24 novembre 2026 par
> l'utilisateur et sont enregistrées en §8.** Elles ne valent ni prototype, ni
> modification de `src/`, ni ouverture de campagne : ces actes exigent un accord
> séparé et explicite.

## 1. Objet et périmètre

Le cadrage prépare une décision future ; il ne la prend pas. Il doit permettre
de répondre, avant tout prototype, aux questions suivantes :

1. quelles sont les entrées et la sortie normalisée du producteur de V ?
2. quel jeton porte la stabilité du résultat, et comment distinguer
   `getMeshVersion()` (publication du maillage) de `sensorSignature`
   (reconstruction du visualizer) ?
3. où vit le cache, quelle est sa clé, quand est-il invalidé ?
4. comment la fraîcheur et le double tampon sont-ils représentés sans exposer
   d'API publique ?
5. à quel moment exact V est-il publié au rendu, et comment éviter qu'il diverge
   de `viewOf()` ?
6. comment les trois niveaux de calcul (CPU, WebGL2, WebGPU) partagent-ils le
   même contrat ?

### Hors périmètre

- le backend de **requête** GPU de l'ADR-0018 et le projet de révision associé :
  ils portent sur `viewOf()`, pas sur la production du maillage ;
- toute campagne G4, toute ouverture de G6, toute implémentation de l'ADR-0014 ;
- tout changement de résolution interne ou de tolérance ADR-0015 ;
- toute option publique de backend, d'immersion ou de résolution, tout
  `reset()` / `dispose()` public, tout changement des noms CZML figés.

### Précision sur les contrats de requête

Sur `open-sensor/bootstrap`, `viewOf()` reste la requête synchrone par senseur.
Le contrat `Promise<SensorView[]>` et le snapshot N-1 de **requête** appartiennent
à la branche POC et ne sont pas adoptés ici. Le snapshot N-1 évoqué plus bas ne
s'appliquerait, le cas échéant, **qu'au maillage V**. Toute modification du
contrat de requête exige une décision formelle distincte.

## 2. État actuel — points d'ancrage

Les faits ci-dessous viennent de la spécification et des ADR déjà adoptées ;
ils constituent la baseline que le cadrage ne modifie pas.

- **Producteur** : V est calculé sur CPU puis envoyé comme maillage. Le modèle
  hybride retenu garde le CPU pour le registre, la BDV, la sélection des candidats
  et le maillage, et le GPU pour le premier hit exact et le liseré
  ([ADR-0006](../decisions/ADR-0006-modele-senseur.md)).
- **Grilles** : trois LOD, `32 × 8` (256 directions), `64 × 16` (1 024),
  `128 × 32` (4 096). Le maillage comprend les surfaces latérales découpées et
  les calottes aux plans `zMin` / `zMax`
  ([spec § 5](spec-modele-senseur.md#5-calcul-de-v)).
- **Versions** : le manager déclare les versions `entities`, `terrain`,
  `tiles3D` et `ellipsoid` via `sensor.setVersions()`. Toute variation invalide
  V ; il n'y a pas de recalcul systématique à chaque frame
  ([spec § 6](spec-modele-senseur.md#6-manager)).
- **Cache et budget** : `DetailedSensor.update(budgetMs)` avance le balayage par
  tranches de 2 ms et ne publie jamais de maillage partiel. Le maillage est mis
  en cache et `getMeshVersion()` évite de reconstruire la primitive sans
  changement de géométrie ([spec § 10](spec-modele-senseur.md#10-performance-et-qualité-gpu)).
- **Calcul paresseux** : seuls les senseurs dont une version d'occulteur a changé
  sont recalculés ([ADR-0006](../decisions/ADR-0006-modele-senseur.md)).
- **Qualité de rendu** : changer `renderQuality` ne modifie ni `sensor.lod`, ni
  `sensorSignature`, ni `getMeshVersion()`, n'invalide aucun senseur et ne
  recrée aucune primitive ([ADR-0012](../decisions/ADR-0012-resolution-globale-performances.md)).
- **Empreinte GPU** : l'ADR-0015 prévoit, _si une implémentation est un jour
  validée_, que `sensorSignature` et `getMeshVersion()` intègrent le backend et
  une empreinte du contenu du résultat GPU ; deux frames de même résultat
  conservent la même version, deux résultats différents produisent des versions
  différentes. Si l'empreinte coûte trop cher, le passage GPU doit être arrêté
  et l'ADR révisée.

Éléments éprouvés measure-only dans le POC, utiles au cadrage sans valeur
d'adoption : snapshot immuable avec `currentVersion` / `snapshotVersion` /
`stale` / `inFlight`, aucune lecture partielle, publication d'un snapshot en
0,008 à 0,092 ms et upload de maillage en 0 à 0,10 ms
([publication de V](../performance/poc-view-contracts.md)). Le readback complet
y coûtait 0,20 ms sous SwiftShader contre 1,00 ms pour le readback limité ; sur
matériel NVIDIA, 0,30 ms contre 0,50 ms. Aucun de ces chiffres ne justifie un
transfert en production.

### 2.1 Chaîne réelle du producteur

Le contrôle croisé du code donne l'ordre exact, sur cette branche, du paquet
CZML jusqu'au rendu :

1. paquet CZML `openSensor_sensor` / `openSensor_model` →
   `DetailedSensorGraphics` (`src/dataSources/czml.js:78-92`, `:141-163`) ;
2. `sensorSignature()` — `src/core/SensorFactory.js:175-195` — utilisée comme
   garde de reconstruction par `DetailedSensorVisualizer` (`:320-330`) ;
3. `createSensorFromGraphics()` — `src/core/SensorFactory.js:110-164` — crée
   `DetailedSensor` ou un type spécialisé ;
4. `SensorManager.addSensor()` puis `_refreshSensor()` —
   `src/core/SensorManager.js:131-160`, `:525-547` — injectent descripteurs,
   versions et samplers ;
5. `SensorManager.update()` — `src/core/SensorManager.js:556-594` — appelle
   `sensor.update(budget)` sur les senseurs invalides ;
6. `DetailedSensor.update()` — `src/core/DetailedSensor.js:710-746` — pilote
   le balayage par tranches ;
7. `_beginScan()` — `:371-445` — construit grille, hash spatial, candidats et
   AABB tree, puis initialise `_scan` (`:434-442`) ;
8. `_firstHitInfo()` — `:595-598`, point de vérité partagé avec `viewOf()`
   (appel `:824`) — produit les distances ;
9. `_finalizeMesh()` — `:600-699` — écrit `_mesh` (`:690-695`) puis publie
   `_meshVersion = _version` (`:696`) et `_dirty = false` (`:697`) ;
10. `DetailedSensorVolume.sync()` — `src/DetailedSensorVolume.js:560-576` —
    compare `sensor.getMeshVersion()` à sa propre version et appelle `_build()`
    (`:428-486`), qui convertit le maillage en `Geometry` puis crée le
    `Primitive` Cesium.

Le sens est strictement **senseur CPU → maillage publié → Primitive GPU**.
`getMeshVersion()` vaut `-1` avant le premier calcul complet ; `_invalidate()`
n'incrémente `_version` qu'une fois tant que le senseur reste sale
(`:250-259`). Ces deux faits doivent être préservés par tout producteur GPU.

### 2.2 Propriété et destruction des ressources

- `DetailedSensorVolume` possède son `Primitive` et sa texture d'horizon, issues
  du `scene.context` de Cesium (`src/DetailedSensorVolume.js:203-204`,
  `:347-361`) ; son `destroy()` est idempotent (`:578-587`). Il n'existe **aucun
  contexte compute GPU** dans `src/`.
- `SensorManager.destroy()` — `src/core/SensorManager.js:596-619` — libère les
  abonnements, l'appartenance des senseurs, la liste des senseurs, l'index 3D
  Tiles et le registre, mais **ne détruit pas les senseurs**.
- `DetailedSensorVisualizer.destroy()` —
  `src/dataSources/DetailedSensorVisualizer.js:381-405` — assure l'ordre complet
  : retrait du senseur du manager, `volume.destroy()`, `sensor.destroy()`, puis
  `manager.destroy()` pour chaque manager. Toute nouvelle ressource GPU devra
  suivre ce même ordre de propriété.

### 2.3 Garanties documentaires et absences vérifiées

- `HIGH` pixel-identique est une garantie **documentaire** (ADR-0012,
  `p12.2-handoff.md`) : aucun test automatisé ne compare deux rendus octet pour
  octet. L'oracle géométrique de §7.1 ne crée pas une telle comparaison.
- Aucun des contrats POC (`stale`, `inFlight`, `snapshotVersion`,
  `currentVersion`, `getFreshness()`, `Promise<SensorView[]>`,
  `_enableQueryRasterGpu`) n'est implémenté dans `src/` sur cette branche.
- Les specs POC citées dans
  [`poc-view-contracts.md`](../performance/poc-view-contracts.md) et
  [`poc-view-variants.md`](../performance/poc-view-variants.md) —
  `Specs/PocViewContractsSpec.js` et `Specs/PocViewVariantsSpec.js` — ne sont
  **pas présentes** dans `Specs/` ici et ne sont pas importées par
  `run-tests.mjs`. Elles sont des preuves archivées, pas des garde-fous locaux.

## 3. Invariants et réouvertures éventuelles

| Invariant                                                      | État sur la branche de référence   | Ce que le producteur GPU changerait                                                              | Référence de décision                  |
| -------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------- |
| `viewOf()` synchrone, un rayon                                 | figé, adopté                       | rien, si le producteur reste séparé de la requête                                                | aucune, sauf demande explicite         |
| `HIGH` pixel-identique                                         | figé (ADR-0012)                    | le maillage issu du GPU peut changer le contour                                                  | ADR-0006 / 0008 / 0012                 |
| Budget 557 ms `HIGH`, CPU 2 ms / image                         | références figées                  | coût de soumission, readback, upload et cache à inclure                                          | ADR-0008, protocole figé avant lecture |
| `getMeshVersion()` (maillage) / `sensorSignature` (visualizer) | versions d'occulteurs et géométrie | empreinte sur `getMeshVersion()` et la clé de cache ; `sensorSignature` inchangé sauf décision 6 | ADR-0006, modalités de l'ADR-0015      |
| Cache paresseux, pas de maillage partiel                       | figé                               | double tampon et snapshot immuable à conserver                                                   | ADR-0006                               |
| `renderQuality` sans invalidation                              | figé (ADR-0012)                    | le backend de calcul ne doit pas devenir un réglage de qualité                                   | ADR-0012 si changement                 |
| CZML `openSensor_sensor` / `_model` / `_manager`               | figé                               | rien                                                                                             | aucune                                 |
| Revue humaine G4, seuils PSNR / SSIM                           | conservés, G4 KO                   | aucune campagne relancée par ce cadrage                                                          | décision formelle séparée              |

Aucune ligne de ce tableau n'est modifiée par le présent document.

## 4. Architecture à trois niveaux à contrat commun

| Niveau | Rôle                                                                          | Statut                            | Sortie                                         |
| ------ | ----------------------------------------------------------------------------- | --------------------------------- | ---------------------------------------------- |
| 0      | CPU complet, chemin actuel                                                    | référence fonctionnelle et oracle | maillage V, versions inchangées                |
| 1      | WebGL2 GPGPU (transform feedback ou passe de fragments), contexte indépendant | repli obligatoire du niveau 2     | même tableau normalisé que le niveau 2         |
| 2      | WebGPU compute, publication au CPU puis upload dans la primitive WebGL2       | expérimental, measure-only        | même tableau normalisé, double copie à mesurer |

Règles figées :

- le **choix du niveau** est fait par le manager par détection de capacités, sans
  option publique ; aucun réglage utilisateur n'est introduit ;
- le niveau 1 n'est pas un « mode dégradé » de rendu : c'est le chemin GPU
  compatible avec Cesium, qui reste WebGL2 ;
- le niveau 2 ne partage aucun buffer avec le renderer Cesium ; il publie au CPU,
  puis le CPU réalise l'upload dans la primitive WebGL2 ;
- le niveau 0 reste disponible en permanence, notamment sur perte de contexte,
  débordement de capacité ou divergence d'oracle ;
- les trois niveaux produisent exactement le même contrat de sortie et sont
  mesurés dans le même protocole ; un niveau non implémenté n'est pas une preuve.

Cette architecture prolonge le
[cadrage de la révision V](revue-algorithmique-volume-v-gpu.md#architecture-à-double-chemin--règle-ajoutée)
en ajoutant le niveau CPU comme référence et repli final.

## 5. Contrat de publication

### 5.1 Entrées

Un lot de calcul est identifié par :

- identifiant du senseur, LOD effectif et grille de directions associée ;
- origine `O`, axe `Z`, bornes `zMin` / `zMax` ;
- versions `entities`, `terrain`, `tiles3D`, `ellipsoid` consommées ;
- descripteurs d'occulteurs et exclusions propres au senseur.

Toute entrée manquante ou version non résolue interdit la publication et
déclenche le repli CPU.

### 5.2 Sortie normalisée

Le producteur publie un snapshot **immuable** contenant au minimum :

- une distance par direction de la grille, ramenée au format CPU de référence
  avant publication ;
- une classification `hit` / `null` par direction ;
- un jeton de version de production, un jeton de version du snapshot, le niveau
  de calcul utilisé et les versions d'entrée consommées ;
- une empreinte du contenu du résultat, calculée une seule fois à la publication.

Le format de calcul interne peut être `float32` ; le contrat publié reste celui
du CPU. Aucune tolérance n'est fixée ici pour le passage au format de calcul :
elle sera arrêtée avant toute lecture de mesure.

### 5.3 Versions et empreinte

Les règles proposées, conformes à l'ADR-0015, sont :

- `getMeshVersion()` change **si et seulement si** l'empreinte du contenu publié
  change ; il ne dépend ni du numéro de frame ni du seul niveau de calcul. Le
  point de publication actuel est décrit en §2.1 : `_meshVersion = _version` en
  fin de `_finalizeMesh()` ; c'est cette affectation qu'il faudrait remplacer,
  sans changer le rôle de `getMeshVersion()` pour `DetailedSensorVolume.sync()` ;
- **`sensorSignature` n'est pas un jeton de maillage** : c'est la garde de
  reconstruction du visualizer (`DetailedSensorVisualizer:320-330`). Lui ajouter
  l'empreinte changerait le comportement de reconstruction des volumes, pas
  seulement l'invalidation du maillage. L'empreinte et le niveau de calcul
  appartiennent donc à la clé de cache et à `getMeshVersion()`. La décision 6
  confirme que `sensorSignature()` reste inchangé ; toute modification future
  exigerait une décision explicite distincte ;
- deux frames produisant le même résultat gardent la même version ; deux
  résultats différents donnent deux versions différentes ;
- le coût de l'empreinte fait partie du coût intégré mesuré ; s'il est
  disproportionné, le niveau 2 est abandonné, pas l'exigence d'empreinte.

### 5.4 Cache

**État actuel** : il n'existe ni cache module-level de V ni TTL. Le seul maillage
est `_mesh`, possédé par le senseur (`src/core/DetailedSensor.js:179`), réécrit
intégralement à chaque finalisation et vidé par `destroy()`. Le `_scan`
transitoire (grille, candidats, distances, curseur) est réutilisé par `viewOf()`
**sans publier de maillage**, comportement verrouillé par
`Specs/DetailedSensorViewSpec.js:138-149`.

**Contrat retenu (décision 5)** : le cache est possédé par le manager, un seul
snapshot complet par senseur et par LOD, avec double tampon pendant une mise à
jour. Sa clé est : identifiant senseur + LOD + versions consommées + empreinte +
niveau de calcul. L'ancien snapshot reste lisible tant que le nouveau n'est pas
publié. La taille est bornée par le nombre de senseurs et de LOD présents : pas de
pool partagé entre managers, pas de TTL, pas d'éviction LRU. Toute variation de
version invalide l'entrée concernée et déclenche le repli CPU de la décision 2.

### 5.5 Fraîcheur

La fraîcheur est un état interne du producteur, pas une nouvelle API :

- le snapshot en cours de construction est invisible ;
- une lecture pendant une mise à jour obtient le snapshot complet précédent ;
- les états `stale` et `inFlight` sont conservés dans le magasin interne et
  servent à la décision de repli, sans exposition publique tant qu'une ADR ne
  l'autorise pas.

### 5.6 Point de publication

Un seul point de publication est autorisé : après la fin complète du lot, par
échange atomique du snapshot, avant la mise à jour de la primitive par
`DetailedSensorVolume`. Aucun maillage partiel n'est publié, ce qui prolonge la
règle existante du budget de 2 ms. La publication ne doit pas recréer la
primitive inutilement : c'est précisément le rôle de `getMeshVersion()`.

### 5.7 Cohérence V / `viewOf()` — décision 2

Si V est produit à `N-1` alors que `viewOf()` lit l'état CPU courant, les deux
peuvent diverger pendant la fenêtre de publication. Trois réponses avaient été
identifiées : geler la requête sur le même snapshot (contrat de requête modifié,
hors périmètre), forcer le repli CPU sur changement de version, ou accepter une
divergence documentée (ADR dédiée).

**Décision retenue : repli CPU pour tout senseur dont une version change pendant
la fenêtre.** `viewOf()` reste synchrone et inchangé. Ce repli détermine la clé de
cache (décision 5) et le point de publication (§5.6) : la publication GPU n'est
valable que si aucune version d'entrée n'a varié depuis le début du lot. Les
deux autres options sont écartées sans ouverture d'ADR.

## 6. Parallélisation bornée des tests

Le producteur ne parallélise que ce qui est indépendant et reproductible :

| Unité                   | Parallélisme                        | Règle figée                                                         |
| ----------------------- | ----------------------------------- | ------------------------------------------------------------------- |
| Directions de la grille | une direction, une distance         | lots complets ; aucun readback par direction                        |
| Candidats / broad phase | un candidat, une boîte conservative | sur-approximation sans faux négatif ; faux positifs filtrés ensuite |
| Kernels par type        | boîtes / OBB, terrain, 3D Tiles     | contrat commun, kernel désactivable isolément                       |
| Synthèse `min(t)`       | réduction par direction             | départage déterministe des égalités, ordre figé avant mesure        |
| Débordement             | file par direction                  | repli CPU conservatif, aucun rejet silencieux                       |

La publication reste sérialisée, même si le calcul est massivement parallèle.

## 7. Oracle et banc — conditions de sortie

### 7.1 Oracle

- le CPU reste la référence ; `d_cpu` est le minimum exhaustif de l'ADR-0015
  révision 1 ;
- zéro désaccord `hit` / `null`, distance dans
  `max(1e-3 m, 1e-5 × d_cpu)` ;
- un second oracle porte sur la géométrie publiée : distances relues depuis le
  maillage et comparées à la surface attendue, sur les trois LOD ; sa tolérance
  est fixée à `max(1e-3 m, 1e-5 × d_cpu)`, la même que celle de l'ADR-0015
  révision 1 (décision 4). `HIGH` pixel-identique reste une garantie documentaire,
  sans comparaison octet à octet automatisée (§2.3) : le second oracle ne doit
  pas être présenté comme son équivalent ;
- jeux requis : fixture synthétique, carte réelle échantillonnée, scène 3D Tiles
  du fixture local ; archives JSON, sans seuil fixé après coup.

### 7.2 Banc

- trois exécutions minimum, mêmes navigateur, GPU, pilote, canvas 1920 × 1080,
  rendu Cesium actif, `renderQuality: HIGH` ;
- renderer matériel NVIDIA, WebGL 2, timer
  `EXT_disjoint_timer_query_webgl2` disponible ; SwiftShader, llvmpipe et tout
  renderer logiciel exclus ;
- paliers 1 / 100 / 400 / 500 senseurs et trois LOD ;
- mesurer pour chaque niveau : soumission, readback, calcul de l'empreinte,
  publication, upload, coût CPU par image, FPS moyen et minimum, nombre de
  senseurs recalculés ;
- le gain intégré ≥ 25 % reste la référence d'adoption ; aucun nouveau seuil
  n'est créé ici ;
- aucune assertion e2e de timing ni sur la première frame.

Les conditions opérationnelles d'exécution et de verdict sont précisées dans le
[cadrage du banc décisionnel](../performance/cadrage-banc-decisionnel-producteur-v.md),
sans modifier une seule valeur ci-dessus.

## 8. Décisions arrêtées le 24 novembre 2026

Les six questions posées pour le cadrage ont reçu les réponses suivantes. Elles
figent le contrat ci-dessus ; aucun prototype n'en découle automatiquement.

| #   | Question                          | Décision retenue                                    | Conséquence sur le contrat                                                                 |
| --- | --------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 1   | Périmètre du producteur GPU       | **V seulement**                                     | `viewOf()` reste synchrone et inchangé ; le backend de requête de l'ADR-0018 reste dehors. |
| 2   | Divergence V / `viewOf()` (§5.7)  | **Repli CPU sur changement de version**             | Publication GPU valable seulement si aucune version d'entrée n'a varié pendant le lot.     |
| 3   | `HIGH` pixel-identique            | **Exigence conservée**                              | Aucune ADR de réouverture déposée ; écart de contour ⇒ repli CPU.                          |
| 4   | Tolérance de l'oracle géométrique | **`max(1e-3 m, 1e-5 × d_cpu)`**                     | Même tolérance que l'ADR-0015 révision 1, fixée avant lecture.                             |
| 5   | Taille et éviction du cache       | **Un snapshot complet par senseur et LOD**          | Pas de pool partagé, ni TTL, ni LRU ; taille bornée par les senseurs présents.             |
| 6   | Rôle de `sensorSignature`         | **Inchangé, garde de reconstruction du visualizer** | Empreinte et niveau de calcul portés par `getMeshVersion()` et la clé de cache uniquement. |

Ces décisions n'autorisent pas de prototype measure-only ni de modification de
`src/` : un accord séparé et explicite reste requis pour ces actes.

## 9. Critère de sortie du cadrage

Le cadrage est complet : les six décisions sont explicites, le contrat de
publication est figé et les conditions d'oracle et de banc sont acceptées. Il ne
produit ni adoption, ni gain, ni changement d'état des portes :
G4 reste KO, G5 reste négative, G6 n'est pas ouverte, ADR-0014 brouillon,
ADR-0018 en attente, backend non adopté, `README.md` inchangé, aucun push ni
merge.

## 10. Références

- [Revue algorithmique V / GPU](revue-algorithmique-volume-v-gpu.md)
- [Protocole figé du prototype measure-only](../performance/protocole-producteur-v-measure-only.md)
- [Spécification du modèle de senseur](spec-modele-senseur.md)
- [ADR-0006 — modèle V / BDV / manager](../decisions/ADR-0006-modele-senseur.md)
- [ADR-0008 — budget 500 senseurs](../decisions/ADR-0008-budget-rendu-500-senseurs.md)
- [ADR-0012 — résolution globale](../decisions/ADR-0012-resolution-globale-performances.md)
- [ADR-0015 — contexte GPU indépendant](../decisions/ADR-0015-contexte-gpu-independant-sensor-manager.md)
- [Publication de V et contrats `ViewOf`](../performance/poc-view-contracts.md)
- [Variantes `ViewOf`](../performance/poc-view-variants.md)
- [Protocole de benchmark](../performance/benchmark-protocol.md)
