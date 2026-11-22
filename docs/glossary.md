# Glossaire

| Terme                          | Définition                                                                                   |
| ------------------------------ | -------------------------------------------------------------------------------------------- |
| Senseur                        | Volume orienté calculé par `DetailedSensor`, ou l’un de ses types spécialisés                |
| `DetailedSensor`               | Senseur à motif arbitraire, bornes `zMin`/`zMax` et volume V calculé sur CPU                 |
| `DetailedSensor.conic()`       | Fabrique statique qui renvoie un senseur détaillé au motif circulaire autour de +Z           |
| `DetailedSensor.rectangular()` | Fabrique statique qui renvoie un senseur détaillé au motif issu d’une pyramide rectangulaire |
| V                              | Partie de l’espace entre `zMin` et `zMax`, dans le motif angulaire et non occultée           |
| BDV                            | Enveloppe englobante grossière de V, calculée sur CPU et jamais rendue                       |
| Origine (O)                    | Translation de `modelMatrix`, point de départ des faisceaux                                  |
| Axe Z                          | Troisième colonne de `modelMatrix` ; les bornes du volume sont projetées dessus              |
| `clock`                        | Azimut local, dans le plan X-Y depuis +X vers +Y                                             |
| Élévation                      | Angle depuis le plan X-Y vers +Z ; les contours doivent rester dans `]0, π/2[`               |
| Motif / contours               | Séries ordonnées de couples `(clock, élévation)` délimitant le domaine angulaire             |
| `zMin` / `zMax`                | Bornes du volume mesurées le long de l’axe +Z, pas des distances radiales                    |
| LOD                            | Résolution du maillage : `0` (128×32), `1` (64×16), `2` (32×8)                               |
| Occluder                       | Entité opaque ou surface qui arrête un faisceau avant sa cible                               |
| `OccluderRegistry`             | Registre des entités occultantes et de leurs versions                                        |
| Sampler                        | Fonction `(apexWC, directionWC, maximumRadius) => distance                                   | null` renvoyant le premier hit |
| Max-pyramid                    | Compression conservatrice d’un champ de hauteurs en niveaux de détail                        |
| Carte d’horizon                | Résumé par azimut de l’élévation et de la distance au point dominateur                       |
| Proxy 3D Tiles                 | Sphère englobante (ou OBB) d’une tuile chargée, indexée dans un BVH                          |
| `SensorManager`                | Gestionnaire de senseurs, d’occulteurs, de versions et du budget de calcul                   |
| `DetailedSensorGraphics`       | Propriétés déclaratives d’un senseur attaché à une `Entity`                                  |
| `DetailedSensorVisualizer`     | Synchronise les entités, crée les senseurs et pilote leurs volumes                           |
| `DetailedSensorVolume`         | Primitive qui affiche le maillage de V et son liseré                                         |
| `viewOf()`                     | Requête de visibilité synchrone dérivée du même volume V                                     |
| `occludedBy`                   | Premier occulteur d’une vue : `ellipsoid`, `entity`, `terrain` ou `tiles3D`                  |
| Distance le long du rayon      | Distance depuis l’origine du senseur jusqu’à la surface de V                                 |
| Ligne de visée                 | Segment entre l’origine du senseur et la cible, testé pour l’occlusion                       |
| `includeOccludedVolume`        | Option de `viewOf()` qui conserve les vues occultées                                         |
| `openSensor_sensor`            | Clé CZML du senseur porté par une entité (alias `openSensor_model`)                          |
| `openSensor_manager`           | Clé CZML de configuration globale du manager d’une collection                                |
