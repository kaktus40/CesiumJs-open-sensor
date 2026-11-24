# ADR-0018 — Rasterisation GPU de la requête de visibilité

## Statut

**Décision adoptée le 23 novembre 2026 par l’utilisateur.** Suite à l’arbitrage
G5, le candidat retenu est la rasterisation GPU de la requête exacte. Cette ADR
est la décision distincte exigée par l’[ADR-0017](ADR-0017-requete-visibilite-globale-exacte.md)
§ 3 : la première implémentation CPU de la requête ne pouvait pas être transformée
en chemin GPU sans nouvelle qualification. Le protocole de mesure est figé avant
lecture dans
[`docs/performance/g5-query-protocol.md`](../performance/g5-query-protocol.md).
Aucun push, aucun merge et aucune modification du `README.md` racine.

## Contexte

L’ADR-0017 a remplacé l’ancien `viewOf()` synchrone, qui testait un seul rayon,
par `SensorManager.viewOf(target)`, qui rasterise 256 × 256 directions depuis
l’origine de chaque senseur. La première implémentation est CPU et a été
qualifiée par l’oracle G3 : 12 scénarios, zéro écart d’implémentation et zéro
écart de convergence 256 → 512. Elle coûte cependant 5 573 ms médians à 500
senseurs sur le banc matériel NVIDIA avec rendu Cesium actif
(`runs/query-benchmark-hardware.json`). Ce chiffre est un contrôle de latence,
pas la baseline G5.

L’utilisateur a gelé :

- la baseline : ancien `DetailedSensor.viewOf()` synchrone, un rayon, commit
  `6543529` (`77c7cc8^`) ;
- le dénominateur : médiane du coût propre de la requête, rendu Cesium actif
  mais exclu comme poste commun ;
- le candidat : rasterisation GPU de la requête exacte.

Le gain historique de 99,47 % porte sur le sampler 3D Tiles isolé et n’est pas
transposable. Le seuil G5 reste un gain net ≥ 25 % sur la requête.

## Décision

### 1. Principe conservative

Le GPU ne décide pas directement de la visibilité. Il rasterise la fenêtre
256 × 256 et produit une **liste conservative de pixels candidats** pouvant
appartenir à la sphère englobante de la cible. Le CPU conserve la source de
vérité :

1. intersection exacte rayon/facette ;
2. appartenance au motif et à `[zMin, zMax]` au point d’intersection ;
3. occlusion par `_firstHitInfo(..., { exactTiles3D: true })` ;
4. ellipsoidique analytique ;
5. angles NED et tri final.

Ainsi une erreur `float32` ne peut produire qu’un faux positif, éliminé par la
vérification CPU. Un faux négatif est évité par une marge conservative sur la
sphère englobante. Le résultat public reste bit-identique au chemin CPU G3 sur
les scénarios qualifiés.

### 2. Backend GPU

Le backend utilise le contexte WebGL2 de calcul déjà possédé par le
`SensorManager` (`GpuComputeContext.js`), sans partager `scene.context` ni créer
un second contexte par requête. Un programme de transform feedback reçoit, par
envoi :

- origine du senseur ;
- base locale `forward`, `right`, `up` et `tanHalf` identiques à celles du chemin
  CPU ;
- centre et rayon de la sphère englobante de la cible, élargis d’une marge
  conservative ;
- taille fixe 256 × 256.

Chaque sommet correspond à un pixel. Le shader reconstruit la direction exacte
du pixel, teste l’intersection rayon/sphère et écrit un indicateur de
candidature. Le tampon de résultat est réutilisé entre les appels et libéré avec
le contexte. Aucune texture de rendu, aucun framebuffer et aucun état du rendu
Cesium ne sont modifiés.

### 3. intégration dans la requête

`SensorManager.viewOf()` garde exactement la même signature et le même contrat
`Promise<SensorView[]>`. Le backend GPU est sélectionné en interne uniquement
quand :

- la cible est volumique (une cible ponctuelle reste sur le faisceau exact) ;
- un contexte WebGL2 utilisable existe ;
- la pipeline GPU est compilée sans erreur.

Sinon, le chemin CPU G3 est utilisé sans changement observable. Aucune option
publique ne permet de choisir le backend, la résolution ou un niveau
d’immersion. La Promise continue de céder la main toutes les 8 192 directions
candidates traitées et après chaque senseur.

### 4. Exactitude

Le backend GPU est adoptable seulement si l’oracle G3 reste à zéro écart :
zéro désaccord `hit`/`null`, zéro désaccord `occluded`, distance dans
`max(1e-3 m, 1e-5 × distance)` et angles NED identiques à `1e-9`. La tolérance
n’est pas rouverte. Une divergence dans le chemin GPU déclenche un repli CPU
pour la requête en cours et l’échec de la qualification ; elle n’est pas corrigée
en ajustant la marge après lecture des métriques G5.

Les risques suivants restent archivés :

- `float32` produit 58 divergences de distance sur 6 144 rayons dans le
  micro-banc du sampler ; c’est pourquoi il ne décide jamais la classification ;
- la marge conservative peut augmenter le nombre de candidats CPU et réduire le
  gain ; elle n’est pas réduite après lecture du gain ;
- les facettes plus petites qu’un pixel restent hors du contrat de résolution
  figé 256 × 256.

### 5. Portée

- Aucune nouvelle méthode publique ; `getTiles3DSampler()` reste CPU.
- Aucun `reset()` / `dispose()` CZML public.
- Aucun changement du maillage V, qui conserve le snapshot N-1.
- Aucune assertion e2e de timing ni de contenu de première frame.
- Critère visuel G4 et revue humaine conservés.

## Effets sur les décisions antérieures

- ADR-0017 : la première implémentation CPU reste la référence d’exactitude ;
  le backend GPU est ajouté sans modifier l’API ni la résolution interne.
- ADR-0015 révision 1 : zéro désaccord et tolérance de distance inchangés.
- ADR-0016 : le snapshot N-1 reste le contrat du maillage V, pas de la requête.

## Conséquences

Un module interne de rasterisation GPU est ajouté, avec repli CPU et destruction
liée au contexte. Le protocole G5 est exécuté sur matériel NVIDIA avec rendu
Cesium actif, trois exécutions, 500 senseurs et dénominateur figé. Le rapport
d’implémentation est distinct du rapport POC et conclut explicitement sur
l’adoption production. Si le gain est inférieur à 25 %, le backend GPU reste en
attente et le chemin CPU demeure la référence.

## Issue de la qualification (23 novembre 2026)

L’exactitude a été requalifiée avant toute lecture de gain : 12 scénarios,
6 senseurs effectivement traités par le GPU, zéro écart GPU/CPU et zéro écart
GPU/oracle (`runs/visibility-query-gpu-qualification.json`). Le backend est donc
exact, mais le gain net est négatif :

- baseline ancienne requête un-rayon : 0,900 ms à 500 senseurs ;
- candidat GPU : 5 911,800 ms ;
- gain baseline → candidat : **−656 766,67 %** ;
- chemin CPU exact : 5 565,300 ms, soit un delta GPU/CPU de **−6,23 %**.

Le verdict complet est archivé dans `runs/g5-query-verdict.json`. Le seuil de
25 % n’est pas atteint. En application de la section « Conséquences », le backend
GPU **n’est pas adopté** : il reste en attente, désactivé par défaut via le
drapeau interne `_enableQueryRasterGpu`, et le chemin CPU exact demeure la
référence de production. Aucune résolution, aucune tolérance et aucun seuil
n’ont été ajustés après lecture.

La cause mesurée est architecturale : la pipeline GPU ne produit qu’une liste
conservative de pixels, tandis que l’early-exit CPU échantillonne déjà très peu
de pixels. Le coût de la préparation GPU, de la synchronisation et du readback
par senseur s’ajoute donc au travail CPU sans le remplacer. Une adoption
nécessiterait une révision de cette ADR avec portage GPU de la predicate
d’occlusion, et non un réglage du gain.

### Prérequis d’exactitude complété le 24 novembre 2026

L’[ADR-0020](ADR-0020-exactitude-noyau-3dtiles-ob.md) qualifie désormais le noyau
3D Tiles sur 746 proxies (64 OBB orientés ou recouvrants, 672 proxies
historiques axis-alignés et 10 OBB extraits du b3dm réel) et 12 288 rayons
conformes à l’oracle ADR-0015 révision 1, avec neuf exécutions bit-identiques sur
neuf. La géométrie réelle est couverte par
[`runs/tiles3d-gpu-obb-b3dm-qualification.md`](../performance/runs/tiles3d-gpu-obb-b3dm-qualification.md).
Ce prérequis d’exactitude **ne modifie pas le statut de la présente ADR** : le backend reste
en attente, `_enableQueryRasterGpu` reste `false`, le gain net G5 reste figé et
non atteint, et aucune adoption n’est autorisée sans révision explicite. Un
[projet de révision non décisionnel](projet-revision-ADR-0018.md) liste les
prérequis d’une telle révision sans l’engager. Une requalification G3 du 24
novembre, après ADR-0019, confirme 12 scénarios sans écart backend ni oracle
([`runs/visibility-query-gpu-qualification-after-adr0019.json`](../performance/runs/visibility-query-gpu-qualification-after-adr0019.json)),
sans modifier le verdict G5 ni le statut de la présente ADR.

## Références

- [ADR-0017 — requête globale exacte](ADR-0017-requete-visibilite-globale-exacte.md)
- [Protocole G5](../performance/g5-query-protocol.md)
- [Qualification G3](../performance/visibility-query-qualification.md)
- [Dossier d’implémentation](../technical/poc-gpu-implementation-dossier.md)
- [ADR-0020 — exactitude du noyau 3D Tiles sur OBB](ADR-0020-exactitude-noyau-3dtiles-ob.md)
- [Projet de révision non décisionnel](projet-revision-ADR-0018.md)
