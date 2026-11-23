# Audit dédié — compute WebGL2 par transform feedback

> Audit de code du 23 novembre 2026, demandé sans prototype et sans modification
> de production. Il complète le retour d'expérience externe consigné dans
> [audit-global-logique.md](audit-global-logique.md#piste--compute-webgl2--retour-dexprience-externe).
> Aucun shader, contexte WebGL supplémentaire ni test n'a été ajouté.

## Statut et périmètre

L'audit porte sur une seule question :**, parmi les opérations CPU identifiées,
lesquelles pourraient être exécutées par transform feedback WebGL2 sans rouvrir
les contrats figés** — maillage V, `viewOf()`, `HIGH` pixel-identique, budget
557 ms, budget CPU 2 ms par image (`ADR-0012`, `ADR-0013`).

Le mécanisme externe (`kaktus40/shriveling_world`) est du transform feedback,
pas du compute WebGPU : `drawArraysInstanced(POINTS, 0, 1, N)`,
`gl_InstanceID`, entrées en textures `R32F` / `R32UI`, sortie relue par
`getBufferSubData` après `gl.finish()`. Le dépôt démontre la faisabilité, sans
gain chiffré. Ses apports réutilisables sont le contexte persistant, les
programmes compilés une fois, le contrat explicite des buffers et l'oracle CPU
systématique — pas un résultat de performance. L'hypothèse d'un contexte WebGL2
indépendant de Cesium et lié au cycle de vie du `SensorManager` est étudiée à
part dans
[etude-gpu-compute-independant.md](etude-gpu-compute-independant.md).

## Inventaire des opérations

Les tailles de lot et les temps sont ceux du banc CPU archivé dans
[cpu-profiling.md](../performance/cpu-profiling.md), à 500 senseurs et
148 500 appels à `_firstHit`.

| Opération                                                        | Lot et temps mesuré                                           | Indépendance des sorties                                     | Précision requise                                                               | Readback                           | Verdict                                                                                    |
| ---------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------ |
| `tree.raycast()` (`SpatialIndex.js:279-339`)                     | 148 500 rayons, 364,7 ms (93 % du hit)                        | Oui par rayon, mais l'ordre de traversal fixe le premier hit | Doubles, `rayAabb`, epsilon d'entrée/sortie                                     | Un résultat par rayon              | **Éligible seulement en lot complet** ; tout readback interactif change `viewOf()`         |
| Tests analytiques (`RayShapes.js`, `RayTangency.js`)             | 148 500 lots de quelques boîtes                               | Oui par rayon                                                | Doubles ; tangence testée par décalage perpendiculaire (`RayTangency.js:51-92`) | Un résultat par rayon              | Même limite ; le test de tangence double le travail et reste sensible à `float32`          |
| Sélection des candidats (grille + BVH)                           | ~0,4 ms au total pour 500 boîtes                              | Oui par senseur                                              | Doubles, boîtes englobantes                                                     | Un lot par senseur                 | **Trop petit** : ciblerait 0,07 % du temps instrumenté                                     |
| Conversion des descripteurs (`SensorBounds.js:252-327`)          | Par senseur et par occulteur                                  | Oui                                                          | Inverse de matrice, doubles                                                     | Un lot par mise à jour             | **Trop petit**, sans mesure de gain disponible                                             |
| `buildTerrainHorizonMap()` + max-pyramid (`TerrainOcclusion.js`) | 9 216 cellules × 7 niveaux, ~5 ms de conversion précalculable | Oui entre cellules                                           | `1e-12` sur élévations et distances, aucun désaccord de classification          | Une fois par changement de terrain | **Meilleur profil** mais gain CPU de 14 % seulement et `float32` incompatible avec `1e-12` |
| Index 3D Tiles et affinage OBB (`Tiles3DOcclusion.js`)           | Non mesuré en isolation                                       | Oui par tuile                                                | Doubles, hiérarchie d'OBB                                                       | Par frame avec tuiles              | **Non qualifié** : aucune mesure ne justifie un transfert                                  |
| Finalisation du maillage, encodage des occulteurs                | 50,6 ms, écritures séquentielles                              | Non : écritures ordonnées dans `V`                           | Bit-à-bit exigé                                                                 | Un maillage entier                 | **Non éligible** : le moindre écart casse la pixel-identité de `HIGH`                      |

Deux faits ressortent de l'inventaire :

1. Le poste dominant (`raycast`) est bien massivement parallèle, mais sa sortie
   est **consommée dans le chemin interactif**. Le transformer en GPU imposerait
   soit un `gl.finish()` par requête — qui sérialise le pipeline et contredit le
   contrat de `viewOf()` —, soit un readback asynchrone qui ferait lire un état
   décalé au maillage.
2. La seule opération sans readback interactif est la carte d'horizon sur
   changement de terrain. Or le banc CPU
   [ADR-0013](../decisions/ADR-0013-precalcul-positions-horizon.md) a mesuré un
   gain de 14 % seulement, avec des cartes bit-à-bit identiques et 1,77 Mo de
   positions précalculées. Un passage en `highp float` ne peut pas conserver la
   tolérance de `1e-12` : il faudrait rouvrir le contrat de non-régression, ce qui
   est hors périmètre sans accord explicite.

## Protocole d'oracle CPU (condition de tout prototype futur)

Aucun prototype n'est engagé. Si la piste était rouverte, les conditions
suivantes seraient **préalables** à toute exploitation d'un résultat GPU :

- la fonction CPU actuelle reste la référence fonctionnelle unique ; le chemin
  GPU lui est comparé sur les mêmes entrées, avec les mêmes ordres de rayons et
  des jeux de données fixes ;
- pour la carte d'horizon : comparaison des tableaux `elevations` et `distances`
  à `1e-12` près, zéro désaccord de classification hit / pas de hit, mêmes
  compteurs `visitedCells` / `skippedCells` ;
- pour le first hit : l'écart maximal et le percentile 95 de la distance sont
  enregistrés, et tout écart non nul est considéré comme une violation du
  contrat V / `viewOf()` tant que l'ADR-0012 n'est pas rouverte — la tolérance
  `1e-5` du dépôt externe n'est pas transposable ici ;
- l'oracle tourne sur au moins trois jeux : champ synthétique de la fixture,
  carte réelle échantillonnée, scène avec tuiles 3D du fixture local ;
- le nombre de directions comparées, l'écart maximal, le p95 et le nombre de
  désaccords sont archivés en JSON, sans seuil de réussite fixé après coup.

## Banc matériel (condition de toute décision d'adoption)

Le scénario dense étant fill-bound, un banc compute isolé ne suffit pas. La
mesure devra être faite **avec le rendu Cesium actif** :

- trois exécutions au minimum, même navigateur, même GPU et pilote, même
  résolution CSS et même scène de 500 volumes que le budget `HIGH` ;
- enregistrer le renderer WebGL, la disponibilité de
  `EXT_disjoint_timer_query_webgl2`, les temps CPU de la passe, le temps GPU, le
  coût de `gl.finish()` / `getBufferSubData`, le coût d'upload des textures, le
  FPS moyen et minimum, et le nombre de senseurs recalculés ;
- exclure Chromium headless + SwiftShader de la qualification : ses mesures ne
  sont que des tendances relatives ;
- comparer au budget de 557 ms de l'ADR-0012 et au budget CPU de 2 ms par image,
  sans placer d'assertion de timing dans les tests e2e ;
- le contexte dédié doit avoir un propriétaire explicite (le manager), être
  préchauffé, partagé entre plusieurs managers/viewers et détruit proprement ;
  l'accès privé `scene.context` est exclu.

## Conditions de passage et ADR

Le passage à un prototype reste subordonné à quatre conditions déjà arrêtées :
(a) décomposition CPU achevée — **faite** avec `cpu-phases.json` ; (b) oracle CPU
et écart numérique quantifiés — **à faire** ; (c) banc matériel à trois
exécutions avec rendu Cesium actif — **à faire** ; (d) ADR dédiée si le contrat
V / `viewOf()` / `HIGH` doit être rouvert — **à faire**, avec accord explicite.

Si l'une des conditions (b) à (d) échoue, la piste reste documentée et le code
de production inchangé. Aucun commit ni push n'est autorisé sans accord
explicite.

## Conclusion de l'audit

**Aucune opération ne passe aujourd'hui les conditions de passage.** Le
`raycast` est le seul poste assez gros, mais il est lié au chemin interactif et
à la précision double ; la carte d'horizon est le seul poste sans readback
interactif, mais son gain CPU mesuré est insuffisant et sa tolérance interdit le
`float32`. La piste compute WebGL2 est donc **classée en attente, sans
prototype**. Les mesures complémentaires demandées ont depuis été produites :
[cpu-profiling.md](../performance/cpu-profiling.md) montre que le sampler 3D
Tiles devient le coût variable dominant (541 ms sur 1 615 ms à 500 senseurs),
que le relief reste marginal (48 ms) et qu'aucun réglage de `cellSize` n'est
bénéfique. Cette qualification renforce la conclusion sans l'inverser : le poste
à étudier serait le sampler 3D Tiles, mais il reste lié au chemin interactif et
à la précision double. Toute réouverture exigerait l'oracle CPU, le banc matériel
et l'ADR dédiée décrits ci-dessus. Cet audit ne modifie ni l'ADR-0012, ni
l'ADR-0013, ni `README.md`.
