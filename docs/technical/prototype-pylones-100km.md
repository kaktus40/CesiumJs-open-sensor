# Prototype — pylônes télécom dans un disque de 100 km

## Objectif

Démontrer la visibilité et l’occlusion de senseurs coniques à l’échelle d’un
réseau télécom : des pylônes, un faisceau par pylône et une cible centrale,
avec un mur qui coupe une partie des lignes de vue.

Le prototype remplace le benchmark de 500 satellites utilisé pendant la phase
de correction du rendu. Le nombre de pylônes est réglable et vaut 100 par
défaut.

## Scène

- Centre du disque : `(-75, 40)`, rayon 100 km.
- 100 pylônes par défaut, à 300 m du sol, répartis uniformément en surface
  (`r = R * sqrt(U)`).
- Un senseur de 120° par pylône, soit 100 senseurs pour 100 pylônes. Il vise
  le centre du disque à ±10° et il est incliné de +5° ou −5° par rapport à
  l’horizon.
- Portée des senseurs : 25 km, angle d’ouverture total de 120°
  (`outerHalfAngle = π / 3`).
- Le premier pylône sert de témoin de migration : son volume utilise
  `type: "antenna"` avec `horizontalHalfAngle = π / 3`,
  `verticalHalfAngle = 32,5°` et un couple de lobes secondaires. Les 99 autres
  restent au type `conic`. `azimuthDeg`, `tiltDeg` et la tolérance de ±10°
  demeurent des entrées d’interface pour tous les pylônes.
- Cible centrale : carré de 15 m de côté et 10 m de haut.
- Cible rectangle substituable par dessin à l’écran ou par
  `applyRectangleFromEnu()`.
- Mur d’occlusion : 150 km de long, 200 m d’épaisseur et 500 m de
  haut, placé à 1,2 km du centre et orienté tangentiellement au disque sur
  l’azimut qui maximise le nombre de lignes de vue bloquées.

La génération est déterministe (graine `20261117`) pour que les tests et les
captures soient reproductibles.

## Choix du nombre de pylônes

Le champ `Pylônes` de la barre d’outils accepte une valeur entre 1 et 1000.
Le bouton `Régénérer` recharge la scène avec ce nombre, ou la touche `Entrée`
depuis le champ. Le nombre est aussi lisible dans l’URL :

```text
/prototype/pylones.html?pylons=200
```

Chaque pylône porte un senseur : 100 pylônes donnent 100 senseurs.
Les valeurs hors bornes sont ramenées dans l’intervalle, et une valeur absente
ou invalide utilise le nombre par défaut.

## Placement des pylônes

Le groupe de radios « Placement des pylônes » (ou l’URL `?mode=behind-wall`)
place tous les pylônes derrière le mur, du point de vue de la cible centrale :
seuls les pylônes dont le segment pylône→cible traverse la boîte du mur sont
retenus. Le mur est d’abord placé avec la génération « partout », puis les
pylônes sont filtrés dans un rayon de 25 km pour garder un taux d’acceptation
raisonnable.

Avec 100 pylônes, les 100 senseurs sont dans le volume et tous occultés par le
mur ; mur désactivé, les 100 sont dégagés.

## Requête de visibilité

Le bouton `Query cible` appelle `runQuery()`, qui dérive chaque vue de
`DetailedSensor.viewOf(target, { includeOccludedVolume: true })`. C'est le même
volume V que celui affiché par `DetailedSensorVolume`, avec les samplers
d'horizon du terrain et les proxies des tuiles 3D visibles.

Quatre origines d'occlusion sont distinguées via `occludedBy.kind` :

- **ellipsoïde** : le segment origine→cible traverse l'ellipsoïde de référence ;
- **mur** : le segment traverse l'entité occultante enregistrée sur le manager ;
- **relief** : l'horizon du terrain coupe la ligne de vue ;
- **3D Tiles** : un proxy de tuile visible coupe la ligne de vue.

La requête vérifie également que la cible est bien à l’intérieur du motif et des
bornes `zMin`/`zMax` du senseur. Une cible au-delà de la portée est exclue.

Résultat de référence sur la cible carrée avec 100 pylônes et le mur actif :

| Mesure                    | Valeur |
| ------------------------- | ------ |
| Senseurs dans le volume   | 11     |
| Lignes de vue dégagées    | 4      |
| Occultés par le mur       | 6      |
| Occultés par l’ellipsoïde | 0      |

Mur désactivé : 11 lignes de vue dégagées. En mode « derrière le mur » (100
pylônes), 98 senseurs sont occultés mur ON et 100 dégagés mur OFF.

L'occlusion est calculée par la bibliothèque à partir des descripteurs
d'occluders du `SensorManager`, sans test géométrique dans le prototype. Le
placement « derrière le mur » utilise encore la géométrie ENU de
`simulation.js`, d'où un écart possible au bord du mur entre le placement et la
requête.

Les compteurs varient avec le nombre de pylônes choisi ; seuls les pylônes
suffisamment proches du centre et orientés vers lui peuvent voir la cible.

## Contrôles

- `Pylônes` + `Régénérer` : choisit le nombre de pylônes et recharge la scène ;
- `Vue disque` : vue d’ensemble du disque et des pylônes ;
- `Vue cible` : approche sur le carré central ;
- `Vue occlusion` : caméra oblique au-dessus du mur, faisceaux visibles ;
- `Mur : ON/OFF` : affiche ou masque le mur et met à jour le comptage ;
- `Faisceaux : ON/OFF` : masque les volumes détaillés pour alléger la scène ;
- `Dessiner rectangle` : remplace la cible carrée par un rectangle tracé ;
- `Cible carrée 15 m` : restaure la cible initiale.

## Liseré d’occlusion

Le prototype utilise le liseré du volume détaillé (`showIntersection`,
`intersectionColor`, `intersectionWidth`) : l’intersection du volume avec le
premier bloqueur est calculée dans le fragment shader partagé, sans géométrie
CPU. Il se règle de façon déclarative via `DetailedSensorGraphics`, ou en
direct sur le senseur pour un simple changement d'uniform sans reconstruction.

Le fragment shader coupe le volume **et** le liseré au premier bloqueur
rencontré sur le rayon sommet → fragment : occluders analytiques du manager,
carte d’horizon du terrain uploadée sur `u_maskTexture`, et proxies des tuiles
3D visibles. Un fragment situé derrière le mur, derrière une crête ou derrière
un bâtiment est éliminé. Le liseré rase ainsi l’obstacle au lieu de le traverser.

La requête compte toujours les lignes de vue bloquées par le mur
(`buildingOccluded`) ; le liseré est une visualisation, pas une source de
vérité pour `viewOf()`.

## Tests

- `Specs/PrototypeSimulationSpec.js` : génération des pylônes et des senseurs,
  nombre demandé, normalisation des bornes, déterminisme, senseur unique par
  pylône, visée à ±10°, tilt ±5°, placement du mur et intersection
  segment/boîte orientée.
- `tests/e2e/prototype.spec.js` : génération, choix du nombre de pylônes par URL
  et par l’interface, orientation des axes, cible, mur, requête avec bascule,
  placement partout / derrière le mur, rectangle, shader et cycle de vie.
- `tests/e2e/sensor-rendering.spec.js` : tests pixels et picking isolés des
  primitives et des entités du prototype.

## Limites

- L’occlusion du mur est une approximation par boîte orientée dans le repère
  ENU ; elle ne remplace pas une passe de profondeur 3D.
- Le relief vient du tileset quantized-mesh local et les bâtiments du fixture
  3D Tiles fictif : aucun service externe n'est requis, y compris sous
  SwiftShader.
- La validation visuelle finale dans Chrome/Firefox graphiques reste à faire :
  vue disque, vue cible, vue occlusion, bascule du mur et rectangle.

## Fichiers

- `prototype/simulation.js` : génération et géométrie pure ;
- `prototype/main.js` : scène Cesium, entités, caméra, requête et API de test ;
- `prototype/pylones.html`, `prototype/style.css` : interface ;
- `src/core/DetailedSensor.js` : `viewOf()`, source de `inVolume`, `occluded`
  et `distance`.
