# Projet de révision de l’ADR-0018 — adoption éventuelle du backend GPU

## Statut

**Document de travail non décisionnel, ouvert le 24 novembre 2026.** Il ne
constitue ni une ADR adoptée, ni une adoption du backend GPU, ni une autorisation
de modifier la production, de relancer une campagne ou de changer un seuil.
L’[ADR-0018](ADR-0018-rasterisation-gpu-requete.md) reste **en attente** et
`_enableQueryRasterGpu` reste `false`.

## Objet

Préparer, sans le déclencher, le dossier qu’exigerait une décision future
d’adoption du backend GPU dans `viewOf()`. Le gain net G5 reste figé et non
atteint ; l’exactitude du noyau est désormais qualifiée, mais elle ne suffit pas
à lever l’arbitrage négatif de l’ADR-0018.

## Ce qui est désormais acquis

- [ADR-0019](ADR-0019-distance-sphere-proxies-sans-obb.md) : distance de sphère
  conservée pour les proxies sans OBB, validée sur la scène G4 avec 0 désaccord
  hit/null et 0 écart hors tolérance ADR-0015.
- [ADR-0020](ADR-0020-exactitude-noyau-3dtiles-ob.md) : noyau 3D Tiles conforme
  au minimum exhaustif sur 746 proxies et 12 288 rayons, avec neuf exécutions
  bit-identiques sur neuf, réparties sur trois familles de jeux, y compris 10 OBB
  issus du b3dm réel
  ([rapport](../performance/runs/tiles3d-gpu-obb-b3dm-qualification.md)).

Ces preuves sont **measure-only** : elles couvrent le noyau exécuté directement,
sans `SensorManager`, sans snapshot N‑1 et sans rendu Cesium concurrent. Le
fichier b3dm est analysé par ses accesseurs, sans viewer : la charge d’un
tileset dans une scène Cesium et le coût intégré restent hors périmètre.

## Ce qui devrait être qualifié avant toute décision d’adoption

1. **Géométrie réelle — qualifiée le 24 novembre.** Les 10 OBB extraits de
   `terrain/3dtiles/buildings.b3dm` donne 209 hits sur 2 048 rayons, 0 divergence
   et une erreur maximale de 0,00275 m. Ce point ne reste donc pas un prérequis
   ouvert, sans modifier pour autant le périmètre measure-only.
2. **Intégration interne.** Injecter le backend dans `viewOf()` sans modifier sa
   signature, son contrat `Promise<SensorView[]>`, le snapshot N‑1 du maillage V
   ni `getTiles3DSampler()`, qui reste CPU. Aucune option publique de backend,
   d’immersion ou de résolution ne peut être ajoutée.
3. **Portage de la predicate.** L’ADR-0018 § « Issue de la qualification »
   attribue l’échec G5 au fait que le GPU ne produit qu’une liste conservative
   de pixels alors que l’early-exit CPU échantillonne déjà très peu de
   directions. Une adoption exigerait donc le portage GPU de la predicate
   d’occlusion, et non un réglage de marge, de batching ou de readback.
4. **Coût intégré.** Mesurer à nouveau le coût propre de `viewOf()` avec rendu
   Cesium actif, selon un protocole figé avant lecture. La cartographie du coût
   intégré G5 reste la référence diagnostique : le readback et le résidu CPU
   dominent, et un batching parfait ne comblerait pas l’écart avec la baseline.
5. **Exactitude de bout en bout.** Maintenir zéro écart G3 sur les 12 scénarios,
   zéro désaccord `hit`/`null`, distance dans `max(10⁻³ m, 10⁻⁵ × d_cpu)` et
   angles NED identiques à `10⁻⁹`. Une divergence déclenche un repli CPU et
   l’échec de la qualification, pas un ajustement après lecture.
6. **Visuel.** Si une campagne est un jour autorisée, les seuils arrêtés avant
   lecture sont conservés (PSNR ≥ 30 dB, SSIM ≥ 0,95, ≤ 5 % de pixels éloignés),
   seule la référence `HIGH` est renouvelée et la revue humaine reste requise.

## Exclusions permanentes

- pas de modification de `README.md`, pas de push ni de merge dans ce travail ;
- pas de changement de résolution interne 256 × 256 ni de tolérance ADR-0015 ;
- pas de seuil G4 réécrit après lecture, pas de nouvelle porte G6 ouverte par ce
  document ;
- ADR-0014 maintenue en brouillon et non implémentée ;
- pas de `reset()` / `dispose()` CZML public, CZML figé sur `openSensor_sensor`,
  `openSensor_model` et `openSensor_manager` ;
- pas d’assertion e2e dépendante du timing ou de la première frame.

## Séquence proposee, non autorisée

1. ~~qualifier le noyau sur b3dm réel~~ : fait le 24 novembre, en mesure seule ;
2. prototyper l’intégration interne dans `viewOf()` avec repli CPU ;
3. mesurer le coût intégré avec protocole figé avant lecture ;
4. soumettre une révision explicite de l’ADR-0018 à l’utilisateur ;
5. seulement après acceptation formelle, envisager un changement de production.

Aucune de ces étapes n’est lancée par ce document.

## Effet sur l’état courant

Aucun. G4 reste KO, G5 reste figée et non atteinte, G6 n’est pas ouverte,
ADR-0014 reste en brouillon, ADR-0018 reste en attente et le backend GPU n’est
pas adopté. Ce projet sert uniquement de liste de prérequis pour une décision
future distincte.

## Références

- [ADR-0018 — rasterisation GPU de la requête](ADR-0018-rasterisation-gpu-requete.md)
- [ADR-0020 — exactitude du noyau 3D Tiles sur OBB](ADR-0020-exactitude-noyau-3dtiles-ob.md)
- [Cartographie du coût intégré G5](../performance/runs/g5-integrated-cost-mapping.md)
- [Journal du 24 novembre](../work-log/2026-11-24.md)
