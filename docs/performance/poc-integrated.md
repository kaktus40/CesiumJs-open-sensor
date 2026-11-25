# POC GPU d’occlusion — campagne intégrée

> **Commandes historiques.** Les aliases `benchmark:poc-integrated` et
> `benchmark:poc-integrated:hardware` ont été retirés de `package.json`. Ce
> rapport reste une archive de la campagne close ; aucun banc n'est relancé par
> défaut.

## Statut

Phase 6 du [plan POC](../technical/poc-gpu-occlusion-plan.md) exécutée le
23 novembre 2026, puis qualification matérielle demandée par l’utilisateur.
Campagne intégrée `tiles3d` à 500 senseurs avec rendu Cesium actif, comparaison
baseline/POC et proposition d’ADR.

Référence : commit `d12733a`, tag `reference-pre-poc`.

- Script : `scripts/poc-integrated.mjs`
- Configuration navigateur : `scripts/poc-browser.mjs`
- Specs : `Specs/PocIntegratedSpec.js`, `Specs/PocBrowserSpec.js`
- Rapports archivés :
  [`runs/poc-integrated.json`](runs/poc-integrated.json) et
  [`runs/poc-integrated-hardware.json`](runs/poc-integrated-hardware.json)
- Synthèse matérielle :
  [`poc-hardware-qualification.md`](poc-hardware-qualification.md)
- Proposition d’ADR :
  [ADR-0016](../decisions/ADR-0016-proposition-criteres-gpu-poc.md)

## Commande

```bash
# Exploration logicielle, rapport archivé d'origine
npm run benchmark:poc-integrated

# Qualification matérielle NVIDIA, rapports suffixés
npm run benchmark:poc-integrated:hardware
```

Variables possibles : `OPEN_SENSOR_POC_ORACLE`, `OPEN_SENSOR_POC_KERNEL_REPORT`,
`OPEN_SENSOR_POC_VIEW_REPORT`, `OPEN_SENSOR_CPU_SCENARIOS`,
`OPEN_SENSOR_POC_INTEGRATED_REPORT`, `OPEN_SENSOR_POC_GPU`,
`PLAYWRIGHT_CHROMIUM_EXECUTABLE`, `PLAYWRIGHT_CHROMIUM_ARGS`,
`OPEN_SENSOR_POC_HARDWARE_ENV`, `OPEN_SENSOR_POC_PORT`. Le mode logiciel reste le
mode par défaut.

## Protocole

- Le banc ouvre le prototype Cesium avec Playwright et désactive la boucle de
  rendu automatique : `useDefaultRenderLoop = false`,
  `requestRenderMode = false`, appel explicite à `viewer.render()`.
- Il construit 500 `DetailedSensor` avec le sampler 3D Tiles de production,
  200 proxies, volume `DetailedSensorVolume` attaché à la scène réelle, puis
  mesure la construction et le rendu.
- Le gain porte sur la portion remplacée : le sampler CPU 3D Tiles archivé
  (582,91 ms à 500 senseurs) contre le pipeline GPU archivé de la phase 3,
  la publication de la phase 4 et le readback complet.
- La construction des 500 volumes et le rendu Cesium sont identiques dans les
  deux scénarios ; ils sont mesurés et publiés, mais exclus du gain.
- Les mesures de pipeline, publication et readback sont reprises des rapports
  archivés, sans remesure, pour ne pas mélanger les qualifications.
- Les critères d’exactitude figés sont évalués **avant** toute lecture de gain.
- Aucune assertion de timing ni dépendance à la première frame n’est ajoutée à
  la suite e2e. Le critère visuel automatique et la revue humaine restent
  conservés.

## Mesures intégrées

| Poste                              |    Valeur |
| ---------------------------------- | --------: |
| Sampler CPU 3D Tiles, 500 senseurs | 582,91 ms |
| Pipeline GPU (phase 3)             |   3,30 ms |
| Publication du snapshot (phase 4)  |   0,09 ms |
| Readback complet (phase 4)         |   0,20 ms |
| Occlusion POC totale               |   3,59 ms |
| Gain arithmétique                  |   99,38 % |

Contexte navigateur, sans influence sur le gain :

| Poste                          |                     Valeur |
| ------------------------------ | -------------------------: |
| Construction de 500 volumes    |                  328,20 ms |
| Rendu Cesium, une frame        |                   96,00 ms |
| Scénario CPU complet `tiles3d` |                1 615,35 ms |
| Canvas                         |                   1280×720 |
| Rendu                          | ANGLE / Vulkan SwiftShader |

Le scénario CPU complet archivé inclut 1 012,43 ms de calcul de base, 582,91 ms
de sampler 3D Tiles et le reste en frais de construction et de rendu. Le gain
calculé ici ne prétend donc pas remplacer les 1 615 ms par 3,59 ms : il isole le
poste que le POC remplace.

### Qualification matérielle

Le même protocole a été rejoué sur RTX 5060 avec ANGLE/NVIDIA, WebGL2 et timer
GPU. Le renderer, le mode navigateur et les arguments sont archivés dans le
rapport matériel.

| Poste                              | SwiftShader |    NVIDIA |
| ---------------------------------- | ----------: | --------: |
| Sampler CPU 3D Tiles, 500 senseurs |   582,91 ms | 582,91 ms |
| Pipeline GPU                       |     3,30 ms |   2,70 ms |
| Publication du snapshot            |     0,09 ms |   0,11 ms |
| Readback complet                   |     0,20 ms |   0,30 ms |
| Occlusion POC totale               |     3,59 ms |   3,11 ms |
| Gain arithmétique                  |     99,38 % |   99,47 % |
| Rendu Cesium, 500 volumes          |    96,00 ms | 325,47 ms |

La mesure de rendu logicielle est une unique frame soumise au CPU, contre une
médiane de trois frames mesurée par timer GPU sur matériel. Ces deux valeurs ne
sont pas comparables et ne sont pas incluses dans le gain. Le banc e2e P12.0
matériel mesure 566,28 ms pour 500 volumes en 1920×1080, dans un scénario
différent et sans pipeline POC branché.

## Exactitude avant gain

| Critère figé                        | Résultat                                         |
| ----------------------------------- | ------------------------------------------------ |
| Zéro désaccord hit/null             | **OK** — 0                                       |
| `                                   | d_gpu - d_cpu                                    | ≤ max(1e-3 m, 1e-5 d_cpu)` | **ÉCHEC** — 146 écarts |
| Cohérence V publié / surface GPU    | **OK** — 0                                       |
| Cohérence requêtes `viewOf()` / GPU | **OK** — 0                                       |
| Cohérence avec le minimum exhaustif | **OK** — 0                                       |
| Gain ≥ 25 % avec rendu Cesium actif | **99,47 % sur matériel**, critère révisé atteint |

Ces résultats d’exactitude sont identiques sous SwiftShader et sur NVIDIA. La
qualification matérielle apporte la confirmation du gain. La révision 1 de
l’ADR-0015 définit désormais `d_cpu` comme le minimum exhaustif, critère pour
lequel le POC enregistre 0 écart de distance.

Les 146 écarts de distance ont une cause établie : le visiteur CPU s’arrête
avant d’avoir examiné tous les occulteurs, alors que le kernel GPU calcule le
minimum global. Le GPU renvoie dans ces cas un occulteur plus proche. Ce n’est
pas un écart de précision flottante ; la tentative double-float antérieure
avait déjà échoué avec 58 écarts et un gain isolé de −58,2 %.

## Conclusion

**Le critère initial n’était pas atteint** : la tolérance de distance échouait
sur 146 rayons avec la définition initiale de `d_cpu`. La qualification
matérielle a levé la seconde réserve : le gain est confirmé sur RTX 5060, avec
rendu Cesium actif et timer GPU.

Après arbitrage, l’ADR-0015 a été révisée en définissant `d_cpu` comme le
minimum exhaustif. Au regard de ce critère révisé, le POC satisfait l’oracle et
le seuil de gain. Cette conclusion ne vaut pas accord d’implémentation : aucune
modification de `src/`, aucun push et aucune intégration au dépôt principal ne
sont autorisés. Le commit local demandé par l’utilisateur est préparé
séparément.

## Proposition d’ADR

Une [ADR-0016](../decisions/ADR-0016-proposition-criteres-gpu-poc.md) est
proposée sous forme de brouillon. Elle soumet deux options exclusives à une
décision explicite :

- **A** — définir `d_cpu` comme le minimum exhaustif ; la campagne matérielle
  est déjà versée au dossier et confirme le gain ≥ 25 % ;
- **B** — conserver l’ADR-0015 et clore la piste pour ce jalon.

L’utilisateur a adopté l’option A, figé `viewOf()` en snapshot N-1 synchrone et
demandé un commit local. L’ADR-0015 a été révisée explicitement en conséquence.
Aucune modification de `src/`, aucun push et aucune intégration au dépôt
principal ne sont autorisés par cette décision.

## Limites

- Le gain porte sur le sampler 3D Tiles seul, pas sur l’ensemble des 1 615 ms du
  scénario CPU.
- Les temps GPU, publication et readback proviennent de micro-bancs isolés ; le
  banc intégré ne les remesure pas dans le viewer. Chaque qualification garde ses
  propres rapports, sans mélange entre SwiftShader et NVIDIA.
- Une seule itération de rendu est utilisée sous SwiftShader, conformément au
  protocole du banc e2e existant.
- Les kernels autres que 3D Tiles ne sont pas implémentés.
- Le pipeline POC n’est pas branché sur le banc e2e P12.0 : les 566,28 ms de 500
  volumes ne mesurent pas le gain d’occlusion.
- Le banc e2e matériel ne contient aucune assertion de timing ni de première
  frame ; le critère visuel automatique et la revue humaine sont conservés.

## Validation

- `npm run benchmark:poc-integrated` : rapport archivé, conclusion bloquée.
- `npm run benchmark:poc-integrated:hardware` : rapport archivé, gain confirmé,
  exactitude toujours en échec.
- `npm test` : **269 passed, 0 failed**, dont les specs de la phase 6 et de la
  configuration navigateur.
- `npx eslint` sur les scripts et specs modifiés : OK.
