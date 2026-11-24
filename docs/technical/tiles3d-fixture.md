# Fixture 3D Tiles fictif du prototype

## Objectif

Fournir un jeu de bâtiments **synthétique, local et déterministe** pour le
prototype et les tests. Il remplace l'ancien fixture issu de la BDTOPO Express :
les données IGN ne sont plus nécessaires, ni pour la génération, ni pour le
rendu. Aucune base de données et aucun service réseau ne sont impliqués.

Les fichiers sont versionnés dans `terrain/3dtiles/` :

| Fichier          | Rôle                                                          |
| ---------------- | ------------------------------------------------------------- |
| `tileset.json`   | tuile racine 3D Tiles 1.0, transform ECEF et boîte englobante |
| `buildings.b3dm` | dix tours batched, glTF 2.0 intégré, un `_BATCHID` par tour   |
| `manifest.json`  | paramètres de génération, géométrie et conventions utilisées  |

## Géométrie

Le repère est local ENU (est, nord, haut) centré sur `discCenterLongitude` /
`discCenterLatitude` de `prototype/simulation.js` (6.0303 E, 45.0553 N).

| Paramètre                | Valeur                                            |
| ------------------------ | ------------------------------------------------- |
| Nombre de tours          | 10                                                |
| Largeur (le long du mur) | 1 000 m                                           |
| Profondeur               | 1 000 m                                           |
| Hauteur                  | 4 000 m, soit **2 × la hauteur du mur** (2 000 m) |
| Base                     | 0 m (hauteur ellipsoïdique)                       |
| Espacement               | 1 200 m entre centres                             |
| Distance au mur          | 5 000 m au-delà du mur, côté opposé à la cible    |
| Orientation              | rangée **parallèle au mur**                       |
| Triangles                | 120 (12 par tour)                                 |

Le mur du prototype est centré à 1 200 m de la cible. Les tours sont donc
centrées à `1 200 + 5 000 = 6 200 m` au nord dans la scène par défaut, avec des
centres est comprise entre −5 400 m et +5 400 m. L'écart de 5 km évite que les
tours se confondent avec le mur et laisse un repère visuel distinct.

L'azimut du mur dépend du nombre de pylônes : il vaut 0° avec les 100 pylônes
par défaut (et avec un seul pylône), 14° avec 25 pylônes et 79° avec 10 pylônes.
Le fixture livré correspond à la scène par défaut ; le générateur accepte
`--wall-bearing` pour produire un jeu aligné sur une autre scène.

## Génération

```bash
python3 scripts/build-tiles3d-fictif.py
```

Dépendances Python : `numpy` et `pyproj`. Le script est déterministe et s'exécute
en moins d'une seconde.

Options utiles :

```bash
python3 scripts/build-tiles3d-fictif.py --wall-bearing 14
python3 scripts/build-tiles3d-fictif.py --wall-distance 1200 --wall-height 2000
python3 scripts/build-tiles3d-fictif.py --clearance 5000
python3 scripts/build-tiles3d-fictif.py --output /tmp/tiles3d-fictif
```

### Détails techniques

- les offsets ENU sont convertis en offsets ECEF avec la rotation locale
  est/nord/haut avant d'être écrits. `root.transform` ne porte que la translation
  vers l'origine du tileset : écrire des offsets ENU bruts placerait les tours à
  plusieurs kilomètres sous la surface et elles resteraient invisibles ;
- le glTF stocke `(x, z, -y)`, car Cesium applique la rotation glTF Y-up →
  3D Tiles Z-up ;
- un `_BATCHID` est écrit **par sommet** (360 au total), avec un identifiant
  `BATIMENT_FICTIF_XX` par tour dans la batch table ;
- le matériau utilise `KHR_materials_unlit` : aucun éclairage n'est nécessaire
  pour un repère de contexte ;
- la boîte englobante est calculée sur les offsets ECEF, donc cohérente avec la
  géométrie réelle.

### Convention verticale

Les hauteurs sont ellipsoïdiques, avec une base à 0 m. C'est une fiction de
test, pas un calage cartographique : les tours ne sont pas posées sur le relief
du tileset quantized-mesh. Le mur du prototype est posé sur le terrain, mais
cela ne change pas la relation voulue (hauteur double, 5 km de distance,
alignement parallèle).

## Utilisation dans le prototype

Le prototype charge le fixture **par défaut**, sans paramètre d'URL :

```
http://localhost:5173/prototype/pylones.html
```

Le tileset est ajouté à `viewer.scene.primitives` et exposé via
`window.openSensorPrototype.tileset3d` ; la promesse
`window.openSensorPrototype.tiles3dReady` permet aux tests d'attendre la fin du
chargement.

La vue initiale cadre la tuile une fois l'initialisation terminée : depuis la
vue d'ensemble (≈ 275 km), l'erreur écran reste sous le seuil et Cesium ne
demande pas le contenu. Les boutons **Vue bâtiments** et **Vue disque** permettent
de revenir respectivement au repère des tours ou à la vue d'ensemble des 100 km.
Le paramètre `?tiles3d=0` démarre sans bâtiments pour les tests qui n'ont pas
besoin du contexte urbain. Il s'agit uniquement d'un opt-out initial du tileset
et de l'occlusion `tiles3D` : le rendu des senseurs reste identique.

Le bouton **Bâtiments 3D : ON/OFF** active ou masque le tileset à tout moment.
Il est exposé dans l'API de test via `setTiles3dVisible(visible)` et le getter
`tiles3dVisible`. Si le prototype a démarré avec `?tiles3d=0`, activer le bouton
charge le fixture à la demande et recadre la caméra sur la tuile. Masquer les
bâtiments ne retire pas la primitive de la scène : seul `tileset.show` change,
ce qui évite un rechargement.

### Occlusion terrain et 3D Tiles dans le prototype

Le fixture n'est plus seulement un contexte visuel : il alimente le pipeline
**actuel** `DetailedSensor` / `DetailedSensorVisualizer` / `SensorManager`. Les
entités du prototype portent des `DetailedSensorGraphics` ; le visualizer en
dérive les senseurs et leurs volumes V, sans aucun chemin de rendu alternatif.
L'orientation vient directement du quaternion de l'entité, sans conversion
heading/pitch/roll.

- **Terrain** : le champ de hauteurs est cuit au niveau 8 au démarrage, puis
  recuit au niveau maximal du provider dès que `globe.tileLoadProgressEvent`
  annonce une file vide (anti-rebond par un timer coalescé). Une max-pyramid
  puis une horizon map par senseur alimentent le sampler CPU et la texture GPU
  partagée. `terrainRefinementReady` expose la fin de la recuisson.
- **3D Tiles** : `SensorManager.attachTileset()` écoute `tileLoad`/`tileUnload`.
  Cesium n'a pas d'événement de disparition de tuile : `tileVisible` est
  cumulé dans un `Set` et comparé en `postRender`. Les apparitions/disparitions
  passent par `syncTiles3DVisibility()`, qui met à jour l'index de proxies et
  invalide la BDV et le maillage V des senseurs touchés.
- Le bouton **Bâtiments 3D** pilote le booléen `tiles3D` du manager via
  `getManagerOptions()` ; le bouton **Relief** fait de même pour le terrain. Les
  requêtes (`runQuery()`) utilisent exclusivement `DetailedSensor.viewOf()` et
  classent l'occlusion avec `kind: "tiles3D"`, distinct du mur (`entity`), du
  relief (`terrain`) et de l'ellipsoïde.
- Les diagnostics exposent `tiles3DOcclusion`, `terrainFieldLevel`,
  `tiles3DProxyCount`, `tiles3DVisibleTileCount` et les options d'occlusion du
  manager. Aucun mode de rendu legacy n'est exposé : désactiver les bâtiments ne
  fait que retirer les proxies 3D Tiles et poser le booléen `tiles3D` à `false`.

## Tests

`tests/e2e/tiles3d-fixture.spec.js` vérifie que :

- `tileset.json`, `manifest.json` et `buildings.b3dm` sont servis et que
  l'en-tête b3dm est valide ;
- le prototype charge le tileset par défaut, sans erreur JS ;
- le cadrage automatique amène la caméra à portée de la tuile et le contenu
  b3dm passe à l'état `READY` (aucune assertion sur la première frame) ;
- les captures avec le tileset affiché puis masqué diffèrent : une géométrie
  chargée mais rendue hors écran est ainsi détectée ;
- le manifeste décrit bien dix tours de 1 km, 4 km de haut (ratio 2), à
  5 000 m derrière le mur, alignées selon son azimut, pour 120 triangles ;
- le nombre de triangles sélectionnés par Cesium correspond au manifeste.

`tests/e2e/detailed-occlusion.spec.js` vérifie le câblage des options 1 et 2 :
recuisson du champ terrain au-delà du niveau 8 et mise à jour des horizon maps,
classement `tiles3D` des lignes de vue bloquées par les tours, disparition des
proxies quand le tileset est masqué **ou** quand la caméra quitte la vue, et
maintien des volumes détaillés quand `?tiles3d=0` désactive seulement l'occlusion
3D Tiles.

## Ancien générateur BDTOPO

`scripts/build-tiles3d-fixture.py` est conservé à titre historique. Il génère
2 000 bâtiments depuis le GeoPackage BDTOPO Express local et n'est plus utilisé
par le prototype. Il nécessite GDAL, Shapely, pyproj et la source IGN ; toute
réutilisation des données doit conserver les attributions et respecter la
licence IGN en vigueur. Ne pas l'exécuter sur `terrain/3dtiles` sans vouloir
remplacer le fixture fictif.
