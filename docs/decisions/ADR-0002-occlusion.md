# ADR-0002 — Modèle d’occlusion depuis l’origine du senseur

## Statut

Accepté pour le prototype. Rendu du cône : uniforms analytiques puis masque
d’occlusion (P8) ; l’atlas de profondeur reste réservé aux modèles 3D.

## Contexte

Une profondeur produite depuis la caméra ne représente pas la visibilité d’un point depuis un satellite. Le plugin doit simuler une ligne de visée de senseur :

```text
origine du senseur → objet opaque → point observé
```

## Décision fonctionnelle

L’occlusion sera calculée depuis l’origine du senseur, et non uniquement depuis la caméra principale.

Les modes publics initiaux seront :

```text
NONE
ELLIPSOID
SCENE
```

`SCENE` sera le mode par défaut et inclura l’ellipsoïde, le terrain et les objets opaques de la scène.

### Arbitrages du 17 novembre 2026

- terrain et 3D Tiles échantillonnés de façon **synchrone**
  (`scene.sampleHeight`) : une tuile non chargée n’occulte pas ;
- modèles `entity.model` **inclus** via la boîte englobante de leur glTF
  (`GltfBounds`) : aucun faux positif tant que les bornes manquent, les coins
  vides de la boîte étant l’approximation assumée ;
- occluders découverts **automatiquement** dans la `EntityCollection` transmise
  au manager, avec filtre par défaut (senseurs, cible, translucides, points,
  billboards, labels, polylignes) ;
- rendu du cône par **atlas de profondeur par senseur** ; l’accès à une
  profondeur rendue depuis une caméra de senseur reste à établir (spike
  P7.5a), les uniforms analytiques n’étant qu’un repli ;
- `sampleHeightMostDetailed` reste hors périmètre par défaut.

### Amendement du 18 novembre 2026 — rendu du cône

L’atlas de profondeur par senseur n’est plus la cible du rendu pour les entités
fermées : le spike P7.5a a montré qu’il exigerait de détourner
`scene._view.sceneFramebuffer` et une passe profondeur→couleur maison, deux
internes non stables. Le rendu du cône passe par :

1. **option A** — uniforms bornés d’occluders analytiques (boîte orientée,
   cylindre, ellipsoïde, plan) testés par fragment sur le rayon
   apex→fragment, plafond 16 par défaut ;
2. **option B** — masque d’occlusion par cône (grille sphérique, distance du
   premier bloqueur) au-delà du plafond ou en qualité haute.

Le liseré devient la frontière du volume réellement bloqué (ellipsoïde +
occluders) et n’est plus limité à l’ellipsoïde. Les `model` y entrent par leur
boîte englobante ; les 3D Tiles et le terrain demandent le masque B (P8.6).
L’atlas de profondeur ne servirait plus qu’à une silhouette exacte.

### Amendement du 18 novembre 2026 — masque à deux passes

Le masque d’occlusion ne se réduit pas à une distance par direction : chaque
cellule porte aussi **l’index du bloqueur**. Côté CPU, il identifie la
silhouette qui coupe le cône ; côté rendu, il permettra de tester
analytiquement le seul candidat désigné, donc d’obtenir un contour exact pour
les formes analytiques.

La précision du contour vient d’une **seconde passe** qui sous-divise
uniquement les cellules de frontière, plutôt que d’une grille uniformément fine.
Deux règles en découlent :

1. la passe grossière reste conservatrice : un fragment qu’elle déclare bloqué
   l’est aussi pour la passe fine ;
2. la passe fine ne peut que retirer de l’occlusion, jamais en ajouter, sinon
   le liseré et la requête divergent.

Une « hitbox » par entité — un maillage proxy dédié à l’occlusion — est
écartée : ce serait une troisième géométrie à maintenir, qui dérive du glTF et
peut contredire la requête. Le raffinement des modèles reste le re-test des
triangles réels de leur glTF après un hit de la boîte englobante, côté requête
seulement.

Plan, contrats et critères :
[occlusion de scène dans le shader du cône](../technical/p8-occlusion-shader.md).

## Occluders inclus

- ellipsoïde de la scène ;
- terrain ;
- bâtiments et modèles opaques ;
- 3D Tiles opaques ;
- primitives opaques ;
- point clouds opaques ;
- entités Cesium fermées ou extrudées (`box`, `ellipsoid`, `cylinder`, `plane`,
  `wall`, `corridor`, `polygon`, `polylineVolume`) et modèles via leur volume
  englobant, à l’exclusion de l’entité qui porte le senseur et de la cible de
  la requête.

Le plan de mise en œuvre, la répartition entre tests analytiques CPU et
échantillonnage/profondeur, ainsi que les phases sont décrits dans
[Occlusion des senseurs par les entités](../technical/occlusion-entites.md).

## Occluders exclus

- imagery layers ;
- atmosphère ;
- nuages et particules ;
- objets translucides ;
- autres senseurs.

## Décision technique provisoire

Le prototype évaluera une représentation GPU rasterisée depuis les senseurs. Avec 400 à 500 senseurs, il devra mutualiser les ressources et utiliser une résolution/fréquence adaptatives.

La précision attendue est géométriquement correcte selon la ligne de visée, mais limitée par la résolution de la représentation GPU.

## Chargement incomplet

L’ellipsoïde est toujours appliqué. Le terrain et les modèles sont intégrés progressivement lorsque leur profondeur est disponible. Un objet non chargé ne sera pas considéré artificiellement comme occluder.

## Hors périmètre

- propagation électromagnétique complète ;
- diffraction ;
- interférences ;
- pénétration des matériaux ;
- atténuation physique dans la première version.
