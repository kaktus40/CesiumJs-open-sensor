# POC GPU d’occlusion — impact sur les ADR

> Document de cadrage du 23 novembre 2026, produit dans le worktree isolé
> `poc-gpu-occlusion` avant tout shader. Il inventorie les ADR à réévaluer au vu
> du changement d’orientation : pipeline WebGL2 complet (broad phase, kernels par
> type d’occluder, synthèse `min(t)`, construction de V), `viewOf()` révisable,
> asynchronisme acceptable et critères d’adoption révisables dans le POC.
>
> Ce document ne modifie aucune ADR. Il propose un statut POC, qui ne devient
> une décision qu’après mesure et accord explicite.

## Référence et périmètre

- Référence : commit local `d12733a`, tag annoté `reference-pre-poc`.
- Branche POC : `poc/gpu-occlusion`, worktree isolé.
- Aucun push ; le dépôt principal reste inchangé.
- Le POC peut modifier `src/`, les shaders, le maillage V et `viewOf()`.
- Le `README.md` racine n’est pas modifié.
- Revue humaine et critère visuel automatique bloquant conservés.
- Aucune assertion e2e dépendante du timing ou du contenu de la première frame.

## Matrice d’impact

| ADR                                                                                                 | Statut actuel                             | Impact POC                                                                                                                                          | Action proposée                                                                                                                                                                  |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [ADR-0001](../decisions/ADR-0001-architecture.md) — architecture publique                           | Acceptée                                  | **Indirect**. Le `SensorSystem` reste le propriétaire naturel du contexte GPU et de l’ordonnancement, mais `viewOf()` peut changer de contrat.      | **Confirmer partiellement**. Conserver la séparation requêtes/rendu et l’injection ; documenter le nouveau contrat de `viewOf()` si le POC le retient.                           |
| [ADR-0002](../decisions/ADR-0002-occlusion.md) — occlusion depuis l’origine senseur                 | Acceptée pour le prototype                | **Fondamental mais stable**. Le principe « origine senseur → occulteur → point observé » reste le contrat géométrique de tous les kernels.          | **Confirmer**. Aucune réouverture nécessaire ; la passe 2 doit conserver cette sémantique.                                                                                       |
| [ADR-0003](../decisions/ADR-0003-czml-schema.md) — schéma CZML                                      | Acceptée                                  | **Faible**. Le POC ne change pas les noms retenus `openSensor_sensor` / `openSensor_model` ni `openSensor_manager`.                                 | **Confirmer**.                                                                                                                                                                   |
| [ADR-0004](../decisions/ADR-0004-build-tests.md) — build et tests                                   | Acceptée                                  | **Procédural**. Les nouveaux bancs et specs doivent suivre la chaîne existante.                                                                     | **Confirmer**. Ajouter les bancs POC sans affaiblir `npm test`, lint et preflight.                                                                                               |
| [ADR-0005](../decisions/ADR-0005-visibility-query.md) — `getSensorsSeeing`                          | Acceptée                                  | **Direct**. Une API déjà asynchrone peut coexister avec les variantes `viewOf()`. Les deux chemins doivent partager le même oracle.                 | **Réouvrir légèrement**. Vérifier que `getSensorsSeeing` consomme le même résultat publié que `viewOf()`, sans dupliquer la logique d’occlusion.                                 |
| [ADR-0006](../decisions/ADR-0006-modele-senseur.md) — modèle V / BDV / manager                      | Cadrée et implémentée                     | **Majeur**. V est aujourd’hui calculé sur CPU puis envoyé comme maillage ; le POC déplace tout ou partie du calcul dans un pipeline GPU asynchrone. | **Réouvrir**. Redéfinir le producteur de V, les versions, le cache et le moment où V est publié.                                                                                 |
| [ADR-0007](../decisions/ADR-0007-occlusion-terrain-tuiles.md) — terrain et 3D Tiles                 | Retenue pour P11.11                       | **Majeur**. Les samplers CPU spécifiques deviennent des candidats à remplacer par des kernels ; les marges conservatives changent de nature.        | **Réouvrir**. Décrire les kernels terrain/horizon et 3D Tiles, leur interface conservative et leur règle de repli.                                                               |
| [ADR-0008](../decisions/ADR-0008-budget-rendu-500-senseurs.md) — budget 557 ms                      | Cadrée, budgetée, rouverte                | **Majeur**. Le budget est une référence matérielle `HIGH` ; le POC change le coût de construction de V et le coût intégré.                          | **Réouvrir**. Conserver 557 ms comme baseline de référence ; requalifier le budget intégré avec rendu Cesium actif.                                                              |
| [ADR-0009](../decisions/ADR-0009-collections-entites.md) — collections opt-in                       | Implémentée                               | **Faible**. Le suivi explicite des occulteurs reste compatible avec l’alimentation des kernels.                                                     | **Confirmer**, sous réserve que la passe 1 reçoive bien tous les occulteurs déclarés.                                                                                            |
| [ADR-0010](../decisions/ADR-0010-injection-cesium.md) — injection Cesium                            | Implémentée                               | **Faible**. Le contexte GPU est indépendant de Cesium ; l’injection reste le point d’entrée public.                                                 | **Confirmer**. Aucune dépendance aux contextes privés Cesium.                                                                                                                    |
| [ADR-0011](../decisions/ADR-0011-senseur-antenne.md) — antenne                                      | Cadrée, non implémentée                   | **Faible**. L’antenne reste via fabrique ; ses lobes devront devenir des kernels ou être convertis en maillages conservatifs.                       | **Confirmer le contrat public** ; réévaluer uniquement la représentation GPU si le POC traite ce type.                                                                           |
| [ADR-0012](../decisions/ADR-0012-resolution-globale-performances.md) — résolution globale           | Implémentée                               | **Majeur**. Les invariants `HIGH` pixel-identique et `viewOf()`/V figés sont précisément ceux que le POC autorise à rouvrir.                        | **Réouvrir explicitement**. Remplacer « pixel-identique » par un critère visuel nouveau mesuré, sans supprimer la revue humaine bloquante.                                       |
| [ADR-0013](../decisions/ADR-0013-precalcul-positions-horizon.md) — précalcul horizon                | Non retenue (14,1 % < 25 %)               | **Faible mais non nulle**. Le gain isolé est insuffisant ; le POC peut rendre ce levier redondant ou le réévaluer dans un pipeline GPU.             | **Écarter pour l’instant**. Réouverture seulement si le POC montre que le précalcul change le coût de la passe 1.                                                                |
| [ADR-0014](../decisions/ADR-0014-alignement-horizon-gpu-sur-cpu.md) — horizon GPU sur CPU           | Brouillon, non implémentée, sans adoption | **Majeur**. Le POC élargit la question à tous les occulteurs ; l’alignement strict CPU devient un choix parmi d’autres.                             | **Réouvrir et fusionner partiellement**. Conserver l’exigence oracle + banc matériel ; remplacer l’alignement global par un contrat de marges conservatives et de synthèse.      |
| [ADR-0015](../decisions/ADR-0015-contexte-gpu-independant-sensor-manager.md) — contexte GPU manager | Brouillon measure-only, non adoptée       | **Majeur**. Le POC passe du measure-only au pipeline complet et au `src/`. L’échec df64 isolé invalide l’hypothèse « double-float suffit ».         | **Remplacer ou fortement élargir**. Garder la propriété par le manager et le repli CPU ; redéfinir le critère d’admission autour de la classification exacte et du gain intégré. |

## Points de convergence du POC

Ces éléments ne sont pas des décisions finales, mais des contraintes de travail
pour éviter que le POC rejoue les échecs déjà qualifiés :

1. **Passe 1 — broad phase conservative** : elle propose des candidats avec
   marges généreuses et ne décide jamais d’un arrêt ni d’un rejet d’occlusion.
   Zéro faux négatif est exigé sur l’oracle ; les faux positifs sont acceptés et
   filtrés par la passe 2. C’est le point qui supprime la sensibilité aux
   comparaisons à `~1e-12 m` constatée dans le visiteur CPU.
2. **Passe 2 — kernels par type** : boîtes/OBB, ellipsoïdes, cylindres, plans,
   triangles de mur, terrain/horizon et 3D Tiles ont le même contrat
   `(rayon, candidat, boîte conservative) → (t, type, id)`. Chaque kernel peut
   être implémenté, remplacé ou désactivé indépendamment.
3. **Synthèse** : réduction `min(t)` par rayon, avec règle de débordement
   explicite. Si le nombre de candidats dépasse la capacité, le rayon bascule en
   repli CPU conservatif ; aucun rejet silencieux.
4. **Passe 3 — construction de V** : libre dans le POC. Deux variantes au moins
   doivent être éprouvées : maillage publié après readback, ou volumes rendus
   directement depuis le résultat GPU sans reconstruction CPU complète.
5. **Oracle** : aucun candidat n’est adopté sur la seule foi d’un gain de temps.
   Les désaccords de classification hit/null restent bloquants. Les désaccords
   de distance sont mesurés et publiés, y compris lorsqu’ils sont numériquement
   insignifiants, afin de ne pas répéter le cas df64 (58 divergences à `1e-12 m`
   avec une tolérance ADR de `0,0489 m` mais un gain isolé de −58,2 %).
6. **Critère figé avant lecture** : la référence ADR-0015 reste la baseline de
   comparaison jusqu’à une ADR explicite. Tout assouplissement doit être écrit,
   justifié et approuvé avant de consulter les résultats d’une nouvelle campagne.

## Variantes `ViewOf` à éprouver

| Variante                                        | Contrat                                                         | Avantage attendu                                          | Risque à mesurer                                                            |
| ----------------------------------------------- | --------------------------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------- |
| Snapshot N-1 avec version de fraîcheur          | `viewOf()` lit le dernier résultat publié et expose une version | API synchrone stable ; pas d’attente GPU                  | Désynchronisation entre V et `viewOf()` ; gestion explicite de la fraîcheur |
| `Promise` explicite fournie par la bibliothèque | `viewOf()` retourne une promesse ou une poignée de résultat     | Cohérence forte entre calcul, publication et consommation | Rupture d’API ; effets sur les appelants et les tests existants             |

Les deux variantes doivent être implémentées dans le POC et comparées sur :
latence perçue, cohérence V/`viewOf()`, coût de synchronisation, complexité
d’intégration et impact sur `getSensorsSeeing()`.

**Résultat de la phase 4** : les deux contrats ont été implémentés et éprouvés
sans lecture partielle. Le snapshot N-1 conserve une API synchrone et expose
`stale`/`inFlight` ; la `Promise` explicite garantit la cohérence après
publication mais reste une rupture d’API potentielle. Aucun des deux n’est
adopté : l’arbitrage dépend du gain intégré avec rendu Cesium actif et de
l’impact sur `getSensorsSeeing()`, non mesurés. Voir
[`docs/performance/poc-view-contracts.md`](../performance/poc-view-contracts.md).

**Résultat de la phase 5** : le banc comparatif recommande conditionnellement le
snapshot N-1 (2,36 ms contre 8,79 ms, API synchrone conservée), tout en
publiant ses inconvénients et sans adoption. La variante `Promise` restait à
examiner si le banc matériel montrait que la réduction des synchronisations
compense sa latence. La qualification matérielle ne montre pas d’avantage clair :
readback limité 0,50 ms contre 0,30 ms pour le readback complet. Aucun contrat
n’est figé pour autant. Voir
[`docs/performance/poc-view-variants.md`](../performance/poc-view-variants.md) et
[`docs/performance/poc-hardware-qualification.md`](../performance/poc-hardware-qualification.md).

**Résultat de la phase 6** : la campagne intégrée donne un gain arithmétique de
99,38 % sous SwiftShader et 99,47 % sur RTX 5060, sur le sampler 3D Tiles à 500
senseurs avec rendu Cesium actif. Les 146 écarts de distance avec l'oracle
ADR-0015 subsistent sur les deux renderers. Le gain est confirmé sur matériel
mais n'était pas retenu. Une
[ADR-0016](../decisions/ADR-0016-proposition-criteres-gpu-poc.md) avait été proposée ; elle a
ensuite été adoptée par l'utilisateur, avec révision de l'ADR-0015. Voir
[`docs/performance/poc-integrated.md`](../performance/poc-integrated.md) et
[`docs/performance/poc-hardware-qualification.md`](../performance/poc-hardware-qualification.md).

**Arbitrage du 23 novembre 2026** : l’utilisateur a adopté l’option A de l’
[ADR-0016](../decisions/ADR-0016-proposition-criteres-gpu-poc.md), figé `viewOf()` en snapshot
N-1 synchrone et demandé un commit local du POC. L’
[ADR-0015](../decisions/ADR-0015-contexte-gpu-independant-sensor-manager.md) a été révisée en
conséquence : `d_cpu` désigne désormais le minimum exhaustif. Aucune
implémentation dans `src/`, aucun push et aucun merge ne sont autorisés par cet
arbitrage.

## ADR à ne pas réécrire sans nouvelle mesure

- ADR-0013 : levier déjà mesuré sous le seuil ; le POC ne le réhabilite pas par
  intuition.
- ADR-0002, 0003, 0004, 0009, 0010 et 0011 : principes stables, sauf conséquence
  directe observée dans le POC.
- Le critère ADR-0015 tel que révisé (zéro désaccord de classification,
  `d_cpu` = minimum exhaustif et gain intégré ≥ 25 % sur `tiles3d` à 500
  senseurs avec rendu Cesium actif) reste la référence jusqu’à une nouvelle ADR
  explicite de révision.

## Livrables POC avant shader

1. Ce document d’impact ADR.
2. Le plan measure-first (`poc-gpu-occlusion-plan.md`) avec phases, oracle,
   marges conservatives, variantes `ViewOf` et critères de sortie.
3. Le journal mis à jour dans `docs/work-log/2026-11-23.md`.
4. Uniquement après validation de ces livrables : première implémentation shader.
