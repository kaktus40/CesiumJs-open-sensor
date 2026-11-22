# ADR-0009 — Suivi optionnel des collections d’entités comme occulteurs

## Statut

Cadrée puis implémentée le 21 novembre 2026 sur la branche
`open-sensor/bootstrap`. Elle remplace, dans
[ADR-0006](ADR-0006-modele-senseur.md), l’alternative « suivi automatique des
`EntityCollection` » par un suivi **explicite et opt-in** ; le reste de
l’ADR-0006 reste en vigueur.

## Contexte

`OccluderRegistry` sait déjà suivre des `EntityCollection` : `addCollection()`
s’abonne à `collectionChanged`, `removeCollection()` se désabonne, toute entité
de la collection est observée via `definitionChanged`, et le filtre par défaut
`isOccluderEntity()` ne retient que les graphismes volumiques opaques (modèles
approchés par leur boîte englobante, entités porteuses de `detailedSensor`
exclues). Les versions du registre pilotent l’invalidation ciblée des senseurs
par `SensorManager._onRegistryChanged()`.

Pourtant, `SensorManager` construit son registre avec `filter: () => true` et
n’expose que `addOccluder()` / `removeOccluder()` : aucune entité n’est
découverte automatiquement. Le prototype compense par un appel manuel
`manager.addOccluder(buildingEntity)`.

Par ailleurs, `DetailedSensorVisualizer` écoute sa propre `EntityCollection`
pour retirer les senseurs dont l’entité disparaît, et crée un `SensorManager`
par `managerId`. `initialize()` installe un visualizer par `DataSourceDisplay`
: une scène avec une source CZML comporte donc plusieurs collections et
plusieurs managers. Un mur occultant déclaré dans `viewer.entities` n’est pas
vu par le manager d’une source CZML, et inversement. L’enregistrement
exclusivement manuel ne permet pas de relier ces collections sans code
adaptateur dans chaque application.

L’ADR-0006 avait écarté le suivi automatique pour rendre le registre
prévisible. La question n’est donc pas de savoir si le suivi est techniquement
possible — il l’est déjà — mais de définir un point d’entrée public sans
changer le comportement des applications existantes.

## Décision

### 1. API explicite sur `SensorManager`

```js
manager.attachEntityCollection(viewer.entities); // -> boolean
manager.attachEntityCollection(czmlDataSource.entities);
manager.detachEntityCollection(czmlDataSource.entities); // -> boolean
```

Ces deux méthodes délèguent à `OccluderRegistry.addCollection()` /
`removeCollection()` et conservent leur contrat : `true` si l’état a changé,
`false` si la collection était déjà suivie ou inconnue, `Error` si la valeur
n’est pas une `EntityCollection`. Elles sont **opt-in** : ni le constructeur de
manager, ni `DetailedSensorVisualizer`, ni `initialize()` ne les appellent.
`addOccluder()` / `removeOccluder()` restent disponibles pour les entités
isolées.

### 2. Filtre et exclusions

Le filtre est propre à un manager, avec `isOccluderEntity()` par défaut. Une
option `occluderFilter` au constructeur permet de le remplacer ; elle est
transmise au registre à la place de `filter: () => true`. Un filtre par
collection n’est pas retenu dans ce lot : le registre n’a qu’un filtre global,
et le faire dépendre de la collection d’origine demanderait de modifier la
structure `_collections`.

`addOccluder()` continue de contourner le filtre (enregistrement explicite).
Les exclusions restent définies par senseur : `excludedEntities` (références
`Entity`) et `excludedEntityIds` côté Entity/CZML. Aucune nouvelle clé CZML
n’est ajoutée. La résolution de `excludedEntityIds` reste locale à la
collection du visualizer : un identifiant porté par une autre `DataSource`
n’est pas résolu. Cette limite est documentée et sort du périmètre de cette
décision.

### 3. Propriété des abonnements et cycle de vie

- Le manager, via son registre, possède les abonnements `collectionChanged` des
  collections attachées et `definitionChanged` de toutes leurs entités,
  y compris celles qui ne passent pas le filtre. Une entité qui devient opaque
  plus tard entre alors dans le registre.
- Le visualizer ne possède que son abonnement `collectionChanged` servant à
  retirer ses propres senseurs et volumes. Il ne devient pas propriétaire des
  occulteurs.
- `detachEntityCollection()` retire les entrées et les candidats provenant de
  cette collection, libère l’abonnement à la collection et ceux des entités
  issues de celle-ci, et laisse intactes les entités explicitement enregistrées
  ainsi que celles des autres collections.
- `clear()` sur le registre vide les occulteurs mais conserve les collections
  suivies ; `SensorManager.destroy()` libère tout, collections comprises. Les
  appels répétés sont sans effet.
- Les entrées sont indexées par `entity.id`, avec une provenance qui distingue
  l’enregistrement explicite (`addOccluder()`) des collections attachées. Une
  même entité peut venir de plusieurs sources : détacher l’une laisse les
  autres intactes. Deux entités **distinctes** partageant le même `id` sont
  refusées par une `Error` explicite, sans modification du registre ; une
  collection entière est validée avant tout abonnement, donc une collision
  interne à la collection empêche son attachement.

### 4. Plusieurs managers et plusieurs sources

Contrairement aux senseurs, les entités n’ont pas de propriétaire exclusif :
la même collection peut être attachée à plusieurs managers, chacun avec ses
propres abonnements. Détacher une collection d’un manager ne touche pas aux
autres managers. Les managers créés par les visualizers restent distincts ;
pour qu’un occulteur de la scène soit vu par un senseur CZML, l’application
appelle :

```js
visualizer.getManager("principal").attachEntityCollection(viewer.entities);
```

Cette décision ne modifie donc pas `initialize()`, ni la règle « un senseur
n’appartient qu’à un manager ». Un manager partagé entre toutes les sources,
indexé par `managerId`, est une évolution possible mais distincte : les options
de manager sont aujourd’hui lues par collection et le partage casserait cette
source de vérité.

### 5. Invalidation

Toute entrée, sortie ou modification d’une entité suivie incrémente
`registry.version` et émet `registry.changed`. `SensorManager` traduit cet
événement en `version.entities` et marque comme sales les senseurs dont la BDV
intercepte la sphère de l’entité concernée, ou tous les senseurs si la sphère
est indisponible. Le maillage et `viewOf()` consomment la même version : aucun
chemin parallèle n’est introduit.

## Conséquences

### Positives

- Réutilisation intégrale du suivi déjà implémenté dans `OccluderRegistry` ;
  l’ajout public se limite à deux méthodes de délégation et à une option de
  filtre.
- Aucun changement de comportement pour les applications existantes : le
  suivi reste opt-in et l’ADR-0006 conserve sa prévisibilité par défaut.
- Les scènes multi-sources peuvent relier explicitement leurs collections sans
  dupliquer les entités dans chaque manager.
- Invalidation et requête partagent la même version, sans assertion dépendante
  du timing.

### Négatives / risques

- L’application doit attacher elle-même les collections : un oubli laisse un
  occulteur invisible, comme aujourd’hui avec `addOccluder()`.
- Le filtre global d’un manager ne peut pas varier par collection.
- Une collision d’identifiants entre entités distinctes fait échouer
  l’attachement : l’application doit garantir l’unicité des `id` dans les
  collections qu’elle relie à un même manager.
- Les exclusions `excludedEntityIds` restent limitées à la collection du
  visualizer.

## Plan de tests

### Unitaires (`Specs/SensorManagerSpec.js`)

- Attacher une collection contenant une boîte opaque, une étiquette et une
  entité porteuse de senseur : seule la boîte devient occulteur, la version
  `entities` augmente et les senseurs concernés deviennent sales.
- Détacher la collection : seules ses entités disparaissent ; un occulteur
  ajouté avec `addOccluder()` et les entités d’une seconde collection
  attachée subsistent.
- Ajouter, retirer et modifier une entité après attachement, y compris le
  passage d’un graphisme non occultant à un volume opaque.
- Attacher la même collection à deux managers indépendants ; détacher l’un ne
  modifie pas l’autre.
- Appels répétés, collection invalide, `destroy()` puis événement tardif sur
  la collection : aucun listener résiduel.
- Option `occluderFilter` personnalisée respectée ; `addOccluder()` continue
  de contourner le filtre.

### E2E (`tests/e2e/`)

- Deux `CzmlDataSource` avec `openSensor_sensor` : chaque visualizer garde son
  manager ; attacher `viewer.entities` aux deux managers rend le même mur
  occultant pour les deux, sans dupliquer de `Primitive`.
- Retirer une source CZML libère son manager et son abonnement sans affecter
  l’autre source ni les occulteurs attachés à la scène.
- Le prototype conserve ses repères : fixture 3D Tiles fictive, bouton
  « Bâtiments 3D : ON/OFF », requête `viewOf()`. Les assertions portent sur
  l’état des registres et des versions, jamais sur un délai.

## Références

- [ADR-0006 — Modèle senseur V / BDV et manager M](ADR-0006-modele-senseur.md)
- [Spécification technique](../technical/spec-modele-senseur.md)
- [API publique](../api/open-sensor-api.md)
- [TODO, section 5.1](../TODO.md)
- `src/core/OccluderRegistry.js`, `src/core/SensorManager.js`,
  `src/dataSources/DetailedSensorVisualizer.js`, `src/dataSources/czml.js`
