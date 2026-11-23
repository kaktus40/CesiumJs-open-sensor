# ADR-0012 — Réduction globale de résolution pour le scénario dense

## Statut

Cadrée le 22 novembre 2026 **après une série de questions posées à
l'utilisateur**, complétée le même jour après mesure des facteurs et des critères
visuels, puis **implémentée le 22 novembre 2026**. Le contrat, les valeurs, les
seuils, les budgets et le protocole de capture décrits ci-dessous sont appliqués
dans le code et l'API publique.

Les choix validés sont les suivants :

- deux niveaux dégradés exposés : `RENDER_QUALITY.PERFORMANCE` (facteur `0,5`) et
  `RENDER_QUALITY.PERFORMANCE_MAX` (facteur `0,25`), `HIGH` restant la valeur par
  défaut ;
- le seuil visuel s'applique à `PERFORMANCE` uniquement et porte sur la scène
  **sans 3D Tiles** ; `PERFORMANCE_MAX` est documenté comme dégradation assumée,
  hors seuil ;
- le seuil retenu est **PSNR ≥ 30 dB, SSIM ≥ 0,95 et au plus 5 % de pixels
  éloignés**, les trois critères devant être satisfaits simultanément ;
- la capture est stabilisée en attendant la fin du chargement des tuiles du
  globe, condition nécessaire à des métriques reproductibles.

## Contexte

Le diagnostic draw vs remplissage de l'ADR-0008 établit que le budget de
557 ms/image pour 500 volumes `HIGH` est **fill-bound** :

- 500 primitives masquées coûtent 0,29 ms contre 0,28 ms sans primitive ;
- un fragment de shader minimal ne fait gagner que 2,20 ms sur 562,39 ms,
  soit 0,4 % ;
- le passage de 1920×1080 à 480×270 divise le coût par plus de 13.

Réduire les draws ou simplifier le shader ne peut donc pas améliorer ce
scénario. La seule famille de leviers qui agit sur le poste dominant est la
réduction de la surface rasterisée. L'ADR-0008 autorise désormais une exception
explicitement activable au contrat « `HIGH` pixel-identique », à condition que
le chemin historique reste la référence par défaut et que l'écart visuel soit
mesuré.

Cesium expose `Viewer.resolutionScale` : une valeur inférieure à 1 réduit la
taille interne du canvas WebGL, puis `viewer.resize()` applique le changement.
La mise en page DOM, les overlays et le picking restent gérés par Cesium, mais
**tous les calques 3D sont affectés** : globe, imagerie, terrain, 3D Tiles et
volumes de senseurs.

## Mesures de cadrage

### Performance

Trois exécutions sont enregistrées dans
`runs/diagnostic-factors-{1,2,3}.json` sur le banc qualifié (RTX 5060 Laptop,
Chrome 158, WebGL 2, 1920×1080, 500 volumes `HIGH`). Médianes :

| Qualité        | Canvas interne |     Durée |      Gain |
| -------------- | -------------- | --------: | --------: |
| `HIGH` (`1.0`) | 1920×1080      | 562,93 ms | référence |
| `0,5`          | 960×540        | 146,72 ms |      3,8× |
| `0,25`         | 480×270        |  39,20 ms |     14,4× |

Ces mesures de cadrage ont été confirmées après implémentation par le vrai
chemin du visualiseur. Les rapports officiels sont
`runs/budget-performance-{1,2,3}.json`, avec les mêmes banc, navigateur, GPU et
résolution CSS. Médianes sur trois exécutions :

| Qualité           | Canvas interne |     Durée |      Gain |
| ----------------- | -------------- | --------: | --------: |
| `HIGH`            | 1920×1080      | 560,82 ms | référence |
| `PERFORMANCE`     | 960×540        | 145,52 ms |      3,9× |
| `PERFORMANCE_MAX` | 480×270        |  39,00 ms |     14,4× |

Le budget de 557 ms du chemin `HIGH` reste la référence de non-régression ; la
médiane mesurée (560,82 ms) reste dans le bruit normal du banc.

### Écart visuel

Les captures et les trois métriques sont produites par
`tests/e2e/performance-visual-metrics.spec.js`. Les rapports sont
`runs/visual-metrics.json` (fixture 3D Tiles actif) et
`runs/visual-metrics-no-tiles.json` (3D Tiles désactivé). Les images sont
comparées en 1920×1080 après remise à l'échelle. Le pourcentage de pixels
éloignés compte les pixels dont un canal diffère de plus de 10 sur 255.

Le protocole attend désormais `viewer.scene.globe.tilesLoaded` avant chaque
capture. Sans cette attente, le terrain continue de charger entre la référence
et les candidats : deux captures successives à résolution `1.0` pouvaient déjà
différer de 7,34 % de pixels. Les valeurs de la campagne initiale (30,55 dB /
0,9768 / 2,09 %) reflétaient un état de chargement intermédiaire et n'étaient
pas reproductibles. Le protocole corrigé donne des résultats identiques sur
trois exécutions consécutives.

**Sans 3D Tiles**, où l'on isole le flou de résolution :

| Facteur |     PSNR |   SSIM | Pixels éloignés |
| ------- | -------: | -----: | --------------: |
| `0,5`   | 31,85 dB | 0,9725 |          3,45 % |
| `0,25`  | 27,20 dB | 0,9288 |          5,88 % |

**Avec 3D Tiles**, le changement de résolution modifie aussi la sélection LOD
du tileset : les chiffres mesurent un changement de contenu, pas seulement du
flou, et ne peuvent donc pas servir de critère de validation. La dégradation
structurelle se lit sur le SSIM, très inférieur à celui de la scène sans tuiles.

| Facteur |     PSNR |   SSIM | Pixels éloignés |
| ------- | -------: | -----: | --------------: |
| `0,5`   | 38,10 dB | 0,9079 |          2,71 % |
| `0,25`  | 32,33 dB | 0,7367 |          8,14 % |

C'est pourquoi le seuil porte sur la scène sans 3D Tiles. La scène avec tuiles
reste documentée et fera l'objet d'une revue visuelle complémentaire ; le
bouton « Bâtiments 3D : ON/OFF » et la fixture fictive sont préservés.

## Décision

### Surface publique

- Deux valeurs sont ajoutées à l'énumération `RENDER_QUALITY` existante :
  `PERFORMANCE` (facteur `0,5`) et `PERFORMANCE_MAX` (facteur `0,25`).
- `HIGH` reste la valeur par défaut et conserve strictement le rendu P11.11d.
  `AUTO` reste inchangé : il n'a montré aucun gain dans le scénario dense.
- Les deux niveaux dégradés sont explicitement activables. Le retour à `HIGH` ou
  `AUTO` restaure `resolutionScale = 1`.
- Aucun paramètre numérique libre n'est exposé : les facteurs sont internes aux
  deux valeurs de l'énumération. Un réglage fin pourra être ajouté plus tard si
  les mesures le justifient.

### Mécanisme

- Le visualiseur applique `viewer.resolutionScale = 0.5` pour `PERFORMANCE` et
  `0.25` pour `PERFORMANCE_MAX`, puis appelle `viewer.resize()` uniquement
  lorsque la qualité change.
- Le changement est centralisé côté visualiseur : aucun `DetailedSensorVolume`
  isolé ne modifie l'état global du `Viewer`.
- `viewOf()`, le maillage V, `sensorSignature`, `getMeshVersion()`, `sensor.lod`
  et le budget CPU de 2 ms restent inchangés. Le mode n'invalide aucun senseur
  et ne recrée aucun `Primitive` : il ne modifie que la résolution du canvas.

### Seuil visuel

- Le seuil s'applique à `PERFORMANCE` (`0,5`) et porte sur la scène sans 3D
  Tiles : **PSNR ≥ 30 dB, SSIM ≥ 0,95 et au plus 5 % de pixels éloignés**, les
  trois critères devant être satisfaits simultanément. Les mesures stabilisées
  donnent 31,85 dB, 0,9725 et 3,45 %, donc le seuil est respecté sur les trois
  critères.
- `PERFORMANCE_MAX` (`0,25`) ne respecte pas ce seuil (27,20 dB, 0,9288,
  5,88 %). Il reste disponible explicitement et est documenté comme
  **dégradation assumée**, réservée aux scènes où le gain prime sur la fidélité.
  Le seuil n'est pas assoupli pour l'y faire entrer.
- Les valeurs sont mesurées automatiquement sur les captures ; aucune assertion
  e2e ne dépend du timing ni du contenu de la première frame. La revue humaine
  est complémentaire et non bloquante : celle des captures avec 3D Tiles a été
  faite le 22 novembre 2026 et juge `PERFORMANCE` acceptable malgré le
  changement de LOD localisé aux bâtiments ; `PERFORMANCE_MAX` y est confirmé
  comme dégradation assumée.

### Budgets

- Le budget de 557 ms du chemin `HIGH` reste la référence de non-régression.
- Les budgets dédiés sont figés sur le banc qualifié, avec le même navigateur,
  le même GPU, la même résolution CSS et le même scénario de 500 volumes :
  **145,52 ms** pour `PERFORMANCE` (960×540) et **39,00 ms** pour
  `PERFORMANCE_MAX` (480×270), médianes sur trois exécutions. Les rapports
  `runs/budget-performance-{1,2,3}.json` consignent le
  `canvas.width × canvas.height` effectif en plus de la résolution CSS.
- Les tests e2e vérifient le chemin réel (qualité, canvas effectif) sans aucune
  assertion de timing ; les budgets sont des mesures de banc, pas des tests.

## Conséquences

- Le gain mesuré est de 3,9× pour `PERFORMANCE` et de 14,4× pour
  `PERFORMANCE_MAX` sur le scénario dense.
- Toute la scène 3D perd en définition : textes et icônes DOM restent nets,
  mais le terrain, l'imagerie, les 3D Tiles et les volumes deviennent plus
  grossiers. Ce compromis est documenté dans `docs/api/open-sensor-api.md`, sans
  modification du `README.md`.
- Le culling et les niveaux de détail des 3D Tiles sont pilotés par la taille
  interne du canvas : réduire `resolutionScale` change le jeu de tuiles
  sélectionné. Ce comportement est documenté et explique la portée du seuil.
- Les deux niveaux dégradés ne doivent pas être utilisés comme référence pour
  juger une optimisation du chemin complet : ils changent volontairement la
  qualité.

## Alternatives écartées

- **Batching / instancing des volumes** : écarté par le diagnostic, car 500
  primitives masquées ne coûtent presque rien de plus que zéro primitive.
- **Framebuffer dédié aux seuls volumes** : préserve la netteté du terrain,
  mais introduit une passe hors écran, une recomposition et des problèmes
  d'ordre de transparence. Coût de développement supérieur, sans mesure
  préalable de gain : à réévaluer seulement si l'impact global de la résolution
  est jugé inacceptable.
- **Extension du mode `AUTO`** : il supprime le liseré et plafonne les
  occulteurs, deux postes qui représentent 0,4 % du budget. Le réutiliser n'est
  pas pertinent.
- **Changement de `sensor.lod` selon la caméra** : il invalide V, repasse par le
  budget CPU et modifie `sensorSignature`, donc recrée le senseur. Contrainte
  conservée de l'ADR-0008.
- **Seuil visuel fixé sans mesure** : écarté ; les valeurs et le seuil ont été
  choisis à partir des captures et des trois critères calculés.
- **Captures sans stabilisation du terrain** : écartées ; deux images à
  résolution constante pouvaient différer de plus de 7 % de pixels, ce qui
  rendait le seuil non reproductible. L'attente de `tilesLoaded` conserve le
  seuil validé sans l'assouplir.
- **Seuil unique applicable aux deux niveaux** : écarté ; il aurait fallu soit
  assouplir le seuil, soit renoncer au gain de 14,4× de `PERFORMANCE_MAX`.
- **Paramètre numérique libre `renderScale`** : écarté au profit de deux valeurs
  nommées, pour garder une surface publique simple et des facteurs validés.
