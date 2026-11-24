# G5 — protocole figé de requalification de la requête GPU

## Statut

Protocole gelé le 23 novembre 2026, avant toute lecture du gain G5. Il répond à
la décision de l’utilisateur de requalifier le gain net intégré sur la requête
avec rasterisation GPU. Aucun chiffre de gain n’est calculé dans ce document.

## Décisions gelées avant lecture

| Élément              | Valeur figée                                                                                    |
| -------------------- | ----------------------------------------------------------------------------------------------- |
| Baseline             | ancien contrat `DetailedSensor.viewOf()` synchrone, un rayon, commit `6543529` (`77c7cc8^`)     |
| API de baseline      | `sensor.viewOf(target, options)` ; il n’existait pas de `SensorManager.viewOf()` avant le lot 8 |
| Dénominateur du gain | médiane du coût propre de la requête, rendu Cesium maintenu actif mais exclu comme poste commun |
| Candidat             | rasterisation GPU de la requête exacte, sans option publique de résolution ni d’immersion       |
| Résolution interne   | 256 × 256, héritée de l’ADR-0017, non ajustable après lecture                                   |
| Scénario             | 500 senseurs, 1 cible, 1 occulteur, rendu Cesium actif                                          |
| Exécutions           | 3 mesures minimum, même navigateur, même GPU, même pilote, même canvas 1920 × 1080              |
| Matériel             | NVIDIA RTX 5060, renderer ANGLE/NVIDIA, WebGL 2, timer disponible, offload PRIME                |
| Logiciel exclu       | SwiftShader, llvmpipe et tout renderer logiciel : mesure rejetée                                |
| Exactitude           | critères G3 inchangés : 0 écart `hit`/`null`, 0 écart `occluded`, distance et angles NED        |
| Tolérance            | `max(1e-3 m, 1e-5 × distance)`, non rouverte                                                    |
| Assertions e2e       | aucune assertion de timing ni de contenu de première frame                                      |
| Revue visuelle       | seuil G4 arrêté et revue humaine conservés, indépendants de la lecture de gain                  |

## Périmètre de la comparaison

Le chemin de baseline est le dernier contrat public antérieur à l’ADR-0017. Il
calculait **un seul rayon** origine senseur → cible, avec lecture du snapshot
N-1 pour les 3D Tiles et `nearestGridCell()`. Sa résultante approximative est
documentée : 88 faux positifs de classification et 180 écarts de distance sur
une sonde de 484 cibles. Le candidat GPU calcule la visibilité par rasterisation
depuis l’origine du senseur, conformément à l’ADR-0017.

La comparaison n’est donc pas symétrique du point de vue sémantique : elle mesure
le coût du remplacement d’un chemin approximatif par un chemin exact. Ce fait est
archivé avec le résultat ; il n’est pas corrigé après coup. Le gain G5 est le
gain d’implémentation demandé, pas une preuve de supériorité fonctionnelle de
l’ancien contrat.

## Scénario de mesure

- cible : entité ellipsoïde de rayon 25 km, pour exercer réellement la
  rasterisation 256 × 256 ;
- occulteur : entité ellipsoïde de rayon 4 km interposée entre senseurs et cible ;
- senseurs : 500 faisceaux coniques distribués sur une grille locale, même
  position et même orientation pour la baseline et le candidat ;
- rendu : `viewer.render()` explicite, `requestRenderMode = false`, boucle de
  rendu Cesium active ; la latence de la Promise inclut les cessions
  `requestAnimationFrame` et est publiée comme temps mural, pas comme temps CPU
  occupé ;
- paliers secondaires : 1, 100, 400 et 500 senseurs, avec médiane, minimum et
  maximum des trois exécutions.

## Gain

Le gain est calculé uniquement après gel de la baseline et du dénominateur :

```text
gain = (médiane_baseline - médiane_candidat) / médiane_baseline × 100
```

Le seuil d’adoption reste **≥ 25 %**. Le rendu Cesium est actif dans les deux
scénarios mais n’entre pas dans le numérateur ni dans le dénominateur, suivant
la méthodologie du gain historique du POC. Un gain négatif est publié tel quel ;
il n’est pas compensé par le gain de 99,47 % du sampler isolé, qui porte sur un
autre poste et n’est pas transposable.

## Mesure de contrôle

La mesure CPU exacte actuelle de `manager.viewOf()` est conservée comme contrôle
de non-régression de latence. Elle n’est ni la baseline ni le dénominateur G5.
Le rapport `runs/query-benchmark-hardware.json` l’archive avec le renderer
NVIDIA et le canvas 1920 × 1080 ; il ne contient aucun verdict de gain.

## Validité d’un rapport

Un rapport G5 est recevable seulement si :

1. le renderer rapporté est matériel et ne contient ni `SwiftShader`, ni
   `llvmpipe`, ni `software` ;
2. WebGL 2 et le timer `EXT_disjoint_timer_query_webgl2` sont disponibles ;
3. canvas effectif 1920 × 1080 et `renderQuality: HIGH` ;
4. trois exécutions au minimum sont enregistrées ;
5. l’exactitude G3 est reverifiée sur le chemin GPU avant lecture du gain ;
6. aucune assertion e2e de timing ou de première frame n’est introduite.

## Résultats archivés (ajoutés après gel, sans modification du protocole)

La campagne a été exécutée sur RTX 5060, renderer ANGLE/NVIDIA, WebGL 2, canvas
1920 × 1080, trois exécutions par scénario. Les rapports sont distincts :

| Poste                              | Rapport                                        | Médiane à 500 senseurs  |
| ---------------------------------- | ---------------------------------------------- | ----------------------- |
| Baseline ancienne requête un-rayon | `runs/query-benchmark-baseline-hardware.json`  | 0,900 ms                |
| Contrôle CPU de la requête exacte  | `runs/query-benchmark-hardware.json`           | 5 565,300 ms            |
| Candidat GPU de la requête exacte  | `runs/query-benchmark-gpu-hardware.json`       | 5 911,800 ms            |
| Exactitude GPU (avant lecture)     | `runs/visibility-query-gpu-qualification.json` | 0 écart, 6 senseurs GPU |
| Verdict consolidé                  | `runs/g5-query-verdict.json`                   | seuil 25 % non atteint  |

Gain baseline → candidat : **−656 766,67 %**. Gain baseline → contrôle CPU :
**−618 266,67 %**. Delta du backend GPU par rapport au chemin CPU exact :
**−6,23 %**. Le backend GPU accélère la sélection conservative mais ajoute une
disparition, une synchronisation et un readback par senseur sans réduire le
nombre de pixels réellement vérifiés par le CPU : l'early-exit du chemin CPU
échantillonne déjà très peu de pixels. Le gain du sampler 3D Tiles isolé n'est
pas transposable.

Conformément à l'ADR-0018, le backend GPU reste **en attente** et n'est pas
activé par défaut. Le chemin CPU exact demeure la référence. Le drapeau interne
`_enableQueryRasterGpu` sert uniquement aux bancs et à la qualification ; il
n'existe aucune option publique correspondante.

## Requalification du 24 novembre avec rendu Cesium actif

Sur décision explicite de l'utilisateur, le protocole ci-dessus est rejoué sans
être modifié : mêmes scénarios, même résolution 256 × 256, même tolérance, même
seuil ≥ 25 % et même définition du coût propre (rendu actif mais exclu comme
poste commun). L'exactitude GPU est reverifiée avant lecture du gain : 12
scénarios, 6 senseurs GPU, 0 écart backend ni oracle.

| Poste                              | Médiane à 500 senseurs |
| ---------------------------------- | ---------------------- |
| Baseline ancienne requête un-rayon | 2,800 ms               |
| Contrôle CPU exact                 | 5 554,600 ms           |
| Candidat rasterisation GPU         | 5 882,800 ms           |

Le delta GPU/CPU est **−5,91 %** et le seuil de 25 % reste non atteint. La
médiane baseline diffère de la campagne initiale (0,900 ms) en raison d'une
distribution différente des trois exécutions, dont une valeur froide à
110,900 ms ; elle est publiée telle quelle, sans correction après lecture. Le
verdict négatif est donc confirmé, sans adoption du backend ni modification du
protocole. Voir la
[synthèse de requalification](runs/g5-query-verdict-render-active.md) et le
[rapport consolidé](runs/g5-query-verdict-render-active.json).

## Références

- [ADR-0015 — révision 1](../decisions/ADR-0015-contexte-gpu-independant-sensor-manager.md)
- [ADR-0017 — requête globale exacte](../decisions/ADR-0017-requete-visibilite-globale-exacte.md)
- [Qualification G3](visibility-query-qualification.md)
- [Dossier d’implémentation](../technical/poc-gpu-implementation-dossier.md)
