# Plan d’action — correction des écarts d’intégration CesiumJS

> **Document historique (21 novembre 2026).** Plusieurs cases ouvertes ci-dessous
> sont réglées par l'API actuelle : `SensorManager` et `viewOf()` remplacent le
> `SensorSystem` fragmenté et `getSensorsSeeing`, et la clé CZML est désormais
> `openSensor_sensor` (alias `openSensor_model`). D'autres ont été abandonnées
> avec la surface legacy. La dépendance implicite à `window.Cesium` (F1) a
> elle aussi été réglée : `src/cesium.js` centralise l'injection avec repli sur
> `window.Cesium`, et [ADR-0010](../decisions/ADR-0010-injection-cesium.md) en
> fait foi. Ce document n'est plus un plan d'action à exécuter tel quel.

## Objet

Ce document liste les corrections à mener **avant** de reprendre l’analyse des
hypothèses de rendu P4. Il traduit en tâches vérifiables les écarts identifiés
entre le code du projet et le modèle d’extension CesiumJS 1.147
(`Entity` + `Graphics` + `CzmlDataSource.updaters` +
`DataSourceDisplay.defaultVisualizersCallback` + `Visualizer`).

Références :

- [API CesiumJS `Entity`](https://cesium.com/learn/cesiumjs/ref-doc/Entity.html) ;
- [API CesiumJS `DataSourceDisplay`](https://cesium.com/learn/cesiumjs/ref-doc/DataSourceDisplay.html) ;
- [API CesiumJS `Visualizer`](https://cesium.com/learn/cesiumjs/ref-doc/Visualizer.html) ;
- [Architecture Cesium (wiki)](https://github.com/CesiumGS/cesium/wiki/Architecture) ;
- [ADR-0003 — Schéma CZML](../decisions/ADR-0003-czml-schema.md) ;
- [Plan de reprise, section 18](../plan-reprise-cesium-sensors.md).

## Règles de travail

- Aucune tâche n’est terminée sans test associé (unitaire, e2e ou justification
  écrite).
- Aucun changement d’API publique ou de schéma CZML sans mise à jour du
  document spécialisé et, si nécessaire, d’un ADR.
- Ne pas mélanger dans un même commit les correctifs de cycle de vie et les
  évolutions fonctionnelles.
- Après chaque vague : `npm run build`, `npm test`, `npm run test:e2e`,
  `npm run lint`.

## Légende

- **P0** : bloquant pour la validation du rendu (P4).
- **P1** : fiabilité de l’intégration Cesium/DataSource.
- **P2** : conformité fonctionnelle ou packaging.
- **P3** : documentation et clôture.

---

## Vague 1 — Cycle de vie des primitives et contrat `Visualizer` (P0)

Objectif : garantir qu’à tout instant, la scène contient **exactement** la
primitive courante de chaque senseur, et que le visualizer respecte le contrat
Cesium.

### A. Cycle de vie des primitives

- [x] **A1 — Remplacer proprement une primitive reconstruite.**
  - Contexte : `ConicSensor._buildPrimitive()` crée une nouvelle `Primitive` à
    chaque changement de transform/géométrie/couleur/occlusion, mais le
    visualizer ne l’ajoute à `scene.primitives` qu’à la création initiale.
  - Fichiers : `src/ConicSensor.js`, `src/dataSources/ConicSensorVisualizer.js`.
  - Approche recommandée (immédiate, sans coupler le senseur à la scène) :
    mémoriser dans le visualizer la primitive affichée par entité ; après
    `setModelMatrix()`/`update()`, si `sensor.primitive` a changé d’identité,
    faire `primitives.remove(ancienne)` puis `primitives.add(nouvelle)`.
  - Critère d’acceptation : après un déplacement, une rotation, un changement
    de rayon, d’angle, de couleur ou de mode d’occlusion, la scène contient une
    seule primitive pour le senseur, avec la nouvelle instance.
  - Test : test unitaire du visualizer avec un `createSensor` factice qui
    remplace sa primitive ; vérifier `remove`/`add` et le compte final.

- [x] **A2 — Rendre `ConicSensor.destroy()` idempotent et cohérent.**
  - Contexte : la primitive peut avoir déjà été retirée de la scène, ou avoir
    été remplacée par un rebuild.
  - Fichiers : `src/ConicSensor.js`, `src/dataSources/ConicSensorVisualizer.js`.
  - Critère : deux appels à `destroy()` ne lèvent pas et ne détruisent pas une
    primitive déjà détruite ; le visualizer retire la **primitive courante**
    avant `sensor.destroy()`.
  - Test : test unitaire de double destruction + retrait.

- [x] **A3 — Interdire un rebuild silencieux après destruction.**
  - Contexte : `setModelMatrix()`/`update()` après `destroy()` peuvent
    reconstruire une primitive orpheline.
  - Fichiers : `src/ConicSensor.js`.
  - Critère : après `destroy()`, les méthodes de mise à jour sont sans effet ou
    lèvent une erreur explicite documentée.
  - Test : test unitaire.

### B. Contrat `Visualizer` et listeners

- [x] **B1 — Implémenter `isDestroyed()` correctement.**
  - Contexte : retourne toujours `false`.
  - Fichiers : `src/dataSources/ConicSensorVisualizer.js`.
  - Critère : `false` avant `destroy()`, `true` après ; `update()` après
    destruction est inoffensif ou lève une erreur documentée.
  - Test : test unitaire.

- [x] **B2 — Retirer le listener `collectionChanged` dans `destroy()`.**
  - Contexte : le listener est ajouté au constructeur mais jamais retiré.
  - Fichiers : `src/dataSources/ConicSensorVisualizer.js`.
  - Critère : après `destroy()`, l’ajout/retrait d’entités ne déclenche plus le
    visualizer.
  - Test : espion sur `_onCollectionChanged` (ou équivalent) après destruction.

- [x] **B3 — Suivre les changements de la propriété `conicSensor`.**
  - Contexte : le visualizer relit les valeurs à chaque frame mais ne réagit pas
    au remplacement de l’objet `entity.conicSensor` ni à la suppression de la
    propriété.
  - Fichiers : `src/dataSources/ConicSensorVisualizer.js`.
  - Approche : s’abonner à `entity.definitionChanged` ; si
    `propertyName === "conicSensor"`, réinitialiser l’état du senseur (et le
    recréer si nécessaire) ; se désabonner au retrait/destroy.
  - Critère : remplacer `entity.conicSensor` par une nouvelle instance met à
    jour la primitive ; supprimer la propriété retire la primitive.
  - Test : test unitaire de remplacement et de suppression.

- [x] **B4 — Couvrir `show` et la disponibilité de manière uniforme.**
  - Contexte : le calcul de `show` est dupliqué et la valeur de `graphics.show`
    est réévaluée après coup.
  - Fichiers : `src/dataSources/ConicSensorVisualizer.js`.
  - Critère : une seule source de vérité pour `show` par frame ; `entity.show`,
    disponibilité et `graphics.show` combinés de façon documentée.
  - Test : cas `entity.show = false`, `graphics.show = false`, hors intervalle.

### C. Validation minimale post-correctifs (P0)

- [x] **C1 — Ajouter des assertions structurelles e2e.**
  - Contexte : les tests actuels dépendent de `readPixels`, peu fiable en
    SwiftShader headless.
  - Fichiers : `tests/e2e/sensor-rendering.spec.js`,
    `tests/e2e/prototype.spec.js`.
  - Critère : vérifier le nombre de primitives, l’identité de la primitive
    courante, `show`, la matrice de modèle, et l’absence d’erreurs shader ;
    conserver les captures comme artefacts non bloquants.
  - Test : scénario création → déplacement → changement de propriétés →
    suppression.

- [x] **C2 — Documenter la limite headless SwiftShader.**
  - Fichiers : `docs/testing/playwright.md`, `docs/testing/test-plan.md`.
  - Critère : la limite de `readPixels` est expliquée, avec la stratégie
    d’assertions structurelles et la procédure de validation manuelle en
    navigateur réel.

- [ ] **C3 — Validation visuelle manuelle.**
  - Procédure : `npm run start:prototype`, vérifier l’affichage des cônes, le
    déplacement et l’occlusion ON/OFF dans Chrome/Firefox.
  - Critère : résultat consigné dans le journal de travail (date, navigateur,
    captures).
  - Statut aux 16 et 17 novembre 2026 : **cause racine corrigée, affichage
    confirmé par l’utilisateur**. Les cônes étaient effectivement invisibles :
    le vertex shader utilisait `czm_modelViewProjection` alors que
    `czm_computePosition()` renvoie déjà une position relative à l’œil, ce qui
    appliquait deux fois la translation de vue. Le shader utilise désormais
    `czm_modelViewProjectionRelativeToEye`. Le rendu est vérifié
    automatiquement par analyse de pixels et par picking e2e. L’utilisateur a
    confirmé voir les cônes cyan/bleu, magenta et les cônes blancs du benchmark.
    Le prototype de benchmark a depuis été remplacé par la simulation de
    pylônes configurables décrite ci-dessous. Restent à valider dans
    Chrome/Firefox graphiques : le déplacement d’un senseur, l’occlusion
    ellipsoïdale ON/OFF, la vue disque, la vue cible, la vue occlusion et la
    bascule bâtiment.

---

## Vague 2 — Centralisation `SensorSystem` et rendu à la demande (P1)

- [ ] **D1 — Décider et documenter la propriété du `SensorSystem`.**
  - Contexte : chaque `ConicSensorVisualizer` crée son propre `SensorSystem`,
    ce qui fragmente les requêtes de visibilité.
  - Fichiers : `src/core/SensorSystem.js`, `src/dataSources/ConicSensorVisualizer.js`,
    `docs/decisions/` (nouvel ADR ou mise à jour).
  - Option recommandée : un `SensorSystem` par `Scene`, résolu via
    `SensorSystem.getForScene(scene)` (cache `WeakMap`) ; le visualizer
    enregistre/désenregistre ses senseurs.
  - Critère : deux data sources sur la même scène partagent le même système ;
    `getSensorCount()` reflète l’ensemble ; la destruction du visualizer ne
    détruit pas le système partagé.
  - Test : test unitaire multi-visualizers + test de destruction.

- [ ] **D2 — Aligner `getSensorsSeeing` sur le système partagé.**
  - Critère : la requête voit tous les senseurs de la scène, quel que soit le
    data source d’origine.
  - Test : test unitaire avec deux collections d’entités.

- [ ] **D3 — Respecter `requestRenderMode`.**
  - Contexte : les changements visuels ne demandent pas explicitement de rendu.
  - Fichiers : `src/dataSources/ConicSensorVisualizer.js`, `src/ConicSensor.js`.
  - Critère : après création/mise à jour/suppression, `scene.requestRender()`
    est appelé si disponible ; documenté dans `docs/getting-started.md`.
  - Test : espion sur `scene.requestRender`.

---

## Vague 3 — Conformité CZML `openSensor_sensors` (P2)

Objectif : aligner le code sur l’ADR-0003 et
`docs/api/czml-schema.md` (collection de senseurs nommés).

- [ ] **E1 — Parser la collection au lieu d’un objet unique.**
  - Contexte : `processConicSensor` traite `openSensor_sensors` comme un objet
    unique.
  - Fichiers : `src/dataSources/czml.js`.
  - Critère : `openSensor_sensors` est un tableau ; chaque entrée porte `id`,
    `type` et ses propriétés ; les types non supportés produisent une erreur
    structurée sans interrompre les autres.
  - Test : CZML avec 0, 1 et plusieurs senseurs ; entrée invalide.

- [ ] **E2 — Supporter plusieurs senseurs par entité.**
  - Contexte : le modèle actuel ne stocke qu’un seul `entity.conicSensor`.
  - Fichiers : `src/dataSources/czml.js`,
    `src/dataSources/ConicSensorVisualizer.js`,
    `src/dataSources/ConicSensorGraphics.js`.
  - Approche : conserver `entity.conicSensor` pour le cas mono-senseur
    (compatibilité) et ajouter une collection interne indexée par
    `entity.id + sensor.id` ; le visualizer itère sur cette collection.
  - Critère : une entité avec plusieurs senseurs coniques affiche plusieurs
    primitives ; l’identité logique (`entity.id`, `sensor.id`) est conservée.
  - Test : test unitaire multi-senseurs + e2e.

- [ ] **E3 — Émettre les erreurs via `SensorSystem.errorEvent`.**
  - Fichiers : `src/core/SensorSystem.js`, `src/dataSources/czml.js`.
  - Critère : structure `{entityId, sensorId, property, code, message, cause}`
    conforme au plan de reprise ; un senseur invalide est ignoré.
  - Test : test unitaire des erreurs.

- [ ] **E4 — Mettre à jour la documentation CZML et les exemples.**
  - Fichiers : `docs/api/czml-schema.md`, `Examples/`, `prototype/`.
  - Critère : exemples chargeables, cohérents avec le parseur et l’ADR.

---

## Vague 4 — Dépendance Cesium et packaging (P2)

- [ ] **F1 — Remplacer la dépendance implicite à `window.Cesium`.**
  - Contexte : plusieurs modules lisent `window.Cesium`, ce qui suppose un
    global navigateur ou une injection de test.
  - Fichiers : tous les modules `src/**/*.js`.
  - Approche : module unique `src/core/cesium.js` exposant les symboles Cesium
    (import ESM depuis `cesium`, avec point d’injection pour les tests Node), puis
    migration progressive.
  - Critère : les modules s’importent sans `window` ; les tests Node n’ont plus
    besoin de simuler un large global ; le build navigateur reste inchangé.
  - Test : test d’import des modules dans un contexte sans `window` (ou avec un
    global minimal explicite).

- [x] **F2 — Vérifier la cible de distribution et les exports.**
  - Fichiers : `package.json`, `gulpfile.cjs`, `vite.config.js`, `dist/`.
  - Critère : `dist/open-sensor.js` importable en ESM avec `cesium` en
    `peerDependency` ; pas de Cesium dupliqué dans le bundle ; déclarations
    TypeScript générées si `tsd-jsdoc` est réintroduit.
  - Test : import du bundle dans un exemple minimal.
  - Résultat : le point d’entrée du bundle est passé de `SensorSystem.js` à
    `src/index.js` ; `dist/open-sensor.js` exporte désormais l’API publique
    (`ConicSensor`, `ConicSensorGraphics`, `ConicSensorVisualizer`,
    `SensorSystem`, helpers de requête et d’occlusion). Cesium reste externe.

---

## Vague 5 — Clôture et documentation (P3)

- [ ] **G1 — Mettre à jour `docs/TODO.md`, `README.md` et la matrice de
      compatibilité** avec les résultats réels (tests, limites, décisions).
- [ ] **G2 — Rédiger un journal de travail** pour la session de correction
      (problèmes, correctifs, preuves, limites).
- [ ] **G3 — Rejouer la séquence complète** : `build`, `test`, `test:e2e`,
      `lint`, `docs`, `benchmark`.
- [ ] **G4 — Revue finale des ADR** : toute décision prise pendant les vagues
      (propriété du `SensorSystem`, modèle multi-senseurs, injection Cesium) doit
      être consignée.
- [ ] **G5 — Geler l’état “propre”** (tag ou commit dédié) avant de reprendre
      l’analyse des hypothèses P4.

---

## Suivi d’exécution

### Vague 1 — 16 novembre 2026

État : **A, B, C1 et C2 terminés ; C3 en attente de validation humaine.**
Le rendu des cônes est corrigé et couvert par un test e2e de pixels.

- Correctif de rendu : le vertex shader de `ConicSensor` utilisait
  `czm_modelViewProjection` avec une position déjà relative à l’œil
  (`czm_computePosition()`). La translation de vue était donc appliquée deux
  fois et le cône sortait du frustum. Le shader utilise maintenant
  `czm_modelViewProjectionRelativeToEye`.

- A1 : `ConicSensorVisualizer` mémorise la primitive affichée (`data.primitive`)
  et `syncSensorPrimitive` fait `remove`/`destroy` de l’ancienne puis `add` de
  la nouvelle après `setModelMatrix()` ou `update()`.
- A2/A3 : `ConicSensor.destroy()` est idempotent, tolère une primitive déjà
  détruite, et les mises à jour après destruction sont des no-op.
- B1/B2/B3 : `isDestroyed()` reflète l’état réel, le listener
  `collectionChanged` est retiré dans `destroy()`, et
  `entity.definitionChanged` est suivi puis retiré au retrait de l’entité ou à
  la destruction.
- B4 : `show` est calculé une seule fois par frame à partir de
  `entity.isShowing`, de la disponibilité et de `graphics.show`.
- C1 : test e2e
  « visualizer keeps exactly one live primitive through create, move, update
  and remove » (`tests/e2e/prototype.spec.js`).
- C2 : sections « Limite du rendu headless (SwiftShader) » dans
  `docs/testing/playwright.md` et `docs/testing/test-plan.md`.
- Rendus : `tests/e2e/sensor-rendering.spec.js` copie le canvas WebGL rendu
  dans un canvas 2D (`drawImage` + `getImageData`) puis exige un minimum de
  pixels verts. Ce test échoue avec l’ancien shader et passe avec
  `czm_modelViewProjectionRelativeToEye`. `Specs/ConicSensorSpec.js` vérifie
  également la source du vertex shader. Un test de picking vérifie que
  `scene.pick()` retourne la primitive du cône.
- Outillage CesiumJS : `docs/testing/cesium-tests.md` documente
  `renderForSpecs`, le canvas 1×1, les matchers `toRender`/`toPickPrimitive`
  et leur transposition Playwright.

Tests unitaires ajoutés ou adaptés :

- `Specs/ConicSensorSpec.js` : A1 (préservation de `show`), A2 (double
  destruction, primitive déjà détruite), A3 (no-op après destruction).
- `Specs/ConicSensorVisualizerSpec.js` : A1, B1, B2, B3, B4.
- `run-tests.mjs` : les specs asynchrones sont désormais attendues (les rejets
  de promesse ne passent plus silencieusement) ; les primitives WebGL sont
  remplacées par des substituts en Node.
- `Specs/SensorSystemSpec.js` : géométrie corrigée (repère ENU, cône orienté
  vers le bas pour les cas d’occlusion), révélée par l’exécution réelle des
  tests asynchrones.

Validation exécutée :

- `npm run build` : OK ;
- `npm test` : 88 tests, 0 échec ;
- `npm run test:e2e` : 18 tests, 0 échec ;
- `npm run lint` : OK.

### Simulation télécom — 17 novembre 2026

La scène de démonstration est remplacée par des pylônes télécom dans un
disque de 100 km (100 par défaut, nombre réglable de 1 à 1000), avec une cible
carrée centrale de 15 × 15 × 10 m et un mur d’occlusion de 500 m de haut et
150 km de long. Les tests unitaires couvrent la génération déterministe, le
nombre demandé, l’intersection segment/boîte orientée ; les tests e2e couvrent
la génération, le choix du nombre de pylônes, l’orientation des cônes, la
cible, le mur, la requête avec bascule, le rectangle et le cycle de vie.

La requête a révélé un défaut de portée : une cible au-delà de `maximumRadius`
était acceptée. `computeSensorView` exige maintenant que la cible soit avant la
surface du volume. Résultat de référence avec 100 pylônes : 10 senseurs dans le
volume, 2 dégagés et 8 occultés par le mur.

> Note (17 nov. 2026) : cette mesure correspond à l'ancienne génération à trois
> senseurs par pylône. Le prototype utilise désormais un senseur par pylône ; la
> référence actuelle est 11 senseurs dans le volume, 5 dégagés et 6 occultés par
> le mur après la migration vers l'occlusion par entités (P7.3). Voir
> [le prototype](prototype-pylones-100km.md#requête-de-visibilité).

Validation exécutée :

- `npm run build` : OK ;
- `npm test` : 98 tests, 0 échec ;
- `npm run test:e2e` : 12 tests, 0 échec ;
- `npm run lint` : OK.

Les tests de pixels sont sérialisés (`workers: 1`) et réessaient la lecture du
canvas pour éviter les faux négatifs liés à la contention SwiftShader.

## Ordre d’exécution recommandé

1. **A** puis **B** (bloquants cycle de vie et contrat).
2. **C1/C2** (tests structurels et documentation headless).
3. **C3** (validation visuelle manuelle).
4. **D** (centralisation et `requestRenderMode`).
5. **E** (conformité CZML multi-senseurs).
6. **F** (packaging).
7. **G** (clôture, puis analyse des hypothèses P4).

## Définition de “projet propre”

- Aucune primitive orpheline ni doublon dans `scene.primitives` après
  création, mise à jour, suppression ou destruction.
- `ConicSensorVisualizer` respecte intégralement le contrat `Visualizer`
  (`update`, `destroy`, `isDestroyed`, listeners retirés).
- Les tests e2e ne dépendent plus exclusivement de `readPixels`.
- Le format CZML `openSensor_sensors` est parsé comme une collection conforme à
  l’ADR-0003.
- Les modules n’exigent pas de `window.Cesium` implicite.
- `build`, `test`, `test:e2e` et `lint` sont verts, et les limites connues sont
  documentées.
