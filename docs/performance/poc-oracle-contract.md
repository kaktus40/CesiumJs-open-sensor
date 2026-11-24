# Oracle du POC GPU d’occlusion — contrat de phase 1

## Statut

Phase 1 du [plan POC](../technical/poc-gpu-occlusion-plan.md) exécutée le
23 novembre 2026. Oracle **measure-only** : aucun GPU, aucun shader, aucune
modification du sampler CPU de production. Le POC peut modifier `src/`, mais ne
le fait pas encore à ce stade.

Référence de comparaison : commit `d12733a`, tag `reference-pre-poc`.

- Script : `scripts/poc-oracle.mjs`
- Spec : `Specs/PocOracleSpec.js`
- Rapport archivé : [`runs/poc-oracle.json`](runs/poc-oracle.json)
- Rapport ADR-0015 dont il découle :
  [`tiles3d-cpu-oracle.md`](tiles3d-cpu-oracle.md)

## Commande

```bash
node scripts/poc-oracle.mjs
```

La variable `OPEN_SENSOR_POC_ORACLE_REPORT` permet d’écrire le rapport ailleurs.
Par défaut : `docs/performance/runs/poc-oracle.json`.

## Protocole

1. `buildPocDatasets()` appelle `buildDatasets()` de l’oracle ADR-0015 : mêmes
   proxies, mêmes rayons, même ordre d’insertion, même portée de 900 km.
2. Un sampler instrumenté, `createInstrumentedTiles3DSampler()`, reproduit
   exactement le calcul de `createTiles3DFirstHitSampler()` : même visite BVH,
   même départage strict `< closest`, mêmes tests sphère puis OBB.
3. Pour chaque rayon, l’instrumentation ajoute l’identifiant du proxy ayant
   fourni le hit retenu. Si la distance diffère d’un seul bit de la référence,
   la construction du jeu échoue : l’oracle ne tolère aucune dérive.
4. Les champs de passe 1 sont réservés et valent `null` / `[]` / `false` tant
   qu’aucune broad phase n’est appliquée.

Le comportement d’arrêt anticipé non globalement ordonné du visiteur CPU est
conservé comme référence. Le POC ne le corrige pas silencieusement : la passe 1
devra précisément éviter de rejouer ce type de décision.

## Jeux archivés

| Jeu                     | Proxies | Rayons | Hits | Hash d’entrée (12) | Hash de l’oracle POC (12) |
| ----------------------- | ------: | -----: | ---: | ------------------ | ------------------------- |
| `synthetique-200`       |     200 |  2 048 | 1095 | `7d9d725a050a`     | `3a397f14321a`            |
| `synthetique-400-dense` |     400 |  2 048 | 1296 | `cb19d9473c86`     | `9a380e24d01c`            |
| `fixture-derivee-72`    |      72 |  2 048 |  176 | `55ed1750a79f`     | `0e1178aff165`            |

Total : **2 567 hits sur 6 144 rayons**. Les hashes longs sont dans le rapport
JSON. Le hash d’entrée couvre proxies et rayons ; le hash de l’oracle POC couvre
les enregistrements enrichis. Le hash global du rapport est
`f36d9c281d0cc8fe09eabbf6356cb7a99e005d61e8e77b58e8bbe7ab12cb35ff`.

## Schéma d’un enregistrement

```json
{
  "rayIndex": 12,
  "classification": "hit",
  "distance": 7744.074887983592,
  "occluderId": "synthetique-17",
  "candidateCount": null,
  "candidateIds": [],
  "fallbackReason": null,
  "fallbackUsed": false
}
```

| Champ            | Type              | Rôle                                                              |
| ---------------- | ----------------- | ----------------------------------------------------------------- |
| `rayIndex`       | `number`          | Index stable du rayon dans le jeu.                                |
| `classification` | `"hit" \| "null"` | Décision CPU de référence. Aucun désaccord n’est toléré.          |
| `distance`       | `number \| null`  | Distance CPU de premier hit, non quantifiée.                      |
| `occluderId`     | `string \| null`  | Proxy retenu par le visiteur CPU ; `null` si aucun hit.           |
| `candidateCount` | `number \| null`  | Nombre de candidats de passe 1 ; `null` avant annotation.         |
| `candidateIds`   | `string[]`        | Identifiants proposés par la passe 1, triés lors de l’annotation. |
| `fallbackReason` | `string \| null`  | Motif de repli CPU sur ce rayon, ou `null`.                       |
| `fallbackUsed`   | `boolean`         | `true` dès que `fallbackReason` est renseigné.                    |

## Contrat de passe 1

`applyBroadPhase(dataset, annotations)` attend un tableau de longueur
`dataset.rayCount`, indexé par `rayIndex`, avec :

```json
{ "candidateIds": ["synthetique-17"], "fallbackReason": null }
```

- `candidateIds` peut contenir des faux positifs : la passe 2 les éliminera.
- Un hit dont `occluderId` n’est pas dans `candidateIds` est un **faux négatif**,
  sauf si `fallbackReason` est renseigné pour ce rayon.
- `evaluateBroadPhase(dataset)` retourne `falseNegatives`, `fallbackCount`,
  `candidateTotal`, `maxCandidates` et `meanCandidates`.
- Un dépassement de capacité doit produire un repli CPU explicite, jamais un
  rejet silencieux.

Le spec vérifie les trois cas : passe 1 correcte (0 faux négatif), occulteur
retiré d’un hit (1 faux négatif détecté), puis repli explicite sur ce même rayon
(0 faux négatif, 1 repli).

## Comparaison d’un résultat candidat

`compareToReference(reference, actual, tolerance?)` applique les règles figées :

1. `classification` doit être identique (« hit » ou « null ») ;
2. pour deux hits :
   `|d_gpu - d_cpu| ≤ max(1e-3 m, 1e-5 × |d_cpu|)` ;
3. `countUlps()` est ajouté au résultat, mais **uniquement comme diagnostic**.
   L’écart en ULP n’est pas un critère d’admission et ne remplace pas la
   tolérance en mètres.

Cette séparation évite de répéter le cas du micro-banc double-float : 58
divergences à environ `1e-12 m` avaient conduit à un gain isolé de −58,2 % sans
jamais remettre en cause la classification.

## Limites

- L’oracle couvre uniquement les proxies 3D Tiles. Les autres familles
  d’occluders (ellipsoïde, OBB, cylindre, plan, triangles, terrain) devront être
  ajoutées à la phase 3 sans assouplir ce contrat.
- Aucun GPU n’est impliqué : ce document ne qualifie ni le gain ni la latence.
- Le rapport ne mesure pas encore la passe 1 : les champs correspondants sont
  volontairement vides.

## Validation

- `node scripts/poc-oracle.mjs` : 6 144 rayons, 2 567 hits, hashes stables ✅.
- `npm test` dans le worktree : **249 passed, 1 failed** ; les 4 specs du POC
  passent ✅.
- L’échec restant, `DetailedSensorVisualizer rendering / adds and removes the
volume primitive with its entity`, est **préexistant** : il se produit
  également sur la référence `d12733a` dans le dépôt principal avec la même
  commande. Il n’est pas introduit par la phase 1 et n’est pas corrigé ici.
- `npx eslint scripts/poc-oracle.mjs Specs/PocOracleSpec.js` : OK.
- `node --check` sur les deux fichiers JavaScript : OK.
- `npx prettier --check` sur les fichiers modifiés : OK.
