# ADR-0006 — Modèle senseur V / BDV et manager M

## Statut

Cadrée le 20 novembre 2026 et implémentée sur la branche `open-sensor/bootstrap`
(21 novembre 2026). Le suivi des `EntityCollection` évolue vers un mode explicite
et optionnel défini dans [ADR-0009](ADR-0009-collections-entites.md) ; le reste
de la décision reste en vigueur. Spécification complète :
[spec-modele-senseur.md](../technical/spec-modele-senseur.md).

## Contexte

Le modèle issu des lots P0 à P10 (commit `66faf01`) définit un senseur par une
demi-angle circulaire et une portée maximale radiale. Le découpage par
occulteurs est fait dans le fragment shader (uniforms analytiques, masque CPU
encodé en texture, ligne de vue terrain par fragment) ; `getSensorsSeeing`
constitue un chemin CPU distinct. Il n'y a ni contour arbitraire, ni borne
`zMin`, ni enveloppe de filtrage, ni recalcul piloté par les changements
d'occulteurs.

L'utilisateur souhaite recadrer la bibliothèque sur un modèle où le volume V
est **calculé sur CPU puis envoyé comme maillage**, et où un manager M central
fournit à chaque senseur les occulteurs pertinents.

## Décision

### Modèle de senseur

- Origine **O**, axe de projection **Z**, motif angulaire par séries de couples
  `(clock, élévation)` selon la convention du senseur personnalisé CesiumGS.
- `clock` dans le plan `X-Y` depuis `+X` vers `+Y` ; élévation mesurée depuis
  le plan perpendiculaire à Z vers `+Z`.
- Bornes **zMin / zMax** projetées sur Z (deux plans ⊥ Z), pas radiales.
- **V** = volume dans le motif et entre les deux plans, **arrêté au premier
  occulteur** sur chaque faisceau ; les rayons rasants et non bloqués
  atteignent `zMax`.
- V est calculé sur CPU et transmis comme maillage, **de manière paresseuse et
  mise en cache** (uniquement pour les senseurs dont une version d'occulteur a
  changé). Le senseur expose une bascule `showVolume` / `showIntersection`,
  aucun point de contour.
- **Architecture hybride retenue (20 nov. 2026)** : CPU pour le registre, la
  BDV, les candidats et le maillage V ; GPU pour le premier hit exact et le
  liseré (shader P9 conservé). **500 senseurs en scène, affichage progressif**
  par lots ordonnés selon la priorité BDV, avec trois LOD (`32 × 8`, `64 × 16`,
  `128 × 32`) et un budget temps par frame (2 ms proposés).

### BDV

Enveloppe **CPU grossière**, jamais rendue. Cylindre aligné sur Z, rayon
`zMax / tan(élévation minimale)` plafonné, étendue `[zMin, zMax]`. Deux usages
: intersection rapide avec les bounding boxes des occulteurs (passe 1) et
culling écran pour la priorité de rendu. Les requêtes de visibilité restent
globales.

### Manager M

- Plusieurs managers possibles ; un senseur appartient à un seul ; `throw
Error` sur double appartenance.
- Registre central avec trois booléens globaux **ellipsoïde, terrain, 3D Tiles**
  et ajout/retrait **explicite** des entités occultantes (références `Entity`).
- Liste privée d'exclusions par senseur, par références `Entity`.
- API entièrement revue (breaking) : suppression de `occlusionMode` et des
  options de shader/masque ; redéfinition du schéma CZML à venir.

### Calcul et recalcul

- Passe 1 : filtrage `BDV` ↔ bounding boxes, tri par distance, regroupement des
  faisceaux. Le terrain reste toujours candidat (pas de boîte stable) ; les 3D
  Tiles utilisent la `boundingSphere` de leurs tuiles.
- Passe 2 : arrêt au premier occulteur touché, contact tangent non bloquant.
- Recalcul piloté par versions et événements, jamais à chaque frame :
  - entités : `propertyChanged` → version, invalidation des BDV ancienne et
    nouvelle ;
  - terrain : `Globe.tileLoadProgressEvent` ne donne que la longueur de la file,
    pas de zone — un cache grossier de hauteurs par empreinte de BDV construit
    un « rectangle sale » et ne recalcule que les senseurs concernés ;
    `terrainProviderChanged` invalide tout ;
  - 3D Tiles : `tileLoad` / `tileUnload` fournissent `tile.boundingSphere`, ce
    qui permet un ciblage direct par intersection avec la BDV ;
  - ellipsoïde : statique.

### Feuille de route

Senseur détaillé → conique → rectangulaire → CZML, avec héritage des
propriétés communes comme dans le legacy. Aucune implémentation dans ce lot.

## Conséquences

### Positives

- Une seule source de vérité pour le volume (V calculé sur CPU), partagée par
  le rendu et, après unification, les requêtes ; le shader P9 ne fait qu'affiner
  le contour, il ne décide pas de la portée du volume.
- Filtrage grossier peu coûteux via une BDV cylindrique.
- Recalcul ciblé : le raffinement progressif du terrain et le chargement des
  3D Tiles ne provoquent qu'un nombre limité de recalculs de V.

### Négatives / risques

- Rupture complète de l'API `SensorSystem`, des visualizers et du schéma CZML
  (`openSensor_occlusion`) : migration à documenter.
- Coût CPU du calcul de V : les résolutions des LOD et le budget temps par
  frame restent à mesurer sur 500 senseurs.
- Convention d'élévation à confirmer : le `cone` legacy de `Cesium.Spherical`
  est mesuré depuis +Z (`π/2 − élévation`), ce qui diffère du choix « depuis
  le plan perpendiculaire » ; une conversion explicite est nécessaire.
- Aucun événement public Cesium ne donne la zone terrain raffinée : le ciblage
  repose sur un cache grossier de hauteurs, avec un risque de manquer une
  crête étroite.

## Alternatives écartées

- Découpage par fragment seul (P8/P9) : V reste implicite et non exposé ; il est
  conservé ici uniquement pour affiner le contour du maillage CPU.
- Calcul entièrement GPU (déplacement des sommets au premier hit dans un vertex
  shader) : déplace le coût vers chaque frame et rend le contour dépendant de la
  résolution de la grille ; option de repli si le cache CPU ne suffit pas.
- Affichage simultané de tous les volumes en LOD fin : incompatible avec le
  budget frame à 500 senseurs ; l'affichage progressif par priorité est retenu.
- BDV fruste exacte ou trapèze avec axes de séparation : plus précis, mais plus
  complexe que le cylindre pour une passe grossière.
- Recalcul à chaque frame : coût CPU permanent, même sans changement.
- Suivi automatique des `EntityCollection` : l'enregistrement explicite est
  retenu pour rendre le registre prévisible. Évolution explicite du 21 novembre
  2026 : `attachEntityCollection()` / `detachEntityCollection()` permettent un
  suivi **opt-in** sans changer le comportement par défaut ; voir
  [ADR-0009](ADR-0009-collections-entites.md).
- Booléens par senseur : les trois booléens sont globaux au manager.

## Références

- [Spécification technique](../technical/spec-modele-senseur.md)
- [ADR-0002 — occlusion](ADR-0002-occlusion.md) (remplacé pour le rendu par ce
  modèle)
- `node_modules/cesium/Source/Cesium.d.ts` : `Globe.tileLoadProgressEvent`,
  `Globe.terrainProviderChanged`, `Cesium3DTileset.tileLoad`, `tileUnload`,
  `loadProgress`, `allTilesLoaded`, `Cesium3DTile.boundingSphere`.
- `Build/Unminified/CesiumSensors.js` : convention `clock` / `cone` de
  `CustomSensorVolume`.
