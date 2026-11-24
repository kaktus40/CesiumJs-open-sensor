# Protocole figé — prototype measure-only du producteur de V

> Protocole gelé le **24 novembre 2026**, avant toute implémentation et toute
> lecture de mesure. Il applique le
> [cadrage du producteur de V](../technical/cadrage-producteur-v-gpu.md) et ses
> six décisions (§8 du cadrage). **Ce document n'autorise ni prototype ni
> modification de `src/`** : un accord séparé et explicite reste nécessaire pour
> ces actes. Aucun seuil n'est fixé ni ajusté après lecture.

## 1. Objet et périmètre

Le protocole mesure le coût intégré du producteur de V sur trois niveaux à contrat
commun — CPU, WebGL2 GPGPU et WebGPU compute publié au CPU — avec upload dans la
primitive WebGL2 de Cesium. Il répond à une seule question : **le gain intégré
justifie-t-il l'ouverture d'une ADR de réouverture du dessin de V ?**

Périmètre :

- **V seulement** (décision 1). `viewOf()` reste synchrone et hors protocole ; le
  backend de requête de l'ADR-0018 reste en attente et `_enableQueryRasterGpu`
  reste `false`.
- Prototype **measure-only**, isolé de la production : pas d'adoption de backend,
  pas d'option publique de backend, d'immersion ou de résolution, pas de
  `reset()` / `dispose()` public, CZML figé sur `openSensor_sensor` /
  `openSensor_model` / `openSensor_manager`.
- Aucune campagne visuelle, aucune ouverture de G6, aucune implémentation de
  l'ADR-0014, aucun changement de `README.md`, aucun push ni merge.

Hors périmètre : la requête, les portes G4 et G5 déjà arbitrées, l'adoption de
l'ADR-0018, toute modification de la production et tout changement de seuil.

## 2. Décisions gelées avant lecture

| #   | Décision                               | Effet sur le protocole                                                                     |
| --- | -------------------------------------- | ------------------------------------------------------------------------------------------ |
| 1   | V seulement                            | Aucune mesure de `viewOf()` ; requête synchrone inchangée                                  |
| 2   | Repli CPU sur changement de version    | Publication GPU valable seulement si aucune version d'entrée n'a varié pendant le lot      |
| 3   | `HIGH` pixel-identique conservé        | Aucune réouverture visuelle ; écart de contour ⇒ repli CPU et rapport tel quel             |
| 4   | Tolérance `max(1e-3 m, 1e-5 × d_cpu)`  | Même tolérance que l'ADR-0015 révision 1 pour l'oracle de distance et l'oracle géométrique |
| 5   | Un snapshot complet par senseur et LOD | Pas de pool partagé, ni TTL, ni LRU ; taille bornée par les senseurs présents              |
| 6   | `sensorSignature` inchangé             | Empreinte et niveau de calcul portés par `getMeshVersion()` et la clé de cache             |

Autres valeurs gelées, non réouvrables pendant la campagne :

- résolution interne **256 × 256** si un banc de requête est rejoué ; elle
  n'est pas un réglage du producteur de V, qui utilise les trois LOD
  **256 / 1 024 / 4 096 directions** ;
- budget CPU de référence **2 ms par image**, budget `HIGH` **557 ms** ;
- seuils visuels ADR-0012 **PSNR ≥ 30 dB, SSIM ≥ 0,95, ≤ 5 % de pixels
  éloignés** : ils restent figés mais ne sont pas évalués ici, aucune campagne
  visuelle n'étant autorisée ;
- seuil de gain intégré **≥ 25 %**, référence d'adoption déjà existante, pas un
  nouveau seuil.

## 3. Conditions d'entrée

Aucune mesure ne démarre avant que les cinq conditions suivantes soient réunies :

1. **accord séparé et explicite** pour un prototype measure-only, avec précision
   du périmètre : branche ou worktree isolé, aucun `src/` de production, aucun
   push ni merge ;
2. **protocole figé** : le présent document est archivé tel quel avec la campagne ;
3. **oracle CPU figé** : `d_cpu` minimum exhaustif, critères de classification et
   de distance enregistrés avant le premier calcul GPU ;
4. **banc qualifié** : matériel et logiciel conformes au §5, avec empreinte de
   configuration archivée ;
5. **format de rapport figé** : postes mesurés (§7), emplacement d'archivage et
   règle de calcul du gain connus avant lecture.

Si une seule condition manque, le travail reste documentaire.

## 4. Oracle

- **Référence** : CPU complet, `d_cpu` minimum exhaustif de l'ADR-0015 révision 1.
- **Classification** : zéro désaccord `hit` / `null` sur les trois LOD et les trois
  jeux d'entrée.
- **Distance** : écart dans `max(1e-3 m, 1e-5 × d_cpu)`, non assoupli.
- **Oracle géométrique** : distances relues depuis le maillage publié comparées à
  la surface attendue, sur les trois LOD, avec la même tolérance (décision 4).
  `HIGH` pixel-identique reste une garantie documentaire sans comparaison octet à
  octet automatisée : l'oracle géométrique ne se présente pas comme son
  équivalent.
- **Jeux d'entrée** : fixture synthétique, carte réelle échantillonnée, scène
  3D Tiles du fixture local. Les qualifications antérieures (746 proxies,
  12 288 rayons, 3 528 hits, erreur max 0,00543 m ; b3dm réel 10 OBB, 209 hits
  sur 2 048 rayons, erreur max 0,00275134 m) sont des preuves existantes, pas des
  seuils nouveaux.
- **Déterminisme** : trois exécutions par niveau doivent produire la même
  empreinte de résultat pour des entrées identiques. Une empreinte qui varie
  sans changement d'entrée interdit la publication et déclenche le repli CPU.
- **Repli** : divergence d'oracle, débordement de capacité, perte de contexte ou
  coût d'empreinte disproportionné ⇒ repli CPU, rapport publié tel quel sans
  correction a posteriori.

## 5. Banc — conditions de recevabilité

| Élément        | Valeur figée                                                                           |
| -------------- | -------------------------------------------------------------------------------------- |
| Renderer       | NVIDIA matériel ; `SwiftShader`, `llvmpipe` et tout renderer logiciel ⇒ mesure rejetée |
| API            | WebGL 2                                                                                |
| Timer          | `EXT_disjoint_timer_query_webgl2` disponible                                           |
| Canvas         | 1920 × 1080 effectif                                                                   |
| Rendu          | Cesium actif, `renderQuality: HIGH`, boucle de rendu maintenue                         |
| Exécutions     | trois minimum, même navigateur, même pilote, même GPU, même canvas                     |
| Paliers        | 1 / 100 / 400 / 500 senseurs et trois LOD                                              |
| Assertions e2e | aucune assertion de timing ni de contenu de première frame                             |
| Rapports       | JSON archivés avec la chaîne exacte du renderer, la version du navigateur et le pilote |

Une mesure qui ne satisfait pas ce tableau est exploratoire : elle n'est pas
comparée au seuil de gain et n'alimente aucune décision d'ADR.

## 6. Séquence d'exécution

1. Archiver la configuration : empreinte du prototype, versions d'entrée, hashes
   des fixtures, renderer, pilote, navigateur, canvas.
2. Qualifier l'oracle CPU et publier ses hashes **avant** tout calcul GPU.
3. Mesurer le niveau 0 (CPU complet) comme baseline, trois exécutions.
4. Mesurer le niveau 1 (WebGL2 GPGPU, contexte possédé par le manager), trois
   exécutions, avec son chemin de repli CPU effectif.
5. Mesurer le niveau 2 (WebGPU compute → publication CPU → upload WebGL2), trois
   exécutions, sans partage de buffers avec le renderer Cesium.
6. Vérifier les post-conditions : stabilité de `getMeshVersion()` à résultat
   identique, aucune publication partielle, aucune reconstruction de primitive
   sans changement de version, rejeu bit-identique des empreintes.
7. Calculer le gain seulement après les étapes 2 à 6 ; publier les gains
   négatifs ou nuls tels quels.

Aucun réglage, aucune constante et aucun seuil ne sont modifiés entre les étapes.

## 7. Postes mesurés et gain

Postes enregistrés pour chaque niveau et chaque palier : soumission, readback,
calcul de l'empreinte, publication par échange atomique, upload dans la primitive,
coût CPU par image, FPS moyen et minimum, nombre de senseurs recalculés, taux de
repli CPU.

Le gain intégré est calculé comme dans le protocole G5 :

```text
gain = (médiane_baseline - médiane_candidat) / médiane_baseline × 100
```

La baseline est le niveau 0. Le rendu Cesium est actif dans les deux cas mais
exclu comme poste commun. Le readback, l'empreinte, la publication et l'upload
sont toujours inclus dans le candidat : aucun gain isolé n'est présenté comme un
gain intégré. Le seuil **≥ 25 %** reste la référence d'adoption ; sa non-atteinte
est publiée sans compensation ni nouveau seuil.

## 8. Double chemin et contrat commun

- Les trois niveaux produisent le même tableau normalisé ; le niveau CPU reste la
  référence et le repli final.
- Ordre de repli : **WebGPU → WebGL2 → CPU**. Le niveau WebGL2 est obligatoire,
  Cesium 1.147 rendant en WebGL2 ; le niveau WebGPU publie au CPU puis le CPU
  upload dans la primitive WebGL2.
- Le choix du niveau est fait par détection de capacités dans le manager, sans
  option publique. Aucun buffer n'est partagé entre le device WebGPU et le
  contexte WebGL2.
- Sémantique de version commune : `getMeshVersion()` piloté par l'empreinte,
  `sensorSignature()` inchangé, un snapshot par senseur et LOD, repli CPU si une
  version change pendant la fenêtre de publication.
- Une ressource GPU créée par le prototype suit l'ordre de propriété existant :
  `volume.destroy()`, puis `sensor.destroy()`, puis `manager.destroy()`.

## 9. Rapport et décision

Le rapport archive : configuration, résultats d'oracle par niveau, médianes /
minimums / maximums des trois exécutions, taux de repli, hashes de déterminisme,
gain intégré et verdict. Il est déposé dans `docs/performance/runs/` sous un nom
préfixé `producteur-v-`, sans modification rétroactive du protocole.

Un rapport ne constitue **pas** une adoption. Toute réouverture des ADR-0006,
ADR-0008 ou ADR-0012 exige une décision formelle séparée après lecture. L'état
figé reste inchangé : G4 KO, G5 négative, G6 non ouverte, ADR-0014 brouillon,
ADR-0018 en attente, backend non adopté, `README.md` inchangé, aucun push ni
merge.

## 10. Critère de sortie et validations

Le protocole est complet lorsque les cinq conditions d'entrée sont réunies, que
le gel est archivé et que le format de rapport est accepté. Avant tout commit
touchant au prototype, rejouer `npm test`, `npm run lint`, `npm run preflight`,
`npx prettier --check .` et `git diff --check`. L'échec préexistant connu de
`npm test` reste documenté comme tel.

## 11. Références

- [Cadrage du producteur de V](../technical/cadrage-producteur-v-gpu.md)
- [Revue algorithmique V / GPU](../technical/revue-algorithmique-volume-v-gpu.md)
- [Protocole de benchmark](benchmark-protocol.md)
- [Protocole G5](g5-query-protocol.md)
- [ADR-0015 — tolérance et oracle](../decisions/ADR-0015-contexte-gpu-independant-sensor-manager.md)
