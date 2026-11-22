# Requête de visibilité `DetailedSensor.viewOf()`

## Statut

API actuelle : la requête est calculée à partir du même volume V que le maillage
affiché. Elle est synchrone et ne dépend pas de la caméra.

## API

```ts
sensor.viewOf(target, options?): SensorView | null
```

| Paramètre                       | Type                                | Description                                                                 |
| ------------------------------- | ----------------------------------- | --------------------------------------------------------------------------- |
| `target`                        | `Entity \| Primitive \| Cartesian3` | Objet dont la position est résolue à l’instant `time`                       |
| `options.time`                  | `JulianDate`                        | Instant d’évaluation des propriétés temporelles                             |
| `options.inverseRadii`          | `Cartesian3`                        | Inverses des rayons ellipsoïdiques ; sans eux, l’ellipsoïde n’est pas testé |
| `options.targetId`              | `string`                            | Identifiant de la cible, exclu de ses propres occulteurs                    |
| `options.includeOccludedVolume` | `boolean`                           | Défaut `false`. Conserve les vues occultées                                 |

## `SensorView`

```ts
{
  sensor: DetailedSensor;
  distance: number;   // mètres, jusqu’à la surface de V
  inVolume: boolean;  // true dans une vue retournée
  occluded: boolean;
  occludedBy: {
    kind: "ellipsoid" | "entity" | "terrain" | "tiles3D";
    id: string | null;
    distance: number | null;  // mètres depuis l’origine du senseur
  } | null;
}
```

## Exemple

```js
import { Ellipsoid } from "cesium";

const views = visualizer
  .getSensors()
  .map((sensor) =>
    sensor.viewOf(cible, {
      time: viewer.clock.currentTime,
      inverseRadii: Ellipsoid.WGS84.oneOverRadii,
      targetId: cible.id,
      includeOccludedVolume: true,
    }),
  )
  .filter(Boolean)
  .sort((a, b) => a.distance - b.distance);

for (const view of views) {
  console.log(view.sensor.id, view.distance, view.occludedBy);
}
```

## Sémantique détaillée

1. **Résolution de la cible** : `resolveTargetPosition()` lit
   `entity.position.getValue(time)`, la translation de `modelMatrix` pour une
   primitive, ou la valeur directe pour un `Cartesian3`. Position indisponible
   → `null`.
2. **Repère local** : la cible est ramenée dans le repère du senseur avec
   `inverseModelMatrix`. Une direction à élévation nulle ou négative est hors
   de V.
3. **Appartenance à V** : le couple `(clock, élévation)` doit être contenu dans
   le motif, et la distance projetée sur +Z doit rester entre `zMin` et `zMax`.
   Sinon `null`.
4. **Premier occulteur** : le cache de passe 1 du senseur est réutilisé ; les
   descripteurs d’entités, le sampler terrain et le sampler des proxies 3D Tiles
   sont testés dans la même passe. La tangence est filtrée par
   `tangencyEpsilon`. L’entité dont l’identifiant vaut `targetId` est exclue.
5. **Ellipsoïde** : test analytique séparé, uniquement si `inverseRadii` est
   fourni et si le booléen `ellipsoid` du manager est vrai.
6. **Distance** : distance au premier hit, ou au plan `zMax` si le faisceau est
   dégagé, convertie en mètres monde.
7. **Résultat** : si un occulteur est rencontré avant la cible et que
   `includeOccludedVolume` vaut `false`, la vue est omise ; sinon `occludedBy`
   nomme le premier occulteur.

`viewOf()` et `update()` partagent le même premier hit : une cible occultée dans
la requête l’est aussi dans le maillage rendu.

## Rôle du manager

| Flag        | Effet sur la requête                                       |
| ----------- | ---------------------------------------------------------- |
| `ellipsoid` | Active le test ellipsoïde quand `inverseRadii` est fourni  |
| `terrain`   | Active le sampler injecté par `sensor.setTerrainSampler()` |
| `tiles3D`   | Active le sampler des proxies maintenus par le manager     |

`manager.setCamera()` n’influe que sur l’ordre des recalculs dans
`manager.update()` ; toutes les requêtes restent globales.

## Limites

- Sans sampler injecté, le terrain et les 3D Tiles ne sont pas testés, même si
  les booléens du manager sont vrais.
- La carte d’horizon laisse les secteurs non échantillonnés inconnus : aucun
  occluder n’est inventé dans ces directions.
- Les proxies 3D Tiles couvrent les tuiles vivantes dans le cache au moment de
  la requête, pas le tileset entier.
- L’atmosphère, l’imagerie et les autres senseurs ne sont pas des occluders.

## Erreurs

Une cible sans position exploitable, un senseur détruit ou un senseur masqué
donnent `null`. Les erreurs de configuration sont levées à la création du
senseur ou du volume ; la requête ne publie pas d’événement d’erreur.
