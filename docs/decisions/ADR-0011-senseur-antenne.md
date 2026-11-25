# ADR-0011 — Senseur à lobes d’antenne téléphonique

## Statut

Cadrée le 22 novembre 2026, amendée le 24 novembre 2026 pour ajouter le type
omnidirectionnel `omni`. **Implémentée le 24 novembre 2026** : `DetailedSensor.antenna()`
et `DetailedSensor.omni()` exposent les deux fabriques, avec les discriminants
`type: "antenna"` / `"omni"` et la migration témoin du premier pylône. Le modèle
binaire, le repère et le pipeline V restent inchangés.

## Contexte

Le prototype modélise aujourd’hui chaque secteur de pylône par un cône unique
pointé vers le centre du disque, avec une tolérance d’azimut aléatoire de ±10°
(`prototype/simulation.js`). Cette approximation ne représente ni la forme
120° × 65° d’un secteur cellulaire, ni ses lobes secondaires, ni son rapport
avant/arrière.

Le moteur de volumes détaillés peut déjà exprimer des lobes disjoints :
`createSensorPattern()` accepte plusieurs contours et `contains()` en fait
l’union. Les fabriques `DetailedSensor.conic()` / `rectangular()` restent la
seule surface publique, avec des types spécialisés internes. Le schéma CZML
canonique est `openSensor_sensor` (alias `openSensor_model`), décrit dans
[le schéma](../api/czml-schema.md).

## Décision

### Surface publique

- Deux fabriques statiques sont ajoutées : `DetailedSensor.antenna(options)`
  pour les secteurs à lobes et `DetailedSensor.omni(options)` pour les
  émetteurs omnidirectionnels.
- Les types concrets `AntennaDetailedSensor` et `OmniDetailedSensor` sont
  **internes** à `src/core/SensorTypes.js`, comme `ConicDetailedSensor` et
  `RectangularDetailedSensor`. Ils ne sont ni exportés ni documentés comme
  classes publiques.
- Les types discriminants sont `"antenna"` et `"omni"` dans
  `DetailedSensorGraphics`, dans le registre des fabriques CZML et dans les
  diagnostics. Le pipeline V, `viewOf()`, `SensorManager`, les samplers et le
  rendu ne changent pas.

### Repère et orientation

- Le repère local reste celui du modèle V : **+Z est l’axe du lobe principal**
  après orientation ; `clock` est mesuré dans le plan X-Y depuis +X vers +Y et
  l’élévation depuis ce plan vers +Z.
- `azimuth` et `tilt` sont des angles en radians qui orientent +Z lorsque
  l’appelant ne fournit pas de `modelMatrix` :
  - `azimuth` : rotation autour de +Z, depuis +X vers +Y ;
  - `tilt` : élévation de l’axe au-dessus du plan X-Y local, dans
    `(0, π/2)`. Une inclinaison négative courante (« downtilt ») s’exprime
    donc par un `modelMatrix` fourni par l’entité, ou par `π/2 + tilt` selon la
    convention de l’appelant ; l’implémentation documentera explicitement ce
    choix dans la JSDoc.
- Quand un `modelMatrix` est fourni — cas normal du chemin `Entity` / CZML — il
  est prioritaire : `azimuth` et `tilt` ne sont alors que des métadonnées
  descriptives. Cela évite toute double application de l’orientation.

### Géométrie des lobes

Paramètres de la fabrique, tous en radians sauf les compteurs :

| Paramètre             | Défaut             | Rôle                                                      |
| --------------------- | ------------------ | --------------------------------------------------------- |
| `horizontalHalfAngle` | `π/3` (60°)        | Demi-largeur azimuthale du lobe principal (120° en plein) |
| `verticalHalfAngle`   | `32,5°` en radians | Demi-largeur verticale du lobe principal (65° en plein)   |
| `sideLobeCount`       | `1`                | Nombre de paires de lobes secondaires de part et d’autre  |
| `sideLobeRatio`       | `0.35`             | Réduction angulaire de chaque lobe secondaire             |
| `frontToBackRatio`    | `0.25`             | Réduction angulaire du lobe arrière                       |
| `azimuth`             | `0`                | Azimut de l’axe quand `modelMatrix` est absent            |
| `tilt`                | `π/2 − 5°`         | Élévation de l’axe quand `modelMatrix` est absent         |
| `zMin`, `zMax`        | `0`, obligatoire   | Bornes projetées sur Z, inchangées                        |

- Le lobe principal est un contour rectangulaire en `(clock, élévation)`,
  centré sur +Z après orientation, borné en élévation par
  `π/2 − verticalHalfAngle` et `π/2 − ε`.
- Les lobes secondaires sont des contours plus étroits, placés de part et
  d’autre du lobe principal ; le lobe arrière est centré sur `clock + π`.
- `sideLobeRatio` et `frontToBackRatio` sont des **rapports de dimension
  géométrique**, pas des gains radioélectriques. Le volume V reste binaire :
  aucun champ de puissance, ni niveau dB, n’est introduit dans le modèle.
- Les validations reprennent celles des autres fabriques : angles strictement
  positifs et bornés, `zMax > zMin`, `zMax` ou `maximumRadius` obligatoire,
  erreurs explicites sinon.

### Émetteurs omnidirectionnels

Le type `omni` représente un émetteur à couverture azimutale complète, comme une
radio ou tout émetteur sans secteur. Il partage le repère, le pipeline V et
`viewOf()` du type `antenna`, sans introduire de gain ni de lobes secondaires.

- Le motif est une bande de clocks couvrant `[0, 2π]` et d’élévations couvrant
  `(0, verticalHalfAngle]` autour du plan X-Y. Le défaut est `π/6` (30°), soit
  une ouverture verticale de 60°.
- Le seul paramètre géométrique est `verticalHalfAngle`, dans `(0, π/2)`. Les
  bornes `zMin` / `zMax` et la passerelle `maximumRadius` restent inchangées.
- `modelMatrix` reste prioritaire ; `azimuth` et `tilt`, s’ils sont fournis, ne
  sont que des métadonnées descriptives.
- Aucune inférence n’est ajoutée : le type `omni` doit être explicite dans
  `DetailedSensorGraphics` et dans le paquet CZML, afin de ne pas entrer en
  conflit avec l’inférence `verticalHalfAngle → antenna`.

### CZML et types

- La clé reste `openSensor_sensor` / `openSensor_model`. Aucune clé concurrente
  `openSensor_antennaSensor` n’est créée.
- `type: "antenna"` et `type: "omni"` sont acceptés explicitement. En inférence,
  la présence de `horizontalHalfAngle` ou `verticalHalfAngle` conduit au type
  `antenna`, après la priorité donnée à `contours` (`detailed`) et à
  `xHalfAngle`/`yHalfAngle` (`rectangular`). Le type `omni` reste explicite.
- `docs/api/czml-schema.md` et la table des types de `DetailedSensorGraphics`
  seront mis à jour lors de l’implémentation.

### Migration du prototype

- `prototype/simulation.js` passera d’un cône ±10° par pylône à un jeu de
  secteurs `antenna`, d’abord sur un pylône témoin puis sur un sous-ensemble.
- Les champs `azimuthDeg`, `tiltDeg` et `sensorAimingToleranceDeg` resteront
  des entrées UI ; ils alimenteront le `modelMatrix`/les métadonnées, sans
  devenir des paramètres publics supplémentaires.
- La comparaison portera sur les requêtes `viewOf()` et sur les captures issues
  du [protocole visuel](../validation-visuelle.md), pas sur une assertion de
  timing.

## Conséquences

### Positives

- Un seul concept de secteur, réutilisable par le prototype, le CZML et les
  tests, sans empilement de cônes calibrés à la main.
- Aucune spécialisation publique supplémentaire : la surface reste une fabrique
  statique et un discriminant de type.
- Les lobes étant des contours, ils traversent inchangés `samplePattern()`,
  la BDV, le calcul de V, les requêtes et le rendu.

### Négatives / risques

- Le modèle binaire ne peut pas exprimer un gain réel : le rapport avant/arrière
  n’est qu’une réduction angulaire et ne doit pas être présenté comme une
  directivité radio.
- La convention `tilt` / `modelMatrix` doit être documentée très explicitement
  pour éviter une double orientation dans les intégrations Entity.
- Les contours supplémentaires augmentent le nombre de cellules de grille
  échantillonnées ; l’impact sera mesuré avec `npm run benchmark:cpu` avant
  toute optimisation.

## Alternatives écartées

- Continuer à empiler des cônes dans le prototype : approximation grossière,
  aucun lobe secondaire, paramètres non réutilisables.
- Exposer `AntennaDetailedSensor` comme classe publique : rupture du modèle
  retenu pour `conic()` / `rectangular()`.
- Introduire une amplitude par lobe dans V : changerait la sémantique binaire
  du volume et de `viewOf()`.
- Créer une clé CZML dédiée : fragmentation du schéma déjà arrêté.

## Références

- [ADR-0006 — modèle senseur V / BDV et manager M](ADR-0006-modele-senseur.md)
- [ADR-0003 — schéma CZML](ADR-0003-czml-schema.md), remplacé en pratique par
  [le schéma courant](../api/czml-schema.md)
- [Spécification du modèle](../technical/spec-modele-senseur.md)
- [TODO — §5.3](../TODO.md)
