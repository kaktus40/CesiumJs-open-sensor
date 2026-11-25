# Spécification d’implémentation — senseur à lobes d’antenne

Document de travail du 24 novembre 2026. Il précise **comment** implémenter
[ADR-0011](../decisions/ADR-0011-senseur-antenne.md), amendée le même jour pour
ajouter le type `omni`. L’ADR amendée reste la source de vérité : ses paramètres,
son repère et son périmètre ne sont pas modifiés ici.

## 1. Périmètre et sémantique

Le senseur `antenna` produit un **volume binaire** : l’union de contours dans le
plan `(clock, élévation)`. Il n’introduit ni gain, ni dB, ni directivité, ni
champ de puissance. Les paramètres `sideLobeRatio` et `frontToBackRatio` sont
des **facteurs de rétrécissement angulaire**, pas des rapports radioélectriques.

Le travail de référence ([3GPP TR 38.901](https://www.3gpp.org/dynareport/38901.htm)
table 7.3-1, repris par [Sionna](https://nvlabs.github.io/sionna/_modules/sionna/phy/channel/tr38901/antenna.html)
et [pycraf](https://github.com/bwinkel/pycraf/blob/master/pycraf/antenna/imt.py)),
l’[ITU-R F.1336-5](https://www.itu.int/rec/R-REC-F.1336-5-201901-I/en) et les
fiches constructeurs ([CommScope](https://commscope.com/product-type/antennas/base-station-antennas-equipment/base-station-antennas/itemffvv-65b-r2-hg),
[BBT](https://www.bbtantennas.com/article/how-to-read-an-antenna-datasheet.html))
décrivent des motifs de gain continus. Ils servent ici de **repère de vocabulaire**,
pas de modèle à recopier.

À retenir de cette recherche :

- les 120° d’un site à trois secteurs sont une découpe géographique, tandis que
  la largeur à −3 dB d’une antenne secteur macro est typiquement de 65° en
  azimut ;
- la largeur verticale à −3 dB d’un panneau réel est beaucoup plus étroite
  (souvent 6° à 16°) que les 65° de l’ADR : les valeurs de l’ADR sont donc une
  **enveloppe géométrique illustrative**, pas une largeur radio ;
- un rapport avant/arrière de 25 dB correspond à une puissance arrière de
  l’ordre de 1/316, sans rapport avec le facteur géométrique `0,25` ;
- les inclinaisons mécanique et électrique sont des rotations du motif ; ici
  elles sont portées par `modelMatrix`, conformément à l’ADR.

## 2. Surface publique

Deux fabriques sont ajoutées : `DetailedSensor.antenna(options)` pour les
secteurs à lobes et `DetailedSensor.omni(options)` pour les émetteurs
omnidirectionnels. Les types concrets `AntennaDetailedSensor` et
`OmniDetailedSensor` restent internes à `src/core/SensorTypes.js` et ne sont pas
exportés par `src/index.js`. Les discriminants `"antenna"` et `"omni"` sont
acceptés par `DetailedSensorGraphics`, `SensorFactory`, le registre CZML et les
diagnostics. Aucune clé CZML concurrente n’est créée.

Paramètres, tous en radians sauf les compteurs :

| Paramètre             | Défaut             | Validation                         |
| --------------------- | ------------------ | ---------------------------------- |
| `horizontalHalfAngle` | `π/3`              | `(0, π/2)`                         |
| `verticalHalfAngle`   | `32,5°` en radians | `(0, π/2)`                         |
| `sideLobeCount`       | `1`                | entier `>= 0`                      |
| `sideLobeRatio`       | `0,35`             | `(0, 1)`                           |
| `frontToBackRatio`    | `0,25`             | `(0, 1)`                           |
| `azimuth`             | `0`                | fini ; métadonnée si `modelMatrix` |
| `tilt`                | `π/2 − 5°`         | `(0, π/2)` ; idem                  |
| `zMin`, `zMax`        | `0`, obligatoire   | `zMax > zMin` ou `maximumRadius`   |

La passerelle `maximumRadius → zMax` et le message d’erreur des autres fabriques
sont conservés.

Le type `omni` n’ajoute qu’un paramètre géométrique : `verticalHalfAngle`, par
défaut `π/6` (30°), validé dans `(0, π/2)`. `zMin`, `zMax`, `maximumRadius`,
`azimuth` et `tilt` conservent la même sémantique ; `modelMatrix` reste prioritaire.
Aucune inférence n’est ajoutée pour `omni` : le discriminant doit être explicite,
sinon un `verticalHalfAngle` seul continue de conduire à `antenna`.

## 3. Repère et orientation

`clock` est mesuré dans le plan X-Y depuis +X vers +Y ; l’élévation est mesurée
depuis ce plan vers +Z. Le domaine autorisé par `createSensorPattern()` est
`élévation ∈ (0, π/2)`, la borne haute utilisée étant `TOP_ELEVATION = π/2 − 1e-6`.

`modelMatrix` est prioritaire. Quand il est absent, la fabrique construit une
rotation qui mappe +Z sur la direction `(cos τ cos α, cos τ sin α, sin τ)` avec
`α = azimuth` et `τ = tilt`. La base locale est :

- `e1 = (-sin α, cos α, 0)` ;
- `e3 = (cos τ cos α, cos τ sin α, sin τ)` ;
- `e2 = e3 × e1 = (-sin τ cos α, -sin τ sin α, cos τ)`.

La matrice est assemblée en colonnes `[e1, e2, e3, translation]`. `tilt` est une
élévation positive ; un downtilt négatif est exprimé par l’appelant soit via un
`modelMatrix`, soit via `π/2 + tilt` avec sa propre convention. Les JSDoc de
`DetailedSensor.antenna()` et `DetailedSensor.omni()` devront le dire
explicitement.

## 4. Géométrie des lobes

Notations : `h = horizontalHalfAngle`, `v = verticalHalfAngle`, `r_s = sideLobeRatio`,
`r_b = frontToBackRatio`, `ε = 1e-3` rad (gap géométrique), `TOP = π/2 − 1e-6`.

Chaque lobe est un rectangle fermé en `(clock, élévation)` :

- largeur angulaire `w` ;
- élévation basse `π/2 − vLobe` ;
- élévation haute `TOP`.

Le lobe principal a `w = h`, `vLobe = v` et son centre de clock vaut `0`.
Les lobes secondaires, pour `i = 1..sideLobeCount`, ont une **largeur constante**
`w_s = h × r_s` et une ouverture verticale `v_s = v × r_s`. Leurs centres valent
`±(h + i × ε + (2 × i − 1) × w_s)`. Le lobe arrière a `w = h × r_b`,
`vLobe = v × r_b` et son centre vaut `π`.

Cette règle est celle qui reste la plus fidèle à un diagramme réel sans devenir
complexe : les lobes secondaires d’une antenne ont des largeurs comparables et
des niveaux plus faibles, plutôt qu’une largeur qui décroît géométriquement.
Un modèle continu de type 3GPP serait plus exact, mais imposerait de seuiller un
gain en dB puis d’extraire des courbes de niveau : cela dépasserait le contrat
binaire de l’ADR et rendrait les tests beaucoup plus lourds. Le `ε = 1e-3` rad
n’est qu’un écart numérique entre contours, pas une distance physique.

Le nombre de contours est donc `1 + 2 × sideLobeCount + 1`. Pour gérer le wrap
à `2π`, tout contour dont l’intervalle de clock sort de `[0, 2π]` est émis une
seconde fois, translaté de `+2π` ou `−2π`. `viewOf()` fournissant un clock dans
`[0, 2π)`, cette duplication garantit que les lobes centrés sur `0` sont
effectivement atteignables.

Aucun contour ne peut toucher les bornes `0` ou `π/2` de l’élévation. Les
rapports sont strictement inférieurs à `1`, donc `vLobe < v < π/2` et la borne
basse reste dans `(0, π/2)`.

## 5. Géométrie omnidirectionnelle

Le type `omni` utilise un seul contour : la bande de clocks `[0, 2π]` et
d’élévations `[ε_polaire, verticalHalfAngle]`, avec `ε_polaire = 1e-6`. Ce choix
représente un émetteur dont le rayonnement est horizontal : il couvre tout
l’azimut et reste dans un plan incliné de ±30° autour de XY par défaut. La borne
haute `π/2` n’est jamais atteinte, ce qui respecte `createSensorPattern()`.

Aucun lobe secondaire ni lobe arrière n’est généré. Le motif est donc plus
simple que celui de `antenna` et traverse inchangé `samplePattern()`, la BDV,
`viewOf()` et le rendu. `modelMatrix` n’est construit depuis `azimuth` et `tilt`
que s’il est absent, exactement comme pour `antenna`.

## 6. Intégration

- `SensorTypes.js` : ajouter `AntennaDetailedSensor` et `OmniDetailedSensor`,
  la génération des contours et la matrice de repli ; ne pas exporter les classes.
- `DetailedSensor.js` : ajouter `DetailedSensor.antenna()`,
  `DetailedSensor.omni()` et leurs JSDoc.
- `SensorFactory.js` : ajouter `ANTENNA` et `OMNI` aux types, inférer `antenna`
  après `contours` et `xHalfAngle`/`yHalfAngle`, exiger `omni` explicitement,
  lire les champs, étendre `sensorSignature()`.
- `DetailedSensorGraphics.js` : propriétés, table des types, `PROPERTY_NAMES`.
- `czml.js` : clés numériques dans `SENSOR_KEYS` / `SENSOR_NUMBER_KEYS`, sans
  nouvelle clé de paquet.
- Aucune modification de `SensorPattern.js`, `SensorBounds.js`,
  `SensorManager.js`, `SensorCompute*`, `DetailedSensorVolume.js` ni des shaders.

## 7. Vérification

Les tests unitaires couvrent : nombre et forme des contours, appartenance dans
chaque lobe et rejet entre lobes, bornes d’élévation, priorité de `modelMatrix`,
passerelle `maximumRadius`, maillage et version, inférence CZML, signature et
reconstruction du visualizer.

La migration du prototype se limite d’abord à un pylône témoin, puis à un
sous-ensemble ; `azimuthDeg`, `tiltDeg` et `sensorAimingToleranceDeg` restent
des entrées UI. La comparaison porte sur `viewOf()` et les captures, sans
assertion de timing. Le test e2e `prototype.spec.js` passe intégralement
(10/10) avec le pylône témoin au type `antenna`.

`npm run benchmark:cpu` est exécuté avant toute optimisation éventuelle, comme
le demande l’ADR. Le volet measure-only ajouté au script compare les trois
fabriques à origine, repère, portée et occulteurs identiques
([cpu-sensor-types.json](../performance/runs/cpu-sensor-types.json)). Médianes
sur 3 répétitions : à 100 senseurs, 95,8 ms pour `conic`, 82,4 ms pour
`antenna` et 45,8 ms pour `omni` ; à 500 senseurs, 452,9 ms, 372,3 ms et
215,5 ms. Aucune optimisation n’est engagée et ces chiffres ne sont pas une
métrique de qualité visuelle.

## 8. Choix figés

La largeur verticale de 65° est conservée telle quelle : la réduire constituerait
une révision formelle de l’ADR-0011 et n’est pas engagée. Les facteurs de lobes
reçoivent une sémantique géométrique explicite, sans prétendre reproduire un
rapport avant/arrière radioélectrique. Les lobes secondaires gardent une largeur
constante et restent disjoints du lobe principal et entre eux. Le type `omni`
reste explicite, avec une bande d’horizon de 30° par défaut, afin de ne pas
modifier l’inférence historique de `verticalHalfAngle` vers `antenna`.

## 9. Prototype dédié et matériau d’atténuation r²

`prototype/antennes.html` est une page autonome : elle construit les senseurs via
`DetailedSensor.antenna()` et `DetailedSensor.omni()`, publie leur maillage dans
une primitive Cesium dédiée et expose des contrôles d’azimut, d’inclinaison, de
demi-angles, de nombre de lobes secondaires et de rayon de référence `r0`.
`prototype/index.html` devient la page récapitulative qui indexe ce prototype,
la scène pylônes déplacée sous `prototype/pylones.html`, la scène minimale et les
deux pages du producteur de V.

Le matériau du prototype est un shader local : l’alpha du volume suit
`alpha(r) = alpha₀ / (1 + (r / r0)²)`, avec `r` reconstruit entre la position du
fragment et l’origine du senseur en espace-oeil. Cette loi est **visuelle** :
elle ne modifie ni le résultat de `viewOf()`, ni la géométrie publiée, ni le
shader de production. Le bouton d’atténuation et le curseur `r0` pilotent les
uniformes sans recalculer le maillage ; les autres contrôles reconstruisent le
senseur. Trois repères à `r0`, `2·r0` et `3·r0` rendent la décroissance lisible.

Le prototype est measure-only : aucun fichier de `src/` n’est touché, aucune ADR
n’est rouverte, aucune campagne GPU n’est rejouée. Le test e2e
`tests/e2e/antennes.spec.js` couvre l’index, la loi r², les uniformes, le
basculement `omni` et le maintien de `viewOf()` (7/7 après R2).
