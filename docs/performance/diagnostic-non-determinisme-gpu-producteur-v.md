# Diagnostic distinct — non-déterminisme GPU du producteur de V

> Cadrage proposé le **24 novembre 2026**, postérieur au verdict
> `non_recevable` du banc décisionnel. Il ouvre une tâche **distincte**, limitée
> au harnais, pour expliquer les faits de recevabilité déjà archivés. Il ne
> relance pas le banc, ne recalcule aucun gain, ne modifie aucun `src/`, ne
> rouvre aucune ADR et n'autorise aucune campagne sans un nouvel accord
> explicite séparé. Aucune mesure n'est lue à la rédaction de ce document.

## 1. Origine et séparation

Le [verdict consolidé](runs/producteur-v-banc-decisionnel-verdict.json) clôt la
piste décisionnelle : `non_recevable`, `gainIntegre: null`, aucun gain calculé ni
publié. Le §5 du
[cadrage du banc](cadrage-banc-decisionnel-producteur-v.md) interdit de rejouer
le banc « jusqu'à » un résultat favorable ; toute réouverture d'ADR exige une
décision formelle séparée.

Le diagnostic répond à une question différente : **pourquoi les exécutions GPU
ne sont-elles pas déterministes, et pourquoi les versions de maillage et les
backends détectés varient-ils selon les scénarios ?** Il ne répond pas à la
question du gain et ne fournit aucun élément d'adoption.

Il est donc **harnais uniquement** : scripts de mesure et documentation. Aucune
modification de production, aucun changement de protocole, aucun seuil réécrit.

## 2. Faits déjà archivés, sans recalcul

Les valeurs ci-dessous sont extraites telles quelles des rapports
[`niveau 0`](runs/producteur-v-banc-decisionnel-0.json),
[`niveau 1`](runs/producteur-v-banc-decisionnel-1.json) et
[`niveau 2`](runs/producteur-v-banc-decisionnel-2.json). Elles ne sont pas
réévaluées ici et aucun champ de gain n'est lu.

| Fait archivé                             | Niveau 0 (CPU)       | Niveau 1 (WebGL2) | Niveau 2 (WebGPU) |
| ---------------------------------------- | -------------------- | ----------------- | ----------------- |
| `recevabilite.verdict`                   | `recevable`          | `non_recevable`   | `non_recevable`   |
| `determinisme.stable`                    | `true`               | `false`           | `false`           |
| `determinisme.versionsStables`           | `true`               | `false`           | `true`            |
| Empreintes de déterminisme distinctes    | 1 sur 3              | 2 sur 3           | 2 sur 3           |
| Combinaisons à `executionsRecevables: 0` | 0 sur 36             | 36 sur 36         | 36 sur 36         |
| `semantique.backendDetecte` observés     | `cpu`                | `cpu`, `webgl2`   | `cpu`, `webgpu`   |
| `semantique.meshVersion` observés        | `0`                  | `-1`, `0`         | `0`               |
| `oracleEchantillons` / `tauxRepliCpu`    | médianes renseignées | médianes `null`   | médianes `null`   |

Les médianes `null` des niveaux 1 et 2 résultent de zéro exécution recevable par
combinaison : elles ne prouvent pas à elles seules que le chemin GPU n'a jamais
été exercé, mais le rapport n'enregistre aucun échantillon exploitable pour ces
postes. Les empreintes de déterminisme du niveau 0 sont identiques sur les trois
exécutions, ce qui sert de contrôle de non-régression pour le harnais.

## 3. Questions à trancher

Cinq hypothèses sont posées **avant** toute mesure de diagnostic. Chacune
désigne les faits qui la confirmeraient et ceux qui l'infirmeraient ; aucune
n'est retenue à l'avance.

1. **Variabilité du backend détecté.** La présence simultanée de `cpu` et de
   `webgl2` / `webgpu` vient-elle de la détection unique au `SensorManager`,
   d'un repli effectif sur échec de soumission ou timeout, ou d'un état de page
   non réinitialisé entre scénarios ? Confirmée si le backend suit l'instance
   possédée par le manager et les signaux de repli ; infirmée si la détection
   elle-même change à entrée égale.
2. **Version de maillage à `-1`.** Le `-1` observé au niveau 1 vient-il d'une
   absence de publication CPU avant la lecture, d'une frame de snapshot sans
   `_finalizeMesh()`, ou d'une lecture de `getMeshVersion()` avant le premier
   calcul complet ? Confirmée si `-1` coïncide avec l'absence de snapshot publié
   ; infirmée si un snapshot complet existe déjà à la lecture.
3. **Empreintes de déterminisme différentes.** La divergence des empreintes
   vient-elle de résultats GPU non stabilisés (ordre de réduction, précision
   flottante), d'un readback asynchrone résolu après la lecture, d'une donnée
   variable incluse à tort dans l'empreinte (comme `oracle.ms` lors de la
   deuxième exécution du banc), ou d'un mélange de chemins CPU et GPU dans une
   même exécution ? Confirmée par l'isolement du champ variable ; infirmée si
   l'empreinte rejouée sur des résultats figés redevient stable.
4. **Absence d'échantillons oracle et de repli compté.** L'absence de médiane
   pour `oracleEchantillons` et `tauxRepliCpu` vient-elle uniquement de
   l'exclusion des exécutions non recevables, ou du fait qu'aucun chemin GPU
   n'a réellement été sélectionné au moment de la mesure ? Confirmée si les
   compteurs bruts sont renseignés avant filtrage de recevabilité ; infirmée
   s'ils sont absents dès la collecte.
5. **Snapshot du cache au moment de la lecture.** Le double tampon publie-t-il
   un snapshot `stale` / `inFlight` au lieu du snapshot complet ? Confirmée si
   la lecture intervient pendant une mise à jour ; infirmée si l'échange
   atomique est toujours terminé avant la lecture.

### 3.1. Critères opérationnels figés avant mesure

Les critères ci-dessous rendent les cinq hypothèses évaluables sans laisser de
marge d'interprétation après lecture. Ils ne portent sur aucun gain, aucun
seuil de performance et aucune modification de production.

| Hypothèse | Confirmée si                                                                                                                                                                                    | Infirmée si                                                                             |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| H1        | Aux niveaux 1 ou 2, au moins une combinaison a des valeurs de `backendDetecte` ou `backendInstance` différentes entre ses trois exécutions **et** `appelsRepli > 0` sur au moins une exécution. | Aucune variation de backend n'est observée, ou la variation existe sans appel de repli. |
| H2        | Au moins une exécution de niveau 1 a `versionAvantFrames = -1` et `versionApresPublication ≥ 0`.                                                                                                | Le `-1` n'apparaît pas, ou persiste après publication.                                  |
| H3        | `empreinteResultats` est stable sur les trois exécutions d'un niveau GPU alors que `empreinteComplete` ne l'est pas.                                                                            | `empreinteResultats` est elle-même instable sur au moins un niveau GPU.                 |
| H4        | `oracleBrut.echantillons > 0` sur au moins une exécution GPU dont le rapport de banc affichait zéro exécution recevable.                                                                        | Le compteur brut est à zéro sur toutes les exécutions GPU.                              |
| H5        | Au moins une lecture après publication voit `stale = true` ou `inFlight = true` sur le snapshot du cache.                                                                                       | Toutes les lectures après publication voient `stale = false` et `inFlight = false`.     |

Le niveau 0 sert de contrôle de non-régression du harnais : ses trois
empreintes doivent rester stables. Si ce contrôle échoue, le rapport conclut à
un harnais non fiable et aucune hypothèse n'est tranchée.

## 4. Périmètre autorisé

**Inclus** : un script de diagnostic distinct dans `scripts/`, les documents de
cadrage, de rapport et de journal dans `docs/`, et les mises à jour de
`docs/TODO.md` et `docs/work-log/`.

**Exclus** : `src/`, `prototype/`, `README.md`, les ADR, les rapports archivés
du banc, le protocole gelé, le cadrage du banc, les seuils, les paliers, les
tolérances, les quatre fichiers `producteur-v-banc-decisionnel-*.json`, et
`_enableQueryRasterGpu` qui reste `false`.

**Aucune lecture de gain** : le script ne calcule ni ne publie `gains`,
`gainIntegre`, `coutPropreMs`, de comparaison baseline/candidat ni de verdict
d'adoption. Son rapport ne porte pas le préfixe `producteur-v-banc-decisionnel`
et n'écrase aucun rapport archivé.

**Aucun rejeu du banc décisionnel** : ni `--executer` sur
`producteur-v-banc-decisionnel.mjs`, ni
`OPEN_SENSOR_PRODUCTEUR_V_BANC_DECISIONNEL=1`, ni l'accord du banc. Le
diagnostic utilise son propre lanceur et son propre accord.

## 5. Garde-fous d'exécution

- Mode **vérification par défaut** : aucune mesure, aucun navigateur, aucun
  rapport écrit.
- Exécution conditionnée à `--executer`, à
  `OPEN_SENSOR_PRODUCTEUR_V_DIAGNOSTIC_GPU=1` et à un fichier d'accord hors
  dépôt désigné par `OPEN_SENSOR_PRODUCTEUR_V_DIAGNOSTIC_GPU_ACCORD`, avec des
  marqueurs explicites distincts de ceux du banc décisionnel.
- L'empreinte de diagnostic n'inclut que des résultats sérialisables stables :
  exclusion explicite des durées `ms`, de `Date`, de `Math.random` et de tout
  ordre de sérialisation non figé. Un contrôle de non-régression exige que le
  niveau 0 reste stable sur trois exécutions.
- Collecte limitée aux indicateurs de diagnostic : backend détecté par
  scénario et exécution, version et empreinte de maillage au moment de la
  lecture, état `stale` / `inFlight` du cache, compteurs bruts d'échantillons
  oracle et de repli avant filtrage, hash des résultats d'oracle, état du device
  WebGPU et erreurs navigateur.
- Sortie : `docs/performance/runs/producteur-v-diagnostic-non-determinisme-gpu.json`
  et, si utile, un `.md` associé, avec les faits observés et les hypothèses
  confirmées ou infirmées, sans aucun champ de gain.

## 6. Effet sur les portes

Ce cadrage ne modifie aucun état. Le verdict du banc reste `non_recevable` et
`gainIntegre: null` ; G4 reste KO, G5 reste négative, G6 n'est pas ouverte,
ADR-0014 reste brouillon, ADR-0018 reste en attente, le backend de calcul reste
non adopté et `README.md` reste inchangé. Aucune réouverture d'ADR n'est
autorisée par ce document.

## 7. Validation et engagements

Avant tout commit : `npm test`, `npm run lint`, `npm run preflight`,
`npx prettier --check .` et `git diff --check`. Commits locaux uniquement, avec
`git -c commit.gpgsign=false commit --no-gpg-sign`. Aucun push ni merge.

Ce document est une **proposition** : aucun accord de diagnostic n'est encore
enregistré, aucun navigateur n'est lancé, aucune mesure n'est lue et aucun
commit n'est effectué pour ce diagnostic.

## 8. Références

- [Verdict consolidé du banc](runs/producteur-v-banc-decisionnel-verdict.json)
- [Rapport niveau 0](runs/producteur-v-banc-decisionnel-0.json),
  [niveau 1](runs/producteur-v-banc-decisionnel-1.json),
  [niveau 2](runs/producteur-v-banc-decisionnel-2.json)
- [Cadrage du banc décisionnel](cadrage-banc-decisionnel-producteur-v.md)
- [Protocole measure-only gelé](protocole-producteur-v-measure-only.md)
- [ADR-0021 — backend de calcul](../decisions/ADR-0021-backend-calcul-producteur-v.md)
- [Journal du 24 novembre](../work-log/2026-11-24.md)
