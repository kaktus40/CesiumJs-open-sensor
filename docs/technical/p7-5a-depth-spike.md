# P7.5a — Spike : accès à la profondeur rendue depuis un senseur

Date : 17 novembre 2026. CesiumJS 1.147.0 (vérifié dans `node_modules`).

## Question

Peut-on, avec l’API publique de CesiumJS 1.147, rendre la scène (modèles 3D
Tiles et primitives opaques) vue depuis un senseur dans un framebuffer
offscreen dont on lit ensuite la profondeur le long du rayon origine→cible, pour
alimenter l’atlas de profondeur par senseur (P7.5b/c) ?

## Ce qui existe publiquement

- `Scene` expose `context` (WebGL `Context`), `camera`, `frameState`,
  `primitives`, `globe`, et un framebuffer de sortie via `scene.framebuffer`
  (couleur + profondeur/stencil).
- `Context` expose `createFramebuffer`, `createTexture`, `readPixels`,
  `depthTexture` (booléen de capacité), `drawingBufferWidth/Height`.
- `Framebuffer`/`Texture` supportent `DEPTH_COMPONENT` et `DEPTH_STENCIL`
  quand `context.depthTexture` est vrai.
- `Scene.render()` rend dans le framebuffer courant de la vue (`scene.view`),
  avec la caméra courante. Il n’y a **pas** de paramètre `camera` ni de
  framebuffer cible dans la signature publique.
- `Scene.initializeFrame()` / `render(time)` sont les seuls points d’entrée du
  rendu ; la caméra est lue depuis `scene.camera` (ou `scene.view.camera`).
- `PostProcessStage` et `PostProcessStageLibrary` peuvent échantillonner une
  `depthTexture` uniforme, mais uniquement dans le pipeline de post-traitement
  de la vue principale, donc pour la caméra principale.
- `Scene.pick` / `drillPick` utilisent un framebuffer de picking dédié
  (`pickFramebuffer`), mais ne rendent que l’identifiant, pas la profondeur
  exploitable le long d’un rayon arbitraire, et pour la caméra principale.

## Ce qui manque

1. **Rendu depuis une caméra arbitraire** : il faut temporairement remplacer
   `scene.camera` (et `scene.view.camera`) par la caméra du senseur, rendre,
   puis restaurer. C’est possible mais non documenté, et cela perturbe l’état
   de la scène (frustum, culling, environnement).
2. **Framebuffer offscreen cible** : `scene.render()` rend dans
   `scene.view`/`scene.framebuffer`. Pour capturer la profondeur il faut soit
   détourner `scene.framebuffer` vers un framebuffer avec texture de profondeur
   (interne, non public), soit appeler `context`/`draw` à la main.
3. **Lecture de la profondeur** : même avec un framebuffer offscreen, la
   conversion profondeur [0,1] → distance monde dépend du frustum de la caméra
   du senseur et de la convention de projection (logarithmique ou non) ; le
   code existant (`DepthPass._depthToWorldDistance`) est un stub.
4. **Coût** : un rendu complet par senseur et par frame est incompatible avec
   le budget (50 ms / 500 senseurs). Il faut un atlas partagé et une mise à
   jour échelonnée, ce qui suppose que le rendu offscreen soit fiable et
   réentrant.

## Conclusion du spike

L’API publique de CesiumJS 1.147 **ne fournit pas** de mécanisme documenté de
rendu offscreen depuis une caméra arbitraire avec capture de profondeur. Les
voies possibles :

- **A. Internes** (`scene._frameState`, `scene.view`, détourner
  `scene.framebuffer`, appeler `scene.render()` avec la caméra du senseur) :
  faisable en principe, mais fragile entre versions et non couvert par les tests
  unitaires Node (pas de contexte WebGL). À consigner comme dépendance à
  risque dans l’ADR-0002.
- **B. Repli analytique** : conserver les uniforms bornés (8 à 16 occluders
  analytiques proches) déjà présents dans le code, et ne couvrir les modèles
  que via l’échantillonnage de hauteur pour les 3D Tiles chargées. C’est le
  comportement actuel pour les modèles (`entity.model` ignorés, aucune fausse
  occlusion).

## Décision proposée

Ne pas engager P7.5b/c tant que la voie A n’est pas validée par un prototype
e2e minimal qui rend une boîte depuis une caméra secondaire et lit une valeur
de profondeur cohérente le long du rayon. Tant que ce prototype n’existe pas,
le repli B reste la référence et `entity.model` reste ignoré (décision 3 de
`occlusion-entites.md`).

Le prototype e2e minimal à écrire (hors de ce spike) :

1. Créer une scène avec une boîte opaque à une distance connue d’un point.
2. Créer une caméra secondaire à l’origine, orientée vers la boîte.
3. Tenter de rendre la scène dans un framebuffer offscreen avec texture de
   profondeur en détournant `scene.camera` et `scene.framebuffer`.
4. Lire la profondeur au centre du framebuffer et vérifier qu’elle correspond à
   la distance de la boîte (±1 %).
5. Mesurer le coût d’un rendu secondaire.

Si l’étape 4 échoue ou dépend d’internes non stables, rouvrir la décision 2
avec l’utilisateur avant d’investir dans l’atlas.

## Impact sur le plan

- P7.5a reste ouvert : ce document est le résultat du spike, pas une
  implémentation.
- P7.5b/c et P7.6 sont bloqués par ce prototype.
- Le reste de la bibliothèque (P7.1 à P7.4) est complet et indépendant de
  l’atlas.

## Résultat du prototype e2e (18 novembre 2026)

Prototype : `tests/e2e/depth-read.spec.js`, lancé sous la configuration e2e
unique (Chromium + SwiftShader, 1280 × 720).

### Rendu depuis une caméra secondaire : oui

Une caméra de sens substituée à `scene.camera` rend une boîte blanche de
100 m à 2 km : 3 136 pixels blancs, projection écran `(640, 360)`, primitive
prête au premier essai. Conditions vérifiées :

- base de vue orthonormée construite en ENU (`direction` ≠ `up`) et
  `Camera.setView({ destination, orientation: { direction, up } })` ;
- `Camera` neuf possède déjà un `PerspectiveFrustum` : seul l’aspect ratio et
  le champ sont à régler ;
- `scene.camera = camera` fonctionne (setter interne, documenté `@readonly`) ;
- `scene.initializeFrame()` est indispensable avant `scene.render()` : sans
  lui, la frame state conserve l’ancienne caméra et le canvas garde l’image
  précédente ;
- sous SwiftShader, `drawImage` peut renvoyer la frame précédente : la lecture
  se fait en boucle avec pauses, comme dans `sensor-rendering.spec.js`.

Cela valide la mécanique « caméra arbitraire » de la voie A, mais via un
setter non public.

### Lecture de profondeur : non

- `Context.depthTexture` vaut `true` et `Framebuffer`/`Texture` sont exportés.
  Un framebuffer à texture `DEPTH_COMPONENT` se construit.
- En revanche `Context.readPixels` appelle toujours
  `gl.readPixels(..., PixelFormat.RGBA, ...)` (`Context.js`) : une pièce jointe
  de profondeur seule n’est pas lisible. Mesure : 0 pièce jointe couleur,
  lecture de 4 octets, valeurs `[0, 0, 0, 0]`.
- `Scene` n’expose aucune propriété `framebuffer` (ni getter ni setter) : il
  n’y a pas de cible offscreen publique pour `Scene.render()`.

### Conséquence

La voie A ne peut pas fournir la profondeur attendue par P7.5b/c sans :

1. détourner `scene._view.sceneFramebuffer` vers un framebuffer possédé par la
   bibliothèque ;
2. ajouter une passe profondeur→couleur maison (packing RGBA), puisque
   `readPixels` ne lit que la couleur.

Les deux sont des internes non stables entre versions. P7.5b/c ne sont pas
engagés ; le repli analytique de P7.1 à P7.4 reste la référence et
`entity.model` reste ignoré. Rouvrir la décision seulement si l’occlusion par
les modèles 3D devient prioritaire.
