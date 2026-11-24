# Cartographie du coût intégré G5 — lecture seule (24 novembre 2026)

Statut : **cartographie sans modification**. Le verdict G5 archivé, le
protocole gelé, le seuil de gain ≥ 25 %, la tolérance ADR-0015, la résolution
256 × 256 et `_enableQueryRasterGpu = false` restent inchangés. Aucune
campagne n’est relancée.

## Correction comptable

Les compteurs `gpuTimings` du verdict
([`g5-query-verdict.json`](g5-query-verdict.json)) sont les **totaux d’un seul
appel `viewOf()` à 500 senseurs**, pas des valeurs par senseur ni des sommes
sur trois exécutions. L’objet de timings est recréé à chaque appel dans
`src/core/SensorVisibilityQuery.js:549-552`, et le banc appelle une seule fois
par exécution (`scripts/benchmark-visibility-query-hardware.mjs:291-299`).

| Poste                             |    Total appel |  Par senseur | Part des timings |
| --------------------------------- | -------------: | -----------: | ---------------: |
| `dispatchMs`                      |         4,9 ms |    0,0098 ms |            0,5 % |
| `syncMs` (`gl.finish()`)          |        19,3 ms |    0,0386 ms |            1,8 % |
| `readbackMs` (`getBufferSubData`) |     1 042,8 ms |    2,0856 ms |           97,7 % |
| **Total mesuré**                  | **1 067,0 ms** | **2,134 ms** |        **100 %** |

Le résidu de `5 911,8 − 1 067,0 = 4 844,8 ms` n’est donc **pas du temps GPU
non mesuré** : c’est principalement le travail CPU de la requête exacte,
légèrement réduit par le masque conservatif. L’identité comptable est
`4 844,8 = 5 565,3 − temps_pixels_évité + overhead_non_mesuré`.

Le contrôle CPU coûte 11,13 ms/senseur, le candidat 11,82 ms/senseur. Le gain
du noyau est absorbé avant même la première intersection exacte.

## Efficacité réelle du masque GPU

Le banc produit **30 350 633 candidats**, soit 60 701 par senseur sur une
grille de 65 536 directions : **92,64 % des pixels restent candidats**. Le GPU
n’élimine que 7,36 % de la grille. Une reproduction en lecture seule du shader
avec la géométrie exacte du banc donne 60 716 candidats pour le senseur 0, ce
qui confirme l’archive.

Sur cette géométrie, l’arrêt anticipé du contrôle CPU survient vers le pixel
11 103. Environ 2 345 de ces pixels sont non-candidats : le GPU supprime en
réalité près de 21 % des pixels que le CPU aurait parcourus avant son premier
hit. C’est la seule raison pour laquelle le candidat n’est pas encore plus
lent que le contrôle.

**Divergence de protocole constatée, non corrigée** : le protocole figé
(`docs/performance/g5-query-protocol.md:44`) annonce un rayon de 25 km, alors
que le banc passe `targetRadius * 2 = 50 000` m comme `radii`
(`scripts/benchmark-visibility-query-hardware.mjs:165-175`). Cela explique le
nombre de candidats mesuré. Le protocole est gelé avant lecture : aucun
chiffre n’est réécrit après coup.

## Budget du résidu

Mesuré directement dans les archives :

| Poste                            |                         Valeur |
| -------------------------------- | -----------------------------: |
| Temps mural contrôle CPU         |                     5 565,3 ms |
| Temps mural candidat GPU         |                     5 911,8 ms |
| Timings GPU                      |                     1 067,0 ms |
| Cessions `requestAnimationFrame` | environ 1 000 (déduit du code) |
| Vues produites                   |           500, dont 0 occultée |

Déduit de reproductions Node et du code, **non mesuré dans Chromium** :

| Poste                                   |       Fourchette | Base                                                                                    |
| --------------------------------------- | ---------------: | --------------------------------------------------------------------------------------- |
| Cessions RAF (~1 000)                   | 2 000 – 3 500 ms | `SensorVisibilityQuery.js:32,501-503,563`                                               |
| Boucle CPU sur ~8 758 candidats/senseur | 1 100 – 2 700 ms | 4,38 M tests de pixel                                                                   |
| Overhead GL hors timings                |      50 – 400 ms | `bufferData` 256 Ko × 500, `getError` × 1 500, scan de 32,7 M floats et ~30,35 M `push` |
| Géométrie, `nedView` × 500, tri         |      50 – 200 ms | `SensorVisibilityQuery.js:233-271,382-415,565-567`                                      |

Les cessions RAF sont le poste le plus suspect ; aucune archive ne les
chronomètre. Le coût par pixel calculé en Node (0,237 µs) est inférieur à la
borne imposée par le temps mural Chromium (≥ 0,61 µs si l’overhead non mesuré
est nul) : l’écart est attribué au JIT navigateur et à l’overhead non
chronométré, sans pouvoir départager les deux sans instrumentation.

À l’inverse, la publication du snapshot N-1, les empreintes de contenu,
`_descriptorsFor()` et `manager.update()` ne sont **pas** dans le chemin
mesuré : le banc ne lance pas `update()`. Le descripteur cible est construit
une seule fois par requête. Optimiser ces postes n’améliorerait pas le verdict
G5 tel que mesuré.

## Pistes ouvertes, sans changement appliqué

| Piste                                                            |              Gain potentiel | Contrainte                                                         |
| ---------------------------------------------------------------- | --------------------------: | ------------------------------------------------------------------ |
| Batching multi-senseurs (1 draw et 1 readback au lieu de 500)    |                   ~1 000 ms | Révision de l’ADR-0018 §2 puis nouvelle campagne au protocole figé |
| Readback asynchrone / double buffer avec `fenceSync`             |      700 – 1 000 ms masqués | ADR recommandée (ADR-0018 §3, cadence des cessions)                |
| Réutilisation du buffer de transform feedback                    |                 20 – 150 ms | Conforme à l’ADR-0018 §2, aucune ADR                               |
| Suppression de `gl.finish()`                                     |                     19,3 ms | Aucune ADR, vérifier l’absence de lecture périmée                  |
| `Int32Array` préalloué au lieu de ~30 M `push`                   |                 50 – 300 ms | Aucune ADR                                                         |
| Scratch objects dans `testPixel` / `volumeAt` / `intersectFacet` |                100 – 500 ms | Requalification G3, risque de réentrance                           |
| Moins de cessions RAF                                            |           jusqu’à ~2 000 ms | ADR obligatoire, latence Promise modifiée                          |
| Réorderner les pixels pour un hit plus précoce                   |              500 – 1 500 ms | Casserait G3 : à écarter en l’état                                 |
| Workers CPU                                                      | 2 000 – 4 000 ms théoriques | Refonte avec état Cesium et scratch : risque maximal               |

Les seules pistes capables de dépasser ~500 ms visent le readback. Aucune ne
permet de considérer le gain net comme acquis sans une nouvelle mesure au
protocole figé. Conformément à l’ADR-0018, un basculement réel exigerait le
portage GPU de la predicate d’occlusion, pas un réglage.

## Mesures complémentaires à ajouter au banc uniquement

1. envelopper `requestAnimationFrame` dans `page.evaluate` pour compter et
   chronométrer les cessions ;
2. monkeypatcher `bufferData`, `getError`, `drawArrays` et `getBufferSubData`
   sur l’instance GL pour mesurer ce qui est hors `gpuTimings` ;
3. consigner par senseur `pixelsTested`, `candidatesTested`, `firstHitIndex`,
   `internalYields`, `maskBuildMs` et `candidateScanMs` ;
4. utiliser `EXT_disjoint_timer_query_webgl2` autour du draw seul pour séparer
   exécution GPU et stall du readback ;
5. comparer A/B dans la même exécution deux managers CPU et GPU afin d’annuler
   la variance RAF, dans un nouveau rapport sans toucher aux archives figées ;
6. micro-banc du masque seul à 500 senseurs, sans `testPixel`.

## Décision en vigueur

Priorité donnée au gain net G5, mais aucune modification de production n’est
autorisée par cette cartographie. L’oracle multi-proxies/OBB est désormais
livré (voir [`poc-oracle-multiproxy-obb.md`](poc-oracle-multiproxy-obb.md)) ;
toute nouvelle campagne matérielle reste conditionnée à une décision
explicite, avec seuil arrêté avant lecture et matériel NVIDIA.
