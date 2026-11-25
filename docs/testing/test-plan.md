# Plan de tests `open-sensor`

## Objectif

Vérifier le comportement fonctionnel, le rendu, les performances et le cycle de vie GPU du plugin.

## Tests unitaires (`npm test`)

- validation des angles et directions ;
- motifs multiples ;
- détection des doublons ;
- rayon nul, fini et infini ;
- composition de transformation locale ;
- conversion position/orientation vers `modelMatrix` ;
- propriétés constantes et temporelles ;
- clone et merge des Graphics ;
- niveaux de détail `SENSOR_LOD` ;
- booléens d’occlusion (ellipsoïde, terrain, 3D Tiles) ;
- samplers terrain et 3D Tiles ;
- identités de picking ;
- appartenance au volume V (motif, `zMin`/`zMax`) ;
- résolution de position d'une cible (Entity, Primitive, Cartesian3) ;
- occlusion ellipsoïdale CPU (segment origine→cible) ;
- requête `viewOf()` : senseur voit / ne voit pas selon la position ;
- distance le long du rayon jusqu'à la surface du volume ;
- option `includeOccludedVolume` ;
- exclusion des senseurs désactivés (`show: false`) ;
- cible sans position disponible (`viewOf()` renvoie `null`) ;

## Tests WebGL

- création du volume ;
- reconstruction de la géométrie ;
- compilation des shaders ;
- matériaux translucides ;
- matériau d’atténuation ;
- occlusion ellipsoïdale ;
- terrain ;
- modèle opaque ;
- modèle translucide ;
- imagerie exclue ;
- senseurs non occluders ;
- picking visible/occulté/intersection ;
- destruction des buffers, textures et programmes.

## Tests Playwright

- 3D ;
- terrain en chargement ;
- 3D Tiles en chargement ;
- objet hors caméra ;
- 400 satellites CZML ;
- 500 senseurs ;
- simulation 100 pylônes / 100 senseurs (nombre réglable) dans un disque de 100 km ;
- `requestRenderMode` ;
- mise à jour adaptative ;
- retour d’un senseur hors écran ;
- captures visuelles ;
- cycle de vie structurel : création, déplacement, changement de propriété,
  masquage, suppression ;
- unicité et identité de la primitive courante dans `scene.primitives` ;
- retrait et destruction de l’ancienne primitive après reconstruction ;
- absence d’erreur de shader ou de rendu ;
- requête `viewOf()` : vue retournée, distance, `inVolume`, `occluded`,
  `occludedBy` ;
- requête `viewOf()` avec `includeOccludedVolume` ;
- requête `viewOf()` sur cible sans position (`null` retourné) ;

### Limite headless SwiftShader

La CI exécute Chromium headless avec SwiftShader. Dans cet environnement,
`gl.readPixels` peut renvoyer un framebuffer noir ou uniforme même quand le
rendu est correct. Les assertions e2e ne dépendent donc pas de `readPixels`.

Le rendu est toutefois vérifiable en copiant le canvas WebGL fraîchement rendu
dans un canvas 2D via `drawImage`, puis en lisant `getImageData`. C’est la
méthode employée par `tests/e2e/sensor-rendering.spec.js`, qui exige un nombre
minimal de pixels verts et sert de garde-fou contre les régressions de shader
(par exemple une projection appliquée deux fois).

Les assertions structurelles restent privilégiées pour l’état des primitives,
les matrices, `show`, les erreurs de shader et le cycle de vie du visualizer.
Le picking (`scene.pick`) est également vérifié sur une primitive isolée.

Pour l’outillage CesiumJS correspondant, voir
[Tests CesiumJS : entités, primitives et rendu](cesium-tests.md).

La validation des couleurs, de la translucidité et de l’occlusion se fait aussi
en navigateur réel via `npm run start:prototype`, selon la procédure décrite dans
[la configuration Playwright](playwright.md#validation-visuelle-manuelle).

## Tests de non-régression

Les scènes de référence sont conservées dans `Specs/fixtures` et les captures
générées sous `test-results/` (aucun répertoire `Specs/e2e/snapshots` n’est
maintenu). Toute modification du shader devra fournir une justification et une
comparaison visuelle.

Les scénarios 2D, Columbus et morph ne sont pas couverts par la suite actuelle :
ils restent à réaliser ou à retirer formellement, sans assertion dépendante du
timing ni de la première frame.

## Tolérances

Les tests visuels utiliseront une tolérance documentée pour les différences GPU. Les tests fonctionnels de visibilité devront rester déterministes sur la configuration de CI.

## Critères de validation

Une fonctionnalité n’est pas considérée comme terminée sans :

1. test unitaire ou WebGL adapté ;
2. test visuel si le rendu est affecté ;
3. documentation API ;
4. cas d’erreur documenté ;
5. mesure de performance si une passe GPU est ajoutée.
