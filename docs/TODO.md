# Todo — open-sensor

État réconcilié le **25 novembre 2026**, après la suppression définitive de la
surface legacy, l'exposition des fabriques `DetailedSensor.conic()` /
`DetailedSensor.rectangular()`, la clôture du POC GPU measure-only et la livraison
des remises en état R1, R2 et R3. Les lots
historiques sont résumés en fin de document : ils ne décrivent plus l'état
courant et ne doivent pas être repris tels quels. Le POC est clos sans adoption
du backend ; les cases GPU encore ouvertes sont conditionnées à une décision
explicite.

## État courant

- Branche locale `open-sensor/bootstrap` : le push de publication a été effectué
  le 22 novembre 2026 par remplacement forcé de la pointe distante (`2b6d6ac`).
  Depuis, les preuves du POC, la réconciliation de cette todo, la revue
  algorithmique, le cadrage du producteur et le protocole measure-only ont été
  ajoutés, puis R1, R2 et R3. La branche locale reste en avance sur
  `origin/open-sensor/bootstrap` ; le compte exact se lit avec
  `git rev-list --count origin/open-sensor/bootstrap..HEAD`. Aucun push ni merge
  n'est effectué depuis. Le détail des lots reste dans `docs/work-log/`.
  L'ancienne version est conservée sur `legacy/cesium-sensors-legacy` et sur le
  tag `legacy`.
- API publique : `DetailedSensor` et ses fabriques `conic()` / `rectangular()`,
  `SensorManager`, `DetailedSensorVolume`, `DetailedSensorGraphics` /
  `DetailedSensorVisualizer`, `initialize()`, les samplers terrain et 3D Tiles,
  `OccluderRegistry`. Les types spécialisés conique et rectangulaire sont
  internes à la bibliothèque.
- Requête de visibilité unique sur cette branche de référence :
  `sensor.viewOf(target, options)` synchrone ; plus de `getSensorsSeeing` ni de
  `computeSensorView`. Le contrat asynchrone `Promise<SensorView[]>` du POC
  n'est pas adopté ici.
- CZML : `openSensor_sensor` (alias `openSensor_model`) et `openSensor_manager`.
  Aucune clé, aucun export ni aucun module legacy ne subsiste dans l'API ; aucun
  `reset()` / `dispose()` public n'est exposé.
- Prototype préservé : fixture 3D Tiles fictive, bouton « Bâtiments 3D : ON/OFF »,
  options 1 (terrain) et 2 (occlusion 3D Tiles), aucune assertion e2e dépendante
  du timing ou de la première frame.
- Validations : `npm run lint`, `npm run preflight`, `npx prettier --check .` et
  `git diff --check` sont verts sur `open-sensor/bootstrap`. `npm test` est
  désormais stable à **313/313** ; l'instabilité historique de
  `DetailedSensorVisualizer rendering / adds and removes the volume primitive
with its entity` (246/0 puis 245/1) et les anciens résultats `test:e2e`
  **38/38** ne décrivent plus l'état courant. La dernière référence e2e est
  donnée dans la section « État courant » ci-dessous.
- Outillage nettoyé le 21 novembre : suppression de la configuration Karma et
  des bundles de test jamais utilisés (le runner Node fait foi), retrait du
  script `build:release` et de la déclaration `types` sans fichier généré,
  benchmarks migrés vers `DetailedSensor.conic()` et renommés en
  `scripts/benchmark-visibility.mjs`.
- Feuille blanche effective sur cette branche : les artefacts AMD/RequireJS et
  Jasmine 1.3 de l’ancienne version (`Source/`, `Build/`, `ThirdParty/`,
  `Examples/`, `build.js`, runners de specs, `.jshintrc`, `.project`,
  `.settings/`) ont été supprimés. L’ancienne version reste disponible sur la
  branche `legacy/cesium-sensors-legacy` et les tags `v1.x`.
- `README.md` a été entièrement réécrit pour documenter l’API actuelle
  (`DetailedSensor`, `SensorManager`, `viewOf()`, Entity, CZML, occlusion) avec
  des snippets vérifiés ; l’ancien contenu décrivait l’API supprimée.
- L'ancien stash `stash@{0}: On master: README.md` a été supprimé le 21 novembre :
  il ne contenait que des changements de permissions sur 21 fichiers d'un état
  ancien, sans aucune modification de contenu.
- Constat du 24 novembre 2026 au lancement des prototypes : la racine servait
  l'index des prototypes avec des liens relatifs, ce qui produisait des URL
  invalides (`/pylones.html` au lieu de `/prototype/pylones.html`). La scène
  pylônes n'occulte pas visuellement les volumes derrière le mur, les bâtiments
  3D ou le relief, et la page antennes ne dit pas ce qu'il faut observer. Le
  routage est corrigé : l'accueil à `/` ne propose que **Pylônes** et
  **Antennes**, et les deux scènes ont la même navigation et le même panneau
  « Que regarder ? ». Les deux régressions relevées alors sont inscrites dans la
  section « Remises en état » ci-dessous : R1 a depuis modifié `src/` pour la
  publication CPU du premier hit, R2 et R3 sont livrés.

## Priorités réévaluées

| Ordre | Travail                                                                        | État               | Raison du rang                                                                                                                                                               |
| ----- | ------------------------------------------------------------------------------ | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0     | Révision du dessin de V avec GPU compute (producteur, kernels, publication)    | Clos               | Verdict `non_recevable` et diagnostic distinct du 24 novembre ; aucune adoption ni réouverture d'ADR, publication CPU inchangée et détection WebGPU → WebGL2 → CPU conservée |
| 1     | Dette documentaire (spec §§ 10–12, ADR-0008, protocole de benchmark)           | Fait               | Cohérence P12 rétablie, matrice incluse ; la dette `window.Cesium` est réglée (ADR-0010)                                                                                     |
| 2     | P12.0 — qualifier le banc de mesure GPU                                        | Fait               | Banc qualifié sur RTX 5060 / Chrome 158 ; 557 ms figés dans l'ADR-0008                                                                                                       |
| 3     | P12.1 à P12.3 — qualité de rendu, travaux inutiles, benchmark et fuite mémoire | Fait               | Les trois lots sont livrés ; P12.2 reste sans gain mesurable dans le scénario dense                                                                                          |
| 4     | Validations visuelles et mesures sur GPU matériel                              | G4 KO / clôturé    | Mesures measure-only qualifiées ; revue humaine G4 défavorable conservée, aucune nouvelle campagne visuelle                                                                  |
| 5     | 3D Tiles réels et raffinement des modèles concaves                             | Partiellement fait | b3dm réel qualifié measure-only (209 hits, 0 divergence) ; validation d'intégration et modèle concave encore ouverts                                                         |
| 6     | Push de la branche locale                                                      | Fait puis dépassé  | Force-push du 22 novembre ; des commits locaux depuis (compte via `git rev-list --count origin/open-sensor/bootstrap..HEAD`), aucun push ni merge ; `origin` en retard       |
| 7     | Gestion des collections d’entités (occulteurs et cycle de vie)                 | Fait               | Suivi optionnel, managers distincts par source CZML et collisions d’identifiants rejetées ; ADR-0009 et tests en place                                                       |
| 8     | Pistes d’optimisation du code et des algorithmes employés                      | Partiellement fait | Profilage P12.0 fait ; P12.2 montre que le surdraw domine et que ses leviers n'apportent rien au scénario de référence                                                       |
| 9     | Senseur dédié aux lobes d’antennes téléphoniques                               | Fait               | ADR-0011 amendée, types `antenna` / `omni`, prototype dédié et matériau r² isolé, sans ADR rouverte                                                                          |
| 10    | POC GPU measure-only                                                           | Clos               | G4 KO, G5 négative requalifiée, G6 non ouverte, ADR-0018 adoptée mais backend en attente ; non adopté, worktree supprimé, branche gardée                                     |
| 11    | Routage des prototypes et page d’accueil                                       | Fait               | `/` sert l'accueil, les scènes restent sous `/prototype/`, les anciennes URL racines redirigent ; liens corrigés et testés                                                   |
| 12    | Régression d’occlusion visible dans la scène pylônes                           | Fait               | R1 : la décision CPU de premier hit est publiée au shader via une texture interne par senseur ; e2e visuel des trois familles                                                |
| 13    | Ergonomie de la page antennes                                                  | Fait               | R2 : légende, repères de lobes, guide conditionné, libellés explicites, `viewOf()` dans `#status` et retour à la vue de départ                                               |
| 14    | Fiabilité des captures e2e et des rapports générés                             | Fait               | R3 : caméra fixe, `terrainRefinementReady`, trois frames stables et archive conditionnée à une exécution recevable                                                           |

## Remises en état consignées les 24 et 25 novembre 2026

Ces constats viennent du lancement des prototypes servis par `server.js`. Le
routage et l'accueil ont d'abord été traités sans correctif de la bibliothèque.
Le choix ultérieur « R1 + R2 + R3 » a levé cette consigne pour ces trois
remises en état : R1 modifie `src/` (publication CPU au rendu), R2 reste local
à `prototype/` et R3 ne touche que le test e2e. Aucune de ces remises ne rouvre
le POC GPU, l'ADR-0008 ou l'ADR-0012, et aucune campagne GPU n'est relancée.

- [x] **Routage et accueil** — `server.js` sert désormais `index.html` sous
      `/`, conserve l'index sous `/prototype/index.html` et redirige les cinq
      entrées historiques (`/pylones.html`, `/antennes.html`, `/minimal.html`,
      `/producteur-v-parallele.html`, `/producteur-v-rendu.html`) vers
      `/prototype/...` en conservant la requête. `index.html` et `index.css`
      forment une page d'accueil autonome qui ne propose que **Pylônes** et
      **Antennes** ; les liens de `prototype/index.html` sont absolus. Les deux
      scènes partagent une barre de navigation (`Accueil`, `Pylônes`,
      `Antennes`, page courante soulignée) et un panneau « Que regarder ? »
      placé au même endroit dans `#toolbar`. Le test e2e vérifie le nombre et
      la cible des liens, la structure commune, l'accessibilité des scènes et
      les redirections.
- [x] **R1 — régression d'occlusion visible dans la scène pylônes.** Causes
      identifiées : le lot analytique du shader ignorait les murs triangulés et
      les proxies 3D Tiles, et le prélèvement `NEAREST` de la carte d'horizon
      divergeait de l'interpolation CPU. Retenu : publier la **décision CPU de
      premier hit** au fragment shader, sans backend GPU ni nouvelle API
      publique. `DetailedSensor._firstHitInfo()` alimente `_sceneHits`, une
      grille encodée sur la même trame que V (distance 16 bits + famille sur 1
      octet). `DetailedSensorVolume` la téléverse dans une texture **interne
      par senseur**, échantillonnée en `NEAREST` ; le shader découpe le volume
      et dessine un liseré prioritaire. Aucun buffer n'est partagé avec Cesium,
      `viewOf()` reste synchrone et la publication CPU reste obligatoire.
      Critères vérifiés par `tests/e2e/r1-occlusion-visible.spec.js` : vue
      fixe, A/B sur `u_sceneHitEnabled` à maillage figé, `sans.vert > 0`,
      `avec.vert === 0`, `avec` avec liseré et `sans` sans liseré, pour les
      trois familles (entité, terrain, 3D Tiles).
- [x] **R2 — page antennes encore peu lisible.** Légende et repères ajoutés
      dans la scène (lobe principal, lobes secondaires, lobe arrière, bande
      horizon 360°, cibles et mur), guide conditionné à `antenna` / `omni`,
      libellés de boutons explicites, état `viewOf()` avec `occludedBy`
      affiché dans `#status` et bouton `#btn-view-reset` restaurant la vue de
      départ. `r0` ne reconstruit pas le senseur quand l'occulteur est OFF.
      Le matériau r² reste local à `prototype/antennes.js` : aucun shader de
      `src/` n'est modifié pour R2. Critères vérifiés : transitions ON/OFF
      visibles dans la scène et dans `#status`, `errors === []`, et
      `tests/e2e/antennes.spec.js` vert **7/7** (5 tests existants + 2 tests
      R2).
- [x] **R3 — fiabilité des captures e2e et des rapports générés.** Symptômes
      traités : `globe.tilesLoaded` retombait à faux en suite complète et un
      run incomplet écrasait l'archive 1920×1080 du 23 novembre. La caméra est
      désormais fixée sur la fixture, l'attente passe par
      `terrainRefinementReady` puis **trois frames consécutives** avec
      `globe.tilesLoaded`, sans délai fixe ni dépendance à la première frame.
      Le rapport de run est écrit sous `.tmp/visual/...` ; l'archive
      `docs/performance/runs/visual-metrics.json` n'est remplacée que si
      `OPEN_SENSOR_VISUAL_METRICS_REPORT` est posée, après toutes les
      assertions **et** le contrôle de résolution, ce qui supprime toute
      restauration manuelle. Le viewport standard reste 1280×720 sous
      SwiftShader : le forçage 1920×1080 échoue (`tilesLoaded` faux à l'échelle
      1, 81 % de pixels éloignés). Critères vérifiés : test isolé vert,
      archive non réécrite, suite e2e complète reproductible.

## Consolidation sur la branche principale — 25 novembre 2026

Tout le travail local est désormais sur `open-sensor/bootstrap`, dans le seul
worktree `/home/abdou/workspace/cesium-sensors`. La branche principale a été
avancée localement sur la refonte du routage et de l'accueil (`reset --hard`,
sans merge ni push) ; le worktree et la branche `producteur-v-backend` ont été
supprimés. Le worktree du POC GPU a également été retiré, mais sa branche
`poc/producteur-v-gpu` reste conservée comme archive d'un banc clos et non
adopté : aucune campagne GPU, aucun gain adopté, aucune ADR rouverte.

Contenu livré : routage réécrit depuis zéro (`/` = accueil, scènes sous
`/prototype/`, anciennes URL redirigées, échec explicite si le port est occupé),
accueil à deux liens avec un CSS dédié, navigation et panneau « Que regarder ? »
communs aux deux scènes, exemples des 70 exports, specs d'occulteurs toutes
familles et tests e2e associés.

Vérifié depuis la branche principale le 25 novembre :

- `npm test` : 313/313 ; `npm run lint`, `npm run preflight`,
  `npx prettier --check .` et `git diff --check` : verts.
- Parcours manuel avec `npm run start:prototype` : la racine n'affiche que
  **Pylônes** et **Antennes**, les deux clics ouvrent les scènes, les statuts
  atteignent « Prêt », la navigation courante et le guide sont présents, le
  retour à l'accueil fonctionne, aucune erreur console.
- e2e ciblés : `tests/e2e/antennes.spec.js` **7/7**,
  `tests/e2e/r1-occlusion-visible.spec.js` **1/1** et
  `tests/e2e/performance-visual-metrics.spec.js` **1/1**.
- Suite e2e complète rejouée le 25 novembre : **46/46** en 13,1 min, sans échec
  de `globe.tilesLoaded`. Le rapport `docs/performance/runs/visual-metrics.json`
  n'est plus restauré manuellement : l'archive 1920×1080 du 23 novembre reste
  intacte tant que `OPEN_SENSOR_VISUAL_METRICS_REPORT` n'est pas posée.

En attente pour R1/R2/R3 : aucune. Ils sont livrés, la suite complète est verte
et le worktree est propre après le commit local.

## Révision du dessin de V avec GPU compute — point fondamental

Ce point est transverse aux lots précédents et est désormais clos sur le
verdict `non_recevable` du banc décisionnel et le diagnostic distinct de la
non-déterminisme GPU. Aujourd'hui, V reste calculé sur CPU puis envoyé comme
maillage. L'impact du POC sur l'
[ADR-0006](decisions/ADR-0006-modele-senseur.md) identifiait la réouverture
envisagée : redéfinir le producteur de V, ses versions, son cache et le moment
de publication. L'
[audit compute WebGL2](technical/audit-compute-webgl2.md) montre que la
finalisation du maillage n'est pas éligible sans rouvrir le contrat `HIGH`
pixel-identique. Le cadrage et le protocole de mesure restent figés, sans
prototype ni `src/` adopté ; aucune réouverture d'ADR n'est engagée.

- [x] Cadrer la révision du producteur de V, notamment le calcul du volume par
      GPU : comparer les deux variantes déjà identifiées — maillage publié après
      readback, ou volumes rendus directement depuis le résultat GPU sans
      reconstruction CPU complète — et préciser versions, cache, fraîcheur et
      point de publication pour `viewOf()` et le rendu. Cadrage fait :
      [cadrage-producteur-v-gpu.md](technical/cadrage-producteur-v-gpu.md).
      Six décisions arrêtées le 24 novembre 2026 et enregistrées en §8 du
      cadrage : V seulement, repli CPU sur changement de version, conservation
      de `HIGH` pixel-identique, tolérance ADR-0015 pour l'oracle géométrique,
      un snapshot par senseur et LOD, `sensorSignature` inchangé. Un accord
      séparé reste requis pour tout prototype ou modification de `src/`.
- [x] Figer le protocole du prototype measure-only avant toute mesure :
      [protocole-producteur-v-measure-only.md](performance/protocole-producteur-v-measure-only.md).
      Oracle ADR-0015 révision 1, tolérance géométrique identique, banc NVIDIA /
      WebGL 2 / timer / 1920 × 1080, trois exécutions, rendu Cesium actif,
      gain intégré ≥ 25 % conservé, double chemin WebGPU / WebGL2 / CPU et
      aucune option publique. Le protocole n'autorise pas le prototype : un
      accord séparé reste requis.
- [x] Étudier les algorithmes externes et la littérature (GPU compute WebGL2 /
      WebGPU, rasterisation conservative, traversal BVH sur GPU, champs de
      distance, génération de maillage sur GPU) avec une grille figée avant
      lecture : exactitude, précision numérique, coût de readback, coût intégré
      avec rendu Cesium actif, compatibilité avec le budget `HIGH` et existence
      d'un oracle CPU. Revue faite :
      [revue-algorithmique-volume-v-gpu.md](technical/revue-algorithmique-volume-v-gpu.md).
      Aucune famille ne remplace V en l'état ; F2 (BVH GPU) et F7 (WebGPU compute
      publié au CPU) restent conditionnelles, tandis que le draw indirect WebGPU
      est écarté tant que Cesium rend en WebGL2. Aucun résultat externe ne vaut
      adoption.
- [x] Imposer un double chemin à contrat commun pour toute piste WebGPU :
      WebGPU compute, puis repli WebGL2 obligatoire, puis repli CPU complet.
      Cesium 1.147 rend en WebGL2 et aucun partage de buffers entre WebGPU et
      WebGL2 n'est disponible ; la publication au CPU reste obligatoire pour
      alimenter la primitive. Un seul oracle, une seule sémantique de version,
      détection par le manager et aucune option publique. Règle reprise et
      détaillée dans
      [cadrage-producteur-v-gpu.md](technical/cadrage-producteur-v-gpu.md#4-architecture-à-trois-niveaux-à-contrat-commun).
      Implémentée sur la branche locale `producteur-v-backend` par
      l'[ADR-0021](decisions/ADR-0021-backend-calcul-producteur-v.md) : le
      manager détecte une seule fois, possède l'instance et applique un repli
      effectif `WebGPU → WebGL2 → CPU` lorsqu'un senseur signale un échec de
      calcul, en libérant le device WebGPU. Le cache de cadrage est livré avec
      le même propriétaire : snapshots complets par `(senseur, LOD)`, double
      tampon, clé incluant identifiant, LOD, versions consommées, empreinte et
      niveau, sans option publique ni croissance au-delà des senseurs présents.
      `getMeshVersion()` est désormais un jeton stable de l'empreinte du maillage
      CPU publié, identique sur les chemins CPU et GPU : une invalidation sans
      changement de contenu ne reconstruit pas la primitive. `sensorSignature()`
      reste inchangé. Aucun gain intégré ni adoption supplémentaire n'en
      découle.
- [x] Paralléliser au maximum les tests d'occlusion identifiés comme
      indépendants (rayons, candidats, kernels par type) dans un prototype
      measure-only, avec un contexte GPU propriété du manager, le double chemin
      WebGPU / WebGL2, un repli CPU complet et aucune option publique de backend,
      d'immersion ou de résolution. Livré sur `producteur-v-backend` par
      `prototype/producteur-v-parallele.*` et
      `scripts/producteur-v-parallele.mjs` : lots de rayons contigus soumis au
      backend possédé par le manager, synthèse déterministe « lot puis rayon »,
      comparaison au chemin séquentiel et au CPU avec la tolérance figée,
      publication CPU stable. Aucun gain intégré ni banc décisionnel.
- [x] Conditionner toute réouverture des ADR-0006, ADR-0008 et ADR-0012 à un
      oracle CPU sans désaccord de classification, un banc matériel à trois
      exécutions avec rendu Cesium actif, un seuil de gain net figé avant
      lecture et une décision formelle séparée. Le
      [cadrage du banc décisionnel](performance/cadrage-banc-decisionnel-producteur-v.md)
      fige les portes, la recevabilité, les postes, la règle de gain et les trois
      verdicts avant toute mesure. La campagne a eu lieu sous accord explicite
      et s'est conclue le 24 novembre 2026 par le verdict `non_recevable`, avec
      un gain intégré nul et aucune adoption ; la piste est depuis close sans
      rejeu. G4 reste KO, G5 reste négative, G6 n'est pas ouverte et ADR-0014
      reste brouillon. Le harnais est livré sur la même branche avec
      `scripts/producteur-v-banc-decisionnel-lib.mjs` et
      `scripts/producteur-v-banc-decisionnel.mjs` : vérification par défaut des
      cinq portes, campagne conditionnée à `--executer` et à un accord explicite
      hors dépôt, coût propre, gain sur médianes et trois verdicts figés. Les
      rapports sont archivés et aucun gain n'est publié.
- [x] Ouvrir un diagnostic technique distinct de la non-déterminisme GPU après le
      verdict `non_recevable`, sans gain ni modification de `src/`. Le
      [cadrage](performance/diagnostic-non-determinisme-gpu-producteur-v.md)
      sépare cinq hypothèses, leurs critères opérationnels figés avant mesure et
      un contrôle de non-régression sur le niveau 0. Le harnais autonome
      `scripts/producteur-v-diagnostic-gpu.mjs` vérifie quatre portes propres,
      exige un accord séparé hors dépôt avec `--executer` et une variable
      dédiée, et ne contient aucune fonction de gain. Sous accord explicite, le
      [rapport](performance/runs/producteur-v-diagnostic-non-determinisme-gpu.json)
      confirme H1 (variation de backend liée au repli effectif), H2 (`-1` lu
      avant la première publication) et H4 (échantillons oracle bruts quasi
      absents), et infirme H3 et H5. Le contrôle niveau 0 reste stable sur les
      trois empreintes. La grille est réduite (paliers 1 et 100, deux frames de
      rendu) : l'instabilité du niveau 2 du banc n'est pas reproduite et le
      verdict du banc reste inchangé.

**Clôture arrêtée le 24 novembre 2026** : la piste du producteur de V avec GPU
est close sur le verdict `non_recevable` et le diagnostic distinct. Aucune
nouvelle mesure, aucun rejeu du banc décisionnel et aucune réouverture d'ADR ne
sont engagés. La production conserve la détection interne unique
WebGPU → WebGL2 → CPU avec publication CPU obligatoire ; le backend de requête
reste désactivé et `README.md` inchangé.

## POC GPU — clôture du 24 novembre 2026

Le backend de requête GPU reste **non adopté** : `_enableQueryRasterGpu = false`
et `getTiles3DSampler()` reste CPU sur la branche de référence. La preuve est
measure-only et conservée sans `src/` dans `open-sensor/bootstrap` (`3a06970`,
puis `60eca7a`).

- **G4** : KO sur la campagne officielle du 23 novembre (PSNR 24,731231 dB,
  SSIM 0,611056, 81,32 % de pixels éloignés, revue humaine défavorable). Aucune
  campagne visuelle n'est relancée ; les seuils arrêtés avant lecture restent
  PSNR ≥ 30 dB, SSIM ≥ 0,95 et ≤ 5 % de pixels éloignés.
- **G5** : négative lors de la campagne initiale (−6,23 %), puis après
  requalification avec rendu Cesium actif (−5,91 % GPU/CPU) contre un seuil ≥
  25 % non atteint. Protocole, résolution 256 × 256, tolérance ADR-0015 révision
  1 et matériel NVIDIA inchangés.
- **G6** : non ouverte ; matrice des kernels restants non publiée.
- **ADR-0014** : brouillon, non implémentée.
- **ADR-0018** : adoptée le 23 novembre, mais le backend de requête GPU reste en
  attente (`_enableQueryRasterGpu = false`) ; seule une révision formelle peut
  modifier ce statut. Le cadrage documentaire porte sur le portage GPU de la
  predicate d'occlusion, sans autorisation de modifier `src/`.
- **Révision V** : le point fondamental est inscrit séparément plus haut. La
  clôture du POC ne couvre ni la réouverture des ADR-0006 / 0008 / 0012 ni toute
  modification de `src/`.
- **Archives** : le worktree physique du POC a été supprimé ; la branche locale
  `feat/gpu-occlusion-3dtiles` est conservée à `eda9f2e` comme archive technique
  (implémentation GPU, Specs, prototype et bancs rejouables). Aucun push ni
  merge.

## 1. Dette documentaire

- [x] Nettoyer l'outillage obsolète : `npm run docs` appelle désormais JSDoc en
      direct, `build:release` et la déclaration de types associée sont retirés,
      Karma/Jasmine, les bundles générés et les artefacts AMD de l’ancienne
      version sont supprimés.
- [x] Réécrire entièrement `README.md` : l’ancien document enseignait l’API
      legacy (`ConicSensor`, `SensorSystem`, `getSensorsSeeing`, clés `agi_*`) et
      des compteurs de tests périmés. Le nouveau guide couvre la création des
      senseurs, `viewOf()`, le fonctionnement interne, l’intégration Entity, le
      CZML, l’occlusion, les limites et les commandes de validation.
- [x] Compléter `docs/technical/spec-modele-senseur.md` : ajout des sections 10
      (performance GPU), 11 (calibrage, dont le § 11.3 attendu par l'ADR-0007) et
      12 (budget rendu et qualité, attendu par l'ADR-0008).
- [x] Mettre à jour `docs/decisions/ADR-0008-budget-rendu-500-senseurs.md` :
      les références au cône legacy et à `getSensorsSeeing` sont remplacées par
      le shader des volumes détaillés et `viewOf()`.
- [x] Corriger `docs/performance/benchmark-protocol.md` : Brave n'est plus le
      navigateur principal ; le banc automatique Chromium/SwiftShader est
      distinct du banc de référence à qualifier en P12.0.
- [x] Transformer en documents historiques
      `docs/technical/p8-occlusion-shader.md` et
      `docs/technical/correctifs-integration-cesium.md` : un bandeau précise
      quelles cases sont réglées ou abandonnées et où sont suivies les tâches
      encore pertinentes.
- [x] Dette technique issue de ces documents : remplacer l'accès implicite à
      `window.Cesium` dans `src/**/*.js` par le module d'injection centralisé
      `src/cesium.js` (`configureCesium()` / `getCesium()`), avec repli sur
      `window.Cesium` pour les pages script-tag. L'ancienne case F1 est couverte
      par `scripts/check-cesium-injection.mjs` : import sans global navigateur
      (injection explicite) et import avec repli, en processus isolés.
- [x] Mettre à jour `docs/compatibility-matrix.md` après P12.0 avec le
      renderer, le navigateur et la résolution réellement utilisés.
- [x] Arbitrer le formatage global : `.prettierignore` exclut les artefacts
      générés (fixtures `terrain/`, `dist/`, sorties de tests) et `LICENSE.md` ;
      les 48 fichiers maintenus sont formatés et `format:check` est intégré à
      `npm run preflight`. Le chiffre de 78 fichiers annoncé ici était périmé :
      le contrôle en signalait 52.

## 2. P12 — budget rendu et qualité à 500 senseurs

Cadré par [ADR-0008](decisions/ADR-0008-budget-rendu-500-senseurs.md). Le budget
CPU de 2 ms est respecté. Le banc matériel P12.0 est qualifié (RTX 5060, trois
rapports recevables) et le budget GPU est figé à 557 ms pour 500 volumes `HIGH`
dans le scénario de référence. Les anciennes mesures SwiftShader ne doivent pas
être présentées comme des mesures matérielles.

- [x] **P12.0 — outillage** — configuration Playwright matérielle, collecte du
      renderer/navigateur/résolution et rapport JSON optionnel dans le
      benchmark e2e, gabarit de consolidation et procédure dans le protocole.
      Les scripts Node utilisent désormais `configureCesium()`.
- [x] **P12.0 — qualification matérielle** — trois exécutions recevables sur
      RTX 5060 / Chrome 158, WebGL 2 et timer GPU, canvas 1920×1080, médianes et
      pires valeurs consolidées. Référence mesurée : 0,43 ms pour la scène de
      base, 557,00 ms pour 500 volumes `HIGH` et 487,27 ms avec samplers.
      → `docs/performance/runs/`, `docs/performance/p12.0-handoff.md`.
- [x] **P12.1** — Option `renderQuality: "AUTO" | "HIGH"` agissant uniquement
      sur les uniforms et l'activation du `Primitive`. `HIGH` conserve le
      liseré exact ; `AUTO` le réduit sur les volumes de faible priorité écran
      (rayon projeté < 8 px : liseré coupé et au plus 4 occulteurs GPU).
      Aucune variation de `getMeshVersion()`, `sensor.lod`, `_invalidate()` ou
      `sensorSignature`, aucun `Primitive` recréé. Exposée par
      `RENDER_QUALITY`, `DetailedSensorVolume#renderQuality` et
      `DetailedSensorVisualizer#renderQuality`. → `src/DetailedSensorVolume.js`,
      `src/dataSources/DetailedSensorVisualizer.js`, `src/index.js`.
- [x] **P12.2 — optimisation** — Supprimer les travaux inutiles : aucun draw si
      `showVolume` et `showIntersection` sont faux, réencodage du lot d'occulteurs
      seulement sur changement de version, partage de la texture d'horizon limité
      aux maps bit-à-bit identiques. Mesuré avant/après sur le banc qualifié :
      **aucun gain GPU mesurable**, la médiane à 500 volumes `HIGH` restant à
      564,22 ms contre 564,14 ms pour un témoin exécuté avec l'ancien code dans
      la même session. L'écart avec les 557 ms figés est une dérive du banc, pas
      une régression. Le scénario de référence n'exerce aucun des trois leviers.
      → `src/DetailedSensorVolume.js`,
      `docs/performance/p12.2-handoff.md`.
- [x] **P12.3 — benchmark et fuite mémoire** — scénarios `HIGH` / `AUTO` à 500
      volumes (nus et avec samplers), avec une caméra de référence éloignée
      réservée à l'heuristique de priorité ; rapport enrichi du mode et du nombre
      de volumes réellement dégradés ; test de destruction/recréation sans fuite
      de texture ni de primitive. → `tests/e2e/detailed-volume-benchmark.spec.js`,
      `Specs/DetailedSensorVolumeSpec.js`,
      `docs/technical/spec-modele-senseur.md`.
- [x] **P12.3 — cadrage figé** — budget GPU figé à 557 ms/image pour 500 volumes
      `HIGH` dans l'ADR-0008 au vu des trois exécutions matérielles ; hypothèse
      de 16 ms écartée, matrice de compatibilité mise à jour avec le banc RTX
      5060 / Chrome 158.

Critères d'acceptation rappelés : aucun volume ni liseré derrière un mur opaque,
liseré coupé net au bord, préparation inférieure à 5 ms par frame pour 100
volumes et 8 occluders, et suite complète verte.

## 3. Validations et mesures à reprendre

Ces tâches proviennent des lots P8 et P9 ; elles décrivaient le masque CPU et le
ray-marching terrain par fragment, désormais retirés. Elles doivent être
reformulées autour de la carte d'horizon et des samplers actuels avant d'être
reprises. Depuis la clôture du POC GPU, aucune ne doit être lancée par défaut :
G4 reste KO, G5 reste négative, G6 n'est pas ouverte et toute nouvelle mesure
exige une décision explicite.

- [x] Préparer les captures visuelles Chrome et Firefox : protocole, 10 vues par
      navigateur et contrôles automatiques de non-vide et de bascule dans
      [validation visuelle](validation-visuelle.md).
- [ ] Consigner la revue visuelle humaine historique en Chrome et Firefox
      graphiques : vues disque, cible et occlusion ; mur et faisceaux ON/OFF ;
      rectangle ; découpage du volume et du liseré par le relief et les
      occluders (ancien P9.12). Les captures sont prêtes. La revue officielle G4
      est déjà défavorable et conservée ; aucune nouvelle campagne n'est
      autorisée. La revue ciblée des captures ADR-0012 avec 3D Tiles est faite :
      `PERFORMANCE` acceptable, `PERFORMANCE_MAX` en dégradation assumée.
- [x] Qualifier la divergence logique CPU/GPU du sampler d'horizon en Node :
      32,48 % de désaccords sur 322 336 directions, cinq mécanismes isolés
      ([horizon-cpu-gpu-divergence.md](performance/horizon-cpu-gpu-divergence.md)).
      Aucun correctif appliqué ; l'arbitrage relève d'une ADR dédiée.
- [ ] **Conditionné, non actionnable par défaut** — mesurer le coût de l'horizon
      GPU et la précision angulaire effective du liseré sur le banc qualifié
      (anciens P8.4b et P9.13), maintenant que la divergence logique est
      chiffrée. Ajuster les constantes de `TERRAIN_OCCLUSION_DEFAULTS` si
      nécessaire. Depuis la clôture du POC, aucune mesure n'est lancée sans
      décision explicite ; ADR-0014 reste brouillon et aucun correctif ni
      changement de `HIGH` n'est autorisé sans adoption formelle.
- [ ] Valider le découpage avec un vrai jeu de 3D Tiles, au-delà de la fixture
      fictive locale (ancien P8.6). La qualification measure-only sur b3dm réel
      est faite (10 OBB, 209 hits sur 2 048 rayons, 0 divergence) ; la
      validation d'intégration et/ou visuelle reste à décider.
- [ ] Raffiner un modèle concave après un hit de sa boîte englobante, en
      re-testant les triangles de son glTF pour la requête seulement (un rayon
      par cible et par hit).
- [ ] Qualifier les environnements encore non couverts : Safari, vues 2D /
      Columbus / morph, et confirmation en environnement Firefox graphique. Le
      GPU matériel est couvert depuis P12.0 (RTX 5060 / Chrome 158 / WebGL 2)
      et requalifié en G5 avec rendu Cesium actif, sans nouvelle campagne G4.

## 4. Gestion de branche

- [x] Décider du push de `open-sensor/bootstrap` : force-push avec lease effectué
      le 22 novembre. Depuis, des commits locaux ajoutent les preuves, les
      décisions du POC et R1/R2/R3 ; `origin/open-sensor/bootstrap` est en retard
      et aucun push ni merge n'est effectué (compte exact via
      `git rev-list --count origin/open-sensor/bootstrap..HEAD`).
- [x] Arbitrer l’ancien stash `stash@{0}: On master: README.md` : il ne contenait
      que des changements de permissions et a été supprimé.
- [x] Conserver l'exigence d'accord explicite avant tout commit et tout push :
      règle respectée pour le squash et pour le force-push de publication.
- [x] Conserver la branche POC comme archive technique et supprimer son worktree
      physique : `feat/gpu-occlusion-3dtiles` reste à `eda9f2e`, la session est
      revenue dans le worktree principal. Aucune suppression de branche.

## 5. Évolutions à cadrer

### 5.1 Gestion des collections d’entités

Cadrée puis implémentée le 21 novembre 2026 :
[ADR-0009](decisions/ADR-0009-collections-entites.md). Le suivi reste **opt-in**
et n’altère pas l’ADR-0006, dont l’alternative « suivi automatique » est
explicitement remplacée. Deux entités distinctes partageant le même `id` sont
refusées par une `Error` sans modifier le registre.

- [x] Clarifier les responsabilités : `OccluderRegistry` possède déjà
      `addCollection()` / `removeCollection()`, le filtre `isOccluderEntity()`,
      l’observation `definitionChanged` et l’invalidation par version ;
      `SensorManager` ne les expose pas et force `filter: () => true`.
      `DetailedSensorVisualizer` ne gère que ses propres entités porteuses.
- [x] Trancher l’API : `attachEntityCollection(entities)` /
      `detachEntityCollection(entities)` sur `SensorManager`, avec option
      `occluderFilter` au constructeur ; pas de filtre par collection, pas de
      nouvelle clé CZML, pas de manager partagé entre sources.
- [x] Documenter les limites : propriété des abonnements par le manager,
      exclusions `excludedEntityIds` propres à la collection du visualizer,
      collisions d’identifiants refusées bruyamment.
- [x] Implémenter les deux méthodes de délégation et l’option de filtre dans
      `src/core/SensorManager.js`, sans changer `DetailedSensorVisualizer` ni
      `src/dataSources/czml.js`.
- [x] Renforcer `OccluderRegistry` : validation atomique des collisions,
      provenance par collection plus drapeau explicite, détachement sans perte
      des autres sources.
- [x] Ajouter les tests unitaires du plan de l’ADR-0009 : filtre, ajout/retrait/
      changement d’entité, deux collections, deux managers, destruction sans
      listener résiduel, collisions d’identifiants.
- [x] Ajouter les tests e2e multi-`DataSource` sans assertion dépendante du
      timing, puis vérifier les repères du prototype (fixture 3D Tiles, bouton
      « Bâtiments 3D : ON/OFF »).
- [x] Mettre à jour `docs/api/open-sensor-api.md`, puis le `README.md` uniquement
      si cela est demandé explicitement.

### 5.2 Pistes d’optimisation du code et des algorithmes employés

- [x] Profiler `DetailedSensor.update()` et `SensorManager.update()` sur 100 et
      500 senseurs avant toute modification ; enregistrer renderer, navigateur,
      résolution et trois exécutions conformément au
      [protocole de benchmark](performance/benchmark-protocol.md). Rapport :
      [profilage CPU](performance/cpu-profiling.md).
- [x] CPU : mesurer le coût des deux passes `createSpatialHashGrid` puis
      `createAabbTree` (`src/core/SpatialIndex.js`), l’influence de `cellSize`,
      le nombre de candidats par faisceau et les allocations. Les mesures sont
      dans le même rapport ; la réutilisation des vecteurs de travail et le
      cache des descripteurs restent des pistes à évaluer, pas des changements
      déjà appliqués.
- [x] Rendu : le batching / instancing et le partage de `Primitive` ont été
      évalués puis écartés pour le scénario dense. Le diagnostic du 22 novembre
      donne 0,29 ms pour 500 primitives masquées contre 0,28 ms sans primitive :
      le coût n'est pas dans les draws
      ([rapport](performance/runs/diagnostic-draw-fill-1.json)).
- [x] Rendu : cadrer le levier de l'exception explicitement activable au contrat
      pixel-identique de `HIGH`. Le choix est la réduction globale de résolution,
      documentée dans l'[ADR-0012](decisions/ADR-0012-resolution-globale-performances.md).
- [x] Rendu : mesurer les facteurs `1.0`, `0.5` et `0.25` sur le banc qualifié,
      produire les captures comparatives et calculer PSNR, SSIM et pourcentage
      de pixels éloignés. Résultats : 562,93 / 146,72 / 39,20 ms ; le seuil
      validé (PSNR ≥ 30 dB, SSIM ≥ 0,95, ≤ 5 % de pixels éloignés, scène sans
      3D Tiles) est respecté par `0,5` et non par `0,25`, documenté comme
      dégradation assumée. Protocole stabilisé par l'attente de `tilesLoaded` :
      31,85 dB / 0,9725 / 3,45 % pour `0,5`, reproductible sur trois exécutions.
      Voir l'[ADR-0012](decisions/ADR-0012-resolution-globale-performances.md).
- [x] Rendu : implémenter `RENDER_QUALITY.PERFORMANCE` (facteur `0,5`) et
      `RENDER_QUALITY.PERFORMANCE_MAX` (facteur `0,25`) côté visualiseur, avec
      tests sans assertion de timing, mise à jour de l'API et budgets dédiés :
      145,52 ms (960×540) et 39,00 ms (480×270), contre 560,82 ms en `HIGH`.
      `initialize(viewer)` permet aussi de piloter la résolution via CZML.
      `HIGH` reste la référence pixel-identique et le défaut.
- [x] Occlusion : limiter le nombre d’occulteurs testés
      (`SHADER_OCCLUDER_CAPACITY` = 8), ne réencoder le lot que sur changement
      de version et ne partager la texture d’horizon que pour des maps
      bit-à-bit identiques — livré en P12.2, sans gain mesurable dans le
      scénario dense.
- [x] Algorithmes : mesurer la carte d’horizon à résolution adaptative
      (`azimuthCount` 16 / 32 / 64 avec taille projetée et distance comme
      critère). Le levier est écarté : 9 à 15 % de gain seulement, contre 5,76°
      d’erreur angulaire au p95 et 3,2 % de directions reclassées au palier 32.
      Voir [horizon-resolution.md](performance/horizon-resolution.md).
- [x] Algorithmes : qualifier la divergence CPU/GPU du sampler d'horizon sans
      modifier le code de production. Oracle Node, spec dédiée et rapport
      archivé : [horizon-cpu-gpu-divergence.md](performance/horizon-cpu-gpu-divergence.md).
      L'écart est structurel (32,48 % des directions) ; cinq options de
      correction sont recensées, toutes soumises à une ADR et à un accord
      explicite avant tout changement de `viewOf()`/V ou de `HIGH`.
- [x] Algorithmes : qualifier le précalcul interne des positions monde de la
      max-pyramid par un banc direct/précalculé, sans implémentation dans
      `src/`. Cartes bit-à-bit identiques, mais gain de seulement 14,1 % à 500
      senseurs contre un seuil de 25 % arrêté après lecture : le levier est
      écarté. Voir
      [ADR-0013](decisions/ADR-0013-precalcul-positions-horizon.md) et
      [horizon-precompute.json](performance/runs/horizon-precompute.json).
- [ ] Algorithmes : évaluer une taille de feuille réglable pour le BVH 3D Tiles
      et l’élimination des faisceaux déjà couverts par un hit plus proche.
      Chaque piste sera mesurée avec `npm run benchmark` et
      `npm run benchmark:shader`, sans assertion dépendante du timing.
- [x] Revue globale de la logique de la bibliothèque : quatre explorations en
      lecture seule (cœur, rendu, occlusion, intégration) et relecture des
      rapports archivés. Rapport avec constats, mesures manquantes, leviers
      ordonnés et recommandation :
      [audit-global-logique.md](technical/audit-global-logique.md). Aucune
      implémentation n’est déclenchée par l’audit ; chaque levier reste soumis
      à cadrage et accord. Point prioritaire relevé : divergence entre
      l’interpolation CPU de l’horizon et le prélèvement `NEAREST` du shader.
- [x] Instruire l'audit compute WebGL2 dédié, sans prototype ni modification de
      production : inventaire des opérations candidates avec taille de lot,
      indépendance des sorties, précision requise, fréquence de readback et
      impact contractuel. L'analyse préalable consignée dans
      [audit-global-logique.md](technical/audit-global-logique.md) montrait que
      la première passe d'occulteurs coûte 0,2 ms et que la boucle de first hits
      est gelée par les contrats V / `viewOf()` / `HIGH`. L'audit dédié est
      désormais terminé :
      [audit-compute-webgl2.md](technical/audit-compute-webgl2.md). Aucune
      opération ne passe les conditions ; piste en attente, sans passage à un
      prototype.

### 5.3 Senseur dédié aux lobes d’antennes téléphoniques

- [x] Cadrer un type de senseur pour les antennes de réseau mobile (secteurs
      120° / 65°, lobe principal, lobes secondaires et rapport avant/arrière)
      plutôt que d’empiler des cônes calibrés à la main dans le prototype :
      [ADR-0011](decisions/ADR-0011-senseur-antenne.md).
- [x] Surface livrée : `DetailedSensor.antenna(options)` et
      `DetailedSensor.omni(options)` (types spécialisés internes), discriminants
      `type: "antenna"` / `"omni"` dans `DetailedSensorGraphics` et extension
      CZML cohérente. Les paramètres sont définis dans l’ADR-0011 amendée ; le
      pipeline V, `viewOf()` et le rendu restent inchangés. La géométrie est
      spécifiée dans [spec-senseur-antenne](technical/spec-senseur-antenne.md).
- [x] Migration témoin : le premier pylône de `prototype/simulation.js` utilise
      désormais le type `antenna`, les 99 autres restent au cône. `azimuthDeg`,
      `tiltDeg` et la tolérance d’azimut ±10° restent des entrées d’interface.
      `viewOf()` est couvert par des tests pour `antenna` et `omni`, y compris
      les lobes secondaires, le lobe arrière et la bande d’horizon. Le banc CPU
      measure-only est archivé dans
      [cpu-sensor-types.json](performance/runs/cpu-sensor-types.json) et le test
      e2e du prototype passe (10/10).
- [x] Ne pas exposer de spécialisation publique supplémentaire : conserver le
      modèle retenu pour `conic()` / `rectangular()` (fabrique statique, types
      spécialisés internes). Contrainte respectée ; `AntennaDetailedSensor` et
      `OmniDetailedSensor` restent internes et ne sont pas exportés par
      `src/index.js`.
- [x] Prototype antenne isolé et page récapitulative : la scène pylônes
      historique est servie sous `prototype/pylones.html`, `prototype/index.html`
      indexe les prototypes et `prototype/antennes.html` expose les deux types
      avec un matériau de rendu dont l’alpha suit
      `1 / (1 + (r / r0)²)`. Le shader est propre au prototype : ni `viewOf()`,
      ni `src/`, ni le shader de production ne sont modifiés, aucune ADR n’est
      rouverte et aucune campagne GPU n’est lancée. Le test e2e dédié passe
      (7/7 après R2) et les références e2e/scripts pointent vers `pylones.html`.

### 5.4 Correctifs de robustesse P0 (23 novembre 2026)

Issus de l’[audit global](technical/audit-global-logique.md), appliqués sans
modifier les contrats figés ni la surface publique :

- [x] Initialiser `sensor.show` dans `DetailedSensor` (`true` par défaut, `false`
      respecté par `viewOf()`).
- [x] Remplacer `managerOptionsByCollection` par une `WeakMap` et supprimer les
      options à la destruction du visualizer CZML.
- [x] Exposer le diagnostic `viewerMissingForScene` quand `initialize(viewer)`
      a enregistré un viewer pour une autre scène ; repli silencieux conservé.
- [x] Restaurer `resolutionScale` à la destruction du visualiseur, une seule
      fois par groupe de copropriétaires et sans écraser une modification
      externe.
- [x] Renforcer `assertLibrary()` : le contrôle d’injection construit désormais
      un senseur et vérifie que son maillage est produit dans les deux modes.
- [x] Refuser l'exposition de `reset()` / `dispose()` pour rendre le monkeypatch
      CZML réversible : décision du 24 novembre, API CZML figée sur
      `openSensor_sensor` / `openSensor_model` / `openSensor_manager`. Aucune
      extension de la surface publique.

### 5.5 Fiabilité des rapports P1 (23 novembre 2026)

- [x] Archiver le banc `viewOf()` : trois exécutions de dix itérations, paliers
      1 / 100 / 400 / 500 senseurs et 10 / 100 / 1000 occulteurs, médiane et
      pire, nombre de candidats et décomposition par phase du
      [protocole](performance/queries.md). Rapport :
      [visibility.json](performance/runs/visibility.json). Aucun hook de
      production : les phases proviennent de wrappers locaux et leur surcoût
      est consigné.
- [x] Rendre le seuil visuel ADR-0012 bloquant dans l'e2e : PSNR ≥ 30 dB,
      SSIM ≥ 0,95 et ≤ 5 % de pixels éloignés, uniquement à `0,5` et sans
      3D Tiles ; `0,25` reste une dégradation assumée. La fin de chargement est
      déterministe : caméra fixe sur la fixture, `terrainRefinementReady` puis
      trois frames consécutives avec `globe.tilesLoaded`. Le rapport de run est
      écrit sous `.tmp/visual/...` ; l'archive
      `docs/performance/runs/visual-metrics.json` n'est remplacée que si
      `OPEN_SENSOR_VISUAL_METRICS_REPORT` est posée, après assertions et contrôle
      de résolution. Échec explicite si la stabilisation expire, au lieu d'un
      timeout silencieux. Vérifié sur le banc matériel dans les deux scénarios
      (avec et sans tuiles).
- [x] Décomposer le profilage CPU (`_beginScan`, boucle de rayons,
      `_finalizeMesh`, `raycast()`) sans hooks de production. Rapport :
      [cpu-phases.json](performance/runs/cpu-phases.json), interprétation dans
      [cpu-profiling.md](performance/cpu-profiling.md). Le `raycast` concentre
      environ 93 % du premier hit et 61 % de la passe instrumentée à 500
      senseurs.
- [x] Brancher les samplers terrain/3D Tiles réels, les exclusions et le
      `cellSize` effectif dans le banc CPU, avec le même protocole. Trois
      rapports archivés ; le sampler 3D Tiles domine (541 ms sur 1 615 ms à 500
      senseurs), le relief coûte ~3 %, et aucun réglage de `cellSize` n'est
      bénéfique. Voir [cpu-profiling.md](performance/cpu-profiling.md).
- [x] Produire le banc direct/précalculé de
      l'[ADR-0013](decisions/ADR-0013-precalcul-positions-horizon.md) en mesure
      pure : coût de construction, delta de tas, 73 728 points précalculés et
      équivalence bit-à-bit. Le gain de 14,1 % sous le seuil de 25 % écarte
      l'implémentation. Les allocations éphémères et le pic mémoire restent à
      qualifier séparément, sans lien avec le POC GPU clos.
- [x] Instruire l'audit compute WebGL2 dédié, sans prototype ni modification
      de production : inventaire des opérations, oracle CPU, écart numérique,
      banc matériel avec rendu Cesium actif et ADR. Aucune opération ne passe
      les conditions de passage ; piste en attente. Voir
      [audit-compute-webgl2.md](technical/audit-compute-webgl2.md).
- [x] Étudier toutes les pistes de portage GPU avec un **contexte WebGL2
      indépendant de Cesium**, propriété du `SensorManager` : hiérarchie des
      coûts, contraintes de précision/readback, modèles de synchronisation et
      recommandation. Le sampler 3D Tiles est la cible prioritaire ; aucun
      prototype ni changement de production. Voir
      [etude-gpu-compute-independant.md](technical/etude-gpu-compute-independant.md).
- [x] Cadrer l'[ADR-0015](decisions/ADR-0015-contexte-gpu-independant-sensor-manager.md)
      : contexte WebGL2 propriété du manager, activation automatique si WebGL2,
      asynchrone N-1, réouverture de `viewOf()`/V et `HIGH`, oracle zéro désaccord
      et gain net ≥ 25 %. ADR révisée et composant implémenté sur la branche POC
      archivée ; aucun accord d'adoption en production, accord explicite requis
      pour toute reprise.
- [x] Produire l'oracle CPU measure-only du sampler 3D Tiles : trois jeux
      déterministes, 6 144 rayons, 2 567 hits, tolérances figées et rapport
      archivé. Voir [tiles3d-cpu-oracle.md](performance/tiles3d-cpu-oracle.md).
- [x] Exécuter le micro-banc WebGL2 indépendant measure-only : BVH CPU rejoué,
      upload/dispatch/finish/readback mesurés. La variante `float32` échoue avec
      44 divergences de distance ; la variante double-float échoue avec 58,
      malgré zéro divergence de classification, et son gain isolé devient
      négatif sous SwiftShader. Aucune implémentation dans `src/`. Voir
      [tiles3d-gpu-microbench.md](performance/tiles3d-gpu-microbench.md).
- [x] Clore l'arbitrage GPU : G5 reste négative après requalification avec rendu
      Cesium actif (−5,91 % GPU/CPU pour un seuil ≥ 25 %), l'ADR-0018 est adoptée
      mais son backend reste en attente, et aucun backend n'est adopté. Aucun
      banc matériel supplémentaire n'est autorisé par cette case ; toute révision
      passe par une décision formelle distincte.

Note : l'ancienne case « Réaliser ou retirer les scénarios 2D / Columbus / morph
annoncés au plan de tests » est fusionnée avec la case des environnements non
couverts plus haut. Elle ne constitue plus une tâche distincte.

## Lots terminés — repères historiques

| Lot             | Résultat                                                                             | Remarque                                                                  |
| --------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| P0, P0b, P1     | Prototype visible, requête `getSensorsSeeing`, outillage ESLint                      | API de requête remplacée depuis par `viewOf()`                            |
| P2, P3          | Recherche API occlusion, hygiène et audit                                            | Documentation conservée à titre historique                                |
| P4 à P6         | Correction de projection du shader, simulation des pylônes, liseré                   | Une partie du shader legacy a été supprimée avec le legacy                |
| P7              | Occlusion par entités, formes analytiques, `EntityAdapter`                           | Repris dans `OccluderRegistry`, `RayShapes`, `EntityOccluder`             |
| P7.5b/c         | Atlas de profondeur partagé                                                          | Abandonné : aucune lecture de profondeur par l'API publique               |
| P8              | Occluders shader et masque par cône                                                  | Masque CPU et variante `height` du shader retirés avec le legacy          |
| P9              | Découpage par relief et occluders                                                    | Ray-marching terrain remplacé par la carte d'horizon (P11.11c)            |
| P10             | Câblage CZML des options d'occlusion                                                 | Clé `openSensor_occlusion` remplacée par `openSensor_manager`             |
| P11.5 à P11.11d | Modèle V / BDV, manager, CZML, requêtes, benchmark 500, samplers terrain et 3D Tiles | Livré ; P11.7 est depuis passé en API interne via les fabriques statiques |
| F.1 à F.3       | Fixture 3D Tiles BDTOPO locale, chargement optionnel, test e2e                       | Livrée hors P12                                                           |
| 21 nov.         | Suppression de la surface legacy, fabriques statiques                                | Deux commits intermédiaires, depuis fusionnés dans la reprise             |
| 21 nov.         | Nettoyage Git et réécriture du README                                                | 57 commits fusionnés en un, tag `legacy` créé sur `dc0af13`               |

## Commandes de reprise

```bash
nvm use
npm run start:prototype
```

Suite complète, avant toute modification et après chaque lot :

```bash
npm run build
npm test
npm run lint
npm run test:e2e
npm run docs
npm run preflight
git diff --check
```

Mesures CPU :

```bash
npm run benchmark          # requêtes viewOf()
npm run benchmark:shader   # lot d'occluders analytique et viewOf()
```

Points d'entrée : [spécification technique](technical/spec-modele-senseur.md),
[API publique](api/open-sensor-api.md),
[ADR-0006](decisions/ADR-0006-modele-senseur.md),
[ADR-0007](decisions/ADR-0007-occlusion-terrain-tuiles.md),
[ADR-0008](decisions/ADR-0008-budget-rendu-500-senseurs.md),
[impact du POC sur les ADR](technical/poc-gpu-occlusion-adr-impact.md),
[revue algorithmique V / GPU](technical/revue-algorithmique-volume-v-gpu.md),
[cadrage du producteur de V](technical/cadrage-producteur-v-gpu.md),
[protocole measure-only du producteur de V](performance/protocole-producteur-v-measure-only.md),
[audit compute WebGL2](technical/audit-compute-webgl2.md),
[dossier de décision POC GPU](performance/dossier-decision-poc-gpu.md),
[requalification G5](performance/runs/g5-query-verdict-render-active.md) et
[journal du 24 novembre](work-log/2026-11-24.md).
Ne pas committer sans accord explicite.
