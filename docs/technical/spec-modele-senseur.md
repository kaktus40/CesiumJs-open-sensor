# Spécification technique — Modèle de senseur détaillé

## Statut

Description du modèle implémenté par l’API actuelle : `DetailedSensor`,
`SensorManager`, `DetailedSensorVolume` et les types spécialisés. Le volume V est
calculé sur CPU puis envoyé à la primitive ; le shader assure le premier hit
exact et le liseré sur ce maillage.

## 1. Vocabulaire

| Terme                  | Définition                                                            |
| ---------------------- | --------------------------------------------------------------------- |
| **O**                  | Origine du senseur, translation de `modelMatrix` en coordonnées monde |
| **Z**                  | Axe principal, troisième colonne de `modelMatrix` normalisée          |
| **(clock, élévation)** | Couple angulaire décrivant une direction autour de `[OZ)`             |
| **zMin / zMax**        | Bornes du volume projetées sur Z (deux plans perpendiculaires à Z)    |
| **V**                  | Volume du senseur : entre ces plans, dans le motif, et non occulté    |
| **BDV**                | Enveloppe cylindrique grossière de V, calculée sur CPU, jamais rendue |
| **Faisceau**           | Direction discrète échantillonnée dans le motif, émise depuis O       |
| **Manager**            | `SensorManager` : occulteurs, booléens globaux, versions et budget    |

## 2. Repère local et convention angulaire

Le senseur porte une matrice `modelMatrix` : origine O, axe principal +Z.

- `clock` (azimut) : angle dans le plan X-Y, mesuré depuis +X vers +Y ;
- `élévation` : angle hors du plan X-Y vers +Z, `0` = plan X-Y, `π/2` = axe Z.

Direction locale d’un faisceau, avec `θ = clock` et `β = élévation` :

```
d(θ, β) = (cos β · cos θ, cos β · sin θ, sin β)
```

Les contours passés à `createSensorPattern()` utilisent des élévations
strictement comprises entre `0` et `π/2`. Les types spécialisés reçoivent des
demi-angles depuis +Z (`outerHalfAngle`, `outerHalfAngle`/`innerHalfAngle`,
`xHalfAngle`/`yHalfAngle`) et les convertissent en élévation :

```
élévation_bord = π/2 − demiAngle
```

## 3. Définition d’un senseur

### 3.1 Motifs

```ts
patterns: Array<Array<{ clock: number; elevation: number }>>;
```

- chaque série forme un contour fermé : interpolation entre couples
  consécutifs, puis fermeture du dernier vers le premier ;
- plusieurs contours décrivent des lobes disjoints ;
- le motif est calculé sur CPU et sert au maillage de V comme à l’échantillonnage
  des faisceaux.

`DetailedSensor` accepte `pattern` (issu de `createSensorPattern`) ou le
raccourci `conic: { elevationMin, elevationMax }`.

### 3.2 Bornes projetées

`zMin ≥ 0` et `zMax > zMin` sont des coordonnées le long de Z. Pour un faisceau
d’élévation `β` :

```
t_Z = Z / sin β        // distance depuis O jusqu’au plan z = Z
r_Z = Z / tan β        // distance radiale à l’axe à ce plan
```

Un faisceau à `β = 0` reste dans le plan X-Y et n’atteint pas un plan `zMin > 0`.
Le rayon de la BDV est piloté par l’élévation **minimale** du motif.

```
V = { O + t·d(θ,β) | (θ,β) ∈ motif,
                     zMin ≤ t·sin β ≤ zMax,
                     t ≤ tPremier(θ,β) }
```

`tPremier` est la distance au premier occulteur, ou `+∞` si le faisceau n’est
jamais arrêté.

### 3.3 Types spécialisés

| Construction                          | Motif                                                                                                                                |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `DetailedSensor.conic(options)`       | Bande circulaire autour de Z, définie par `outerHalfAngle` et `innerHalfAngle`                                                       |
| `DetailedSensor.rectangular(options)` | Projection angulaire d’une pyramide à base rectangulaire, définie par `xHalfAngle`, `yHalfAngle` et `samplesPerSide` (16 par défaut) |
| `new DetailedSensor(options)`         | Motif arbitraire fourni par l’application                                                                                            |

Les deux fabriques statiques construisent le motif à partir des demi-angles
fournis depuis +Z et appliquent la même validation que le senseur de base. Les
types spécialisés utilisés en interne ne font pas partie de l’API publique.

Dans tous les cas, `zMax` est obligatoire ; `maximumRadius` est accepté comme
passerelle et converti en `zMax`.

## 4. BDV et accélération

La BDV est un cylindre aligné sur Z, centré sur O :

```
rayon  R = zMax / tan(βmin)   // plafonné par `maximumRadius`
étendue z ∈ [zMin − ε, zMax + ε]
```

Elle n’est jamais rendue. Elle sert à la sélection des occulteurs et à la
priorité d’affichage. Le test rapide avec une entité transforme sa sphère
englobante dans le repère du senseur, puis vérifie
`sqrt(x² + y²) < R + r` et le recouvrement des intervalles Z.

Le calcul s’appuie sur :

1. une **grille spatiale uniforme** (`createSpatialHashGrid`) pour la passe
   grossière ; les objets couvrant trop de cellules sont retournés
   systématiquement ;
2. un **filtre cylindre/sphère** (`filterCandidates`) ;
3. un **BVH** (`createAabbTree`) visité « plus proche d’abord » pour la passe de
   premier hit ;
4. `segmentOccluderExcludingTangent` pour rejeter les contacts rasants
   (`tangencyEpsilon`, défaut `1e-3`, relatif au rayon de la sphère).

## 5. Calcul de V

`DetailedSensor.update(budgetMs)` avance le balayage des faisceaux là où il
s’était arrêté, puis construit le maillage. Tant que toutes les directions ne
sont pas traitées, aucun maillage partiel n’est publié. Un `SensorManager`
répartit le travail sur plusieurs frames avec un budget de 2 ms par défaut.

| LOD | Grille (clock × élévation) | Directions | Usage                            |
| --- | -------------------------- | ---------- | -------------------------------- |
| 2   | `32 × 8`                   | 256        | volumes éloignés, première passe |
| 1   | `64 × 16`                  | 1 024      | affinage des volumes visibles    |
| 0   | `128 × 32`                 | 4 096      | senseur prioritaire, contour fin |

Le maillage comprend les surfaces latérales découpées et les calottes aux plans
`zMin` / `zMax`. `getMeshVersion()` permet à `DetailedSensorVolume` de ne
reconstruire la primitive que lorsque la géométrie change.

Les versions externes (`entities`, `terrain`, `tiles3D`, `ellipsoid`) sont
déclarées par le manager via `sensor.setVersions()`. Toute variation invalide V
; il n’y a pas de recalcul systématique à chaque frame.

## 6. Manager

- Plusieurs `SensorManager` peuvent coexister ; un senseur n’appartient qu’à
  l’un d’eux. `addSensor()` lève une erreur en cas de double appartenance.
- Trois booléens globaux pilotent l’occlusion : `ellipsoid` (défaut `true`),
  `terrain` (défaut `false`), `tiles3D` (défaut `false`).
- Les entités occultantes sont enregistrées explicitement avec
  `addOccluder()` ; les exclusions sont propres à chaque senseur
  (`addSensor(sensor, { excludedEntities })`) et comparées par référence.
- `setCamera()` ne fixe que l’ordre des recalculs : les requêtes restent
  globales.
- `attachGlobe()` et `attachTileset()` abonnent le manager aux événements
  publics Cesium ; `notifyTerrainChanged()` et `notifyTiles3DChanged()` font
  varier les versions, éventuellement limitées à une sphère de zone.

## 7. Occlusion

### 7.1 Entités

`OccluderRegistry` convertit les graphismes volumiques opaques en descripteurs
monde (`box`, `ellipsoid`, `cylinder`, `plane`, `wall`, `corridor`, `polygon`,
`polylineVolume`, `model`). Les modèles sont approchés par la boîte englobante
de leur glTF. Les entités translucides, les contours seuls et les entités
porteuses d’un senseur sont filtrés.

### 7.2 Terrain

Le relief n’est pas échantillonné par faisceau :

1. un champ de hauteurs est préparé (`bakeTerrainHeightField` ou source
   applicative) ;
2. `createMaxPyramid()` le compresse en niveaux conservatifs (hauteur maximale
   par cellule) ;
3. `buildTerrainHorizonMap(pyramid, origin, options)` réduit la pyramid en une
   carte par azimut : élévation de l’horizon et distance au point dominateur ;
4. `createTerrainFirstHitSampler(map)` expose le contrat de sampler.

Les cellules non échantillonnées restent inconnues (`NaN`) et n’inventent pas
d’horizon. `TERRAIN_OCCLUSION_DEFAULTS` fixe `azimuthCount` à 64,
`originTolerance` à 1 m et `horizonEpsilon` à `1e-4` rad. Le senseur reçoit le
sampler via `setTerrainSampler()` ; la même carte est encodée dans
`u_maskTexture` par `encodeTerrainHorizonTexture()` pour le rendu.

### 7.3 3D Tiles

Les tuiles chargées fournissent une sphère englobante (`boundingSphere`, puis
`contentBoundingVolume.boundingSphere`, puis OBB du contenu quand disponible).
`createTiles3DProxyIndex()` les indexe dans un BVH de feuille 4
(`TILES3D_OCCLUSION_DEFAULTS.leafSize`). `createTiles3DFirstHitSampler()` expose
le même contrat que le terrain. `tileLoad` / `tileUnload` alimentent l’index via
`attachTileset()` ; `tileVisible` peut être synchronisé avec
`syncTiles3DVisibility(tile, visible)`. Aucun `pickFromRay` n’est lancé par
faisceau.

### 7.4 Une seule source de vérité

Les samplers terrain et 3D Tiles, les descripteurs d’entités et le test
ellipsoïde sont combinés dans la même passe de premier hit.
`DetailedSensor.update()` (maillage) et `DetailedSensor.viewOf()` (requête)
réutilisent ce résultat. Le shader de `DetailedSensorVolume` trace le liseré au
premier bloqueur sur la même géométrie.

## 8. CZML

| Clé                                            | Portée             | Contenu                                                                                    |
| ---------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------ |
| `openSensor_sensor` (alias `openSensor_model`) | Entité porteuse    | Type, angles, `zMin`/`zMax`, `contours`, `lod`, couleurs, `managerId`, `excludedEntityIds` |
| `openSensor_manager`                           | Collection entière | Booléens `ellipsoid`, `terrain`, `tiles3D`                                                 |

Les valeurs scalaires acceptent les intervalles CZML ; les tableaux sont
affectés directement. `initialize()` enregistre les updaters et le visualizer
avant le chargement. Le détail des champs figure dans
[le schéma CZML](../api/czml-schema.md).

## 9. Limites assumées

- Le relief n’est décrit que par le champ échantillonné fourni à la max-pyramid
  ; un relief plus fin peut passer entre deux cellules.
- Les proxies 3D Tiles ne couvrent que les tuiles vivantes dans le cache.
- Le LOD pilote la résolution du calcul CPU, pas la qualité de rendu du shader.
- Les requêtes de visibilité ne sont pas cullées par la caméra.
- Le producteur de V détecte WebGPU → WebGL2 → CPU en interne, avec publication
  CPU obligatoire et aucun buffer partagé avec Cesium. Le rendu Cesium reste en
  WebGL 2 et le POC measure-only n’est pas adopté comme optimisation.

## 10. Performance et qualité GPU

Le budget CPU reste le seul budget garanti : `DetailedSensor.update(budgetMs)`
avance le balayage par tranches de 2 ms par frame et ne publie aucun maillage
partiel. Le maillage est mis en cache et `getMeshVersion()` évite de reconstruire
la primitive sans changement de géométrie.

Le coût GPU n’est pas encore borné. Chaque `DetailedSensorVolume` ajoute un
`Primitive` translucide distinct, donc un draw par senseur ; le fragment shader
teste jusqu’à 8 occulteurs et lit la carte d’horizon une seconde fois quand le
liseré est actif. Le culling de Cesium s’applique aux volumes. Le mode `AUTO`
de `renderQuality` adapte désormais la qualité du liseré et le nombre
d’occulteurs GPU à la surface écran du volume, sans modifier le modèle V ; voir
la section 12.

## 11. Calibrage de l’occlusion

### 11.1 Terrain

`createMaxPyramid()` compresse le champ de hauteurs en niveaux conservatifs, puis
`buildTerrainHorizonMap()` réduit chaque azimut à une élévation d’horizon et à la
distance du point dominateur. `TERRAIN_OCCLUSION_DEFAULTS` fixe `azimuthCount`
à 64, `originTolerance` à 1 m et `horizonEpsilon` à `1e-4` rad. Une cellule non
échantillonnée reste inconnue (`NaN`) et n’invente pas d’horizon. Le terrain
n’invalide les senseurs qu’à `remaining === 0` sur `tileLoadProgressEvent`, plus
sur `terrainProviderChanged`.

### 11.2 3D Tiles

Les proxies conservatifs (sphère englobante, OBB du contenu) sont indexés dans
un BVH de feuille 4 (`TILES3D_OCCLUSION_DEFAULTS.leafSize`). L’index suit
`tileLoad` / `tileUnload` et ne couvre que les tuiles vivantes dans le cache.
Aucun `pickFromRay` n’est lancé par faisceau.

### 11.3 Constantes et validation

Le test de tangence utilise `tangencyEpsilon = 1e-3`, relatif au rayon de la
sphère. La carte d’horizon est encodée sur octets `1..255` ; le shader ramène les
texels normalisés par `(texel * 255.0 - 1.0) / 254.0` avant de les comparer.
Cette réciprocité est couverte par un test unitaire.

La validation visuelle isole un volume et compare le comptage de pixels verts
avant horizon, avec la carte injectée, puis avec le drapeau GPU désactivé :
368 840 → 134 138 → 368 840 pixels, sans changement de `getMeshVersion()`. Le
benchmark à 500 senseurs avec horizon terrain et 500 proxies 3D Tiles donne
106–112 ms/image contre 82–84 ms sans samplers. Ces chiffres proviennent de
Chromium headless avec SwiftShader : ils décrivent une tendance relative, pas un
GPU matériel.

## 12. Budget rendu et qualité (lot P12)

Le périmètre est fixé par
[l’ADR-0008](../decisions/ADR-0008-budget-rendu-500-senseurs.md). L’outillage
P12.0 et le mode de rendu P12.1 sont livrés ; la qualification matérielle a eu
lieu le 21 novembre 2026 et le budget GPU est figé à 557 ms/image pour 500
volumes `HIGH` dans le scénario de référence.

1. **P12.0 — qualifier le banc (fait).** Trois exécutions recevables sur RTX 5060
   et Chrome 158, en WebGL 2 à 1920×1080 avec timer GPU, enregistrent le renderer,
   le navigateur, la résolution, la médiane et le pire résultat. La scène de base
   coûte 0,43 ms, 500 volumes nus `HIGH` 557,00 ms et 500 volumes avec samplers
   487,27 ms. L’hypothèse de départ d’au plus 16 ms est écartée : le budget
   retenu est 557 ms/image, comme référence de non-régression du scénario dense.
2. **P12.1 — distinguer LOD et qualité de rendu (livré).** L’option
   `renderQuality` (`RENDER_QUALITY.HIGH` par défaut, `RENDER_QUALITY.AUTO`)
   n’agit que sur les uniforms et l’activation du `Primitive`. `HIGH` conserve
   le liseré et la carte d’horizon exacts. `AUTO` supprime le liseré et plafonne
   à 4 les occulteurs GPU des volumes dont le rayon de BDV projeté fait moins de
   8 pixels ; sans caméra perspective ni canvas, aucun volume n’est dégradé. Le
   mode ne modifie ni `sensor.lod`, ni `sensorSignature`, ni `getMeshVersion()`,
   ni `u_volumeAlpha` : il ne relance pas le budget CPU de 2 ms et ne recrée pas
   la primitive. `viewOf()` continue d’utiliser le V CPU exact dans les deux
   modes.
3. **P12.2 — supprimer les travaux inutiles (livré).** Aucun draw
   quand `showVolume` et `showIntersection` sont tous deux faux ; réencodage du
   lot d’occulteurs seulement sur changement de version, avec `u_occluderCount`
   remis à zéro
   quand la liste devient vide ; partage de la texture d’horizon limité aux maps
   bit-à-bit identiques (même origine, même base, même portée, mêmes octets).
   Ces optimisations sont transparentes : le maillage, la signature et les
   uniforms de visibilité restent inchangés. Mesurées avant/après sur le banc
   qualifié, elles n'apportent **aucun gain mesurable** dans le scénario dense,
   qui n'exerce aucun des trois leviers ; voir
   [`p12.2-handoff.md`](../performance/p12.2-handoff.md).
4. **P12.3 — mesurer et documenter (livré).** Le benchmark e2e
   distingue `HIGH` et `AUTO` et enregistre le mode, le nombre de volumes
   réellement dégradés et des mesures séparées par poste, sans assertion dépendante
   du timing ni du contenu de la première frame. Pour exercer le chemin dégradé,
   le banc fournit aux volumes une caméra de référence éloignée réservée à
   l’heuristique de priorité ; le rendu réel reste identique. Un test de
   destruction/recréation vérifie que textures et primitives sont libérés. Le
   budget est figé dans l’ADR-0008 et la matrice de compatibilité au vu des
   trois exécutions matérielles.

Hors périmètre P12 : le batching/instancing, un LOD adaptatif piloté par
`sensor.lod` (qui invaliderait V et la signature du senseur) et un sampler 3D
Tiles GPU (le contrat de l’ADR-0007 reste CPU).

Critères d’acceptation rappelés : aucun volume ni liseré derrière un mur opaque,
liseré coupé net au bord, préparation inférieure à 5 ms par frame pour 100
volumes et 8 occulteurs, et suite complète verte.
