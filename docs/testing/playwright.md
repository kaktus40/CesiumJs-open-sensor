# Configuration Playwright

## Objectif

Playwright sera utilisé pour les tests de rendu WebGL 2, les tests end-to-end et les captures visuelles.

## Navigateur principal

La suite automatique utilise Chromium headless + SwiftShader
(`tests/e2e/playwright.config.js`). Brave reste disponible localement, mais n’est
plus le navigateur de référence ; le banc matériel Chrome est qualifié
séparément dans `tests/e2e/playwright.hardware.config.js`.

## Séparation des tests

- tests locaux : aucune ressource réseau ;
- tests d’intégration : terrain ou 3D Tiles explicitement configurés ;
- tests de performance : exécution séparée des tests visuels ;
- tests de compatibilité : matrice navigateur dédiée.

## Captures

Les captures doivent couvrir :

- senseur visible ;
- senseur occulté par l’ellipsoïde ;
- senseur occulté par terrain ;
- senseur occulté par modèle opaque ;
- objet translucide ignoré ;
- autre senseur ignoré ;
- partie occultée affichée avec son matériau rouge translucide ;
- intersection visible ;
- scène 2D/3D si le prototype les valide.

## Conditions de test

Chaque test visuel doit fixer :

- la taille de la fenêtre ;
- la caméra ;
- l’état de l’horloge ;
- la qualité d’occlusion ;
- l’état du chargement des ressources ;
- la tolérance de comparaison.

## Limite du rendu headless (SwiftShader)

La configuration `tests/e2e/playwright.config.js` lance Chromium en mode
headless avec `--use-gl=angle --use-angle=swiftshader`. Le rendu est alors
effectué par un rasterizer logiciel : le framebuffer n’est pas présenté à
l’écran et `gl.readPixels` peut retourner une image uniforme (noire), même
lorsque la primitive est correctement compilée et ajoutée à la scène.

Conséquences :

- `gl.readPixels` ne doit pas servir de preuve de rendu ;
- un résultat `greenPixels: 0` obtenu par `readPixels` ne prouve pas l’absence
  de rendu ;
- le canvas WebGL peut toutefois être copié dans un canvas 2D via `drawImage`
  après `scene.render()` ; `getImageData` reflète alors le rendu composité. Les
  captures Playwright empruntent le même chemin et restent des artefacts de
  diagnostic utiles.

### Assertions de pixels

`tests/e2e/sensor-rendering.spec.js` utilise le chemin `drawImage` →
`getImageData` :

1. masquer le globe et forcer un fond noir pour éviter toute confusion avec
   l’imagerie ;
2. rendre la scène (`viewer.scene.render()`) ;
3. copier `viewer.scene.canvas` dans un canvas 2D ;
4. compter les pixels du cône et exiger un seuil minimal.

Ce test échoue avec l’ancienne projection `czm_modelViewProjection` (cône hors
frustum) et passe avec `czm_modelViewProjectionRelativeToEye`.

Deux précautions rendent la lecture fiable :

- la configuration Playwright force `workers: 1`, car deux contextes WebGL
  SwiftShader concurrents peuvent présenter un framebuffer noir à l’un des
  tests ;
- la lecture est répétée pendant quelques secondes (rendu, copie, comptage)
  jusqu’à dépasser le seuil de pixels verts. Si le shader est cassé, la boucle
  se termine avec zéro pixel et le test échoue toujours.

### Assertions de picking

`tests/e2e/sensor-rendering.spec.js` vérifie aussi que `scene.pick()` retourne
la primitive du cône. Le test masque les autres primitives de la scène,
positionne la caméra, projette un point du cône à l’écran puis compare
`picked.primitive === sensor.primitive`. `scene.pick` utilise un framebuffer de
picking dédié et reste fiable sous SwiftShader.

Pour le détail de l’outillage CesiumJS correspondant (`renderForSpecs`,
matchers `toRender`/`toPickPrimitive`, canvas 1×1), voir
[Tests CesiumJS : entités, primitives et rendu](cesium-tests.md).

### Assertions structurelles privilégiées

Les tests e2e vérifient aussi l’état de la scène et le contrat du visualizer :

- nombre de primitives du senseur dans `scene.primitives` ;
- identité de la primitive courante (`sensor.primitive` === primitive de la
  scène) ;
- retrait et destruction de l’ancienne primitive après reconstruction ;
- `primitive.show` en fonction de `entity.show`, de la disponibilité et de
  `graphics.show` ;
- matrice de modèle (translation et axe local `+Z`) ;
- absence d’erreur de shader ou de rendu dans la console et dans le panneau
  d’erreur Cesium ;
- scénario complet création → déplacement → changement de propriété →
  masquage → suppression.

Ces assertions sont déterministes sur SwiftShader car elles ne dépendent pas de
la présentation du framebuffer.

### Validation visuelle manuelle

La vérification effective des couleurs, de la translucidité et de l’occlusion
est réalisée en navigateur réel :

1. lancer `npm run start:prototype` ;
2. ouvrir `http://127.0.0.1:5173/prototype/pylones.html` dans Chrome et Firefox ;
3. vérifier le champ `Pylônes` + `Régénérer` (par exemple 25, puis l’URL
   `?pylons=25`), les vues disque, cible et occlusion, la bascule du mur
   (bouton `Mur`) et des faisceaux, puis `Dessiner rectangle` et `Cible carrée 15 m` ;
4. consigner la date, les navigateurs, les captures et les écarts dans le
   journal de travail (`docs/work-log/`).

Les tests e2e headless restent la barrière automatique ; la validation manuelle
couvre ce que SwiftShader ne peut pas prouver.
