# ADR-0021 — Backend de calcul du producteur de V : WebGPU, WebGL2, CPU

## Statut

**Adoptée le 24 novembre 2026 par décision explicite de l'utilisateur.** Elle
succède au prototype measure-only clos en Phase 3
(`docs/performance/runs/producteur-v-webgl2-production.json`) et autorise l'accord séparé requis
pour modifier `src/`. L'implémentation est progressive : la détection et le
contrat de backend sont livrés en premier, les noyaux de calcul ensuite.

Cette ADR ne rouvre ni ADR-0018 ni les portes G4, G5 et G6. Le backend de requête
reste en attente et `_enableQueryRasterGpu` reste `false`.

## Contexte

La campagne measure-only a validé l'oracle CPU et la baseline, puis mesuré le
niveau WebGL2 sur le banc figé. Le rapport Phase 3 est `recevable` pour le banc
mais son oracle global est `rejete` sur `carte_reelle_echantillonnee / LOD 0`
(frontières de bac azimutal en float32), avec repli CPU effectif. Aucun gain
intégré n'a été calculé : le niveau WebGPU manquait.

Le `detection.webgpu: false` archivé en Phase 0 résultait d'une détection hors
contexte sécurisé. Sur un contexte `http://127.0.0.1` ou HTTPS, `navigator.gpu`
est présent ; avec `--enable-unsafe-webgpu --enable-features=Vulkan`, un
adaptateur matériel NVIDIA est retourné en `powerPreference: "high-performance"`.
Un device WebGPU compute et un contexte WebGL2 coexistent dans la même page et
un `copyBufferToBuffer` + `mapAsync` fonctionne. Le renderer WebGL2 observé dans
cette configuration est matériel mais intégré (Intel Mesa) : le critère de
qualification devient **renderer matériel non logiciel**, SwiftShader, llvmpipe,
softpipe, lavapipe et toute mention `software` étant exclus. La chaîne exacte du
renderer et les informations de l'adaptateur sont archivées dans la nouvelle
Phase 0.

## Décision

1. **Détection unique** : `SensorManager` interroge les capacités une fois lors
   de sa construction, par `detectComputeBackend()`. Aucune option publique de
   backend, d'immersion ou de résolution n'est ajoutée ; aucun réglage n'est
   exposé au visualiseur ni au CZML.
2. **Ordre figé** : WebGPU → WebGL2 → CPU. Le niveau CPU est le repli final et
   le producteur existant de `DetailedSensor` en reste la source de vérité.
3. **Repli effectif** : divergence d'oracle, changement d'une version d'entrée
   pendant la fenêtre de publication, perte de contexte, shader ou pipeline en
   échec, timer `disjoint`, adaptateur ou renderer logiciel ⇒ repli vers le
   niveau inférieur. Les lots repliés restent dans les médianes avec leur coût
   réel.
4. **Snapshots complets** : un snapshot par `(senseur, LOD)`, jamais de pool,
   TTL, LRU ni publication partielle. Les deux niveaux GPU publient au CPU
   avant la construction de la primitive Cesium ; aucun buffer WebGPU ou du
   banc WebGL2 n'est partagé avec `scene.context`.
5. **Versions et contrat** : `sensorSignature()` inchangé, `getMeshVersion()`
   piloté par l'empreinte du snapshot, échange atomique du maillage publié,
   `viewOf()` synchrone et CPU. Une ressource créée par le backend est détruite
   avec le manager, sans modifier l'ordre `volume.destroy()` →
   `sensor.destroy()` → `manager.destroy()`.
6. **Requalification** : avant tout calcul WebGPU de production, archiver une
   nouvelle Phase 0 avec navigateur, flags, pilote, chaîne du renderer WebGL2,
   informations de l'adaptateur WebGPU et capacité du timer, puis rejouer la
   baseline CPU sur ce banc. Le gain intégré n'est calculé qu'après les trois
   niveaux et n'est jamais publié dans un rapport de phase intermédiaire.
7. **Périmètre** : producteur de V uniquement. ADR-0014, ADR-0018, G4, G5 et G6
   ne sont pas implementés ni rouverts implicitement. Le `README.md` n'était pas
   modifié par cette décision ; il a été réécrit depuis. Aucun push ni merge
   n'est effectué.

## Conséquences

- nouveau module `src/core/SensorComputeBackend.js` : détection interne,
  matérielle, avec injection possible de l'environnement pour les tests ;
- `SensorManager` possède le backend et le libère à la destruction, sans
  nouvelle surface publique ;
- `DetailedSensorVolume` continue de construire le primitive depuis le maillage
  CPU publié : c'est le seul point d'upload dans le renderer WebGL2 de Cesium ;
- les noyaux GLSL measure-only sont dérivés dans un backend WebGL2 possédé par
  le manager ; un noyau WGSL équivalent est dérivé pour WebGPU, avec contrôle
  d'oracle avant publication ;
- les tests couvrent l'ordre de repli, l'absence d'option publique, la stabilité
  de `getMeshVersion()`, la synchronicité de `viewOf()` et la destruction.

## Références

- [Prototype measure-only et protocole figé](../performance/protocole-producteur-v-measure-only.md)
- [Rapport Phase 3](../performance/runs/producteur-v-webgl2-production.json)
- [ADR-0015 — contexte GPU indépendant](ADR-0015-contexte-gpu-independant-sensor-manager.md)
- [ADR-0018 — rasterisation GPU de la requête](ADR-0018-rasterisation-gpu-requete.md)
