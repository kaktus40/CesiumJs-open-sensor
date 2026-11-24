# POC GPU d’occlusion — plan measure-first

> Plan de travail du 23 novembre 2026 pour la branche `poc/gpu-occlusion`.
> Il s’agit d’un plan de POC, pas d’une décision d’adoption. Toute conclusion
> architecturale finale passera par une ADR explicite et un accord séparé.

## Objectif

Éprouver un pipeline d’occlusion WebGL2 complet et comparer deux voies :

1. la référence CPU actuelle, taguée `reference-pre-poc` (`d12733a`) ;
2. le POC, libre dans `src/`, avec `viewOf()` révisable, pipeline GPU asynchrone
   et kernels par type d’occluder.

Le POC doit répondre à trois questions, dans cet ordre :

1. peut-on produire une classification hit/null identique à l’oracle CPU sans
   rejouer la sensibilité numérique du visiteur actuel ?
2. quel est le gain réel une fois le readback, la synthèse, la publication de V
   et le rendu Cesium inclus ?
3. quel contrat `viewOf()` (snapshot N-1 ou `Promise`) offre le meilleur compromis
   entre cohérence, latence et simplicité d’intégration ?

## Non-objectifs

- Ne pas modifier le `README.md` racine.
- Ne pas publier ni pousser quoi que ce soit.
- Ne pas remplacer la revue humaine ni le critère visuel automatique bloquant.
- Ne pas écrire d’assertion e2e dépendante du timing ou du contenu de la
  première frame.
- Ne pas présenter un gain isolé GPU comme un gain intégré.
- Ne pas corriger silencieusement le visiteur CPU de référence : ses décisions à
  `~1e-12 m` font partie du comportement à comparer, pas du bruit à effacer.

## Rappel des faits déjà mesurés

| Fait                                 | Valeur                                                   | Conséquence pour le POC                           |
| ------------------------------------ | -------------------------------------------------------- | ------------------------------------------------- |
| Baseline `tiles3d` à 500 senseurs    | 1 615 ms médians                                         | Cible du gain intégré                             |
| Sampler 3D Tiles dans cette baseline | ≈541–592 ms                                              | Première cible de la passe 2                      |
| Double-float measure-only            | 0 désaccord de classification, 58 désaccords de distance | La précision seule ne suffit pas                  |
| Gain isolé double-float              | −58,2 % sous SwiftShader                                 | Rejeter le df64 comme voie unique                 |
| Écart à l’origine du df64            | 1 ULP double sur une décision `near < closest`           | La passe 1 ne doit jamais décider d’un arrêt      |
| Tolérance ADR-0015 sur la distance   | `max(1e-3 m, 1e-5 × d_cpu)`                              | Critère figé, non assoupli par le POC             |
| Critère intégré ADR-0015             | ≥ 25 % sur `tiles3d` à 500 senseurs, rendu Cesium actif  | Gain confirmé, non retenu car exactitude en échec |
| Banc WebGL2                          | SwiftShader puis ANGLE/NVIDIA sur RTX 5060               | Exploration puis qualification matérielle acquise |

## Phases

### Phase 0 — Cadrage et référence

**Statut : terminée dans ce worktree.**

- commit local de référence `d12733a` ;
- tag annoté `reference-pre-poc` ;
- worktree isolé et branche `poc/gpu-occlusion` ;
- inventaire des ADR impactées ;
- plan measure-first.

Critère de sortie : aucun shader écrit avant la validation de l’inventaire et du
plan.

### Phase 1 — Contrat d’oracle et instrumentation

**Statut : terminée le 23 novembre 2026.** Script, spec, rapport et contrat
archivés ; aucun GPU n’a été utilisé.

Livrables :

- `scripts/poc-oracle.mjs` : rejeu des trois scénarios CPU existants
  (`synthetique-200`, `synthetique-400-dense`, `fixture-derivee-72`) avec leurs
  hashes de référence ;
- extension de l’oracle pour enregistrer, par rayon :
  classification CPU, distance CPU, identifiant de l’occluder, nombre de
  candidats de passe 1 et motif de repli éventuel ;
- `Specs/PocOracleSpec.js` : tests de non-régression de l’oracle, sans seuil de
  timing ;
- rapport `docs/performance/poc-oracle-contract.md` décrivant le format de
  sortie, la politique de quantification et la gestion des ULP.

Critère de sortie : l’oracle rejoue exactement 6 144 rayons, 2 567 hits et les
hashes `7d9d725a050a`, `cb19d9473c86`, `55ed1750a79f`.

### Phase 2 — Passe 1 conservative

**Statut : terminée le 23 novembre 2026.** Noyau WebGL2, banc, spec et rapport
archivés. Zéro faux négatif sur les 6 144 rayons.

Livrables :

- texture de bounding boxes ou structure équivalente, alimentée par tous les
  occulteurs déclarés ;
- kernel broad phase sans arrêt anticipé, avec marges généreuses ;
- instrumentation des faux positifs (candidats non retenus par la passe 2) et
  contrôle automatique de zéro faux négatif sur l’oracle ;
- mesure séparée du coût de construction de la texture et du coût de requête.

Règles :

- la passe 1 ne produit jamais de décision hit/null ;
- elle ne trie pas par distance pour décider d’un arrêt ;
- elle accepte les candidats redondants ;
- tout dépassement de capacité déclenche un repli CPU pour le rayon concerné.

Critère de sortie : zéro faux négatif sur les 6 144 rayons ; le nombre de
candidats et le taux de repli sont publiés, même si le gain est négatif.

### Phase 3 — Passe 2 par type de géométrie

**Statut : partiellement terminée le 23 novembre 2026.** Le noyau 3D Tiles et la
réduction `min(t)` sont implémentés, chaînés et mesurés ; les autres familles de
géométrie restent à écrire. 0 divergence de classification et 0 divergence de
distance contre le minimum exhaustif ; 146 divergences de distance avec l’oracle
sont publiées et non corrigées. Voir
[`docs/performance/poc-kernels.md`](../performance/poc-kernels.md).

Livrables :

- un shader/kernel par famille : OBB/boîtes, ellipsoïdes, cylindres, plans,
  triangles de mur, terrain/horizon, 3D Tiles ;
- contrat commun `(rayon, candidat, boîte conservative) → (t, type, id)` ;
- synthèse `min(t)` par rayon, avec politique de départage documentée en cas
  d’égalité numérique ;
- activation/désactivation individuelle des kernels pour mesure différentielle.

Règles :

- un kernel ne décide pas de la visibilité finale : il ne produit qu’un `t` ;
- la synthèse est le seul point qui produit la classification ;
- les kernels sont mesurés avec et sans readback ;
- le terrain et la 3D Tiles sont mesurés séparément puis ensemble.

Critère de sortie : 0 désaccord de classification sur l’oracle avant toute
optimisation ; les désaccords de distance sont publiés avec leur valeur absolue
et leur rapport à la tolérance ADR.

### Phase 4 — Synthèse et construction de V

**Statut : terminée le 23 novembre 2026 sous forme de modèle.** Les deux
stratégies de publication et les deux contrats `ViewOf` sont éprouvés ; V est
relu depuis le maillage publié et reste cohérent avec le GPU. La stratégie B
reste un modèle indépendant du rendu Cesium. Voir
[`docs/performance/poc-view-contracts.md`](../performance/poc-view-contracts.md).

Livrables :

- deux stratégies de publication à éprouver :
  - **A** : readback des `t`, construction CPU de V, publication d’un snapshot
    versionné ;
  - **B** : consommation GPU directe pour le rendu du volume, readback limité à
    `viewOf()` ;
- mesure du coût de readback, de construction du maillage, d’upload et de
  publication ;
- rapport de cohérence entre V publié et résultat GPU.

Critère de sortie : la stratégie retenue doit exposer explicitement sa fraîcheur
et ne jamais laisser `viewOf()` lire un résultat partiel.

### Phase 5 — Variantes `ViewOf`

**Statut : terminée le 23 novembre 2026, sans adoption.** Banc comparatif,
recommandation conditionnelle au snapshot N-1 et inconvénients publiés. Voir
[`docs/performance/poc-view-variants.md`](../performance/poc-view-variants.md).

Livrables :

- variante snapshot N-1 : `viewOf()` synchrone lit le dernier résultat publié et
  retourne une version de fraîcheur ;
- variante `Promise` : `viewOf()` retourne une promesse ou une poignée fournie
  par la bibliothèque ;
- banc comparatif sur les trois scénarios CPU et le scénario `tiles3d` 500
  senseurs ;
- analyse d’impact sur `getSensorsSeeing()`, les visualizers et les specs
  existantes.

Métriques :

- latence jusqu’à la réponse ;
- cohérence V/`viewOf()` ;
- nombre de synchronisations GPU/CPU ;
- complexité d’intégration ;
- stabilité des tests existants.

Critère de sortie : un compromis est recommandé, avec ses inconvénients
explicites ; aucune variante n’est imposée par avance.

### Phase 6 — Critères intégrés et qualification

**Statut : terminée le 23 novembre 2026, critère non atteint après qualification
matérielle.** Campagne intégrée exécutée avec rendu Cesium actif, puis rejouée sur
RTX 5060 ; rapports archivés et proposition d’ADR mise à jour. Aucune adoption ni
modification de l’ADR-0015. Voir
[`docs/performance/poc-integrated.md`](../performance/poc-integrated.md),
[`docs/performance/poc-hardware-qualification.md`](../performance/poc-hardware-qualification.md)
et [ADR-0016](../decisions/ADR-0016-proposition-criteres-gpu-poc.md).

Livrables :

- campagne intégrée sur `tiles3d` à 500 senseurs avec rendu Cesium actif ;
- mesure séparée de la baseline `d12733a` et du POC dans des conditions
  comparables ;
- rapport `docs/performance/runs/poc-integrated.json` ;
- proposition d’ADR de remplacement ou d’extension de l’ADR-0015.

Critères figés avant lecture des résultats :

- zéro désaccord hit/null sur l’oracle ;
- `|d_gpu - d_cpu| ≤ max(1e-3 m, 1e-5 × d_cpu)` pour les hits, sauf
  révision explicite préalable ;
- gain net intégré ≥ 25 % sur `tiles3d` à 500 senseurs, readback et rendu
  Cesium actif inclus ;
- results SwiftShader marqués « exploratoires », jamais utilisés comme
  qualification matérielle ;
- campagne matérielle P12.0 sur GPU discret, avec timer GPU et trois itérations ;
- critère visuel automatique et revue humaine conservés.

**Qualification post-phase 6** : à la demande de l’utilisateur, l’inventaire
matériel a identifié une RTX 5060 Laptop et le chemin Chromium headful avec
offload NVIDIA. Les bancs kernels, contrats `ViewOf` et intégré ont été rejoués
dans ce mode : pipeline 2,70 ms, occlusion POC 3,11 ms, gain 99,47 % sur le
sampler, 0 écart V/GPU, mais toujours 146 écarts de distance avec l’oracle
initial. Le banc e2e matériel P12.0 a été exécuté sans modifier ses assertions.

L’utilisateur a ensuite arbitré : option A de l’ADR-0016 adoptée, contrat
`viewOf()` figé en snapshot N-1 synchrone et ADR-0015 révisée explicitement
(`d_cpu` = minimum exhaustif). Aucune implémentation dans `src/` n’est pour
autant autorisée. Voir
[`poc-hardware-qualification.md`](../performance/poc-hardware-qualification.md),
[ADR-0016](../decisions/ADR-0016-proposition-criteres-gpu-poc.md) et
[ADR-0015](../decisions/ADR-0015-contexte-gpu-independant-sensor-manager.md).

## Gestion des risques

| Risque                                             | Mitigation POC                                                                       |
| -------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Le visiteur CPU rejoue ses décisions à `1e-12 m`   | La passe 1 ne décide rien ; la synthèse utilise des règles explicites de départage   |
| Faux négatif de broad phase                        | Marges conservatrices et oracle bloquant ; repli CPU sur débordement                 |
| Float32 insuffisant pour les OBB                   | Tester représentations mixtes et kernels dédiés ; ne pas généraliser le df64         |
| Readback annule le gain                            | Mesurer stratégies A et B séparément ; publier le coût intégré                       |
| `viewOf()` asynchrone casse les appelants          | Éprouver les deux variantes et mesurer l’impact sur les specs existantes             |
| Résultat matériel absent                           | Qualification réalisée sur RTX 5060 ; le risque restant est la définition de `d_cpu` |
| Tentation de modifier silencieusement la référence | Comparer toujours contre le tag `reference-pre-poc`                                  |

## Décisions à ne pas prendre dans ce plan

- adoption production ;
- intégration dans le dépôt principal ;
- assouplissement du critère ADR-0015 sans ADR explicite ;
- exposition CZML `reset()` / `dispose()` sans accord spécifique ;
- push ou merge de la branche POC.

## Ordre d’exécution

1. valider l’inventaire ADR et ce plan ;
2. écrire l’oracle et l’instrumentation ;
3. écrire la passe 1 conservative ;
4. écrire les kernels et la synthèse ;
5. écrire les deux stratégies de publication de V ;
6. comparer les deux variantes `ViewOf` ;
7. mesurer le critère intégré ;
8. proposer une ADR, sans rien adopter unilatéralement ;
9. qualifier le gain sur matériel avant tout arbitrage ;
10. arbitrer l’ADR-0016 : option A adoptée, `viewOf()` en snapshot N-1, ADR-0015
    révisée ; aucun changement de production sans nouvel accord explicite ;
11. préparer le
    [dossier d’implémentation](poc-gpu-implementation-dossier.md) sans toucher à
    `src/`.
