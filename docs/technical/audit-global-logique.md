# Audit global de la logique de la bibliothèque

> Audit demandé le 22 novembre 2026. Livrable attendu : état des lieux, mesures
> manquantes, liste ordonnée des leviers et recommandation argumentée. Les
> constats sont établis à partir du code et des rapports archivés ; **aucune
> implémentation n'est proposée pour exécution immédiate**, chaque changement
> restant soumis à validation.

## Périmètre et méthode

Quatre explorations parallèles, sans modification de fichier, ont couvert :

1. la couche cœur : `DetailedSensor`, `SensorManager`, `SpatialIndex`, modèle
   d'invalidation et de versionnage ;
2. le chemin de rendu : `DetailedSensorVolume`, shader, textures, visualiseur,
   contrat `RENDER_QUALITY` ;
3. la chaîne d'occlusion : champ de hauteurs, max-pyramid, horizon map, samplers,
   proxies 3D Tiles ;
4. l'intégration : API publique, injection Cesium, CZML, tests, benchmarks et
   documentation.

Elles ont été complétées par la relecture des rapports de mesure déjà archivés.
Chaque constat est appuyé par une référence `fichier:ligne`.

L'état courant a été revalidé le 23 novembre 2026 : `npm run preflight`,
`npm run test` (**246 tests, 0 échec**), `npm run lint`,
`npx prettier --check .` et `git diff --check` sont verts. Aucun code de
production n'a été modifié par l'audit.

## État des mesures existantes

| Domaine                     | Rapport                             | Résultat clé                                                                               | Statut                            |
| --------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------ | --------------------------------- |
| Rendu `HIGH`                | `p12.0-consolidation.json`          | 557 ms/image, 500 volumes, 1920×1080, RTX 5060 / Chrome 158                                | budget figé (ADR-0008)            |
| Draw vs remplissage         | `diagnostic-draw-fill-{1,2,3}.json` | 500 primitives masquées : 0,29 ms contre 0,28 ms sans ; shader trivial : 2,2 ms sur 562 ms | scénario fill-bound confirmé      |
| CPU                         | `cpu-baseline.json`                 | surcoût manager ~1 ms à 100 senseurs ; `cellSize=1` 35,59 ms contre 0,191 ms à 10          | mesuré, pistes non appliquées     |
| Optimisations transparentes | `p12.2-consolidation.json`          | 564,22 ms optimisé contre 564,14 ms témoin                                                 | aucun gain mesurable              |
| Modes dégradés              | `budget-performance-{1,2,3}.json`   | `HIGH` 560,82 ms ; `PERFORMANCE` 145,52 ms ; `PERFORMANCE_MAX` 39,00 ms                    | livré (ADR-0012)                  |
| Visuel sans 3D Tiles        | `visual-metrics-no-tiles.json`      | `0,5` : 31,85 dB / 0,9725 / 3,45 % ; `0,25` : 27,20 dB / 0,9288 / 5,88 %                   | seuil validé pour `0,5` seulement |
| Visuel avec 3D Tiles        | `visual-metrics.json`               | `0,5` : 38,10 dB / 0,9079 / 2,71 % ; `0,25` : 32,33 dB / 0,7367 / 8,14 %                   | changement de LOD, non critère    |
| Palier horizon              | `horizon-resolution-{1,2,3}.json`   | `16` 1 224 ms / 13,86° ; `32` 1 310 ms / 5,76° ; `64` 1 445 ms                             | levier `azimuthCount` écarté      |

### Mesures annoncées mais non produites

- `docs/performance/queries.md` définit un protocole complet pour `viewOf()` à
  1, 100, 400 et 500 senseurs et `scripts/benchmark-visibility.mjs` l'implémente,
  mais aucun rapport correspondant n'est archivé dans `docs/performance/runs/` ;
  le coût réel des requêtes reste donc une estimation de conception.
- La divergence logique CPU/GPU est désormais qualifiée en Node
  ([horizon-cpu-gpu-divergence.md](../performance/horizon-cpu-gpu-divergence.md)),
  mais le coût GPU de la carte d'horizon et la précision angulaire effective du
  liseré restent isolés d'aucune mesure de volume complet.
- Aucune campagne ne couvre un vrai jeu de 3D Tiles, Safari, ni les vues 2D,
  Columbus et morph.

## Constats

### Cœur

**Frontières saines.** `DetailedSensor` possède le calcul V paresseux et
incrémental (`src/core/DetailedSensor.js:91-99`), `SensorManager` le registre,
les versions, les flags, la priorité et le budget
(`src/core/SensorManager.js:61-69,556-594`), `OccluderRegistry` la conversion
des entités en descripteurs mis en cache (`:425-456`) et `SpatialIndex` une
grille et un BVH génériques (`:20-33,237-252`). Les samplers terrain et 3D Tiles
sont partagés entre `viewOf()` et le maillage par un contrat unique
(`src/core/DetailedSensor.js:268-274,301-305`).

**Versionnage atomique, à préserver.** `_invalidate()` incrémente la version et
efface le scan mais laisse le dernier maillage publié intact
(`src/core/DetailedSensor.js:247-256`) ; `_finalizeMesh()` publie en fin de
balayage (`:687-695`). Le rendu ne reconstruit que sur changement de
`getMeshVersion()` (`src/DetailedSensorVolume.js:560-575`). C'est ce mécanisme
qui garantit l'absence de volume partiel : toute optimisation du calcul doit le
respecter.

**Chemin chaud mesuré.** Médianes de 110,14 ms à 100 senseurs et 543,91 ms à
500, soit 29 700 puis 148 500 rayons ; le surcoût du manager est d'environ
1 ms à 100 et du bruit à 500 (`docs/performance/cpu-profiling.md:36-48`).
Chaque rayon paie un appel à `performance.now()` pour le budget
(`src/core/DetailedSensor.js:720-733`) et le maillage n'est finalisé qu'à la fin
(`:736-743`). Le banc mesure un calcul complet avec budget illimité, pas des
tranches de 2 ms (`scripts/benchmark-cpu.mjs:196-202`).

**Allocations.** Six `Cartesian3` de travail sont partagés
(`src/core/DetailedSensor.js:36-41`), mais les résultats analytiques allouent
`{hit,t}` par test (`src/core/RayShapes.js:12-21`), `rayAabb()` crée quatre
tableaux et un objet par appel (`src/core/SensorBounds.js:209-239`), le BVH
trie sa pile à chaque itération de `raycast()`
(`src/core/SpatialIndex.js:279-290`) et construit ses feuilles avec
`map/filter/sort` (`:292-310`). `descriptorToLocal()` réalloue centre, axes,
matrices et triangles par descripteur (`src/core/SensorBounds.js:252-327`) et
`_finalizeMesh()` reconstruit puis recopie tous les tableaux
(`src/core/DetailedSensor.js:602-605,687-692`). Le delta de tas atteint
40,1 Mo à 500 senseurs.

**Invalidations discutables.** Basculer le flag `ellipsoid` invalide V alors
que l'ellipsoïde n'intervient que dans `viewOf()` et l'uniform shader
(`src/core/SensorManager.js:220-237`, `src/core/DetailedSensor.js:488-493`) ;
`syncTiles3DVisibility()` notifie même quand l'index n'a pas changé
(`src/core/SensorManager.js:374-383`) ; le cache de descripteurs exige une
identité de référence sur `JulianDate`
(`src/core/OccluderRegistry.js:435-456`) ; `_refreshAll()` est appelé à chaque
`update()` (`src/core/SensorManager.js:518-547,566`). Ces chemins sont
influents en scène dynamique, non mesurés aujourd'hui.

**Deux incohérences de paramètres.** `cellSize` vaut par défaut
`max(1, bounds.radius * 0.25)` (`src/core/DetailedSensor.js:382-385`) alors que
le banc ne balaie que des constantes synthétiques 1 / 10 / 100 / 1000
(`docs/performance/cpu-profiling.md:70-75`) ; `leafSize` vaut 4 en fixe pour le
BVH local (`src/core/DetailedSensor.js:434`) et le BVH des proxies 3D Tiles
n'est pas câblé depuis le manager (`src/core/Tiles3DOcclusion.js:30-32`,
`src/core/SensorManager.js:95-96`).

**Constat de robustesse.** `sensor.show` n'est jamais initialisé dans le
constructeur (`src/core/DetailedSensor.js:118-183`) alors que `viewOf()` et le
volume le testent (`:765-768` et `src/DetailedSensorVolume.js:545-548`). Le
comportement repose donc sur `undefined !== false` : correct aujourd'hui,
fragile contractuellement.

### Rendu

**Chemin de mise à jour.** `sync()` lit `getMeshVersion()` et `getMesh()` à
chaque image, mais ne reconstruit le `Primitive` que si la version change
(`src/DetailedSensorVolume.js:560-576`). La reconstruction recrée `Geometry`,
`GeometryInstance`, `Appearance` et `Primitive` (`:428-485`). Un primitive
reconstruit repart de `show = true` alors que le suivi d'état est réinitialisé
(`:481,542-552`) : le masquage manuel n'est préservé que tant que l'état calculé
reste stable. Le visualiseur refait en plus `manager.update()` et la boucle de
`sync()` à chaque `update()` (`src/dataSources/DetailedSensorVisualizer.js:226-300`),
appelé depuis `scene.preRender` dans le prototype (`prototype/main.js:741`).

**Caches et partage.** La texture d'horizon est mise en cache par contexte WebGL
sous une clé strictement bit-à-bit (dimensions, bornes, base, octets) avec
compteur de références (`src/DetailedSensorVolume.js:49-136,368-386`). En pratique
les origines diffèrent et aucune texture n'est partagée dans le banc
(`docs/performance/p12.2-handoff.md:87-88`). La texture neutre 1×1 est en
revanche créée par volume alors que son contenu est identique
(`src/DetailedSensorVolume.js:222-224` et
`src/core/SensorBoundaryShader.js:21-41`) : 500 objets pour un gain temps
attendu nul. Le cache d'occulteurs est indexé par `version | taille du lot |
limite AUTO` sans empreinte du contenu
(`src/DetailedSensorVolume.js:497-517`) : il suppose que toute mutation passe
par `setOccluders()` (`src/core/DetailedSensor.js:247-266`).

**Contrat de qualité.** `HIGH` est le défaut et n'applique aucun facteur au
`viewer` si la qualité n'est pas explicitement fournie
(`src/dataSources/DetailedSensorVisualizer.js:66-71`), comportement verrouillé
par un test (`Specs/DetailedSensorVisualizerSpec.js:69-84`). Trois fuites de
ce contrat sont relevées : le callback CZML transmet le `viewer` résolu mais
aucune `renderQuality`, donc les visualizers créés restent en `HIGH`
(`src/dataSources/czml.js:197-218`) ; un `initialize(viewerB)` tardif ne
repropage pas le viewer aux visualizers déjà créés (`:190-192`) ;
`destroy()` ne restaure pas `resolutionScale`, laissant le viewer dégradé
(`src/dataSources/DetailedSensorVisualizer.js:303-323`). Aucune clé CZML ne
porte la qualité de rendu (`src/dataSources/czml.js:19-37,103-125`).

### Occlusion terrain et 3D Tiles

**Chaîne complète et ancrage décisionnel.** Cuisson du champ
(`src/core/TerrainHeightField.js:124-169`) → max-pyramid conservatrice
(`src/core/TerrainOcclusion.js:100-209`) → horizon map (`:313-433`) → sampler CPU
(`:448-518`) → texture 1×N quantifiée (`:555-638`) → uniforms
(`src/DetailedSensorVolume.js:392-426`) → décodage dans le shader
(`src/core/SensorBoundaryShader.js:65-157`). L'ADR-0007 a écarté le ray-marching
par fragment et le `pick` Cesium au profit de ce champ compressé et de proxies
bornés (`ADR-0007:11-22`). La chaîne 3D Tiles reste entièrement CPU : sphère de
tuile, BVH AABB puis affinage par OBB (`src/core/Tiles3DOcclusion.js:46-94,105-137,219-249`).

**Divergence CPU/GPU confirmée.** Le sampler CPU interpole l'horizon entre deux
secteurs et replie sur le secteur valide voisin quand l'autre est invalide
(`src/core/TerrainOcclusion.js:484-505`). Le fragment shader prélève avec un
filtre `NEAREST` (`src/DetailedSensorVolume.js:97-101`) et renvoie « aucun
blocage » dès que l'alpha du secteur est nul
(`src/core/SensorBoundaryShader.js:103-107`). Les deux chemins peuvent donc
classer différemment une direction proche d'une frontière de secteur ou d'un
secteur inconnu, alors que le contrat P11.11c exige une source de vérité unique.
Ce point est antérieur à l'audit ; il n'est pas attribuable au précalcul ni aux
travaux récents. Toute correction est délicate : modifier l'échantillonnage CPU
changerait le maillage V (interdit par l'ADR-0012), modifier le shader casserait
`HIGH` pixel-identique. Il doit donc être qualifié et cadré avant action.

**Qualification fonctionnelle terminée le 23 novembre 2026.** Un oracle Node
reproduisant le `NEAREST` et le rejet alpha du shader a comparé les deux
samplers sur 322 336 directions : **104 708 désaccords (32,48 %)**, avec un
écart angulaire p95 jusqu'à 8,4° et un écart maximal de 28,5° sur le champ
synthétique. Cinq mécanismes sont isolés : décalage d'un demi-secteur, repli sur
voisin valide, couture 0/2π, seuil `e + epsilon < horizon` contre
`e - horizon >= -epsilon` (divergent même sur carte uniforme, 9,21 % des
directions) et quantification 1..255. Aucun correctif n'est appliqué : les cinq
options sont recensées dans [horizon-cpu-gpu-divergence.md](../performance/horizon-cpu-gpu-divergence.md)
et restent soumises à une ADR dédiée. L'arrondi `highp float` du driver, le coût
GPU de la lecture d'horizon et les pixels finaux ne sont pas couverts.

**Redondances de reconstruction.** Le prototype cuit le terrain au niveau 8
puis recuit au niveau maximal dès que la file de tuiles se vide, chaque champ
déclenchant une reconstruction complète des samplers
(`prototype/main.js:778-792,852-889,913-923`). La bascule terrain notifie deux
fois le manager (`:1195-1201`). Les proxies 3D Tiles reconstruisent leur BVH à
mutation (`src/core/Tiles3DOcclusion.js:114-136`) et `refineWithObb()` recalcule
l'inverse des axes à chaque affinage (`:224-234`).

**Précision non qualifiée.** La campagne `azimuthCount` est Node uniquement, sur
champ synthétique, sans GPU (`docs/performance/horizon-resolution.md:20-31`) ;
le banc GPU injecte une carte de 16 secteurs à élévation et distance constantes
(`tests/e2e/detailed-volume-benchmark.spec.js:134-159`). Le coût GPU réel de la
lecture d'horizon et la précision angulaire effective ne sont donc pas mesurés
(`docs/TODO.md:172-174`). Le proxy sphère reste conservatif et l'OBB n'affiné
qu'après un hit (`src/core/Tiles3DOcclusion.js:46-94`).

**Validation 3D Tiles.** Le jeu de test est une fixture locale déterministe de
dix tours synthétiques (`docs/technical/tiles3d-fixture.md:5-8,23-33`). Le
câblage est validé sur cette fixture, y compris la bascule ON/OFF
(`tests/e2e/detailed-occlusion.spec.js:128-247`), mais aucun vrai jeu de tuiles
ni raffinement concave n'est qualifié (`docs/TODO.md:175-179`).

### Intégration, API et validation

**Intégration CZML.** `initialize(viewer)` stocke le viewer dans une `WeakMap`
indexée par scène (`src/dataSources/czml.js:157,187-189`). Une scène absente de
cette table produit un visualizer avec `viewer: undefined`, ce qui désactive
silencieusement le pilotage de résolution (`:210-216`). Le drapeau `initialized`
rend l'appel idempotent mais interdit toute réinstallation (`:190-192`) et
`reset()` reste privé, non exporté par `src/index.js:85-90`. Les options de
manager sont conservées dans une `Map` forte par collection d'entités
(`:17`) qui n'est vidée que par ce `reset()` (`:149,165-169`). Enfin
`DataSourceDisplay.defaultVisualizersCallback` est remplacé globalement et
chaîné avec le callback précédent (`:197-218`).

**Surface publique et documentation.** Le barrel file exporte une vingtaine de
groupes fonctionnels (`src/index.js:1-89`) alors que la section « Modèle en
bref » de la référence n'en retient que sept
(`docs/api/open-sensor-api.md:44-57`). Plusieurs documents annoncent des
compteurs périmés : 227 unitaires / 37 e2e dans `docs/TODO.md:30-32`, 208 / 35
dans `docs/README.md:30-31`, `docs/getting-started.md:269-270` et `README.md:399-400`,
37 / 7 dans `docs/preflight.md:43-44` ; les valeurs relevées sont 246 / 38 et
les documents sous `docs/` ont été harmonisés le 23 novembre. `README.md` reste
protégé et n'a pas été touché.
Le plan de tests revendique des scénarios 2D, Columbus et morph
(`docs/testing/test-plan.md:48-51`) qu'aucun fichier e2e n'implémente. Deux ADR
historiques conservent des noms d'API supplantés : `openSensor_sensors` au
pluriel (`ADR-0003:1,13`) et `getSensorsSeeing()` (`ADR-0005:15-18`), alors que
le contrat courant est `openSensor_sensor` (`src/dataSources/czml.js:79`) et
`viewOf()`. Le `README.md` protégé continue de présenter `window.Cesium` comme
prérequis obligatoire (`README.md:30-33,384`) alors que l'injection explicite
est le chemin recommandé (`src/cesium.js:7-9`, ADR-0010:36-38).

**Contrôle d'injection.** `scripts/check-cesium-injection.mjs:30-47` exécute
bien deux processus isolés pour les chemins injecté et repli, mais
`assertLibrary()` (`:18-28`) ne vérifie que la présence de trois exports, sans
exercer une seule fonctionnalité dépendante de Cesium : le contrôle resterait
vert si les types utiles disparaissaient.

**Validation e2e.** Les métriques de performance et visuelles ne font l'objet
d'aucune assertion de seuil : finitude seulement
(`tests/e2e/detailed-volume-benchmark.spec.js:495-518`,
`tests/e2e/performance-visual-metrics.spec.js:219-224`), avec une assertion
`median >= 0` redondante (`detailed-volume-benchmark.spec.js:509`). Le test
visuel attend `globe.tilesLoaded` avant chaque capture, mais sort silencieusement
si le délai de 10 s expire (`performance-visual-metrics.spec.js:60-68`), ce qui
peut comparer des états hétérogènes. La configuration automatique reste sous
SwiftShader et un seul worker (`tests/e2e/playwright.config.js:9,14-18`) ; le banc
matériel retire headless et SwiftShader
(`tests/e2e/playwright.hardware.config.js:21-33`).

## Piste « compute WebGL2 » — retour d'expérience externe

### Source examinée

À la demande de l'utilisateur, le dépôt `kaktus40/shriveling_world` a été
consulté en lecture seule le 22 novembre 2026 (nom exact : `shriveling_world`,
avec un souligné ; branche `master`). Aucun fichier n'a été modifié ni copié.
Les références ci-dessous sont des chemins de ce dépôt externe, pas de ce
dépôt.

### Mécanisme réellement utilisé

Ce n'est pas un compute shader WebGPU : c'est du **transform feedback
WebGL2** (`src/lib/compute/webgl2/passes/raw-cone-alphas/index.ts`). Un vertex
shader `#version 300 es` écrit ses sorties dans un tampon
(`src/lib/compute/kernels/raw-cone-alphas/webgl2.vert`), le rendu est supprimé
par `RASTERIZER_DISCARD`, et un `drawArraysInstanced(POINTS, 0, 1, N)` fournit
la parallélisation : `gl_InstanceID` indexe le work item. Les entrées
hétérogènes sont transportées dans des textures `R32F` / `R32UI` lues par
`texelFetch`, les uniformes scalaire dans un `vec4`
(`src/lib/compute/webgl2/passes/raw-cone-alphas/buffers.ts`,
`pass-utils.ts`). Le résultat est relu avec `getBufferSubData` après
`gl.finish()` (`src/lib/compute/webgl2/validation.ts`).

Les éléments transférables sont surtout architecturaux :

- **contexte persistant** : un canvas dédié ou `OffscreenCanvas`, créé une fois
  et conservé ; la documentation `docs/browser-gpu-runtime-notes.md` impose de
  ne jamais recréer le contexte à chaque recalcul et de le préchauffer à
  l'arrivée sur la route ;
- **programmes compilés une fois** : cache `WeakMap` indexé par contexte WebGL2
  (`src/lib/compute/webgl2/resources.ts`) ;
- **contrat de buffers explicite** : noms, types, strides, unités et ordre des
  coordonnées partagés entre CPU, WebGL2 et WebGPU
  (`src/lib/compute/gpu/contracts.ts`) ;
- **oracle CPU obligatoire** : chaque passe GPU relit son tampon et compare au
  résultat CPU avec une tolérance de `1e-5`
  (`src/lib/compute/shared/validation.ts`) ;
- **rejeu minimal** : une matrice d'états détermine la première passe à rejouer
  après un changement au lieu de reconstruire tout le graphe
  (`docs/browser-gpu-runtime-stage-matrix.md`) ;
- **chaîne de repli** `WebGPU → WebGL2 → CPU`, avec le CPU gardé comme référence
  fonctionnelle (`docs/static-town-precompute-architecture.md`).

### Limites observées dans le dépôt externe

Le backend WebGL2 délègue encore une partie des étages au backend CPU de
référence (`src/lib/compute/webgl2/backend.ts`) ; les diagnostics émis le
disent explicitement. La lecture est synchrone (`gl.finish()` puis
`getBufferSubData`), donc elle sérialise le pipeline. Le document
`docs/next-steps-todo.md` annonce encore comme ouverts le double buffering, la
workerisation et la lecture asynchrone. Enfin, aucun rapport chiffré CPU /
WebGL2 / WebGPU n'a été trouvé dans les documents consultés : le dépôt
démontre la **faisabilité technique**, pas un gain mesuré.

### Applicabilité à `cesium-sensors`

L'idée d'un contexte détenu par le manager et vivant aussi longtemps que lui
est techniquement concordante avec ce modèle, mais trois faits l'écartent
aujourd'hui d'une application directe :

1. **La cible doit être choisie par la mesure.** La sélection des occulteurs
   candidats — la « première passe » évoquée — coûte 0,191 ms pour la grille et
   0,208 ms pour le BVH à 500 boîtes (`docs/performance/cpu-profiling.md:58-68`).
   Le coût réel est la boucle de 148 500 first hits, 543,91 ms à 500 senseurs
   (`:38-54`), déjà étalée sur environ 46 frames par le budget CPU de 2 ms.
   Un GPU compute parfait sur la première passerait donc à côté du poste
   dominant.
2. **La précision est un obstacle contractuel.** Le calcul CPU utilise des
   `Cartesian3` en double ; GLSL `highp float` offre environ 24 bits de
   mantisse. La tangence (`src/core/RayTangency.js:51-92`), `hypot`, `atan2` et
   les epsilon ne produiraient pas des résultats bit-à-bit identiques. Or le
   maillage V, `viewOf()` et `HIGH` pixel-identique sont gelés par l'ADR-0012 ;
   la tolérance `1e-12` visée par l'ADR-0013 est hors de portée d'un simple
   passage en `float32`.
3. **Le readback synchrone heurte le contrat d'appel.** `viewOf()` doit
   partager le même premier hit que le maillage (P11.11c). Un readback synchrone
   à chaque requête bloque le pipeline ; un readback asynchrone fait lire à
   `viewOf()` un état décalé. Ajouter ce contexte créerait aussi une troisième
   pièce d'état global, alors que l'audit relève déjà `resolutionScale` non
   restauré et le monkeypatch CZML non réversible.

Le meilleur candidat n'est donc pas le first hit, mais une passe **déclenchée
sur changement de terrain**, sans readback dans la boucle interactive : le
précalcul des positions monde de la max-pyramid (ADR-0013) est exactement ce
profil — ~70 000 conversions redondantes par senseur, produites en lot puis
réutilisées. La version CPU cadrée reste préférable : elle est moins coûteuse à
qualifier et ne touche pas à la précision. Le transform feedback ne deviendrait
intéressant que si le banc montre que cette passe reste bloquante après la
version CPU.

**Décision : piste instruite, sans implémentation.** L'utilisateur a demandé le
22 novembre 2026 qu'un **audit du code dédié** soit mené pour identifier les
calculs réellement accélérables par ce mécanisme. Cet audit a été réalisé le
23 novembre 2026 : voir
[audit-compute-webgl2.md](audit-compute-webgl2.md). Il ne part pas d'une décision
d'adoption : il inventorie les opérations candidates, leur caractère parallèle,
leur besoin de précision, la fréquence de readback et leur compatibilité avec les
contrats figés. Conclusion : aucune opération ne passe les conditions de passage,
la piste reste en attente sans prototype.

Périmètre pressenti de cet audit, à confirmer au démarrage de la prochaine
session :

- boucle de first hits de `DetailedSensor` (`src/core/DetailedSensor.js:720-733`)
  et tests analytiques (`src/core/RayShapes.js`, `src/core/RayTangency.js`) ;
- construction des index spatiaux et `raycast()`
  (`src/core/SpatialIndex.js:191-227,279-337`) ;
- conversions de descripteurs dans le repère senseur
  (`src/core/SensorBounds.js:252-327`) ;
- `buildTerrainHorizonMap()` et la max-pyramid
  (`src/core/TerrainOcclusion.js:100-209,313-433`) ;
- index des proxies 3D Tiles et affinage OBB
  (`src/core/Tiles3DOcclusion.js:105-137,219-249`) ;
- finalisation du maillage (`src/core/DetailedSensor.js:602-605,687-692`) et
  encodage des occulteurs (`src/core/ShaderOccluderSet.js:202-259`).

Chaque opération sera classée selon : taille du lot, indépendance des sorties,
précision requise, fréquence de readback, coût de transfert des données et
impact sur `viewOf()`, le maillage V, `HIGH` et le budget 557 ms. Les opérations
sans readback dans le chemin interactif, comme la construction de l'horizon sur
changement de terrain, seront examinées en priorité.

Conditions de passage à un prototype : (a) instrumentation P1 achevée sur la
boucle de rayons ; (b) prototype hors production avec oracle CPU et écart
numérique quantifié ; (c) banc matériel à trois exécutions mesurant le gain
**avec rendu Cesium actif**, le scénario dense étant fill-bound ; (d) ADR dédiée
si le contrat V / `viewOf()` / `HIGH` doit être rouvert. La propriété du
contexte, son préchauffage et sa destruction devront être traités
explicitement, en évitant l'accès privé `scene.context`
(`src/DetailedSensorVolume.js:203`) et en prévoyant plusieurs
managers/viewers.

## Leviers classés

### Leviers déjà écartés — à ne pas reproposer

| Levier                                         | Preuve du rejet                                                                          |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Batching / instancing des primitives           | 0,29 ms pour 500 primitives masquées contre 0,28 ms sans (ADR-0008:197-200)              |
| Micro-optimisation du shader                   | 2,20 ms sur 562,39 ms, soit 0,4 % (ADR-0008:201-203)                                     |
| Optimisations transparentes P12.2              | 564,22 ms contre 564,14 ms pour le témoin, écart du bruit (`p12.2-handoff.md:5-9,75-77`) |
| Extension de `AUTO` au scénario dense          | 0,4 % du budget, aucun gain mesuré (ADR-0012:192-194)                                    |
| Framebuffer dédié aux volumes                  | passe hors écran et ordre de transparence, sans mesure préalable (ADR-0012:187-191)      |
| Adapter `sensor.lod` selon la caméra           | invalide V, repasse par le budget CPU et recrée le senseur (ADR-0012:195-197)            |
| Faire varier `azimuthCount`                    | 9 à 15 % sur une passe peu fréquente, 5,76° d'erreur p95 (`horizon-resolution.md:71-76`) |
| Partage d'horizon par proximité géographique   | tolérance d'origine et contrat CPU de l'ADR-0007 (ADR-0008:193-196)                      |
| Seuil visuel unique et `renderScale` numérique | deux valeurs nommées retenues (ADR-0012:204-207)                                         |

### Candidats à qualifier

**P0 — Fiabilité et invariants, avant toute recherche de gain**

| Levier                                                      | Gain attendu                                                          | Risque et condition                                                                         |
| ----------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Qualifier la divergence CPU/GPU du sampler d'horizon        | Fait : 32,48 % de désaccords qualifiés en Node                        | Aucun correctif direct sans cadrage : CPU → V interdit, shader → `HIGH` non pixel-identique |
| Initialiser `sensor.show` dans le constructeur              | Fait : visibilité explicite, défaut `true`                            | Très faible ; comportement inchangé pour les appelants existants                            |
| Nettoyer `managerOptionsByCollection` à la suppression      | Fait : `WeakMap` et suppression explicite au `destroy()`              | Faible, interne au visualiseur                                                              |
| Distinguer « scène sans viewer » dans le callback CZML      | Fait : diagnostic `viewerMissingForScene`, repli silencieux conservé  | Faible, aucune résolution appliquée par défaut                                              |
| Restaurer `resolutionScale` à la destruction du visualiseur | Fait : restauration au dernier propriétaire, garde d'écriture externe | Moyen faible : co-propriété gérée par compteur partagé                                      |
| Exposer `reset()` / `dispose()` CZML                        | Monkeypatch réversible, isolement entre applications                  | Moyen : élargit la surface publique, accord requis                                          |
| Renforcer `assertLibrary()` dans le contrôle d'injection    | Fait : construction d'un senseur et production d'un maillage          | Très faible, hors production                                                                |

**P1 — Instrumentation manquante, gain décisionnel et risque nul**

| Levier                                                                | Ce que cela débloque                                                               |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Décomposer `_beginScan` / boucle de rayons / `_finalizeMesh`          | Fait : `runs/cpu-phases.json`, wrappers locaux, `raycast` = 93 % du premier hit    |
| Chronométrer `raycast()` et mesurer `leafSize` en raycast             | Fait pour `raycast()` ; `leafSize` en raycast reste à mesurer                      |
| Mesurer avec samplers terrain/3D Tiles, exclusions et `cellSize` réel | Fait : `runs/cpu-scenarios{,-1,-2}.json`, sampler 3D Tiles = 541 ms à 500 senseurs |
| Archiver un rapport `scripts/benchmark-visibility.mjs`                | Fait : `runs/visibility.json`, 3 exécutions, palier 400, médiane/pire et phases    |
| Compter les allocations éphémères et le pic mémoire                   | 40,1 Mo de delta net ne distingue pas les objets courts des tableaux conservés     |
| Assertions de seuil visuel et échec si `tilesLoaded` expire           | Fait : seuil ADR-0012 bloquant à `0,5` sans tuiles ; échec si le chargement expire |
| Réaliser ou retirer les scénarios 2D / Columbus / morph annoncés      | Le plan de tests les revendique, aucun fichier e2e ne les exécute                  |

**P2 — Performance CPU, à mesurer avant implémentation**

| Levier                                              | Gain grossier                                                          | Risque                                                                                                  |
| --------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Précalcul des positions d'horizon (ADR-0013)        | Mesuré : 14 % sur la construction, sous le seuil de 25 %               | Écarté : banc direct/précalculé bit-à-bit identique, cache non justifié                                 |
| Éviter les invalidations inutiles                   | Faible en statique, élevé en scène dynamique                           | Séparer « uniform only » de « V dépendant » sans toucher `viewOf()`                                     |
| Réutiliser vecteurs, `rayAabb`, pile BVH, `visit`   | Moyen sur CPU/GC                                                       | Réentrance, alias de scratch, ordre de traversal, pixel-identité                                        |
| Calibrer `cellSize` et `leafSize` sur des cas réels | Faible à moyen                                                         | Doit garder exactement les mêmes candidats                                                              |
| Éliminer les faisceaux déjà couverts                | Potentiellement élevé, non quantifié                                   | Élevé : le maillage V doit rester strictement identique                                                 |
| Compute WebGL2 par transform feedback               | Non mesuré ; cible la boucle de rayons, pas la sélection des candidats | Élevé : précision `float32`, readback synchrone, V / `viewOf()` / `HIGH` gelés, contexte supplémentaire |

**P3 — Documentation, hors `README.md` protégé**

Compteurs 246 unitaires / 38 e2e harmonisés entre `docs/TODO.md`,
`docs/README.md`, `docs/getting-started.md` et `docs/preflight.md` ; `docs/preflight.md`
rafraîchi au 23 novembre ; ADR-0003 et ADR-0005 à marquer comme supplémentées ;
portée de la référence API à élargir aux utilitaires exportés. Le `README.md` reste
intouché sans accord explicite, y compris pour le prérequis `window.Cesium`.

## Recommandation

Ne pas implémenter dans la foulée. L'audit montre que trois familles de leviers
ont déjà été mesurées puis écartées à juste titre, et que le poste dominant
restant — le remplissage translucide — n'a qu'une seule réponse qualifiée, la
réduction de résolution de l'ADR-0012. Les autres pistes sont soit
instrumentales, soit à gain spéculatif.

L'ordre proposé est le suivant :

1. **P0, qualification faite, cadrage à venir** : la divergence CPU/GPU du
   sampler d'horizon est mesurée (32,48 % de désaccords) ; sa correction doit
   être cadrée séparément, car toute correction directe heurte un invariant
   (`viewOf()`/maillage V ou `HIGH` pixel-identique). Les corrections de
   robustesse à faible risque sont appliquées le 23 novembre : `show`,
   nettoyage CZML, diagnostic « scène sans viewer », restauration de
   `resolutionScale` et contrôle d'injection. Seul `reset()` / `dispose()` CZML
   reste soumis à accord.
2. **P1, combler les angles morts** : profilage CPU décomposé, banc `viewOf()`
   archivé, assertions de seuil visuel et scénarios de vue annoncés. C'est un
   travail de banc et de test, sans modification de production, qui conditions
   toute décision de performance ultérieure.
3. **P2, précalcul écarté, autres pistes en attente** : le banc direct/précalculé
   de l'ADR-0013 a été produit sans modification de production. Les cartes sont
   bit-à-bit identiques mais le gain de 14 % reste sous le seuil de 25 % : le
   levier n'est pas retenu. Les mesures complémentaires sont faites : le sampler
   3D Tiles est le coût variable dominant, le relief reste marginal et le
   `cellSize` n'apporte pas de gain net. Les autres pistes CPU ne seront
   engagées qu'après une qualification ciblée de ce sampler. Le
   compute WebGL2
   est une piste à instruire sérieusement : l'audit de code dédié est inscrit
   pour la prochaine session, sans implémentation ni adoption préjugée. Son
   analogie avec `shriveling_world` est architecturale, son bénéfice n'est pas
   mesuré et ses conflits potentiels avec la précision et le contrat
   `viewOf()` restent à qualifier opération par opération.
4. **P3, documentation** : harmoniser les compteurs et les références d'API,
   sans toucher au `README.md` sans nouvel accord.

Invariants maintenus tout au long : `HIGH` défaut et pixel-identique, budget
557 ms inchangé, `AUTO` inchangé, aucun changement de `viewOf()`, du maillage V,
de `sensorSignature`, de `getMeshVersion()`, de `sensor.lod` ni du budget CPU
2 ms, aucune assertion e2e dépendante du timing ni de la première frame. Aucun
commit ni push n'a été effectué ; le push reste non autorisé.
