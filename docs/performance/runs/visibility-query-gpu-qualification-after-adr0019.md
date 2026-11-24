# Requalification G3 du backend GPU après ADR-0019 (24 novembre 2026)

Statut : **exactitude intégrée conservée**, en mesure seule. Ce document ne
réouvre ni G4, ni G5, ni G6, n’adopte pas le backend GPU et ne modifie aucun
seuil, tolérance ou résolution. `src/` n’est pas modifié.

## Commande

```sh
OPEN_SENSOR_POC_GPU=hardware \
  OPEN_SENSOR_QUERY_GPU_PORT=5190 \
  OPEN_SENSOR_QUERY_GPU_REPORT=docs/performance/runs/visibility-query-gpu-qualification-after-adr0019.json \
  node scripts/qualify-query-gpu.mjs
```

Rapport archivé :
[`visibility-query-gpu-qualification-after-adr0019.json`](visibility-query-gpu-qualification-after-adr0019.json).
Le rapport officiel du 23 novembre n’est pas écrasé.

## Protocole inchangé

Le banc `scripts/qualify-query-gpu.mjs` compare trois chemins sur les douze
scénarios G3 : backend GPU, chemin CPU G3 témoin et oracle indépendant. Le
drapeau interne `_enableQueryRasterGpu` est activé **uniquement dans la page de
qualification**, jamais par défaut dans la production. Aucune mesure de temps,
aucune assertion e2e, aucun viewer Cesium concurrent : le contexte WebGL2 est
dédié au calcul.

Critères figés avant lecture : zéro désaccord GPU/CPU et GPU/oracle sur
`hit`/`null`, `occluded`, distance dans `max(10⁻³ m, 10⁻⁵ × d_cpu)`, angles NED
à `10⁻⁹`, facette et `beamDistance`. Rasterisation interne conservée à 256 × 256.

Matériel : renderer `ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 5060 Laptop
GPU/PCIe/SSE2, OpenGL 4.5.0)`, WebGL 2.

## Résultat

| Mesure                             | Valeur |
| ---------------------------------- | -----: |
| Scénarios G3                       |     12 |
| Scénarios volumiques               |      7 |
| Senseurs effectivement traités GPU |      6 |
| Écarts backend                     |      0 |
| Écarts oracle                      |      0 |
| Verdict backend                    |     OK |
| Verdict oracle                     |     OK |
| GPU exercé                         |   true |
| Acceptation                        |   true |

ADR-0019 et ADR-0020 n’ont donc pas dégradé l’exactitude de `viewOf()` quand le
backend GPU est activé à l’exécution dans le banc. Cette preuve couvre
l’intégration dans `SensorManager`, pas le gain net G5 ni une géométrie b3dm
chargée pour l’occasion.

## Périmètre conservé

- aucun fichier de `src/` n’est modifié ;
- `_enableQueryRasterGpu` reste `false` par défaut ;
- aucun seuil, aucune tolérance ni aucune résolution n’est modifié ;
- aucune campagne visuelle ou matérielle officielle n’est relancée ;
- aucune conclusion de performance n’est tirée du banc, qui ne mesure pas le
  temps.

## Références

- [Rapport JSON](visibility-query-gpu-qualification-after-adr0019.json)
- [Qualification G3 historique](../visibility-query-qualification.md)
- [Qualification GPU historique](visibility-query-gpu-qualification.json)
- [ADR-0018](../../decisions/ADR-0018-rasterisation-gpu-requete.md)
- [ADR-0020](../../decisions/ADR-0020-exactitude-noyau-3dtiles-ob.md)
