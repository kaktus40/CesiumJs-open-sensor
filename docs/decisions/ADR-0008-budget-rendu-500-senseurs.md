# ADR-0008 — Budget rendu et dégradation contrôlée à 500 senseurs

## Statut

Cadrée le 20 novembre 2026 pour le lot **P12**, priorité performance GPU retenue
par l'utilisateur, puis **budgeté le 21 novembre 2026** après qualification du
banc de mesure. Complète [ADR-0006](ADR-0006-modele-senseur.md) et
[ADR-0007](ADR-0007-occlusion-terrain-tuiles.md).

La qualification a été réalisée le 21 novembre 2026 sur GPU matériel : trois
rapports recevables sont consolidés dans [`runs/`](../performance/runs/), avec la
procédure dans [le protocole](../performance/benchmark-protocol.md) et
[la passation](../performance/p12.0-handoff.md). Le budget retenu est fixé à
**557 ms/image pour 500 volumes `HIGH`** dans le scénario de référence (500 cônes
denses dans le frustum), sur RTX 5060 / Chrome 158 / WebGL 2 / 1920×1080.
L'hypothèse initiale de 16 ms est écartée. Les chiffres du contexte ci-dessous
restent des tendances relatives mesurées sous SwiftShader.

**Rouverte le 22 novembre 2026** après un diagnostic draw vs remplissage : le
coût dominant est le remplissage translucide, ce qui remet en cause le contrat
« `HIGH` pixel-identique à tout prix ». La décision initiale et le budget de
557 ms restent la référence historique ; l'assouplissement est cadré dans la
section [Réouverture](#réouverture-22-novembre-2026).

## Contexte

Le lot P11 est livré : le volume V est calculé sur CPU de manière paresseuse,
mis en cache, et envoyé comme maillage ; le GPU conserve le premier hit exact et
le liseré. Le budget CPU de 2 ms par frame est respecté (P11.10). Le benchmark
GPU de P11.11d mesure, sur la machine de test, une scène de base à 37–50
ms/image, 500 volumes nus à 82–84 ms et 500 volumes avec horizon terrain et 500
proxies 3D Tiles à 106–112 ms.

Ces mesures sont obtenues sous **Chromium headless + SwiftShader**
(`tests/e2e/playwright.config.js`) : elles décrivent une tendance relative, pas
un GPU matériel. Le protocole de référence vise ~30 FPS, mais l'écart ne peut pas
être imputé au seul plugin sans séparer le coût de la scène de base du coût
incrémental des volumes.

L'analyse du chemin de rendu montre que :

- chaque `DetailedSensorVolume` ajoute un `Primitive` translucide distinct à
  `scene.primitives` : 100/500 volumes signifient 100/500 draws par frame, sans
  batching ni instancing ;
- le fragment shader teste jusqu'à 8 occulteurs par fragment, lit la carte
  d'horizon une fois, puis une seconde fois dans `isOnBoundary` quand le liseré
  est actif ; le liseré est donc le poste le plus coûteux après les occulteurs ;
- les proxies 3D Tiles sont purement CPU et n'ajoutent aucun sampler GPU : il
  n'existe pas de levier GPU de ce côté ;
- le LOD (`32×8`, `64×16`, `128×32`) ne pilote que le calcul CPU : aucun mécanisme
  ne réduit la qualité de rendu selon la distance ou la surface écran, et un
  senseur hors frustum reste soumis au culling propre à Cesium ;
- `DetailedSensorVolume.sync()` réencode le lot d'occulteurs à chaque appel,
  même quand versions et descripteurs sont stables.

## Décision

1. **Qualifier le banc avant d'optimiser (P12.0, fait).** Le renderer WebGL, le
   navigateur, la résolution, la médiane et le pire résultat de trois exécutions
   sont enregistrés. Les postes scène de base, volumes nus et volumes avec
   samplers sont séparés. L'hypothèse de départ d'une frame à 60 FPS (~16 ms) est
   **écartée** : l'incrément mesuré est de 557 ms à 500 volumes `HIGH` et 487 ms
   avec samplers, pour 0,43 ms de scène de base. Le budget retenu est donc
   **557 ms/image** sur le banc qualifié ; il s'agit d'une valeur de non-régression
   pour ce scénario de surdraw dense, pas d'une cible de fluidité. Cette
   qualification **débloque P12.2** : les optimisations transparentes seront
   mesurées avant et après sur le même banc. P12.1 échappait à cette contrainte :
   en `HIGH` il ne modifie ni le rendu ni le coût de référence, et son mode `AUTO`
   change volontairement la qualité — ce n'est pas une optimisation transparente.
2. **Distinguer LOD de calcul et qualité de rendu (P12.1, livré).** L'option
   `renderQuality` (`RENDER_QUALITY.HIGH` par défaut, `RENDER_QUALITY.AUTO`)
   n'agit que sur les uniforms et l'activation du `Primitive`. `HIGH` conserve
   strictement le comportement P11.11d (liseré et carte d'horizon exacts).
   `AUTO` supprime le liseré et plafonne à 4 le nombre d'occulteurs GPU pour les
   volumes de faible priorité écran, sans toucher au maillage V ni à la
   visibilité. La priorité est calculée à partir du rayon de la BDV projeté sur
   la hauteur du canvas avec le `fovy` de la caméra : en dessous de 8 pixels, le
   volume est secondaire. Sans caméra perspective exploitable ni canvas, la
   dégradation est désactivée et le rendu reste celui de `HIGH`.
3. **Aucune dégradation ne modifie V (P12.1, vérifié).** La qualité de rendu ne
   change ni `sensor.lod`, ni `sensorSignature`, n'appelle pas `_invalidate()` et
   ne fait pas varier `getMeshVersion()`. Un changement de qualité ne
   reconstruit pas le `Primitive` et ne relance pas le budget CPU de 2 ms. Le
   setter de `DetailedSensorVolume` ne réécrit que les uniforms ; celui du
   `DetailedSensorVisualizer` propage la valeur aux volumes existants sans
   recréer les senseurs.
4. **Supprimer les travaux inutiles par frame (P12.2, débloqué).** Ne pas
   émettre de draw quand `showVolume` et `showIntersection` sont tous deux faux ;
   ne réencoder le lot d'occulteurs que lorsque sa version change, en remettant
   `u_occluderCount` à zéro quand la liste devient vide.
5. **Mutualiser la texture d'horizon uniquement sur une identité stricte
   (P12.2, débloqué).** Deux volumes ne peuvent partager `u_maskTexture`
   que si leurs maps
   sont bit-à-bit identiques (même origine, même base, même portée, mêmes
   octets). Le partage entre senseurs simplement « proches » est incorrect : la
   tolérance d'origine est de 1 m et la base d'horizon est propre au senseur.
   Ce levier réduit les objets et les `copyFrom`, pas le coût par fragment.
6. **Hors périmètre de P12.** Le batching/instancing (les uniforms par senseur
   devraient devenir des attributs dans le shader partagé des volumes
   détaillés), le
   LOD adaptatif réel piloté par `sensor.lod` (il invalide V et recrée le
   senseur via sa signature), et l'ajout d'un sampler 3D Tiles GPU (le contrat
   ADR-0007 reste CPU).

## Réouverture (22 novembre 2026)

### Diagnostic draw vs remplissage

Trois exécutions sur le banc qualifié (RTX 5060, Chrome 158, WebGL 2,
1920×1080, 500 volumes `HIGH`) sont consolidées dans
[`runs/`](../performance/runs/diagnostic-draw-fill-1.json). Le banc ajoute des
scénarios diagnostiques sans toucher au moteur : primitives masquées, shader de
fragment minimal et quart de résolution linéaire. Les médianes sont :

| Scénario, 500 volumes |   Médiane |
| --------------------- | --------: |
| Scène de base         |   0,28 ms |
| Primitives masquées   |   0,29 ms |
| Rendu `HIGH` complet  | 562,39 ms |
| Shader minimal        | 560,18 ms |
| 480×270               |  40,82 ms |
| Avec samplers CPU     | 505,63 ms |

L'écart entre shader complet et shader minimal est de 2,20 ms, soit 0,4 % du
budget. Le passage de 1920×1080 à 480×270, soit 16× moins de pixels, divise le
coût par 13,8. Le scénario est donc **fill-bound**, pas draw-bound ni
shader-bound : le poste dominant est le remplissage translucide superposé, avec
`depthMask: false`. Le mode `AUTO` reste sans gain mesurable (562–563 ms), ce
qui confirme que ni le liseré ni la limite à 4 occulteurs ne sont en cause.

### Décision de réouverture

7. **Assouplir le contrat pixel-identique pour le scénario dense.** Une
   exception explicitement activable est autorisée pour réduire la surface
   rasterisée, par réduction de résolution des volumes ou par un mécanisme
   équivalent. Le chemin `HIGH` historique reste la référence par défaut ; aucun
   écart ne doit être appliqué silencieusement. Le levier concret et son
   empreinte visuelle feront l'objet d'une mesure dédiée avant implémentation.
   Les conditions sont les suivantes :

   - `viewOf()`, le maillage V, `sensorSignature`, `getMeshVersion()` et le LOD
     restent inchangés ;
   - `sensor.lod` n'est pas modifié : la dégradation ne repasse pas par le budget
     CPU de 2 ms et ne recrée pas le senseur dans le visualiseur CZML ;
   - l'écart visuel est borné par un protocole de captures comparatives ; aucune
     assertion e2e ne dépend du timing ni du contenu de la première frame ;
   - le budget de 557 ms du chemin complet reste la référence de non-régression ;
     un budget distinct sera mesuré pour le chemin dégradé, sur le même banc ;
   - le batching/l'instancing n'est pas retenu pour ce scénario : 500 primitives
     masquées coûtent 0,29 ms contre 0,28 ms sans primitive, donc réduire les
     draws ne toucherait pas le poste dominant.

Le levier retenu pour ce cadrage est la réduction globale de résolution, décrite
dans [ADR-0012](ADR-0012-resolution-globale-performances.md).

## Conséquences

- Le shader garde une seule autorité sur le découpage : la carte d'horizon fournie
  par le sampler CPU via `sensor.getTerrainHorizonMap()`. Le couple
  `encodeTerrainHorizonTexture` / `decodeHorizonByte` reste inchangé.
- En mode `HIGH`, le test visuel P11.11d (368 840 → 134 138 → 368 840 pixels
  verts) reste la référence de non-régression. En mode `AUTO`, une réduction du
  liseré sur les volumes lointains est une dégradation assumée et documentée,
  pas une différence de visibilité : `viewOf()` continue de
  utiliser le V CPU exact. Depuis la réouverture du 22 novembre, le contrat
  pixel-identique peut être assorti d'une exception explicitement activée
  (section Réouverture) : le test P11.11d reste la référence du chemin non
  dégradé, et toute exception doit être accompagnée de son propre protocole de
  comparaison visuelle.
- Le benchmark e2e distingue `HIGH` et `AUTO` et enregistre le mode ainsi que le
  nombre de volumes réellement dégradés, avec des mesures séparées par poste ;
  aucune assertion ne dépend du timing ni du contenu de la première frame. Pour
  exercer le chemin dégradé, le banc fournit une caméra de référence éloignée
  réservée à l'heuristique de priorité : le rendu réel reste identique et les
  chiffres `AUTO` décrivent le coût de la dégradation, pas un gain mesuré sur GPU
  matériel. Les occulteurs analytiques ne sont pas injectés dans ce banc : la
  limite à 4 occulteurs est couverte par les tests unitaires.
- Un test de destruction/recréation vérifie que chaque cycle libère sa texture
  d'horizon et son `Primitive`, comme prévu par le protocole de benchmark.
- Toute évolution du chemin de rendu doit être comparée au budget de 557 ms
  mesuré sur le banc qualifié, avec le même cadrage, le même navigateur et les
  mêmes scénarios. Le mode `AUTO` ne peut pas servir de référence : il change
  volontairement la qualité et n'a montré aucun gain dans ce scénario.

## Alternatives écartées

- **Instancing / batching complet** : gain potentiel sur les draw calls, mais
  réécriture du shader des volumes détaillés et risque élevé de divergence
  entre les deux chemins.
- **Changer `sensor.lod` selon la caméra** : le setter invalide V, repasse par le
  budget 2 ms et modifie `sensorSignature`, donc recrée le senseur dans le
  visualiseur CZML. À réévaluer seulement après P12.1, avec hystérésis.
- **Partager l'horizon par proximité géographique** : la tolérance d'origine de
  1 m et la base locale du senseur rendent le partage incorrect.
- **Ajouter un sampler 3D Tiles au GPU** : le proxy resterait conservateur et
  coûterait un fetch par fragment sans améliorer la source de vérité CPU.
- **Batching / instancing des volumes (réévalué le 22 novembre)** : le diagnostic
  donne 0,29 ms pour 500 primitives masquées contre 0,28 ms sans primitive. Le
  coût n'est pas dans les draws, donc ce levier n'est pas retenu pour le scénario
  dense.
- **Micro-optimisation du shader d'occlusion (22 novembre)** : un fragment
  minimal ne fait gagner que 2,20 ms sur 562,39 ms, soit 0,4 %. Le liseré et les
  occulteurs analytiques ne sont pas la cible du prochain lot.
