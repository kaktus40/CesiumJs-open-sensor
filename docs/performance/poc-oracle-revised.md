# Oracle révisé ADR-0015 révision 1

> **Commandes historiques.** L'alias `benchmark:poc-oracle:revised` a été retiré
> de `package.json`. Ce rapport reste une archive de la campagne close ; aucun
> banc n'est relancé par défaut.

## Statut

Lot 1 du [dossier d’implémentation](../technical/poc-gpu-implementation-dossier.md)
terminé le 23 novembre 2026 sur la branche `feat/gpu-occlusion-3dtiles`. Aucun
GPU n’a été utilisé et aucun fichier de `src/` n’a été modifié.

- Script : `scripts/poc-oracle-revised.mjs`
- Spec : `Specs/PocOracleRevisedSpec.js`
- Rapport : [`runs/poc-oracle-revised.json`](runs/poc-oracle-revised.json)
- Décision : [ADR-0015 révision 1](../decisions/ADR-0015-contexte-gpu-independant-sensor-manager.md)

## Commande

```bash
npm run benchmark:poc-oracle:revised
```

## Contrat révisé

La distance CPU de référence `d_cpu` est désormais le **minimum exhaustif** sur
tous les occulteurs candidats, calculé sans arrêt anticipé. L’ancienne distance
du visiteur CPU reste archivée par rayon sous `legacyDistance` et
`legacyOccluderId`, uniquement comme diagnostic.

La tolérance numérique n’est pas modifiée :

`|d_gpu - d_cpu| ≤ max(1e-3 m, 1e-5 × d_cpu)`

avec `d_cpu = minimum exhaustif`. L’écart en ULP reste diagnostique et n’est
pas un critère d’admission.

## Protocole

- Les trois jeux ADR-0015 sont rejoués avec le sampler instrumenté historique,
  qui reproduit exactement les distances de production.
- Un second calcul examine tous les proxies sans arrêt anticipé et retient le
  minimum global avec l’identifiant de l’occulteur correspondant.
- Chaque enregistrement expose les deux distances, les deux identifiants et les
  indicateurs `classificationChanged`, `distanceChanged` et `occluderIdChanged`.
- Les deux références sont évaluées avec la même tolérance via
  `evaluateRevisedOracle`, sans timing ni navigateur.
- Le rapport est déterministe : seules les horodatages varient entre deux
  exécutions.

## Résultats

| Poste                              |            Valeur |
| ---------------------------------- | ----------------: |
| Jeux / rayons / hits               | 3 / 6 144 / 2 567 |
| Changements de classification      |                 0 |
| Changements de distance            |               146 |
| Changements d’identifiant          |               146 |
| Écart maximal visiteur / exhaustif |        3 510,75 m |
| Écarts avec l’ancienne référence   |               146 |
| Écarts avec la référence révisée   |                 0 |
| Hash révisé                        |       `c2f9d8df…` |
| Hash historique                    |       `f36d9c28…` |

Le maximum de 3 510,75 m confirme que la divergence n’est pas numérique : elle
vient de l’arrêt anticipé du visiteur CPU, qui peut retenir un occulteur plus
éloigné que le minimum global. Les 146 rayons concernés sont archivés avec leur
distance historique, leur distance révisée et l’écart tolerant.

## Tests

Cinq tests ont été ajoutés dans `Specs/PocOracleRevisedSpec.js` :

1. rejeu déterministe des trois jeux et comptage de la divergence historique ;
2. égalité avec `computeExhaustiveMin` déjà utilisé par le POC ;
3. rejet de l’ancienne distance comme référence et acceptation de la révisée ;
4. évaluation des séries historique et révisée sans GPU ;
5. rapport déterministe avec les deux références.

`npm test` passe à **274 passed, 0 failed**. ESLint et Prettier sont verts.

## Portée

Aucune modification de `src/`, aucun GPU, aucun changement d’assertion e2e et
aucun push. Ce rapport ne mesure pas le gain : il fournit uniquement la
référence d’exactitude requise pour les lots suivants.

Le lot 2 peut désormais être engagé sur la branche d’implémentation : contexte
WebGL2 propriété du `SensorManager`, repli CPU complet et destruction
idempotente.
