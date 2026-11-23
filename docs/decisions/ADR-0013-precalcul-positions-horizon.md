# ADR-0013 — Précalcul des positions de la carte d’horizon terrain

## Statut

Cadrée le 22 novembre 2026 **après une série de questions posées à
l'utilisateur**. Non implémentée : le banc de qualification a mesuré un gain de
14,1 % à 500 senseurs, sous le seuil de 25 % arrêté après lecture des rapports.
Le levier n'est donc pas retenu en l'état ; toute réouverture resterait soumise
à un accord explicite.

Les choix validés lors du cadrage sont :

- attaquer le poste dominant de `buildTerrainHorizonMap()` par un **précalcul
  interne transparent** des positions monde, sans modifier la signature publique
  ni le comportement observable ;
- exiger des **résultats identiques** (mêmes élévations, mêmes distances, donc
  mêmes maillages V et même texture GPU), à la tolérance numérique près ;
- conserver `azimuthCount = 64` et toute la chaîne P11.11c : `viewOf()` et le
  fragment shader continuent de lire exactement la même carte.

## Contexte

La piste « carte d’horizon à résolution adaptative » du
[TODO](../TODO.md) (section 5.2) devait initialement faire varier `azimuthCount`
selon la taille projetée et la distance. La campagne de mesure
[horizon-resolution.md](../performance/horizon-resolution.md) l’a écartée :

| Palier | Construction 500 senseurs | Gain | Erreur angulaire p95 | Désaccords |
| ------ | ------------------------: | ---: | -------------------: | ---------: |
| `16`   |                  1 224 ms | 15 % |               13,86° |      5,7 % |
| `32`   |                  1 310 ms |  9 % |                5,76° |      3,2 % |
| `64`   |                  1 445 ms | réf. |                    — |          — |

Le gain est faible parce que le nombre de secteurs n’est pas le coût dominant.
La lecture de `src/core/TerrainOcclusion.js:352-417` montre que la construction
parcourt les 9 216 cellules du champ de hauteurs et, pour chacune, appelle
`cartesianAt()` une fois pour la cellule puis une fois par niveau de la
max-pyramid (environ 7 niveaux pour une grille de 96×96). Chaque appel refait les
conversions WGS84 (`sin`, `cos`, racine carrée). Un senseur sur la fixture
représente donc environ 70 000 conversions géodétiques.

Or les positions ainsi calculées ne dépendent **que de la max-pyramid et des
options de conversion géodétique** : la longitude, la latitude et les hauteurs
sont les mêmes pour tous les senseurs. Seuls l’origine et la base locale changent
d’un senseur à l’autre. Le calcul est donc redondant 500 fois.

## Décision

Conserver l’algorithme d’horizon et sa résolution, et précalculer une fois par
max-pyramid les tableaux de positions monde utilisés par la construction :

1. `finePoints[i]` : position de chaque cellule du niveau le plus fin ;
2. `boundPoints[level][i]` : position de la borne d’ancêtre de chaque cellule,
   à la longitude et la latitude de la cellule fine et à la hauteur maximale de
   l’ancêtre de niveau `level`.

La boucle par senseur ne conserve que les opérations qui dépendent de l’origine :
soustraction du vecteur, projection dans la base locale, `atan2`, comparaison et
mise à jour des tableaux `elevations` / `distances`.

### Exposition

Aucune nouvelle fonction ni nouveau paramètre public. Les données précalculées
sont conservées dans une table faible interne à `TerrainOcclusion.js`, indexée
par la max-pyramid. Une même pyramid peut être utilisée avec plusieurs
conversions géodétiques (le convertisseur injecté par les tests, par exemple) :
le cache conserve une entrée par signature de conversion (référence de
`cartographicToCartesian`, valeurs de `equatorialRadius` et `flattening`).

`buildTerrainHorizonMap(pyramid, origin, options)` garde exactement sa signature.
Si la pyramid est déjà préparée avec les mêmes options de conversion, les
tableaux précalculés sont utilisés ; sinon le chemin actuel reste disponible
comme repli, en particulier pour une pyramid construite à la volée ou mutée.

L’hypothèse est que les tableaux d’une max-pyramid sont immuables après
construction. C’est le cas du prototype, qui construit la pyramid une fois par
changement de champ de hauteurs.

## Non-régression

- comparer, sur plusieurs origines et plusieurs `maximumRadius`, les tableaux
  `elevations` et `distances` produits par le chemin direct et par le chemin
  précalculé ; écart maximal toléré : `1e-12` (bruit de réassociation des
  opérations flottantes), sans acceptation d’un désaccord de classification ;
- rejouer les tests existants de `Specs/TerrainOcclusionSpec.js`, notamment ceux
  qui injectent `cartographicToCartesian` en repère plan ;
- ne modifier ni `viewOf()`, ni `sensorSignature`, ni `getMeshVersion()`, ni le
  shader, ni le format de texture d’horizon ;
- aucune assertion dépendante du timing dans les tests unitaires ou e2e.

## Protocole de mesure

- étendre `scripts/benchmark-horizon-resolution.mjs` avec deux variantes,
  chemin direct et chemin précalculé, sur le même champ 96×96, à 100 et 500
  senseurs, trois exécutions avec échauffement et `global.gc()` ;
- enregistrer le coût de construction, le delta de tas et le nombre de points
  précalculés ; vérifier que les métriques de précision restent identiques à la
  référence `64` ;
- le seuil de gain chiffré sera arrêté après lecture du rapport, pas avant :
  l’objectif de cette passe est d’abord de qualifier le levier ;
- aucun banc matériel n’est nécessaire pour cette passe, aucun shader n’étant
  modifié. Une vérification de l’upload de texture et du budget `HIGH` restera
  requise avant publication.

## Hors périmètre

- pas de changement de `azimuthCount`, de résolution du champ de hauteurs, de
  fréquence de reconstruction ni de format de texture ;
- pas de modification de `RENDER_QUALITY`, du budget 557 ms ni du protocole
  visuel de l’ADR-0012 ;
- pas de modification du `README.md` ;
- aucun commit ni push sans accord explicite, le push restant non autorisé.

## Risques

- Mémoire : environ 1,8 Mo de positions précalculées par max-pyramid
  (9 216 cellules × 8 points × 24 octets). Confirmé par la mesure : 1 769 472
  octets effectivement alloués, comptés dans `arrayBuffers`. Le delta brut
  mesuré varie de 0,8 à 1,8 Mo selon l'état du GC ; la taille théorique reste
  la valeur de référence.
- Le cache doit être discriminant sur les options de conversion, sinon un test
  en repère plan pourrait lire des positions WGS84.
- Une pyramid mutée après préparation invaliderait le cache ; l’immuabilité est
  documentée comme contrat d’usage interne.

## Mesures (23 novembre 2026)

Le banc `scripts/benchmark-horizon-resolution.mjs` a été étendu avec les deux
variantes, sans modification de `src/`. Le chemin précalculé y est répliqué
localement. Trois rapports sont archivés :
[horizon-precompute.json](../performance/runs/horizon-precompute.json),
[horizon-precompute-1.json](../performance/runs/horizon-precompute-1.json) et
[horizon-precompute-2.json](../performance/runs/horizon-precompute-2.json).

| Senseurs | Direct (médiane) | Précalculé (médiane) |  Gain | Désaccords |
| -------- | ---------------: | -------------------: | ----: | ---------: |
| 100      |         294,7 ms |             257,9 ms | 1,17× |          0 |
| 500      |       1 464,6 ms |           1 222,0 ms | 1,16× |          0 |

Les valeurs sont des médianes de trois rapports, chacun contenant trois
exécutions par scénario avec échauffement et `global.gc()` avant chaque mesure.
Le précalcul unique coûte 4,7 à 5,6 ms et produit 73 728 points (1 769 472
octets). Les cartes directes et précalculées sont **bit-à-bit identiques** :
erreur maximale d'élévation et de distance nulle, aucun désaccord de
classification sur 6 400 et 32 000 secteurs comparés, et mêmes compteurs
`visitedCells` / `skippedCells`.

### Seuil et conclusion

Le seuil est arrêté après lecture du rapport : un cache interne avec table
faible, signature de conversion et contrat d'immuabilité ne se justifie qu'à
partir d'un gain d'au moins **25 %** sur le scénario à 500 senseurs. Le gain
mesuré est de **14,1 %** (1,16×), très inférieur à ce seuil. **Le levier n'est
donc pas retenu** : aucune implémentation n'est engagée dans `src/`, et
`buildTerrainHorizonMap()` reste inchangé. Le gain est cohérent avec la
qualification antérieure des paliers de résolution (9 à 15 %), ce qui conforte
l'idée que la conversion géodétique n'est pas le poste dominant une fois les
bornes de la max-pyramid appliquées.

Cette conclusion reste réversible : une nouvelle mesure sur un champ réel, avec
des samplers et des `cellSize` différents, pourrait relever le gain. Toute
réouverture de l'implémentation demanderait un accord explicite, en plus des
vérifications d'upload de texture et de budget `HIGH` déjà prévues.
