# ADR-0014 — Alignement de l’horizon GPU sur le sampler CPU

## Statut

**Brouillon rédigé le 23 novembre 2026, après accord explicite de cadrage de
l’utilisateur. Non implémentée.** Aucune modification de `src/`, des tests, du
shader ou des rapports existants n’a été effectuée à ce stade.

Les choix de cadrage validés sont :

- retenir l’option **« Aligner GPU sur CPU »** : le calcul GPU reproduit la
  règle d’échantillonnage du sampler CPU, pas l’inverse ;
- **rouvrir explicitement les deux invariants** figés par l’ADR-0012 :
  `viewOf()` / maillage V **et** `HIGH` pixel-identique, avec leurs conséquences
  de cache, de référence visuelle et de budget ;
- imposer une validation **« Oracle + banc matériel »** avant toute
  implémentation : oracle CPU étendu aux cinq causes, puis campagne matérielle
  avec rendu Cesium actif et seuil visuel arrêté avant lecture des résultats.

Toute implémentation reste conditionnée à l’acceptation explicite de cette ADR,
à la réussite du protocole de validation défini ci-dessous, et à un accord
explicite séparé. Aucun commit ni push ne sera effectué sans accord explicite.

## Contexte

La qualification [horizon-cpu-gpu-divergence.md](../performance/horizon-cpu-gpu-divergence.md)
a mesuré une divergence structurelle entre les deux chemins qui lisent la même
carte d’horizon terrain :

- **CPU** : `createTerrainFirstHitSampler()` dans
  `src/core/TerrainOcclusion.js` interpole entre les centres de secteurs
  (`azimuth / binWidth - 0,5`), replie sur un voisin fini quand un secteur est
  invalide, utilise la couture modulo 0/2π et teste
  `e + epsilon < horizonElevation` ;
- **GPU** : `SensorBoundaryShader.js` lit `u_maskTexture` en `NEAREST` /
  `CLAMP_TO_EDGE` à l’index `floor(u * N)`, rejette les texels à alpha nul,
  décode une valeur quantifiée 1..255 et teste `e - horizon >= -epsilon`.

Les deux chemins partagent la même carte produite par
`buildTerrainHorizonMap()`, mais pas la même règle d’échantillonnage. Le banc
`scripts/qualify-horizon-divergence.mjs`, appuyé par l’oracle
`scripts/horizon-cpu-gpu-oracle.mjs`, a comparé **322 336 directions** :

| Indicateur                          |                      Valeur |
| ----------------------------------- | --------------------------: |
| Désaccords totaux                   | 104 708 / 322 336 (32,48 %) |
| Écart angulaire maximal             |                      28,53° |
| Écart de distance dominante maximal |         37 027 m sur 120 km |
| p95 champ réaliste                  |              jusqu’à 8,396° |

Cinq causes ont été isolées :

1. **Décalage d’un demi-secteur** — rampe : 39,27 % de désaccords.
2. **Repli sur voisin valide** — le CPU remplace un secteur inconnu, le GPU le
   rejette.
3. **Couture 0/2π** — le CPU interpole modulo, le GPU clampe le bord.
4. **Seuil à epsilon** — divergence à la frontière même sur carte uniforme
   (9,21 %), algébriquement équivalente mais pas bit-à-bit.
5. **Quantification 1..255** — erreur de distance bornée par
   `maximumRadius / 508` (~236 m sur 120 km), insuffisante pour expliquer les
   37 km mais réelle.

La promesse d’« unique source de vérité pour le premier hit » portée par
l’[ADR-0007](ADR-0007-occlusion-terrain-tuiles.md) n’est donc pas tenue dans
l’état actuel : `viewOf()` et le maillage V suivent le sampler CPU, tandis que
le rendu suit le shader GPU. L’[ADR-0012](ADR-0012-resolution-globale-performances.md)
avait figé `viewOf()` / V, `sensorSignature`, `getMeshVersion()`, `HIGH`
pixel-identique et le budget 557 ms ; la présente ADR en propose la réouverture
contrôlée.

## Décision

### Option retenue

Aligner le **GPU sur le CPU**. Le calcul GPU doit reproduire la sémantique du
sampler CPU pour les causes 1 à 4 :

- **Interpolation entre centres de secteurs** : utiliser la coordonnée
  fractionnaire `azimuth / binWidth - 0,5`, avec interpolation entre les deux
  secteurs encadrants, comme `createTerrainFirstHitSampler()` ;
- **Repli sur voisin valide** : lorsqu’un texel/secteur est invalide (alpha nul
  ou valeur non échantillonnée), utiliser le même comportement de repli que le
  CPU, sans inventer d’altitude ;
- **Couture modulo 0/2π** : le dernier secteur interpole avec le premier, sans
  étirement `CLAMP_TO_EDGE` à la couture ;
- **Seuil identique** : appliquer le même test logique de blocage que le CPU,
  avec la même convention d’epsilon. L’implémentation devra choisir une forme
  numérique stable et la justifier par l’oracle.

Le chemin CPU, `viewOf()`, le maillage V et la classification métier restent la
référence. Le chemin GPU devient un consommateur de la même règle, pas une règle
alternative.

### Contrainte d’architecture GPU

Tout calcul GPU introduit pour cet alignement devra utiliser un **contexte WebGL2
indépendant de celui de Cesium**, entièrement contrôlé par la bibliothèque (sur
le modèle de `kaktus40/shriveling_world`) :

- création, propriété, préchauffage et destruction explicites par la
  bibliothèque ; aucun accès au contexte privé `scene.context` de Cesium ;
- programmes/shaders compilés une fois, contrats de buffers/textures explicites,
  et cycle de vie clair en cas de plusieurs managers/viewers ;
- les coûts de synchronisation (`gl.finish()` si utilisé), readback, upload et
  mise à disposition du résultat à Cesium seront mesurés dans le banc matériel ;
- le fragment shader Cesium existant peut rester un consommateur du résultat
  (texture/données produites par ce contexte), mais il ne doit pas être la seule
  source de vérité du calcul aligné.

Cette contrainte remplace l’hypothèse implicite « modifier uniquement le shader
Cesium existant » : l’architecture exacte sera arrêtée par l’implémentation
validée, à condition de respecter la sémantique CPU et le protocole de mesure.
Le composant GPU et son cycle de vie sont cadrés séparément dans l’
[ADR-0015](ADR-0015-contexte-gpu-independant-sensor-manager.md) ; les deux ADR
restent indépendantes et nécessitent chacune un accord explicite.

### Invariants rouverts

L’utilisateur a explicitement autorisé la réouverture des deux invariants
suivants, auparavant figés par l’ADR-0012 :

| Invariant               | Statut avant ADR                            | Statut après acceptation de l’ADR                                                                                                                                                              |
| ----------------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `viewOf()` / maillage V | Figé ; pixel-identique géométrique          | **Rouvert pour cette correction**. Le CPU reste la référence ; l’implémentation ne doit pas modifier V volontairement, mais toute divergence résiduelle mesurée impose une décision explicite. |
| `HIGH` pixel-identique  | Figé ; référence visuelle de non-régression | **Rouvert**. Une nouvelle référence `HIGH` sera produite par la campagne visuelle matérielle.                                                                                                  |

Cette réouverture n’est pas une autorisation d’implémentation. Elle définit le
périmètre de ce que l’implémentation pourra modifier si elle est validée.

### Conséquences contractuelles à traiter lors de l’implémentation

Si l’implémentation est engagée après validation :

- **`sensorSignature` / `getMeshVersion()`** : si la géométrie V, les uniforms,
  la texture d’horizon ou le format d’encodage changent, les clés de cache et
  versions de maillage devront être migrées de façon cohérente. Une modification
  de rendu sans mise à jour de version est interdite.
- **Texture d’horizon / transfert GPU** : `encodeTerrainHorizonTexture()`, la
  clé de cache `DetailedSensorVolume`, les uniforms et le filtrage texture
  devront être revus. Si un contexte WebGL2 indépendant produit le résultat, le
  format de sortie, l’upload vers Cesium et la propriété des ressources devront
  être explicitement définis. Le format RGBA8 1..255 peut être conservé si
  l’oracle montre que le résidu de quantification est acceptable ; sinon un
  changement de format devra faire l’objet d’une décision documentée.
- **Référence `HIGH`** : les rapports `visual-metrics*.json` et les seuils
  ADR-0012 ne seront plus des références de non-régression pour ce chemin. Une
  nouvelle référence devra être archivée avant toute comparaison.
- **Budget 557 ms** : le budget `HIGH` de l’ADR-0012 devient une mesure à
  requalifier, pas un invariant bloquant la correction. Le nouveau coût GPU devra
  être mesuré sur le banc qualifié, avec rendu Cesium actif.
- **ADR-0007** : la promesse d’unique source de vérité devra être rétablie ou
  reformulée selon le résultat mesuré. Une divergence résiduelle documentée ne
  suffit pas si l’objectif retenu est l’alignement.

## Protocole de validation

Aucune implémentation ne sera considérée comme acceptable sans les deux volets
ci-dessous.

### 1. Oracle CPU étendu

L’oracle doit couvrir les cinq causes identifiées par la qualification :

| Cause                 | Cas minimal attendu                                              |
| --------------------- | ---------------------------------------------------------------- |
| Demi-secteur          | Rampe azimutale, plusieurs fractions de secteur                  |
| Repli voisin invalide | Un secteur invalide, deux secteurs invalides, voisinage cyclique |
| Couture 0/2π          | Frontière entre dernier et premier secteur                       |
| Seuil à epsilon       | Carte uniforme, valeurs exactement sur la frontière              |
| Quantification 1..255 | Comparaison double CPU / valeur décodée texture, erreur bornée   |

L’oracle devra comparer, direction par direction :

- la classification bloqué/non bloqué ;
- l’élévation/distance d’horizon retenue ;
- la distance de premier hit terrain quand elle existe.

Les tolérances numériques seront définies avant lecture des résultats de
campagne, en distinguant ce qui relève de l’égalité logique, de la quantification
de texture acceptée et du bruit flottant `highp`. Toute tolérance non nulle
devra être justifiée par une cause mesurée, pas par un ajustement opportuniste.

Le rapport d’oracle sera archivé sous `docs/performance/runs/` avec la commande,
la date, le nombre de directions, les désaccords, les écarts angulaires et les
écarts de distance.

### 2. Banc matériel avec rendu Cesium actif

Après passage de l’oracle, une campagne matérielle sera exécutée avec un
**rendu Cesium actif**. Elle devra consigner :

- matériel, OS, navigateur, version Cesium, résolution CSS, DPR ;
- canvas interne effectif et `renderQuality` ;
- attente `globe.tilesLoaded` avant capture, comme l’ADR-0012 ;
- captures de référence et candidate, métriques PSNR/SSIM/pixels éloignés ;
- temps de frame / budget mesuré selon le protocole de banc existant ;
- coût de construction/upload de la texture d’horizon si le format change.

Le **seuil visuel d’acceptation sera arrêté avant lecture** des résultats de la
campagne d’implémentation. Il pourra différer du seuil ADR-0012 car l’objectif
n’est plus la conservation pixel-identique de l’ancien `HIGH`, mais la
convergence vers la référence CPU avec un coût GPU acceptable. La revue humaine
restera complémentaire ; elle ne remplace pas les métriques ni l’oracle.

## Risques

- **Coût GPU** : interpolation, repli et couture ajoutent des lectures de texels
  et des branches par fragment ou des passes dans le contexte WebGL2 indépendant.
  Le budget 557 ms doit être requalifié, pas supposé, en incluant
  synchronisation, readback et upload éventuels.
- **Résidu de quantification** : aligner la règle d’échantillonnage ne supprime
  pas automatiquement la quantification RGBA8 1..255. L’oracle doit isoler ce
  résidu.
- **Précision flottante GPU** : le chemin GPU n’a pas les doubles JavaScript du
  CPU. Une égalité bit-à-bit n’est pas un objectif réaliste ; une égalité
  logique mesurée l’est.
- **Caches périmés** : une mauvaise migration de `sensorSignature`,
  `getMeshVersion()` ou de la clé de texture peut produire des rendus anciens
  ou des maillages incompatibles.
- **Régression visuelle assumée** : le rendu `HIGH` changera. Ce n’est pas un
  défaut si la nouvelle référence est validée, mais c’est une rupture de
  non-régression visuelle à documenter.

## Hors périmètre

- Pas d’implémentation dans cette ADR.
- Pas de modification de la chaîne 3D Tiles, entièrement CPU et hors divergence
  horizon.
- Pas de changement du mode `AUTO`, du `cellSize`, ni des leviers CPU déjà
  écartés.
- Pas d’exposition de `reset()` / `dispose()` CZML.
- Pas de commit ni push sans accord explicite.

## Références

- [Qualification de divergence](../performance/horizon-cpu-gpu-divergence.md)
- [Rapport brut de divergence](../performance/runs/horizon-cpu-gpu-divergence.json)
- [ADR-0007 — Occlusion terrain/tuiles](ADR-0007-occlusion-terrain-tuiles.md)
- [ADR-0012 — Réduction globale de résolution](ADR-0012-resolution-globale-performances.md)
- [Audit global logique](../technical/audit-global-logique.md)
- Code concerné : `src/core/TerrainOcclusion.js`,
  `src/core/SensorBoundaryShader.js`, `src/DetailedSensorVolume.js`,
  `src/core/DetailedSensor.js`
