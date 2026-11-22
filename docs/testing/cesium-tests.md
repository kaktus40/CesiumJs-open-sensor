# Tests CesiumJS : entités, primitives et rendu

## Objet

Ce document résume la façon dont CesiumJS teste les **entités** et les
**primitives**, en particulier les tests qui vérifient un affichage réel, puis
explique comment cette approche est transposée dans `open-sensor`.

Références utilisées : CesiumJS **1.147**, commit/tag `1.147`.

## Ce que Cesium teste réellement

| Sujet                     | Fichier de specs                                          | Nature des vérifications                                                      |
| ------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `Entity`                  | `packages/engine/Specs/DataSources/EntitySpec.js`         | Propriétés, `definitionChanged`, `merge`, disponibilité. Peu ou pas de rendu. |
| `Primitive`               | `packages/engine/Specs/Scene/PrimitiveSpec.js`            | Compilation, `ready`, rendu réel, pixels, picking, cycle de vie.              |
| Apparences                | `packages/engine/Specs/Scene/AppearanceSpec.js`           | Shaders, render states, uniform maps.                                         |
| Collections de primitives | `packages/engine/Specs/Scene/*PrimitiveCollectionSpec.js` | Ajout, retrait, rendu et picking des primitives.                              |
| Visualizers               | `packages/engine/Specs/DataSources/*VisualizerSpec.js`    | Création/suppression de primitives à partir d’entités.                        |

Une `Entity` est un **conteneur de propriétés**. Le rendu d’une entité est
testé au niveau du primitive ou du visualizer qui la traduit en géométrie, pas
dans `EntitySpec` lui-même.

## L’outillage des specs Cesium

### 1. Une scène de test, souvent en 1×1 pixel

`Specs/createScene.js` crée une `Scene` sur un canvas dédié. Par défaut,
`Specs/createCanvas.js` utilise un canvas **1×1** :

```js
function createCanvas(width, height) {
  width = width ?? 1;
  height = height ?? 1;
  // ...
}
```

Conséquence importante : `context.readPixels()` ne renvoie que **4 octets**
(`[r, g, b, a]`), ce qui permet de comparer directement une couleur attendue.

Pour déboguer, les specs peuvent agrandir temporairement le canvas via
`window.debugCanvasWidth` et `window.debugCanvasHeight`.

### 2. `renderForSpecs()`

`createScene()` ajoute une horloge déterministe et une méthode de rendu :

```js
scene.renderForSpecs = function (time) {
  this.initializeFrame();
  this.render(time ?? clock.currentTime);
  clock.tick();
};
```

Le rendu est donc explicite et reproductible : pas d’attente de
`requestAnimationFrame`, pas de dépendance au moment où les specs s’exécutent.

### 3. Les matchers de rendu

`Specs/createRendererMatchers.js` ajoute des matchers Jasmine :

| Matcher                                          | Usage                                            |
| ------------------------------------------------ | ------------------------------------------------ |
| `expect(scene).toRender([r, g, b, a])`           | Vérifie la couleur rendue.                       |
| `expect(scene).notToRender([r, g, b, a])`        | Vérifie qu’une couleur n’est pas rendue.         |
| `expect(scene).toRenderAndCall(cb)`              | Lit les pixels et passe le tableau à `cb`.       |
| `expect(scene).toRenderPixelCountAndCall(cb)`    | Compte les pixels non noirs.                     |
| `expect(scene).toPickPrimitive(primitive, x, y)` | Vérifie la primitive retournée par `scene.pick`. |
| `expect(scene).toPickAndCall(cb)`                | Passe le résultat de `scene.pick` à `cb`.        |

Les matchers de rendu appellent `renderScene()` puis **immédiatement**
`scene.context.readPixels()` :

```js
function renderAndReadPixels(options) {
  // ...
  renderScene(scene, time);
  return scene.context.readPixels();
}
```

La lecture doit rester dans le même appel que le rendu. Si on attend la fin de
la frame ou une composition navigateur, le framebuffer par défaut peut être
vidé et `readPixels` renvoie du noir.

### 4. Exemples dans `PrimitiveSpec.js`

Rendu d’une couleur attendue :

```js
scene.camera.setView({ destination: rect });
scene.renderForSpecs();

expect(scene).toRender([255, 0, 255, 255]);
```

Vérification plus souple :

```js
expect(scene).toRenderAndCall(function (rgba) {
  expect(rgba[0]).not.toEqual(0);
  expect(rgba[1]).toBeGreaterThanOrEqual(0);
  expect(rgba[2]).toBeGreaterThanOrEqual(0);
  expect(rgba[3]).toEqual(255);
});
```

Vérification d’absence de rendu :

```js
expect(scene).toRender([0, 0, 0, 255]);

scene.primitives.add(primitive);

expect(scene).notToRender([0, 0, 0, 255]);
```

Picking :

```js
scene.renderForSpecs();

expect(scene).toPickAndCall(function (result) {
  expect(result.primitive).toBe(primitive);
});
```

## Transposition dans `open-sensor`

### Tests unitaires Node

`run-tests.mjs` remplace les classes WebGL (`Primitive`, `Appearance`,
`RenderState`, etc.) par des substituts. Ces tests vérifient :

- la géométrie et les matrices ;
- la source des shaders ;
- le cycle de vie (`destroy`, `show`, remplacement de primitive) ;
- le contrat du visualizer.

Ils ne prouvent pas le rendu : il n’y a pas de contexte WebGL en Node.

### Tests e2e Playwright

Les tests e2e utilisent une **vraie scène Cesium** dans Chromium. Ils
reproduisent l’esprit des specs Cesium :

- `tests/e2e/sensor-rendering.spec.js` : rendu réel et analyse de pixels ;
- `tests/e2e/prototype.spec.js` : cycle de vie et état de la scène ;
- `tests/e2e/sensor-rendering.spec.js` (picking) : `scene.pick` doit retourner
  la primitive du cône.

#### Analyse de pixels : `drawImage` plutôt que `readPixels`

Le canvas e2e est un canvas plein écran (1280×720), et sous SwiftShader
headless `gl.readPixels` sur le framebuffer par défaut peut renvoyer du noir
après composition. Le test copie donc le canvas WebGL **dans le même tick** que
le rendu :

```js
viewer.scene.render();

const copy = document.createElement("canvas");
copy.width = viewer.scene.canvas.width;
copy.height = viewer.scene.canvas.height;
copy.getContext("2d").drawImage(viewer.scene.canvas, 0, 0);

const pixels = copy
  .getContext("2d")
  .getImageData(0, 0, copy.width, copy.height).data;
```

Cette méthode reflète le rendu réel et permet de compter les pixels d’un cône
sur fond noir.

#### Picking

Le test de picking isole la primitive testée en masquant les autres primitives
de la scène, positionne la caméra, rend la scène, puis projette un point du
cône à l’écran :

```js
const target = Cartesian3.add(
  origin,
  Cartesian3.multiplyByScalar(localZ, maximumRadius * 0.5, new Cartesian3()),
  new Cartesian3(),
);
const screen = SceneTransforms.worldToWindowCoordinates(viewer.scene, target);
const picked = viewer.scene.pick(new Cartesian2(screen.x, screen.y));
```

On vérifie ensuite `picked.primitive === sensor.primitive`. `scene.pick`
utilise un framebuffer de picking dédié ; il est donc moins sensible que
`readPixels` à la composition du framebuffer par défaut.

#### Pourquoi ne pas reproduire le canvas 1×1 ?

Le canvas 1×1 convient à Cesium pour vérifier **une couleur** au centre de la
scène. `open-sensor` doit aussi vérifier :

- la forme du cône ;
- son orientation ;
- la présence de plusieurs primitives (cyan, magenta, benchmark blanc) ;
- le picking à des coordonnées précises.

Un canvas plein écran reste donc plus adapté aux tests e2e du projet. Le
principe reste le même : rendu explicite, puis lecture immédiate.

## Leçon apprise : un test de pixels aurait détecté le bug plus tôt

Les cônes étaient compilés, `ready` et présents dans `scene.primitives`, mais
invisibles. La cause était une projection erronée :

```glsl
// Avant : la translation de vue était appliquée deux fois
gl_Position = czm_modelViewProjection * position;

// Après : position déjà relative à l’œil
gl_Position = czm_modelViewProjectionRelativeToEye * position;
```

Les assertions structurelles passaient toutes. Seul un test de rendu réel
(pixels ou picking) pouvait révéler le problème. C’est pourquoi le test e2e de
pixels est désormais **bloquant** : il échoue avec l’ancien shader.

## Limites connues

- `readPixels` sur le framebuffer par défaut doit être appelé immédiatement
  après le rendu ; sinon, utiliser `drawImage` / `getImageData`.
- Les tests e2e dépendent d’un contexte WebGL logiciel (SwiftShader) : les
  couleurs peuvent varier légèrement selon le GPU.
- Les tests de picking doivent isoler la primitive testée pour éviter qu’une
  autre primitive ne soit retournée.
- La validation visuelle humaine reste nécessaire pour la translucidité,
  l’occlusion et le rendu multi-couches.

## Commandes

```bash
npm test
npm run test:e2e
npx playwright test -c tests/e2e/playwright.config.js \
  tests/e2e/sensor-rendering.spec.js
```

## Références

- [`Specs/createScene.js`](https://github.com/CesiumGS/cesium/blob/1.147/Specs/createScene.js)
- [`Specs/createCanvas.js`](https://github.com/CesiumGS/cesium/blob/1.147/Specs/createCanvas.js)
- [`Specs/createRendererMatchers.js`](https://github.com/CesiumGS/cesium/blob/1.147/Specs/createRendererMatchers.js)
- [`PrimitiveSpec.js`](https://github.com/CesiumGS/cesium/blob/1.147/packages/engine/Specs/Scene/PrimitiveSpec.js)
- [`EntitySpec.js`](https://github.com/CesiumGS/cesium/blob/1.147/packages/engine/Specs/DataSources/EntitySpec.js)
- [`PerInstanceColorAppearanceVS.glsl`](https://github.com/CesiumGS/cesium/blob/1.147/packages/engine/Source/Shaders/Appearances/PerInstanceColorAppearanceVS.glsl)
