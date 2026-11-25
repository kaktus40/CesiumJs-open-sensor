# POC GPU d’occlusion — qualification matérielle

> **Commandes historiques.** Les aliases `benchmark:poc-*:hardware` ont été
> retirés de `package.json`. Ce rapport reste une archive de la campagne close ;
> aucun banc n'est relancé par défaut.

## Statut

Campagne matérielle exécutée le 23 novembre 2026 sur GPU NVIDIA. Elle répond au
besoin d’inventaire et de qualification de l’ADR-0015, sans lever le blocage
d’exactitude.

- Script d’inventaire : `scripts/poc-gpu-detect.mjs`
- Configuration partagée : `scripts/poc-browser.mjs`
- Rapports :
  [`poc-kernels-hardware.json`](runs/poc-kernels-hardware.json),
  [`poc-view-contracts-hardware.json`](runs/poc-view-contracts-hardware.json),
  [`poc-integrated-hardware.json`](runs/poc-integrated-hardware.json),
  [`poc-e2e-hardware.json`](runs/poc-e2e-hardware.json)

## Inventaire

| Élément         | Valeur                                                          |
| --------------- | --------------------------------------------------------------- |
| GPU intégré     | Intel Arrow Lake-S, `i915`, Mesa 26.3.1                         |
| GPU discret     | NVIDIA GeForce RTX 5060 Laptop GPU, 8 151 Mo                    |
| Pilote NVIDIA   | 620.73.04                                                       |
| Vulkan          | 1.4.363, périphériques Intel et NVIDIA visibles                 |
| Session         | `DISPLAY=:0`, Wayland actif                                     |
| Chromium        | Playwright 1255, binaire système `/usr/bin/chromium` disponible |
| WebGL2 matériel | ANGLE / NVIDIA GeForce RTX 5060, OpenGL 4.5.0                   |
| Timer GPU       | `EXT_disjoint_timer_query_webgl2` disponible                    |

Sans option, Chromium headless utilise **SwiftShader** et Chromium headful utilise
**Intel**. La sélection NVIDIA a nécessité :

```bash
OPEN_SENSOR_POC_GPU=hardware
PLAYWRIGHT_CHROMIUM_ARGS="--ozone-platform=x11"
__NV_PRIME_RENDER_OFFLOAD=1
__GLX_VENDOR_LIBRARY_NAME=nvidia
```

Le mode matériel du POC ouvre donc un navigateur headful et applique cet offload.
Les rapports SwiftShader archivés restent inchangés : les rapports matériels sont
écrits dans des fichiers distincts.

## Commandes

```bash
npm run benchmark:poc-kernels:hardware
npm run benchmark:poc-view-contracts:hardware
npm run benchmark:poc-integrated:hardware

PLAYWRIGHT_CHROMIUM_ARGS="--ozone-platform=x11" \
__NV_PRIME_RENDER_OFFLOAD=1 \
__GLX_VENDOR_LIBRARY_NAME=nvidia \
OPEN_SENSOR_BENCHMARK_REPORT=docs/performance/runs/poc-e2e-hardware.json \
npm run benchmark:hardware
```

## Résultats POC sur NVIDIA

| Banc                      | Matériel | SwiftShader | Commentaire                       |
| ------------------------- | -------: | ----------: | --------------------------------- |
| Pipeline kernels, médiane |  2,70 ms |     3,30 ms | mêmes 6 144 rayons                |
| Readback complet          |  0,30 ms |     0,20 ms | 3 072 octets                      |
| Readback limité           |  0,50 ms |     1,00 ms | 144 octets                        |
| Occlusion POC intégrée    |  3,11 ms |     3,59 ms | pipeline + publication + readback |
| Gain sur sampler CPU      |  99,47 % |     99,38 % | 582,91 ms de référence            |

L’exactitude reste identique au banc logiciel :

- 0 désaccord hit/null ;
- 0 écart avec le minimum exhaustif ;
- 146 écarts de distance avec l’oracle ADR-0015 ;
- 0 écart V/GPU et 0 écart requête/GPU ;
- 0 lecture partielle sur les deux contrats.

Le gain mesuré sur matériel est donc cohérent avec le gain exploratoire, mais il
**ne peut pas être retenu** : le critère de distance figé échoue toujours. La
qualification matérielle est désormais acquise ; le seul blocage restant est
sémantique.

## Banc e2e matériel P12.0

Le banc officiel a été exécuté sur le même GPU, en 1920×1080, avec timer GPU.

| Scénario                                   |   Médiane |
| ------------------------------------------ | --------: |
| Base sans volume                           |   0,42 ms |
| 100 volumes HIGH                           | 135,66 ms |
| 500 volumes HIGH                           | 566,28 ms |
| 500 volumes HIGH + samplers terrain/tuiles | 507,81 ms |
| 500 volumes AUTO + samplers                | 489,10 ms |
| 500 volumes, demi-résolution               | 144,97 ms |
| 500 volumes, quart de résolution           |  39,10 ms |
| Budget PERFORMANCE                         | 143,53 ms |
| Budget PERFORMANCE_MAX                     |  43,18 ms |

Le rendu avec samplers est plus rapide que sans : l’occlusion réduit le
remplissage. Ce résultat est publié tel quel et ne valide pas le pipeline POC,
qui n’est pas branché sur ce banc e2e.

Le banc intégré POC mesure 325,47 ms/frame en 1280×720 avec 500 volumes. La
différence avec les 566,28 ms du banc e2e vient du canvas, du scénario et de
l’absence de diagnostic de remplissage. Les deux mesures ne sont pas
contradictoires et ne doivent pas être additionnées.

## Interprétation

- Le gain d’occlusion est confirmé sur GPU matériel, avec un ordre de grandeur
  identique à SwiftShader.
- Le coût dominant du rendu 500 volumes reste le remplissage : passer en quart de
  résolution le réduit de 566,28 ms à 39,10 ms. Le gain d’occlusion et le gain
  de résolution agissent sur des postes différents.
- Le contrat `Promise` réduit les synchronisations, mais le banc matériel de
  publication ne montre pas d’avantage clair : readback limité 0,50 ms contre
  0,30 ms pour le readback complet. L’utilisateur a retenu le snapshot N-1
  synchrone.
- Le critère visuel automatique et la revue humaine restent conservés ; le banc
  e2e matériel ne contient aucune assertion de timing ni de première frame.

## Conclusion

Le POC dispose des deux éléments exigés par l’ADR-0015 : oracle et banc matériel.
Le gain net intégré calculé est bien supérieur à 25 % sur matériel. La décision
explicite de l’utilisateur a retenu l’option A de l’
[ADR-0016](../decisions/ADR-0016-proposition-criteres-gpu-poc.md) : `d_cpu` est
désormais le minimum exhaustif dans la révision 1 de l’ADR-0015, et `viewOf()`
reste un snapshot N-1 synchrone avec fraîcheur explicite.

Cette décision ne vaut pas accord d’implémentation. Aucune modification de
`src/`, aucun push et aucune intégration au dépôt principal ne sont autorisés ;
seul un commit local du POC a été demandé.
