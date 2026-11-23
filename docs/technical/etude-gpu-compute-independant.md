# Étude — Optimisations GPU via contexte WebGL2 indépendant

> Étude du 23 novembre 2026. Aucun prototype, aucune modification de `src/`.
> Elle prolonge [audit-compute-webgl2.md](audit-compute-webgl2.md) avec la
> contrainte architecturale actée pour les travaux GPU : **contexte WebGL2
> indépendant de Cesium, entièrement contrôlé par la bibliothèque, dont le cycle
> de vie est lié au `SensorManager`**.

## Objectif

Identifier les calculs CPU portables sur GPU pour soulager le chemin de mise à
jour des senseurs, en évaluant le bénéfice attendu, les contraintes de
précision, le coût de synchronisation et la compatibilité avec les contrats
existants (`viewOf()`, maillage V, `sensorSignature`, `getMeshVersion()`,
`HIGH`, budget CPU 2 ms/image).

## Baseline mesurée

Source : [cpu-scenarios.json](../performance/runs/cpu-scenarios.json), 500
senseurs, 148 500 rayons, 3 exécutions, Node.js, wrappers locaux instrumentés.
Les valeurs sont des médianes instrumentées : utiles pour comparer des postes,
pas pour additionner avec le total non instrumenté.

| Scénario    |    Total | `beginScan` | Boucle hors hit | `firstHit` | `raycast` analytique | Sampler terrain | Sampler 3D Tiles | `finalizeMesh` |
| ----------- | -------: | ----------: | --------------: | ---------: | -------------------: | --------------: | ---------------: | -------------: |
| `reference` | 1 012 ms |      130 ms |           58 ms |     956 ms |               928 ms |               0 |                0 |          46 ms |
| `terrain`   | 1 090 ms |      132 ms |           53 ms |   1 070 ms |               969 ms |           48 ms |                0 |          46 ms |
| `tiles3d`   | 1 615 ms |      176 ms |           64 ms |   1 631 ms |               975 ms |               0 |           583 ms |          49 ms |
| `combined`  | 1 810 ms |      179 ms |           68 ms |   1 698 ms |               974 ms |           52 ms |           592 ms |          47 ms |

Lecture : le `raycast` analytique des occulteurs reste le poste dominant en
valeur absolue ; le **sampler 3D Tiles** est le premier coût variable ajouté par
la scène (≈541–592 ms). Le relief est marginal (≈48 ms). Le `beginScan` et
`finalizeMesh` sont secondaires.

## Contrainte d’architecture

Le contexte GPU envisagé n’est pas `scene.context` de Cesium :

- **Propriétaire** : le `SensorManager`. Il crée/lazy-init le contexte, l’expose
  aux calculs GPU des senseurs qu’il gère, et le détruit dans `destroy()`.
- **Indépendance** : pas d’accès aux classes/contextes privés Cesium, pas de
  dépendance au canvas Cesium, pas d’interférence avec le rendu Cesium.
- **Partage** : un contexte par manager (ou pool interne au manager), réutilisé
  entre mises à jour et entre senseurs du même manager ; pas de contexte global
  implicite.
- **Capacité** : détection explicite de WebGL2/transform feedback/extensions ;
  repli CPU complet si indisponible ou si le contexte est perdu.
- **Vie** : création différée au premier besoin GPU, destruction déterministe au
  `destroy()` du manager, idempotente comme le reste du manager.

Cette contrainte est compatible avec le modèle actuel où le manager possède déjà
l’index 3D Tiles, le sampler, les versions et le cycle de destruction.

## Carte des possibilités

| Candidat                                      |                  Coût CPU mesuré | Parallélisme                    | Précision                                            | Readback / interactivité              | Bénéfice potentiel | Priorité d’étude |
| --------------------------------------------- | -------------------------------: | ------------------------------- | ---------------------------------------------------- | ------------------------------------- | ------------------ | ---------------- |
| Sampler 3D Tiles (BVH + ray/sphère + ray/OBB) |                       541–592 ms | Très élevé : rayons × proxies   | `float32` risqué sur OBB/matrices ; double souhaitée | Interactif : alimente `viewOf()` et V | Élevé              | **P1**           |
| Raycast analytique occulteurs (BVH + formes)  |                      ~928–975 ms | Très élevé : rayons × candidats | Double sensible ; tangence/epsilon                   | Interactif : alimente `viewOf()` et V | Élevé mais risqué  | **P2**           |
| Construction carte d’horizon terrain          | ~5 ms unitaire, 14 % déjà écarté | Élevé : cellules × niveaux      | `1e-12` exigé par ADR-0013                           | Non interactif après build            | Faible à moyen     | **P3**           |
| Sampler terrain par rayon                     |                            48 ms | Moyen : rayons                  | `float32` possible à qualifier                       | Interactif                            | Faible             | **P4**           |
| Sélection candidats / `beginScan`             |    130 ms (497 ms si cellSize/2) | Moyen                           | Entiers/indices/floats                               | Interne à update                      | Faible             | **P4**           |
| `finalizeMesh` / écriture V                   |                            46 ms | Faible : écritures ordonnées    | Bit-à-bit si `HIGH` conservé                         | Produit final CPU                     | Très faible        | **P5**           |

## Analyse par candidat

### 1. Sampler 3D Tiles — candidat principal

**Ce que fait le CPU aujourd’hui.** `Tiles3DOcclusion.js` maintient un BVH de
proxies. Pour chaque rayon, `createTiles3DFirstHitSampler()` traverse le BVH,
teste la sphère englobante puis affine par OBB si présente. Le résultat est la
distance du premier hit ou `null`.

**Pourquoi c’est le meilleur candidat.** C’est le plus gros coût variable mesuré.
Les données d’entrée sont relativement régulières : tableau de proxies
(centre, rayon, demi-axes OBB) et structure BVH. Les rayons sont indépendants.
Le manager possède déjà le cycle de vie de l’index (`_tiles3D`, clear/destroy).

**Ce qui est difficile.**

- **Interactivité** : `viewOf()` et la construction du maillage V consomment le
  résultat immédiatement. Un calcul GPU synchrone impose `gl.finish()`/readback ;
  un calcul asynchrone introduit une latence ou un état périmé.
- **Précision** : le test OBB est une transformation dans le repère local de la
  tuile. En `float32`, les erreurs peuvent déplacer un premier hit ou en créer un
  faux. L’oracle CPU doit comparer les distances et la classification hit/null.
- **Structure BVH** : un BVH dynamique n’est pas trivial à parcourir en shader
  WebGL2. Il faut sérialiser nœuds/feuilles dans des textures/buffers et gérer
  la pile de traversal dans des limites de boucles.
- **Mutations** : `syncTiles3DVisibility()` ajoute/retire des tuiles. Il faut
  définir quand l’index GPU est reconstruit ou patché, et comment ce coût est
  amorti.

**Pistes d’implémentation possibles.**

- **GPGPU par fragment/transform feedback** : un rayon par invocation, BVH dans
  `texelFetch`/SSBO-like via textures, sortie distance dans buffer RGBA32F/R32F.
- **Pré-filtrage GPU, raffinement CPU** : GPU renvoie les K premiers candidats
  ou une distance conservative ; CPU confirme. Réduit le readback mais peut
  changer la classification si mal borné.
- **Résultat par champ de directions** : précalculer un champ de profondeurs pour
  un senseur/direction set, puis échantillonner. Utile seulement si les rayons
  sont stables entre updates.

**Condition d’acceptation.** Gain net mesuré sur banc matériel avec rendu Cesium
actif, incluant sérialisation BVH, dispatch, readback et consommation CPU. Aucun
écart de classification non justifié sur l’oracle.

### 2. Raycast analytique des occulteurs

**Potentiel.** ~928 ms dans le scénario de référence. Même parallélisme que les
3D Tiles.

**Freins majeurs.** Les formes analytiques (box, ellipsoid, cylinder, etc.)
passent par des conversions locales, des tests de tangence et des epsilons
numériques. Le chemin est déjà sensible en double. Le porter sur GPU demande un
encodage de descripteurs hétérogènes et un noyau plus complexe que le ray/OBB.
Le rapport coût/bénéfice est plus mauvais que pour les 3D Tiles car la
complexité d’implémentation est supérieure.

**Recommandation.** Étudier après le sampler 3D Tiles, uniquement si un schéma
de représentation GPU des descripteurs analytiques est validé par oracle.

### 3. Carte d’horizon terrain

**Potentiel.** Construction indépendante du rendu interactif des rayons ; pas de
readback dans le chemin `viewOf()` si la texture est consommée directement par
le shader. Mais la construction CPU actuelle n’est pas le poste dominant : le
sampler terrain par rayon coûte 48 ms à 500 senseurs.

**Freins.** ADR-0013 a mesuré 14 % de gain CPU sur la construction, jugé
insuffisant. La tolérance `1e-12` et l’absence de désaccord de classification
sont incompatibles avec un calcul `float32` naïf. Le passage GPU n’a de sens que
s’il produit directement la texture consommée par le rendu **et** respecte
l’oracle.

**Lien avec ADR-0014.** L’ADR-0014 porte sur l’alignement logique CPU/GPU. Un
contexte WebGL2 indépendant pourrait calculer la carte ou la table alignée, mais
ce n’est pas un gain CPU prioritaire ; c’est surtout une option d’architecture
de validation/rendu.

### 4. Sampler terrain par rayon

**Potentiel.** Faible (48 ms). Le calcul est un lookup dans la carte d’horizon
déjà construite.

**Recommandation.** Ne pas porter sur GPU en priorité. Si la carte d’horizon est
déjà sur GPU, l’échantillonnage peut y rester pour éviter un aller-retour, mais
uniquement dans un pipeline GPU cohérent de bout en bout.

### 5. `beginScan` / sélection de candidats

**Potentiel.** 130 ms en référence, mais 497 ms en cas de mauvais `cellSize`. Le
coût vient surtout de structures CPU et d’accès mémoire.

**Freins.** La grille/BVH sont des structures dynamiques de haut niveau. Les
gains GPU seraient mangés par la sérialisation. Le vrai levier ici est
algorithmique CPU, déjà en partie tranché (le `cellSize` n’apporte pas de gain
net).

**Recommandation.** Hors cible GPU.

### 6. `finalizeMesh`

**Potentiel.** 46 ms, séquentiel, produit des buffers consommés par Cesium.

**Freins.** Écriture ordonnée, format de vertex/index attendu côté CPU/Cesium.
Le gain est faible et le risque de changement de contrat élevé.

**Recommandation.** Hors cible GPU.

## Modèle d’intégration au `SensorManager`

Le manager est le bon propriétaire : il connaît déjà les versions terrain/3D
Tiles, les senseurs attachés, l’index 3D Tiles et le cycle `destroy()`.

```text
SensorManager
  ├─ OccluderRegistry / tiles3D index / versions   (existant)
  ├─ GpuComputeContext?                             (nouveau, optionnel)
  │    ├─ capabilities / backend
  │    ├─ programs / pipelines
  │    ├─ buffers / textures / readback staging
  │    └─ destroy()
  └─ destroy() -> détruit aussi GpuComputeContext
```

Règles proposées :

- **Lazy init** : ne pas créer de contexte WebGL2 si aucune fonctionnalité GPU
  n’est active.
- **Feature flag interne** : activer par capacité mesurée, pas par défaut
  silencieux.
- **Fallback CPU** : toute erreur de compilation, perte de contexte, extension
  absente ou readback invalide repasse au CPU sans casser `update()`/`viewOf()`.
- **Pas d’état Cesium** : aucun prélèvement de `scene.context`.
- **Budget explicite** : le coût GPU compte dans le budget de frame ; pas de
  `gl.finish()` caché hors mesure.

## Stratégie de synchronisation

C’est le point bloquant principal pour les candidats interactifs.

| Stratégie      | Description                                      | Compatibilité `viewOf()`/V                | Risque                                     |
| -------------- | ------------------------------------------------ | ----------------------------------------- | ------------------------------------------ |
| Synchrone      | Dispatch + `gl.finish()` + readback avant retour | Maximale                                  | Latence forte, sérialisation pipeline      |
| Asynchrone N-1 | Résultat GPU utilisé à la frame suivante         | À définir par ADR                         | État périmé d’une frame, contrat à rouvrir |
| Hybride        | GPU pour pré-filtrage, CPU pour décision finale  | Bonne si conservative                     | Complexité, gain à prouver                 |
| GPU-only rendu | GPU produit texture consommée par shader         | Bonne pour rendu, pas pour `viewOf()` CPU | Ne supprime pas le CPU interactif          |

Pour les candidats qui alimentent `viewOf()` ou V, la stratégie synchrone est la
seule compatible sans rouvrir le contrat. Elle doit donc être mesurée très tôt :
si le readback annule le gain, le candidat est écarté.

## Plan de qualification recommandé

1. **Instrumentation préalable** : séparer dans le banc CPU le coût `raycast`
   analytique, le coût OBB 3D Tiles, et le coût de sérialisation des proxies.
2. **Oracle CPU** : jeu fixe de rayons/proxies, comparaison distance/hit/null,
   écart max/p95, désaccords. Tolérance définie avant lecture.
3. **Micro-banc GPU isolé** : contexte WebGL2 indépendant, hors Cesium, mesurer
   dispatch + readback + `gl.finish()`. Ne pas conclure sans ce coût.
4. **Banc matériel intégré** : manager réel, rendu Cesium actif, 3 exécutions,
   mêmes métriques que l’ADR-0012/CPU.
5. **ADR dédiée** avant prototype produit si `viewOf()`, V, précision, ou budget
   sont impactés.

## Conclusion

L’introduction d’un contexte WebGL2 indépendant, propriété du `SensorManager`,
est une **bonne frontière d’architecture** : elle évite le couplage à Cesium et
donne un lieu naturel de gestion de cycle de vie. En revanche, elle ne lève pas
les deux obstacles mesurés par l’audit précédent : **interactivité/readback** et
**précision double**.

Le seul candidat qui mérite une étude chiffrée prioritaire est le **sampler 3D
Tiles**, parce qu’il représente le plus gros coût variable nouveau. Le raycast
analytique est potentiellement plus gros, mais plus risqué et plus coûteux à
porter. Les autres postes sont trop petits ou structurellement mal adaptés.

Aucune implémentation n’est recommandée à ce stade. La prochaine étape utile est
un **oracle + micro-banc de faisabilité** sur le sampler 3D Tiles, avec contexte
WebGL2 indépendant géré par un prototype de composant rattaché au manager, sans
toucher au chemin de production.
