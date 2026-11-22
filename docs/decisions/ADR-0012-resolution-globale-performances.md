# ADR-0012 — Réduction globale de résolution pour le scénario dense

## Statut

Cadrée le 22 novembre 2026 **après une série de questions posées à
l'utilisateur**. **Non implémentée** : cette ADR fixe le contrat, le protocole
et les choix validés, sans modifier le code ni l'API publique existante.

Les choix validés sont les suivants : mode `PERFORMANCE` explicitement activable,
mesure des facteurs `1.0`, `0.5` et `0.25`, et calcul de plusieurs critères
visuels avant de choisir un seuil avec l'utilisateur.

## Contexte

Le diagnostic draw vs remplissage de l'ADR-0008 établit que le budget de
557 ms/image pour 500 volumes `HIGH` est **fill-bound** :

- 500 primitives masquées coûtent 0,29 ms contre 0,28 ms sans primitive ;
- un fragment de shader minimal ne fait gagner que 2,20 ms sur 562,39 ms,
  soit 0,4 % ;
- le passage de 1920×1080 à 480×270, soit 16× moins de pixels, divise le coût
  par 13,8 (40,82 ms).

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

## Décision

### Surface publique

- Une nouvelle valeur `RENDER_QUALITY.PERFORMANCE` est ajoutée à l'énumération
  existante, à côté de `HIGH` et `AUTO`.
- `HIGH` reste la valeur par défaut et conserve strictement le rendu P11.11d.
  `AUTO` reste inchangé : il n'a montré aucun gain dans le scénario dense.
- Le passage à `PERFORMANCE` est le seul moyen d'activer la réduction de
  résolution. Le retour à `HIGH` ou `AUTO` restaure `resolutionScale = 1`.
- Aucun nouveau paramètre numérique n'est exposé dans un premier temps : le
  facteur est interne au mode `PERFORMANCE`. Un réglage fin pourra être ajouté
  plus tard si les mesures le justifient.

### Mécanisme

- Le visualiseur applique `viewer.resolutionScale = 0.25` puis appelle
  `viewer.resize()` uniquement lorsque la qualité devient `PERFORMANCE`.
- La valeur `0,25` est le **plafond de gain** mesuré, pas une valeur définitive.
  La phase de cadrage mesurera `1.0`, `0.5` et `0.25` avant de fixer la
  constante. Le facteur retenu sera le plus élevé qui satisfasse le critère
  visuel validé.
- Le changement est centralisé côté visualiseur : aucun `DetailedSensorVolume`
  isolé ne modifie l'état global du `Viewer`.
- `viewOf()`, le maillage V, `sensorSignature`, `getMeshVersion()`, `sensor.lod`
  et le budget CPU de 2 ms restent inchangés. Le mode n'invalide aucun senseur
  et ne recrée aucun `Primitive` : il ne modifie que la résolution du canvas.

### Protocole de validation

- Le budget de 557 ms du chemin `HIGH` reste la référence de non-régression.
  Un budget distinct sera mesuré pour `PERFORMANCE` sur le même banc qualifié,
  avec le même navigateur, le même GPU, la même résolution CSS et les mêmes
  scénarios.
- Les rapports devront consigner `canvas.width × canvas.height` effectif en plus
  de la résolution CSS, afin que la réduction interne soit explicite.
- Pour chaque facteur `0.5` et `0.25`, une paire de captures `HIGH` /
  `PERFORMANCE` est produite dans les mêmes vues que la revue visuelle
  existante, y compris une vue avec bâtiments 3D activés. Les images sont
  comparées en 1920×1080 après remise à l'échelle.
- Trois critères sont calculés sur chaque paire, sans figer de seuil à l'avance :
  - **PSNR**, en décibels : mesure globale pixel à pixel ; plus la valeur est
    haute, plus les images sont proches. Environ 30 dB est une différence
    visible mais souvent tolérable, 40 dB est quasiment identique ;
  - **SSIM**, de 0 à 1 : similarité de luminosité, de contraste et de structure,
    plus proche de la perception humaine ;
  - **pourcentage de pixels éloignés** : part des pixels dont l'écart de couleur
    dépasse 10 sur 255, indicateur simple à lire mais sensible aux contours.
- Les trois valeurs sont présentées à l'utilisateur pour chaque facteur. Le
  seuil retenu est choisi avec lui, puis consigné dans cette ADR et dans le
  registre avant toute implémentation. La revue humaine des captures reste
  disponible à titre complémentaire, mais ce n'est pas le critère bloquant.
- Aucune assertion e2e ne dépend du timing ni du contenu de la première frame.

## Conséquences

- Le gain attendu est de l'ordre d'un facteur 13 sur le scénario dense au
  facteur 0,25, sous réserve de la mesure officielle du nouveau chemin.
- Toute la scène 3D perd en définition : textes et icônes DOM restent nets,
  mais le terrain, l'imagerie, les 3D Tiles et les volumes deviennent plus
  grossiers. Ce compromis doit être documenté dans l'API lors de
  l'implémentation, sans modifier le `README.md` sans demande explicite.
- Le culling et les niveaux de détail des 3D Tiles sont pilotés par la taille
  interne du canvas : réduire `resolutionScale` peut changer le jeu de tuiles
  sélectionné. Les comparaisons visuelles incluent donc une vue avec bâtiments
  3D activés.
- Le mode `PERFORMANCE` ne doit pas être utilisé comme référence pour juger une
  optimisation du chemin complet : il change volontairement la qualité.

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
- **Seuil visuel fixé sans mesure** : écarté ; les valeurs et le seuil seront
  choisis à partir des captures et des trois critères calculés.
