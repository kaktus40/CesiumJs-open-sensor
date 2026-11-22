# Protocole de benchmark

## Banc automatique actuel

Le benchmark e2e `tests/e2e/detailed-volume-benchmark.spec.js` s'exécute sous
**Chromium headless + SwiftShader** (`tests/e2e/playwright.config.js`). Ses valeurs
décrivent une tendance relative, pas une mesure de GPU matériel. Aucune assertion
ne dépend du timing ni du contenu de la première frame.

## Banc de référence (qualifié en P12.0)

La qualification a été effectuée le 21 novembre 2026 sur une NVIDIA GeForce RTX
5060 Laptop GPU avec Google Chrome 158 en X11 : WebGL 2, timer GPU disponible,
canvas 1920×1080. Les trois rapports recevables et leur consolidation sont dans
[`runs/`](runs/), avec la procédure détaillée dans
[`p12.0-handoff.md`](p12.0-handoff.md). Conditions enregistrées : navigateur et
version, renderer WebGL réel, backend WebGL 2, résolution, 500 satellites et
senseurs, mêmes données et mêmes conditions de caméra à chaque comparaison.

Sur une machine hybride Intel/NVIDIA, le navigateur doit être lancé avec
`PLAYWRIGHT_CHROMIUM_EXECUTABLE=/usr/bin/google-chrome-stable`,
`PLAYWRIGHT_CHROMIUM_ARGS="--ozone-platform=x11"` et les variables
`__NV_PRIME_RENDER_OFFLOAD=1` / `__GLX_VENDOR_LIBRARY_NAME=nvidia`, sinon le GPU
intégré ou SwiftShader est utilisé.

### Outillage en place

- `tests/e2e/playwright.hardware.config.js` : mêmes scénarios que la suite
  automatique, sans `headless` ni SwiftShader, avec un viewport fixé à
  1920×1080. `PLAYWRIGHT_CHROMIUM_EXECUTABLE` et `PLAYWRIGHT_CHROMIUM_ARGS`
  permettent de sélectionner le navigateur et les arguments GPU. Le serveur
  prototype reste lancé par la configuration de base.
- `tests/e2e/detailed-volume-benchmark.spec.js` : enregistre le renderer WebGL
  (extension `WEBGL_debug_renderer_info` quand elle est disponible), le user
  agent, le ratio de pixels, la résolution du canvas, la version WebGL et celle
  de Cesium. Il sépare la scène de base, 100 et 500 volumes nus, puis 100 et 500
  volumes avec samplers terrain et tuiles. Depuis P12.3, il ajoute deux scénarios
  à 500 volumes en mode `AUTO` (nu et avec samplers) et enregistre pour chaque
  scénario `renderQuality` et `degradedCount`. Le chemin dégradé est exercé au
  moyen d'une caméra de référence éloignée, utilisée uniquement par l'heuristique
  de priorité : les primitives, le contexte et le canvas restent ceux de la scène
  réelle, donc le rendu est identique à `HIGH`. Les occulteurs analytiques ne sont
  pas injectés dans ce banc ; la limite à 4 occulteurs en `AUTO` est vérifiée par
  les tests unitaires. Le banc cadre explicitement les 500 senseurs dans le
  frustum et désactive `requestRenderMode` avec un rendu d'échauffement : sans
  ces précautions, les primitives sont éliminées ou le timer ne capture aucun
  travail, produisant des mesures comprises entre 0,0004 et 1,3 ms qui ne
  mesurent que le fond de scène. Le banc logiciel réduit à une itération par
  scénario (500 volumes visibles coûtent ~20 s sous SwiftShader) ; le banc
  matériel conserve 3 à 5 itérations pour médiane et pire valeur.
- `OPEN_SENSOR_BENCHMARK_REPORT` : chemin d'un fichier JSON écrit en fin de
  benchmark, suivant la structure de
  [`p12.0-run-template.json`](p12.0-run-template.json). Sans cette variable,
  seul un résumé est affiché et aucun fichier n'est écrit.
- `npm run benchmark:browser` : banc automatique, avec rapport optionnel.
- `npm run benchmark:hardware` : banc matériel, avec le même rapport.

### Procédure de qualification

1. Sur une machine disposant d'un GPU matériel, lancer trois fois :

   ```bash
   OPEN_SENSOR_BENCHMARK_REPORT=docs/performance/runs/p12.0-1.json \
     PLAYWRIGHT_CHROMIUM_EXECUTABLE=/chemin/vers/chrome \
     npm run benchmark:hardware
   ```

   Incrémenter le suffixe pour chaque exécution. Omettre
   `PLAYWRIGHT_CHROMIUM_EXECUTABLE` pour utiliser le navigateur installé par
   Playwright.

2. Vérifier dans chaque rapport que `mode` vaut `"gpu"` (extension
   `EXT_disjoint_timer_query_webgl2` disponible) et que `qualification` ne
   signale pas un renderer logiciel. Sinon, la mesure n'est pas recevable.
3. Consigner navigateur, GPU, pilote et résolution effective tels que rapportés.
4. Remplir `consolidation` du gabarit : médiane et pire résultat par scénario
   sur les trois exécutions.
5. Figer alors le budget GPU dans l'ADR-0008 et la matrice de compatibilité.
   Tant que cette étape n'a pas lieu, le budget reste non défini.

### État actuel

Le banc matériel est qualifié depuis le 21 novembre 2026 : trois rapports
recevables sont consolidés dans `runs/p12.0-consolidation.json` et le budget de
557 ms/image est figé dans l'ADR-0008. La suite automatique tourne toujours sous
Chromium headless + SwiftShader ; ses chiffres décrivent une tendance relative
et ne doivent être ni présentés comme une mesure matérielle, ni mélangés avec
les rapports qualifiés.

Une passe diagnostique du 22 novembre a ajouté trois rapports
(`runs/diagnostic-draw-fill-*.json`) pour séparer draws, shader et remplissage.
Ils suivent le même protocole matériel et ne modifient pas le budget de
référence.

## Objectifs

- minimum cible : environ 30 FPS ;
- objectif supérieur : environ 60 FPS lorsque le matériel le permet ;
- absence de fuite mémoire après destruction/recréation ;
- pas de croissance non bornée du nombre de passes ou textures.

## Scénarios

1. 1 senseur statique ;
2. 100 senseurs dynamiques ;
3. 400 senseurs dynamiques ;
4. 500 senseurs dynamiques ;
5. 500 senseurs dont 80 % hors écran ;
6. terrain seul ;
7. terrain + 3D Tiles ;
8. niveaux de détail `SENSOR_LOD` 0, 1 et 2 ;
9. `requestRenderMode` activé ;
10. affichage de la partie occultée activé (`includeOccludedVolume: true`) ;
11. requête `viewOf()` : 1, 100, 400, 500 senseurs, 1 cible.

## Données à enregistrer

- version du plugin ;
- version CesiumJS ;
- navigateur et version utilisés ;
- renderer WebGL, GPU et pilote ;
- résolution ;
- FPS moyen/minimum ;
- temps CPU ;
- temps GPU ;
- mémoire GPU ;
- senseurs recalculés par frame ;
- nombre de passes d’occlusion ;
- résolution des textures ;
- temps CPU par requête `viewOf()` (ms) ;
- nombre de senseurs évalués par requête ;
- erreurs de chargement.

## Règles

Les benchmarks doivent être exécutés au moins trois fois après stabilisation de la scène. Les valeurs retenues seront la médiane et le pire résultat observé.

Tout changement d’algorithme d’occlusion doit comparer la qualité visuelle et le coût, pas seulement les FPS.
