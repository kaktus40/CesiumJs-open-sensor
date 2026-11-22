# ADR-0010 — Injection de Cesium avec repli sur le global

## Statut

Implémentée le 21 novembre 2026 sur la branche `open-sensor/bootstrap`. Elle
règle la dette `window.Cesium` identifiée dans les documents historiques et
l'ancienne case F1 du TODO. `README.md` n'a pas été modifié.

## Contexte

Vingt-deux modules de `src/` lisaient `window.Cesium` au moment de leur
évaluation, sans point de contrôle. Conséquence directe :
`import("./src/index.js")` échouait sous Node avec
`ReferenceError: window is not defined`, et le harnais de tests devait fabriquer
un `globalThis.window` factice avant d'importer les specs.

Une étude comparative a été menée pour cadrer le changement :

- Les plugins Cesium historiques (`cesium-navigation`, `cesium-materials-pack`)
  utilisent AMD `define([...])` : les primitives Cesium sont **déclarées comme
  dépendances** et injectées par le chargeur. Le global `Cesium` ne sert qu'à la
  page applicative en script-tag. L'hôte est transmis explicitement au mixin
  via `viewer.extend(mixin)` → `mixin(viewer, options)`.
- L'écosystème moderne (`resium`) déclare `cesium` en `peerDependencies`,
  importe `import { Viewer } from "cesium"` et externalise `cesium` dans son
  build. Son `postbuild` vérifie l'import du paquet sous Node.
- Les extensions d'autres bibliothèques suivent la même logique :
  `OrbitControls` reçoit `object` et `domElement` en paramètres après un import
  statique depuis `three` ; Vue passe l'application à `install(app, options)`.

La règle commune est que l'extension **reçoit** son hôte au lieu de le lire
dans un global. Le projet a déjà deux éléments de ce modèle
(`peerDependencies.cesium` et `external: ["cesium"]` dans `gulpfile.cjs`) ; il
manquait le point d'injection.

Deux contraintes locales pèsent sur le choix : `README.md` est protégé et
documente `window.Cesium` comme prérequis, et le prototype ainsi que les tests
e2e chargent Cesium par balise `<script>`.

## Décision

### 1. Module d'injection unique

`src/cesium.js` expose `configureCesium(cesium)`, `getCesium()` et
`resetCesium()`. Les vingt-deux modules remplacent leur accès direct par
`getCesium()`. La résolution suit cet ordre :

1. l'objet injecté par `configureCesium()` ;
2. `globalThis.window.Cesium`, si aucun objet n'a été injecté ;
3. un objet vide, pour permettre l'évaluation des modules sans navigateur.

Le repli est donc une **valeur par défaut**, pas une dépendance : il conserve
l'usage script-tag sans toucher au `README.md` ni aux pages existantes.

### 2. Résolution au chargement

`getCesium()` est appelé lors de l'évaluation de chaque module, comme
`window.Cesium` l'était auparavant. Les modules captent une référence stable ;
un `configureCesium()` appelé après l'import ne la remplace pas. Cette
limitation est documentée dans le JSDoc et dans la référence API.

### 3. Couverture des deux chemins

`scripts/check-cesium-injection.mjs` exécute deux processus isolés :

- injection explicite sans aucun `window` (case F1) ;
- repli sur `window.Cesium` (compatibilité script-tag).

Le harnais `run-tests.mjs` injecte désormais explicitement les doubles déplacés
dans `scripts/cesium-test-double.mjs` ; il ne définit plus de `window` global.
`Specs/SensorTraceSpec.js` utilise `getCesium()` au lieu du global.

### 4. Périmètre exclu

`window.CESIUM_BASE_URL` configure les ressources statiques de Cesium (shaders,
textures, widgets). Il reste à la charge de la page hôte et n'est pas concerné
par cette décision.

### Alternatives écartées

- **Injection stricte sans repli** : plus alignée sur resium/OrbitControls,
  mais imposerait de modifier `README.md` (protégé), les deux pages du
  prototype, les fixtures e2e et tout script-tag existant.
- **Import statique `from "cesium"` dans la bibliothèque** : casserait
  l'usage `<script type="module">` documenté en l'absence d'import map ou de
  bundler, et rendrait l'import Node dépendant de la résolution du paquet.
- **Lazy-ification des vecteurs scratch** : non nécessaire. L'injection avant
  import fournit les constructeurs attendus ; elle conserve le comportement
  d'évaluation actuel sans toucher à une dizaine de modules supplémentaires.

## Conséquences

- Les 22 accès implicites disparaissent de `src/` ; un seul point de contrôle
  reste à auditer.
- L'import de la bibliothèque fonctionne sous Node avec injection explicite,
  et dans une page script-tag via le repli.
- `configureCesium`, `getCesium` et `resetCesium` sont exportés publiquement
  depuis `src/index.js` et documentés dans `docs/api/open-sensor-api.md`.
- Les tests et le prototype gardent leur comportement ; aucun fichier protégé
  n'est modifié.
- Le repli reste un global implicite pour les appelants qui ne l'injectent pas :
  il est maintenu pour compatibilité, pas recommandé pour les nouveaux usages.

## Références

- `src/cesium.js`, `src/index.js`
- `run-tests.mjs`, `scripts/cesium-test-double.mjs`,
  `scripts/check-cesium-injection.mjs`
- [cesium-navigation](https://raw.githubusercontent.com/alberto-acevedo/cesium-navigation/development/Source/viewerCesiumNavigationMixin.js),
  [cesium-materials-pack](https://raw.githubusercontent.com/CesiumGS/cesium-materials-pack/master/Source/initialize.js),
  [resium](https://raw.githubusercontent.com/reearth/resium/main/package.json),
  [Cesium Viewer](https://raw.githubusercontent.com/CesiumGS/cesium/main/packages/widgets/Source/Viewer/Viewer.js),
  [OrbitControls](https://raw.githubusercontent.com/mrdoob/three.js/dev/examples/jsm/controls/OrbitControls.js)
