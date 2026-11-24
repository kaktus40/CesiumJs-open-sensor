# Revue algorithmique — dessin de V et GPU compute

> Revue documentaire du **24 novembre 2026**, première étape de la révision du
> dessin de V inscrite au [TODO](../TODO.md#révision-du-dessin-de-v-avec-gpu-compute--point-fondamental).
> Aucun prototype, aucun shader, aucune modification de `src/`, aucune campagne
> de mesure, aucune adoption. Les sources externes servent à cadrer les
> hypothèses ; aucun résultat externe ne vaut décision pour ce dépôt.

## 1. Périmètre et invariants

Aujourd'hui, V est calculé sur CPU puis envoyé comme maillage à la primitive ;
le shader assure le premier hit exact et le liseré sur ce maillage
([spec § Statut](spec-modele-senseur.md#statut)). La question posée n'est donc
pas seulement « accélérer un calcul », mais **qui produit V, sous quelle forme,
et quand il est publié**.

Deux questions distinctes sont traitées :

- **Q1 — producteur de V** : calcul du volume par GPU, publié sous forme de
  maillage après readback, ou rendu directement depuis le résultat GPU.
- **Q2 — tests d'occlusion** : parallélisation maximale des rayons, des candidats
  et des kernels indépendants, avec une synthèse déterministe.

Invariants rappelés, tous conservés par cette revue :

- `viewOf()` synchrone en snapshot N-1 sur cette branche de référence ; contrat
  `Promise<SensorView[]>` non adopté ;
- `HIGH` pixel-identique et budget 557 ms (`ADR-0008`, `ADR-0012`) ;
- budget CPU 2 ms par image (`ADR-0013`) ;
- oracle CPU sans désaccord de classification, `d_cpu` = minimum exhaustif et
  gain intégré ≥ 25 % sur `tiles3d` à 500 senseurs avec rendu Cesium actif
  (`ADR-0015` révision 1) ;
- contexte GPU indépendant, propriété du manager, repli CPU complet, aucune
  option publique de backend, d'immersion ou de résolution ;
- G4 KO, G5 négative et requalifiée, G6 non ouverte, ADR-0014 brouillon,
  ADR-0018 en attente, `_enableQueryRasterGpu = false`,
  `getTiles3DSampler()` CPU, `README.md` inchangé.

**Contrainte de rendu ajoutée.** Le dépôt dépend de Cesium 1.147, dont le renderer
utilise un contexte WebGL2 (par défaut depuis Cesium 1.102). Un résultat calculé
par un device WebGPU ne peut pas être consommé directement par la primitive
Cesium : il n'existe pas de partage de buffers entre un device WebGPU et un
contexte WebGL2. Toute piste WebGPU doit donc prévoir un **chemin WebGL2
équivalent** et un **repli CPU complet**, avec un contrat de publication commun.
Le repli n'est pas une option de confort : c'est le seul chemin compatible avec
le renderer actuel.

La clôture du POC measure-only ne couvre pas cette révision : elle n'a ni rouvert
les ADR-0006 / 0008 / 0012 ni modifié `src/`.

## 2. Grille figée avant lecture

Cette grille est arrêtée **avant** toute consultation de résultat de performance
externe et avant tout banc local. Elle sert à éliminer structurellement des
familles d'algorithmes, pas à départager des mesures.

| #   | Critère                  | Règle de lecture fixée                                                                                                                              |
| --- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | Exactitude               | Zéro désaccord de classification hit / null sur l'oracle CPU. Un seul désaccord élimine la famille pour V.                                          |
| C2  | Précision numérique      | Le chemin actuel exige des doubles et des epsilons sensibles. `float32` n'est admissible qu'avec tolérance chiffrée et oracle validé.               |
| C3  | Readback interactif      | Aucun `gl.finish()` ni readback synchrone par requête dans `viewOf()`. Tout chemin qui bloque est éliminé.                                          |
| C4  | Coût intégré             | Mesure avec rendu Cesium actif, trois exécutions, renderer NVIDIA, WebGL 2, canvas 1920 × 1080. Un banc compute isolé ne décide rien.               |
| C5  | Contrat `HIGH`           | Toute différence de maillage ou de pixels impose une réouverture formelle des ADR-0006 / 0008 / 0012.                                               |
| C6  | Oracle CPU               | Un oracle CPU disponible et rejouable est préalable à tout prototype. Sans oracle, la famille reste documentaire.                                   |
| C7  | Maturité plateforme      | La faisabilité navigateur doit être démontrée ; Safari, Firefox graphique et le rendu Cesium ne sont pas qualifiés pour WebGPU ici.                 |
| C8  | Surface publique         | Aucune option publique de backend, d'immersion ou de résolution ; pas de `reset()` / `dispose()` public ; API CZML figée.                           |
| C9  | Repli WebGL2 obligatoire | Toute famille reposant sur WebGPU doit fournir un chemin WebGL2 produisant le même contrat de publication, puis un repli CPU. Sans cela : éliminée. |

Règle de décision, elle aussi fixée à l'avance :

- une famille n'est **candidate à cadrer** que si C1, C3, C5, C6, C8 et C9 sont
  satisfaites et si C2 / C7 disposent d'un repli documenté ;
- sinon elle est **écartée pour V en l'état**, même si son gain potentiel est
  élevé ailleurs ;
- aucun nouveau seuil de gain n'est créé ici. Le seuil ≥ 25 % de l'ADR-0015
  révision 1 reste la référence de tout banc futur ; tout autre seuil exige une
  décision formelle avant lecture.

Cette grille est un **pré-filtrage structurel**. Elle ne constate aucun gain et
ne remplace ni l'oracle, ni le banc matériel, ni l'ADR de réouverture.

## 3. Sources consultées et limites de transposition

| Source                                                                                                                                                                                       | Ce que la source établit                                                                                                                                                                                                                                 | Limite pour ce dépôt                                                                                                                |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Will Usher, _GPU Compute in the Browser at the Speed of Native: WebGPU Marching Cubes_ (22/04/2024)                                                                                          | WebGPU offre compute shaders et storage buffers dont WebGL est dépourvu ; marching cubes est « presque embarrassément parallèle » avec deux réductions globales ; la sortie compacte exige atomiques / prefix-sum.                                       | Le champ de densité n'est pas un volume de visibilité ; jeux 256³, sans Cesium, sans contrat `HIGH`.                                |
| J. Günther et al., _Realtime Ray Tracing on GPU with BVH-based Packet Traversal_ (2007) ; D. Meister et al., _A Survey on Bounding Volume Hierarchies for Ray Tracing_ (2021)                | Traversée BVH par paquets avec pile partagée ; construction et traversal BVH sont le cœur des accélérateurs de ray tracing. (résumés d'abstract ; PDF non relu intégralement)                                                                            | API de rendu desktop, pas WebGL2 ; la question du readback interactif et de la précision double n'y est pas traitée.                |
| NVIDIA, _GPU Gems 2_, chap. 42 « Conservative Rasterization »                                                                                                                                | Deux familles, l'une coûteuse en géométrie, l'autre en remplissage ; utilisée pour occlusion culling et visibilité. Le texte indique explicitement qu'augmenter la résolution réduit les artefacts sans jamais garantir un résultat entièrement correct. | Ne peut pas satisfaire seul l'exigence zéro faux négatif ; aucune extension équivalente qualifiée dans le renderer Cesium.          |
| RasterGrid, _Hierarchical-Z map based occlusion culling_ (2010)                                                                                                                              | Les occlusion queries bloquent le CPU ; la hiérarchie Z évite ce blocage et fournit une estimation conservative « most probably visible ».                                                                                                               | OpenGL / DX desktop, estimation conservative, pas une classification exacte ; objectif différent de `viewOf()`.                     |
| VTK, _WebGPU Compute API — Hierarchical two-pass occlusion culling_                                                                                                                          | Implémentation WebGPU d'un culling hiérarchique en deux phases, annoncée jusqu'à un facteur 2 sur une scène simple contre OpenGL + CPU.                                                                                                                  | Gain dépendant de la scène, non transposable ; culling de rendu, pas requête de visibilité.                                         |
| MDN, `GPURenderPassEncoder.drawIndirect()` ; spécification WebGPU ; luma.gl, _WebGPU vs WebGL_ ; PlayCanvas, _Indirect Drawing_                                                              | Les arguments de draw peuvent être écrits par le GPU ; compute-to-render et draw indirect sont propres à WebGPU. Compatibilité navigateur encore partielle (Chrome / Safari complets, Firefox partiel).                                                  | WebGL2 ne peut pas en bénéficier ; le rendu Cesium de référence n'est pas piloté par un device WebGPU.                              |
| webgl2fundamentals, _WebGL2 GPGPU_ ; dépôt externe `kaktus40/shriveling_world`                                                                                                               | Calcul « destination-based », pas de compute shader ; transform feedback avec `gl_InstanceID`, buffers relus par `getBufferSubData` après `gl.finish()`.                                                                                                 | Déjà audité localement : faisabilité démontrée, gain non chiffré, readback synchronisé incompatible avec C3.                        |
| Aokana, _A GPU-Driven Voxel Rendering Framework for Open World Games_ (arXiv 2505.02017)                                                                                                     | Deux approches GPU pour mondes voxels : rasterisation et ray marching, avec gestion GPU de la visibilité.                                                                                                                                                | Monde voxel de jeu, pas échantillonnage de visibilité de senseur ; aucune garantie d'exactitude transposable.                       |
| Cesium, _CHANGES_ 1.102 et documentation 1.147 ; `package.json` du dépôt                                                                                                                     | CesiumJS rend par défaut en WebGL2 depuis 1.102 ; la version dépendue est 1.147. Aucun renderer WebGPU n'est utilisé ici.                                                                                                                                | WebGPU n'est pas un backend de rendu disponible pour cette primitive ; il ne peut être qu'un producteur de données publiées au CPU. |
| documents locaux : [audit compute WebGL2](audit-compute-webgl2.md), [étude contexte GPU indépendant](etude-gpu-compute-independant.md), [impact ADR du POC](poc-gpu-occlusion-adr-impact.md) | Inventaire des opérations CPU, contrat d'oracle, variantes de publication de V et critères figés du POC.                                                                                                                                                 | Mesures measure-only archivées ; elles ne valident aucun transfert en production.                                                   |

## 4. Familles d'algorithmes évaluées

Légende : ✓ satisfait, ~ conditionnel, ✗ éliminatoire au regard de la grille §2.

| Famille                                                               | C1  | C2  | C3  | C4  | C5  | C6  | C7  | C8  | C9  | Verdict                                                                          |
| --------------------------------------------------------------------- | --- | --- | --- | --- | --- | --- | --- | --- | --- | -------------------------------------------------------------------------------- |
| F1 — Extraction de maillage GPU (marching cubes / dual, mesh shaders) | ✗   | ✗   | ✗   | ~   | ✗   | ~   | ✗   | ✓   | ✗   | Écartée pour V en l'état                                                         |
| F2 — Traversée BVH GPU / paquets de rayons                            | ~   | ✗   | ✗   | ~   | ~   | ✓   | ~   | ✓   | ~   | Non candidate directe ; seul le noyau measure-only reste envisageable            |
| F3 — Rasterisation conservative + Hi-Z deux phases                    | ✗   | ~   | ✓   | ~   | ✗   | ~   | ✗   | ✓   | ✓   | Écartée comme décideur ; utilisable uniquement en sur-approximation conservative |
| F4 — Rendu GPU-driven / draw indirect (WebGPU)                        | ~   | ✗   | ✓   | ~   | ✗   | ~   | ✗   | ✓   | ✗   | Écartée tant que Cesium rend en WebGL2                                           |
| F5 — Champs de profondeur / carte de visibilité précalculée           | ~   | ✗   | ✓   | ~   | ✗   | ✓   | ✓   | ✓   | ✓   | Déjà éprouvée en POC sans gain intégré ; non réadoptée                           |
| F6 — Transform feedback WebGL2                                        | ~   | ✗   | ✗   | ~   | ✓   | ✓   | ✓   | ✓   | ✓   | Classée en attente par l'audit local                                             |
| F7 — WebGPU compute + publication CPU puis upload WebGL2              | ~   | ✗   | ✗   | ~   | ~   | ✓   | ✗   | ✓   | ~   | Conditionnelle : même noyau que F2, avec double copie à mesurer                  |

### F1 — Extraction de maillage sur GPU

Le principe est de produire la géométrie directement sur GPU. La source
consultée montre que même un cas « presque embarrassément parallèle » comporte
deux réductions globales et une allocation compacte de la sortie. Or V n'est pas
une isosurface : c'est un volume échantillonné dont chaque direction porte un
premier hit et un liseré. Définir un champ scalaire équivalent changerait la
sémantique, donc C1 et C5. La sortie variable impose en plus un readback du
maillage, donc C3. **Écartée pour V en l'état** ; aucun prototype.

### F2 — Traversée BVH GPU

C'est la famille la plus proche du poste dominant mesuré localement (raycast
analytique ~928–975 ms, sampler 3D Tiles ~541–592 ms à 500 senseurs). La
littérature confirme que le BVH et la traversée par paquets sont les structures
de choix, mais elle ne règle pas les deux blocages locaux : le résultat est
consommé dans `viewOf()` (C3) et les tests de tangence / OBB sont sensibles en
`float32` (C2). Le POC measure-only a déjà montré qu'un gain brut de sampler ne
suffit pas face au coût intégré avec rendu actif. **Non candidate directe au
dessin de V** ; reste un noyau à cadrer sous oracle, sans adoption.

### F3 — Rasterisation conservative et Hi-Z

La rasterisation conservative fournit une sur-approximation : elle peut garantir
l'absence de faux négatifs si les marges sont assez larges, mais la source
rappelle qu'elle ne donne jamais une certitude exacte par simple augmentation de
résolution. Le Hi-Z deux phases supprime les blocages des occlusion queries, au
prix d'une décision conservative sur le rendu. Ces techniques sont donc utiles
pour la **phase de proposition de candidats** déjà retenue dans le POC (zéro faux
négatif, faux positifs filtrés ensuite), et non comme décideur d'occlusion.
**Écartée comme producteur de V**.

### F4 — Rendu GPU-driven / draw indirect

WebGPU permet d'écrire les arguments de draw sur GPU et d'enchaîner compute puis
rendu sans reconstruire le maillage côté CPU. C'est la seule famille qui répond
réellement à la variante « volumes rendus directement depuis le résultat GPU ».
Mais aucun device WebGPU ne peut alimenter la primitive WebGL2 de Cesium 1.147
(C9), le contrat de maillage CPU et `getMeshVersion()` serait cassé (C5), et la
qualification Safari / Firefox manque (C7). **Écartée** tant que le rendu de
référence reste WebGL2 ; aucun banc immédiat.

### F5 — Champs de profondeur précalculés

Le POC a déjà éprouvé le snapshot N-1 (2,36 ms contre 8,79 ms pour la variante
`Promise`, API synchrone conservée) et les deux modes de readback (0,50 ms limité
contre 0,30 ms complet). Aucun contrat n'a été adopté et le gain intégré G5 reste
négatif (−5,91 %). **Non réadoptée** sans décision formelle nouvelle.

### F6 — Transform feedback WebGL2

L'audit local conclut qu'aucune opération ne passe les conditions : le poste
assez gros est lié au chemin interactif et aux doubles ; le seul poste sans
readback interactif a un gain insuffisant et une tolérance `1e-12` incompatible
avec `float32`. **Classée en attente**, sans prototype.

### F7 — WebGPU compute avec publication CPU et upload WebGL2

C'est la seule transposition réaliste de WebGPU ici : le compute produit un
résultat, le CPU le lit puis le réinjecte dans la primitive Cesium en WebGL2. Le
chemin de repli WebGL2 existe (transform feedback, F6), puis le repli CPU complet
(chemin actuel). Le coût à mesurer n'est pas celui du noyau mais la **double
copie** compute → CPU → WebGL2, avec le rendu Cesium actif (C4). Le F7 partage
les blocages de F2 sur C2 et C3. **Conditionnelle** au même titre que F2, sans
prototype ni adoption.

### Architecture à double chemin — règle ajoutée

Toute étude WebGPU devra donc être cadrée comme un **double chemin à contrat
commun**, et non comme un remplacement du renderer :

| Niveau                                          | Rôle                                     | Contrat de sortie                                                            | Condition d'activation                                            |
| ----------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| 1 — WebGPU compute (expérimental, measure-only) | produire les distances / classifications | tableau normalisé côté CPU, version de fraîcheur identique                   | capacité navigateur détectée par le manager, sans option publique |
| 2 — WebGL2 (transform feedback / GPGPU)         | repli obligatoire du niveau 1            | **le même** tableau normalisé, le même oracle, la même sémantique de version | WebGL2 disponible, comme aujourd'hui                              |
| 3 — CPU complet                                 | repli final et référence fonctionnelle   | `viewOf()` et V inchangés                                                    | toujours disponible                                               |

Règles figées : détection et choix par le manager, sans option publique ; un seul
oracle pour les trois niveaux, avec zéro désaccord de classification ; mesures
des trois niveaux dans le même protocole à rendu Cesium actif ; aucun partage de
buffers supposé entre WebGPU et WebGL2 ; publication toujours côté CPU pour
alimenter Cesium. Un niveau qui n'existe pas encore n'est pas une preuve : il
reste à cadrer.

## 5. Variantes du producteur de V

| Variante                                               | Description                                                              | Versions / cache / fraîcheur                                                       | Point de publication                               | Impact ADR                                                | Verdict de la revue                                            |
| ------------------------------------------------------ | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- | -------------------------------------------------- | --------------------------------------------------------- | -------------------------------------------------------------- |
| A — maillage publié après readback                     | Le GPU calcule, le CPU récupère un maillage et le publie                 | `getMeshVersion()` et `sensorSignature` restent la source de vérité ; snapshot N-1 | avant `viewOf()` et le rendu, source verrouillée   | ADR-0006 à réouvrir pour le producteur, 0008 pour le coût | Compatible C8, mais C3 dépend du readback : non adopté         |
| B1 — résultat GPU publié au CPU puis uploadé en WebGL2 | WebGPU compute ou WebGL2 GPGPU, puis maillage ou tableau envoyé à Cesium | `getMeshVersion()` reste la publication ; version GPU interne pour la fraîcheur    | avant `viewOf()` et le rendu, après double copie   | ADR-0006 et 0008 à réouvrir                               | Repli WebGL2 et CPU obligatoires ; double copie à mesurer (C4) |
| B2 — volumes rendus directement depuis le résultat GPU | Aucune reconstruction CPU complète ; rendu WebGPU                        | fraîcheur à définir par version GPU, avec cache et politique de repli              | au rendu, avec publication séparée pour `viewOf()` | ADR-0006, 0008 **et** 0012 à rouvrir                      | C5/C9 non satisfaites : écartée avec Cesium WebGL2             |

La variante A est la seule qui préserve API et oracle tels quels ; elle conserve
le coût de readback et n'a pas franchi le seuil intégré lors de G5. La variante
B1 ajoute une double copie et impose le double chemin WebGPU / WebGL2 décrit au
§4 ; elle n'est pas mesurée. La variante B2 déplace le problème vers la cohérence
entre rendu et `viewOf()`, exactement ce que les deux variantes de contrat du POC
n'ont pas tranché, et suppose un renderer WebGPU absent ici. **Aucune n'est
retenue** par cette revue.

## 6. Parallélisation maximale des tests d'occlusion

Inventaire des travaux indépendants et règles figées pour un éventuel prototype
measure-only :

| Travail                     | Indépendance                                 | Règle figée                                                                                             |
| --------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Rayons                      | Un rayon, une sortie `t`                     | traiter par lots complets ; aucun readback par rayon                                                    |
| Candidats / broad phase     | Un candidat, une boîte conservative          | sur-approximation sans faux négatif ; faux positifs filtrés ensuite                                     |
| Kernels par type d'occluder | Boîtes / OBB, ellipsoïdes, terrain, 3D Tiles | contrat commun `(rayon, candidat, boîte) → (t, type, id)` ; kernel désactivable isolément               |
| Synthèse `min(t)`           | Réduction par rayon                          | départage déterministe des égalités ; ordre figé avant mesure                                           |
| Débordement de capacité     | File d'attente par rayon                     | repli CPU conservatif obligatoire, aucun rejet silencieux                                               |
| Contexte GPU                | —                                            | propriété du manager, préchauffé, partagé, détruit avec lui ; pas d'accès à `scene.context`             |
| Surface publique            | —                                            | aucun paramètre public de backend, d'immersion ou de résolution ; pas de `reset()` / `dispose()`        |
| Validation                  | —                                            | oracle CPU avant tout banc ; aucune assertion e2e de timing ni sur la première frame                    |
| Sélection du backend        | —                                            | WebGPU puis WebGL2 puis CPU, choisis par le manager ; contrat de sortie identique, sans option publique |

La parallélisation « au maximum » n'est pas un objectif en soi : elle est
limitée par C1 à C3 et par le repli WebGL2 imposé par C9. Le parallélisme utile
porte sur les lots de rayons et de candidats ; la publication reste sérialisée,
versionnée et indifférente au backend de calcul.

## 7. Verdict

- Aucune famille externe ne satisfait la grille pour **remplacer le dessin de V**
  en l'état. Les familles F2 et F7 sont les seules à mériter un cadrage
  ultérieur, et uniquement sous oracle, banc intégré et ADR dédiée.
- F4 (draw indirect WebGPU) est écartée tant que Cesium rend en WebGL2. Toute
  piste WebGPU doit être conçue comme un double chemin WebGPU / WebGL2 avec repli
  CPU et contrat de publication commun (C9).
- La variante A préserve les contrats mais n'a pas franchi le seuil intégré
  lors de G5 ; B1 exige une double copie et le double chemin, B2 changerait les
  contrats sans backend de rendu disponible. Aucune n'est adoptée.
- **Conséquence immédiate** : la case « étudier les algorithmes externes » du
  TODO peut être close ; les cases « cadrer le producteur de V » et « conditionner
  la réouverture des ADR » restent ouvertes et exigent une décision explicite.
- Aucun prototype, aucun shader, aucune campagne visuelle, aucune ouverture de
  G4 / G6, aucune adoption du backend, aucune modification de `src/`, aucun push
  ni merge. `README.md` inchangé.

## 8. Références

- https://www.willusher.io/graphics/2024/04/22/webgpu-marching-cubes/
- https://www.johannes-guenther.net/BVHonGPU/BVHonGPU.pdf
- https://onlinelibrary.wiley.com/doi/abs/10.1111/cgf.142662
- https://developer.nvidia.com/gpugems/gpugems2/part-v-image-oriented-computing/chapter-42-conservative-rasterization
- https://www.rastergrid.com/blog/2010/10/hierarchical-z-map-based-occlusion-culling/
- https://docs.vtk.org/en/v9.5.0/release_details/9.4/webgpu-occlusion-culler.html
- https://developer.mozilla.org/en-US/docs/Web/API/GPURenderPassEncoder/drawIndirect
- https://www.w3.org/TR/webgpu/
- https://luma.gl/docs/api-guide/background/webgpu-vs-webgl
- https://webgl2fundamentals.org/webgl/lessons/webgl-gpgpu.html
- https://arxiv.org/html/2505.02017v1
- https://github.com/CesiumGS/cesium/blob/main/CHANGES.md
- https://cesium.com/learn/cesiumjs/ref-doc/Scene.html
