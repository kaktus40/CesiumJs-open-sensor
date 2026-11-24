# Cadrage — banc décisionnel du producteur de V

> Cadrage figé le **24 novembre 2026**, avant toute exécution du banc et toute
> lecture de gain. Il rend opérationnel le
> [protocole measure-only gelé](protocole-producteur-v-measure-only.md) et le §7
> du [cadrage du producteur de V](../technical/cadrage-producteur-v-gpu.md), sans
> modifier une seule valeur arrêtée. Il ne lance aucune campagne, ne publie aucun
> gain et n'autorise aucune réouverture d'ADR. Les conditions d'entrée, les
> critères de recevabilité et la règle de verdict sont fixés ici **avant** la
> première mesure.

## 1. Objet

Le banc décisionnel répond à une seule question : **le coût intégré du
producteur de V justifie-t-il une décision formelle séparée de réouverture des
ADR-0006, ADR-0008 et ADR-0012 ?** Il compare trois niveaux à contrat commun —
CPU (niveau 0), WebGL2 GPGPU (niveau 1) et WebGPU compute publié au CPU puis
uploadé dans la primitive WebGL2 (niveau 2) — sous oracle CPU et rendu Cesium
actif.

Périmètre : **V uniquement**. `viewOf()` reste synchrone et inchangé, le backend
de requête de l'ADR-0018 reste en attente et `_enableQueryRasterGpu` reste
`false`. Aucune option publique de backend, d'immersion ou de résolution n'est
ajoutée ; aucun buffer n'est partagé entre le device WebGPU et `scene.context`.

Le banc est **décisionnel par son objet, pas par son résultat** : un rapport
recevable ne constitue ni une adoption, ni une ouverture de porte, ni une
modification de production.

## 2. Valeurs héritées, non réouvrables

Toutes les valeurs du tableau sont celles du protocole gelé et du cadrage ; elles
ne sont pas réévaluées ici et ne peuvent pas être ajustées après lecture.

| Élément                     | Valeur figée                                                    | Source                                     |
| --------------------------- | --------------------------------------------------------------- | ------------------------------------------ |
| Oracle CPU                  | `d_cpu` minimum exhaustif, zéro désaccord `hit` / `null`        | ADR-0015 révision 1, §7.1 du cadrage       |
| Tolérance de distance       | `max(1e-3 m, 1e-5 × d_cpu)`                                     | Décision 4 du cadrage, protocole §2        |
| Oracle géométrique          | distances relues du maillage, même tolérance, sur les trois LOD | §7.1 du cadrage                            |
| Seuils visuels              | PSNR ≥ 30 dB, SSIM ≥ 0,95, ≤ 5 % de pixels éloignés             | ADR-0012, figés et non évalués par ce banc |
| Seuil de gain intégré (net) | **≥ 25 %**                                                      | Protocole G5, protocole §7                 |
| Qualité de rendu            | `renderQuality: HIGH`                                           | Protocole §5                               |
| Canvas                      | 1920 × 1080 effectif                                            | Protocole §5                               |
| Exécutions                  | trois minimum, sans retrait d'une mesure après lecture          | Protocole §5 et §7                         |
| Paliers                     | 1 / 100 / 400 / 500 senseurs, trois LOD                         | Protocole §5                               |
| Budget de référence         | 2 ms par image CPU, 557 ms `HIGH`                               | Protocole §2                               |
| Assertions e2e              | aucune assertion de timing ni de contenu de première frame      | Protocole §5                               |
| Ordre de repli              | WebGPU → WebGL2 → CPU                                           | ADR-0021, protocole §8                     |

La garantie `HIGH` pixel-identique reste une exigence documentaire : aucun test
octet à octet n'est ajouté et l'oracle géométrique n'est pas présenté comme son
équivalent.

## 3. Conditions d'entrée — cinq portes avant la première mesure

Aucune mesure GPU ne démarre avant que les cinq conditions du protocole §3 soient
réunies et archivées :

1. **accord séparé et explicite** pour la campagne décisionnelle, avec périmètre
   et branche ou worktree isolés, aucun push ni merge ;
2. **protocole gelé archivé tel quel**, avec empreinte du document ;
3. **oracle CPU qualifié** : le rapport
   [`producteur-v-oracle-verdict.json`](runs/producteur-v-oracle-verdict.json)
   enregistre la tolérance et les critères ; les trois jeux et les trois LOD
   doivent être recevables avant tout calcul GPU ;
4. **banc qualifié** : configuration de la Phase 0
   ([`producteur-v-config-webgpu.json`](runs/producteur-v-config-webgpu.json)),
   adaptateur WebGPU matériel (`nvidia` / `blackwell` dans la qualification),
   renderer WebGL2 ANGLE matériel non logiciel, WebGL 2 et timer
   `EXT_disjoint_timer_query_webgl2` disponibles. SwiftShader, llvmpipe,
   softpipe, lavapipe et toute mention `software` entraînent le rejet de la
   mesure ;
5. **format de rapport figé** : postes du §6, emplacement du §7 et règle de gain
   du §6 connus avant lecture.

Si une porte manque, le travail reste documentaire : aucune mesure n'est lue et
aucun gain n'est calculé.

## 4. Scénario et recevabilité d'une exécution

Chaque combinaison est identifiée par `(niveau, jeu, LOD, palier, exécution)`.

| Élément       | Valeur figée                                                                                   |
| ------------- | ---------------------------------------------------------------------------------------------- |
| Jeux d'entrée | fixture synthétique, carte réelle échantillonnée, scène 3D Tiles du fixture local              |
| LOD           | 0 / 1 / 2, soit 256 / 1 024 / 4 096 directions de snapshot                                     |
| Paliers       | 1 / 100 / 400 / 500 senseurs                                                                   |
| Exécutions    | exactement trois par combinaison, ou davantage si le nombre est décidé avant la lecture        |
| Rendu         | boucle Cesium active, `viewer.render()` explicite, `requestRenderMode: false`                  |
| Publication   | snapshot complet, échange atomique, aucun maillage partiel, version stable à contenu identique |
| Repli         | divergence d'oracle, débordement, perte de contexte ou empreinte disproportionnée ⇒ CPU        |
| Déterminisme  | trois exécutions donnant la même empreinte de résultat pour des entrées identiques             |

Une exécution est **recevable** seulement si l'oracle du §2 est satisfait, le
renderer est matériel, le canvas est effectivement 1920 × 1080, le rendu est
resté actif, les trois exécutions sont enregistrées et `getMeshVersion()` est
resté stable à résultat identique. Une exécution non recevable est archivée
comme exploratoire : elle n'entre ni dans la médiane ni dans le gain.

Le repli CPU est un résultat, pas une correction : il est compté et publié tel
quel, sans rejeu favorable d'une exécution écartée.

## 5. Séquence et points de contrôle

1. Archiver la configuration : empreinte du code, versions d'entrée, hashes des
   fixtures, renderer, pilote, navigateur, canvas, protocole et présent cadrage.
2. Rejouer et qualifier l'oracle CPU ; publier ses hashes **avant** tout calcul
   GPU. Un désaccord de classification clôt la campagne sans lecture de gain.
3. Mesurer le niveau 0 (CPU complet) comme baseline.
4. Mesurer le niveau 1 (WebGL2 GPGPU, contexte possédé par le manager), avec son
   repli CPU effectif.
5. Mesurer le niveau 2 (WebGPU compute → publication CPU → upload WebGL2), sans
   partage de buffers avec le renderer Cesium.
6. Vérifier les post-conditions : aucune publication partielle, aucune
   reconstruction de primitive sans changement de version, empreintes
   rejouables, taux de repli enregistré.
7. Calculer le gain seulement après les étapes 2 à 6, puis publier les gains
   négatifs ou nuls tels quels.

Aucune constante, aucun réglage et aucun seuil ne sont modifiés entre les
étapes. Le banc n'est pas rejoué « jusqu'à » un résultat favorable.

## 6. Postes mesurés, coût propre et gain

Postes enregistrés par niveau, palier et exécution : soumission, readback, calcul
de l'empreinte, publication par échange atomique, upload dans la primitive, coût
CPU par image, FPS moyen et minimum, nombre de senseurs recalculés, taux de
repli CPU.

Le rendu Cesium est actif dans les deux bras mais exclu comme **poste commun** :
il n'entre ni dans le numérateur ni dans le dénominateur. Le readback,
l'empreinte, la publication et l'upload sont toujours inclus dans le candidat ;
aucun gain de sous-poste n'est présenté comme un gain intégré. La latence est
un temps mural, cessions `requestAnimationFrame` comprises, publié comme tel et
non comme temps CPU occupé.

Le gain est calculé comme dans le protocole G5, sur les médianes des exécutions
recevables :

```text
gain = (médiane_baseline - médiane_candidat) / médiane_baseline × 100
```

La baseline est le niveau 0. Le seuil **≥ 25 %** est la référence d'adoption
déjà existante, pas un seuil nouveau. Sa non-atteinte est publiée sans
compensation, sans changement de palier et sans changement de tolérance.

## 7. Rapport et verdict

Les rapports sont déposés dans `docs/performance/runs/` sous les noms
`producteur-v-banc-decisionnel-<niveau>.json` et
`producteur-v-banc-decisionnel-verdict.json`, sans modification rétroactive du
protocole ni du présent cadrage. Chaque rapport contient : configuration et ses
hashes, résultats d'oracle par niveau, médianes / minimums / maximums des
exécutions recevables, taux de repli, hashes de déterminisme, gain intégré et
verdict.

Le verdict est l'un des trois états suivants, figés avant lecture :

- **`seuil_atteint`** : toutes les exécutions requises sont recevables, l'oracle
  est sans désaccord et le gain intégré est ≥ 25 % ;
- **`seuil_non_atteint`** : banc recevable mais gain < 25 %, publié tel quel ;
- **`non_recevable`** : une porte du §3 ou un critère du §4 n'est pas satisfait ;
  aucun gain n'est calculé.

Aucun de ces états ne constitue une adoption. Toute réouverture des ADR-0006,
ADR-0008 ou ADR-0012 exige une **décision formelle séparée** après lecture du
rapport, avec sa propre ADR. Le verdict n'autorise ni modification de `src/`
de production, ni changement de `README.md`, ni push ni merge.

## 8. Effet sur les portes

Ce cadrage ne modifie aucun état : G4 reste KO, G5 reste négative (−5,91 % avec
rendu actif), G6 n'est pas ouverte, ADR-0014 reste brouillon et non implémentée,
ADR-0018 reste en attente, le backend de calcul reste non adopté et `README.md`
reste inchangé. Aucun gain intégré n'est publié avant la Phase 5.

## 9. Références

- [Protocole figé measure-only](protocole-producteur-v-measure-only.md)
- [Cadrage du producteur de V](../technical/cadrage-producteur-v-gpu.md)
- [Revue algorithmique V / GPU](../technical/revue-algorithmique-volume-v-gpu.md)
- [Protocole G5](g5-query-protocol.md)
- [Oracle CPU révisé](poc-oracle-revised.md)
- [ADR-0021 — backend de calcul](../decisions/ADR-0021-backend-calcul-producteur-v.md)
