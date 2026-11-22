# ADR-0007 — Occlusion terrain et 3D Tiles dans le modèle P11

## Statut

Retenue le 20 novembre 2026 pour le lot P11.11 ; P11.11a, P11.11b, P11.11c et P11.11d livrés le même jour.
Complète [ADR-0006](ADR-0006-modele-senseur.md) et la
[spécification du modèle](../../technical/spec-modele-senseur.md § 11).

## Contexte

Le shader P9 teste le relief par ray-marching par fragment et `Cesium3DTileset.pick`
fait un ray-sphère sur le fragment de tuile. Transposés tels quels à 500
senseurs dont V est calculé sur CPU, ces deux chemins détruiraient le budget
temps : le coût dépendrait de la résolution du relief et du nombre de tuiles,
et le calcul serait dupliqué entre le maillage, `viewOf` et le liseré GPU.

Les événements disponibles sont `Globe.tileLoadProgressEvent` (longueur de file
uniquement), `Globe.terrainProviderChanged` (invalidation globale) et
`Cesium3DTileset.tileLoad`/`tileUnload` avec `tile.boundingSphere` (ciblage
direct). La documentation Cesium confirme que `Globe.getHeight` lit le terrain
rendu, tandis que `sampleTerrainMostDetailed` charge le niveau le plus fin :
aucun des deux ne doit être appelé par faisceau.

## Décision

### Terrain

1. Un champ de hauteurs CPU (`TerrainHeightField`) est compressé en une
   **max-pyramid** : chaque cellule d'un niveau stocke la hauteur maximale de
   ses enfants. Une cellule non échantillonnée reste inconnue ; aucune altitude
   n'est inventée. La pyramid est conservatrice : un niveau grossier ne peut
   pas sous-estimer le relief connu qu'il couvre.
2. Pour chaque senseur, une **horizon map** par azimut est construite une fois
   par version du terrain : elle stocke l'élévation maximale du relief et la
   distance au point dominateur. Un rayon est bloqué si son élévation est
   inférieure à l'horizon de son azimut, et la distance retournée est celle du
   dominateur. Le coût par faisceau devient constant.
3. Le résultat est exposé sous le contrat
   `(apexWC, directionWC, maximumRadius) => distance | null`, déjà accepté par
   `OcclusionMask` via `options.samplers`. `DetailedSensor.setTerrainSampler`
   injecte le même sampler dans le maillage (`update`) et dans `viewOf` ; une
   seule source de vérité pour le premier hit.
4. La carte d'horizon est encodée en texture (`u_maskTexture`) depuis P11.11c :
   rouge = élévation de l'horizon sur la plage de la carte, vert = distance au
   point dominateur, alpha = secteur connu. Le ray-marching terrain par fragment
   est désactivé dans la variante du shader utilisée par le nouveau modèle ; le
   GPU garde le premier hit exact et le liseré. Le cône legacy conserve sa
   variante à champ de hauteurs.

Référence algorithmique : max-pyramid de champ de hauteurs
([paper](https://pure.mpg.de/rest/items/item_1325622_5/component/file_3590464/content)),
complétée par le culling d'horizon hiérarchique
([BYU](https://scholarsarchive.byu.edu/cgi/viewcontent.cgi?article=2069&context=facpub),
[Bittner 2005](https://www.cg.tuwien.ac.at/research/publications/2005/bittner-2005-egsr/bittner-2005-egsr-Paper.pdf)).

### 3D Tiles

Les tuiles chargées sont indexées par des proxies conservatifs issus de
`tile.boundingSphere` (ou de l'OBB du contenu quand il est disponible). L'index
est interrogé une fois par cône et alimente le même contrat de sampler. Aucun
`pickFromRay` par faisceau. `tileUnload` retire le proxy, `tileLoad` l'ajoute ;
le registre est invalidé par version.

Référence Cesium :
[Cesium3DTileset.pick](https://github.com/CesiumGS/cesium/blob/main/packages/engine/Source/Scene/Cesium3DTileset.js),
[Globe](https://cesium.com/learn/cesiumjs/ref-doc/Globe.html).

## Découpage

- **P11.11a** — max-pyramid, horizon map et sampler terrain ; injection dans
  `OcclusionMask` et `DetailedSensor`.
- **P11.11b** — index de proxies 3D Tiles dans `SensorManager`.
- **P11.11c** — branchement GPU sur `u_maskTexture`, arrêt du ray-marching.
- **P11.11d** — validation visuelle, calibrage et benchmark 500 avec samplers
  actifs.

## Calibrage et validation (P11.11d)

Les seuils appliqués sont `tangencyEpsilon = 1e-3` (relatif au rayon de
sphère), `originTolerance = 1 m`, `horizonEpsilon = 1e-4 rad`,
`azimuthCount = 64` et `leafSize = 4` pour le BVH de proxies. Le terrain
n'invalide les senseurs qu'à `remaining === 0` sur `tileLoadProgressEvent`, plus
sur `terrainProviderChanged`. Les proxies 3D Tiles couvrent les tuiles déjà
chargées à l'attachement et suivent `tileLoad`/`tileUnload` ; aucun
`pickFromRay` par faisceau. Le détail et les chiffres sont en
[spec § 11.3](../../technical/spec-modele-senseur.md).

La validation visuelle isole un volume et compare le comptage de pixels avant
horizon, après injection de la carte, puis après désactivation du drapeau GPU :
368 840 → 134 138 → 368 840 pixels verts, sans changement de version du
maillage. Le benchmark GPU à 500 senseurs avec horizon terrain et 500 proxies
donne 106–112 ms/image contre 82–84 ms sans samplers sur la machine de test.

Un défaut de décodage de la texture a été corrigé pendant cette validation :
les octets encodés `1..255` sont normalisés par le GPU, et le shader doit les
ramener par `(texel * 255.0 - 1.0) / 254.0`. Auparavant, la distance au point
dominateur devenait négative et le liseré n'était jamais découpé.

## Conséquences

- Le maillage V, `viewOf` et le liseré partagent le même premier hit : plus de
  divergence entre requête CPU et rendu.
- Le terrain n'est plus échantillonné par faisceau : le coût ne dépend plus de
  la résolution du champ.
- Le calibrage et le périmètre des proxies sont désormais figés ; il reste la
  limite assumée d'une max-pyramid et de tuiles non chargées, documentée en
  spec § 11.3.
