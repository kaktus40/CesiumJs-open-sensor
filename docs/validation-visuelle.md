# Protocole de validation visuelle

> Captures générées le 22 novembre 2026. Ce protocole ne remplace pas la suite
> e2e automatique : il fournit au relecteur humain les vues nécessaires pour
> juger ce qu'aucun test de pixels ne peut qualifier.

## Génération

```bash
npm run test:visual
```

La configuration `tests/e2e/playwright.visual.config.js` exécute le même
scénario dans deux projets :

- **Chromium** : binaire `/usr/bin/chromium`, rendu logiciel
  `--use-angle=swiftshader` ;
- **Firefox** : Firefox fourni avec Playwright (le Firefox système n'est pas
  instrumenté et ne peut pas être piloté).

Les captures sont écrites dans `.tmp/visual/`, ignoré par git, sous les noms
`<navigateur>-<vue>.png`. Un run Playwright nettoyant son `outputDir`, ce
dossier hors de `test-results/` permet de conserver les deux séries.

## Scénario et captures

| Fichier                | Ce que la vue doit montrer                               |
| ---------------------- | -------------------------------------------------------- |
| `01-vue-disque.png`    | ensemble des volumes coniques et du disque de simulation |
| `02-vue-cible.png`     | cible carrée et rapports de visibilité                   |
| `03-vue-occlusion.png` | mur, relief et faisceaux rasants coupés                  |
| `04-mur-off.png`       | même cadrage, mur désactivé                              |
| `05-mur-on.png`        | même cadrage, mur réactivé                               |
| `06-faisceaux-off.png` | faisceaux désactivés                                     |
| `07-faisceaux-on.png`  | faisceaux réactivés                                      |
| `08-relief-off.png`    | occlusion terrain désactivée                             |
| `09-relief-on.png`     | occlusion terrain réactivée                              |
| `10-rectangle.png`     | volume rectangulaire dessiné à la souris                 |

Le scénario attend de façon déterministe le chargement du relief, la synchronisation
du visualizer et l'immobilisation de la caméra. Il n'utilise ni `waitForTimeout`
ni assertion sur des pixels, ni seuil de timing.

## Contrôles automatiques déjà passés

- Chromium : 1 scénario réussi en 5,3 min (SwiftShader) ;
- Firefox : 1 scénario réussi en 19,1 s ;
- 20 captures 1280 × 720, aucune frame vide ou noire (luminance moyenne
  91,9 à 139,6) ;
- les trois bascules modifient effectivement le rendu dans les deux navigateurs :

| Bascule          | Différence moyenne Chromium | Différence moyenne Firefox |
| ---------------- | --------------------------- | -------------------------- |
| mur OFF/ON       | 4,82                        | 5,13                       |
| faisceaux OFF/ON | 57,06                       | 57,03                      |
| relief OFF/ON    | 6,37                        | 6,61                       |

Les différences inter-navigateurs vont de 10,32 à 22,25 en moyenne. Elles sont
attendues : les deux moteurs n'ont ni le même rasteriseur ni le même traitement
du relief, et Chromium tourne ici en rendu logiciel. Elles ne constituent pas un
critère de non-régression.

## Ce qui reste au relecteur humain

1. Aucun volume ni liseré ne doit apparaître derrière le mur opaque.
2. Le liseré doit être coupé net au bord du mur, sans fuite d'un pixel.
3. Le rectangle dessiné doit suivre les deux coins cliqués et rester stable.
4. Le relief doit découper le volume et le liseré sans artefacts de profondeur.
5. Les vues cible et occlusion doivent rester lisibles après bascule ON/OFF.
6. Comparer les deux séries pour repérer un défaut propre à un moteur, sans
   exiger une identité pixel à pixel.

Le résultat de cette revue reste à consigner dans le
[TODO](TODO.md) : la génération des captures est automatisée, le jugement
visuel humain ne l'est pas.
