# Coût des requêtes de visibilité

## Statut

Document relatif à `DetailedSensor.viewOf()` dans l’API actuelle. La requête et
le maillage partagent le même calcul de premier hit : le coût dépend du motif,
du nombre d’occulteurs candidats et des samplers injectés, pas du rendu.

## Objectif

Mesurer le coût d’une requête de visibilité en fonction du nombre de senseurs,
de la complexité des motifs et des occluders actifs.

## Configuration de référence

- Cible : 1, 100, 400 et 500 senseurs.
- Scène : `Specs/fixtures/benchmark-500.czml`, régénéré avec la clé actuelle
  `openSensor_sensor` : 500 satellites animés, chacun avec un senseur conique.
- Navigateur : Chromium / Brave, WebGL 2.
- Chaque appel : une cible (Entity ou point) interrogée sur tous les senseurs.

## Scénarios

1. 1, 100, 400 et 500 senseurs, un appel ;
2. 500 senseurs, appels répétés (réutilisation du cache de passe 1) ;
3. 100 senseurs avec 10, 100 et 1 000 occluders d’entités ;
4. motif détaillé à plusieurs contours, LOD `0`, `1` et `2` ;
5. sampler terrain injecté avec carte d’horizon 64 secteurs ;
6. proxies 3D Tiles actifs, 10 à 500 tuiles visibles ;
7. appels à 10 Hz pendant 10 secondes, avec et sans `manager.update()`.

## Données à enregistrer

- nombre de senseurs effectivement interrogés ;
- temps CPU total par appel (ms) et par senseur (µs) ;
- temps par phase : résolution cible, transformation locale, appartenance à V,
  recherche du premier hit, test ellipsoïde ;
- nombre d’occulteurs candidats après la passe 1 ;
- nombre de senseurs ignorés (`show: false`, position indisponible) ;
- variation de `sensor.getMeshVersion()` et d’invalidation entre les appels ;
- FPS pendant une session d’appels ;
- mémoire GPU et nombre de `Primitive` créés ;
- erreurs de création de senseur.

## Critères de suivi

- Un appel sur 500 senseurs doit rester très inférieur au budget frame de 16 ms.
- Le coût doit croître de façon linéaire avec le nombre de senseurs et avec le
  nombre d’occluders candidats.
- Aucune fuite mémoire après 1 000 appels consécutifs, avec ou sans
  destruction/recréation des volumes.
- Le budget CPU de 2 ms de `SensorManager.update()` est mesuré séparément du
  coût des requêtes : il ne doit pas être imputé à `viewOf()`.

## Optimisations en place

| Mécanisme                        | Effet                                                                  |
| -------------------------------- | ---------------------------------------------------------------------- |
| Cache de passe 1 (`_ensureScan`) | La grille spatiale et le BVH ne sont pas reconstruits à chaque requête |
| Grille spatiale puis BVH         | Seuls les occulteurs proches de la BDV sont testés                     |
| Carte d’horizon terrain          | Coût par faisceau constant, indépendant de la résolution du champ      |
| BVH de proxies 3D Tiles          | Une requête par faisceau, sans pick par tuile                          |
| Versionnage                      | Recalcul de V uniquement quand une source d’occlusion change           |

## Règles

- Aucune optimisation ne doit exclure un senseur d’une requête pour une raison
  de caméra : `setCamera()` ne pilote que l’ordre de `manager.update()`.
- Le calcul CPU et le shader doivent rester cohérents : `viewOf()` et `update()`
  utilisent le même premier hit.
- Les benchmarks sont exécutés au moins trois fois après stabilisation de la
  scène ; la médiane et le pire résultat sont consignés.
- Tout changement d’algorithme compare coût **et** précision, pas seulement FPS.
- Les mesures GPU sous Chromium headless + SwiftShader sont des tendances
  relatives et ne qualifient pas un GPU matériel.
