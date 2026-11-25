# Qualification G3 — requête de visibilité globale

> **Commandes historiques.** Les aliases `qualify:query` et `qualify:query:gpu`
> ont été retirés de `package.json`. Les scripts `scripts/qualify-query.mjs` et
> `scripts/qualify-query-gpu.mjs` subsistent et s'invoquent directement via
> `node scripts/...` ; ce rapport reste une archive de la campagne close.

## Statut

Porte G3 qualifiée le 23 novembre 2026. La qualification de référence est CPU et
analytique, sans navigateur ni mesure de temps : son critère est exclusivement
l’exactitude de `SensorManager.viewOf()` face à un oracle indépendant. Le backend
GPU interne, non adopté (ADR-0018), fait l’objet d’une qualification distincte
en navigateur, également sans mesure de temps.

- Script : `scripts/qualify-visibility-query.mjs`
- Oracle : `scripts/visibility-query-oracle.mjs`
- Spec : `Specs/VisibilityQueryQualificationSpec.js`
- Rapport : [`runs/visibility-query-qualification.json`](runs/visibility-query-qualification.json)
- Script GPU : `scripts/qualify-query-gpu.mjs` → `npm run qualify:query:gpu`
- Rapport GPU : [`runs/visibility-query-gpu-qualification.json`](runs/visibility-query-gpu-qualification.json)
- Décision : [ADR-0017](../decisions/ADR-0017-requete-visibilite-globale-exacte.md)

## Commande

```bash
npm run qualify:query
```

La résolution de l’oracle peut être fixée avec `OPEN_SENSOR_QUERY_ORACLE_SIZE`
(défaut : 512). Le chemin de production reste figé à 256 × 256
(`VIEW_RASTER_SIZE`) : aucune option publique ne le modifie.

## Protocole

L’oracle reconstruit séparément le contexte de requête, l’appartenance au
volume, le test d’occlusion, l’intersection des facettes et les composantes NED.
Il réutilise uniquement les primitives géométriques partagées et
`_firstHitInfo()` comme oracle exact des occulteurs. Deux comparaisons sont
effectuées :

1. **Implémentation** : requête publique contre oracle à 256 × 256, sur les
   douze scénarios ;
2. **Convergence** : rasterisation oracle à 256 × 256 contre rasterisation à
   512 × 512, sur les mêmes scénarios.

Les scénarios couvrent la cible ponctuelle (dégagée, occultée par une entité,
par le relief, par les 3D Tiles), l’occultation ellipsoidique, les facettes
analytiques (boîte, ellipsoïde, cylindre, plan) et les facettes triangulées d’un
mur, y compris un mur fin servant au test de convergence.

## Critère et tolérance

Le critère G3 reste celui de l’ADR-0015 révision 1 :

- zéro désaccord `hit` / `null` ;
- zéro désaccord d’état `occluded` ;
- distance cible → origine du senseur dans `max(1e-3 m, 1e-5 × distance)` ;
- angles NED identiques à `1e-9` près.

La tolérance n’est pas rouverte. `beamDistance` (origine → point d’intersection
de facette) est comparé en diagnostic, sans critère supplémentaire.

## Résultats

| Métrique                           | Valeur     |
| ---------------------------------- | ---------- |
| Scénarios                          | 12         |
| Senseurs                           | 12         |
| Comparaisons                       | 12         |
| Écarts d’implémentation            | 0          |
| Écarts d’échantillonnage 256 → 512 | 0          |
| Erreur distance maximale           | 0,000000 m |
| Écart `beamDistance` maximal       | 0,000000 m |

Verdict : **implémentation OK**, **convergence OK**.

La résolution interne de 256 × 256 n’est pas modifiée. Si un scénario futur
révèle une divergence de convergence, elle sera traitée par une révision de
l’ADR-0017, pas par un ajustement de la résolution après lecture des résultats.

## Limites

- La qualification de référence est CPU et analytique : elle ne couvre ni le
  rendu Cesium, ni la revue visuelle, ni le gain intégré à 500 senseurs (portes
  G4 et G5).
- Les modèles glTF restent approchés par leur boîte englobante, comme prévu par
  l’ADR-0017 § 4.
- Le maillage V conserve le snapshot N-1 : la requête ne consomme jamais le
  lecteur GPU et n’écrit aucun état de rendu.

## Qualification du backend GPU interne (ADR-0018)

Le backend GPU reste en attente après l’échec de G5, mais son exactitude a été
vérifiée avant toute lecture du gain. La page `prototype/gpu-qualification.html`
rejoue les douze scénarios G3 et compare trois chemins : le backend GPU activé
par le drapeau interne, le même chemin forcé en CPU, et l’oracle indépendant.
Le runner `scripts/qualify-query-gpu.mjs` impose le mode matériel, rejette un
renderer logiciel et n’enregistre aucune mesure de temps.

| Métrique                               | Valeur                  |
| -------------------------------------- | ----------------------- |
| Scénarios                              | 12                      |
| Scénarios avec contexte WebGL2         | 7                       |
| Senseurs réellement traités par le GPU | 6                       |
| Écarts GPU/CPU                         | 0                       |
| Écarts GPU/oracle                      | 0                       |
| Renderer                               | ANGLE / NVIDIA RTX 5060 |

Verdict : **exactitude GPU OK**, sans adoption pour autant. Le backend n’est pas
exposé publiquement, n’est pas activé par défaut et n’utilise pas le lecteur GPU
du maillage V. Le gain G5 étant négatif, il reste en attente conformément à
l’ADR-0018.
