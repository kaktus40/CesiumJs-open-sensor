/**
 * Génération déterministe de la scène de démonstration « pylônes télécom ».
 *
 * Ce module ne dépend pas de Cesium : il produit des coordonnées locales ENU
 * (est, nord, hauteur) et des tests géométriques purs, ce qui permet de le
 * couvrir par des tests unitaires Node.
 */

export const SIMULATION = Object.freeze({
  // Cœur de la vallée de Bourg-d'Oisans, dans le carré de 100 km du tileset
  // quantized-mesh des Alpes (5.5648–6.8352 E, 44.5508–45.4492 N). Une cible
  // au fond de la vallée donne un mélange de lignes de vue dégagées et
  // coupées par les crêtes, contrairement à un sommet qui dominerait tout.
  discCenterLongitude: 6.0303,
  discCenterLatitude: 45.0553,
  discRadius: 35000.0,
  pylonCount: 100,
  maxPylonCount: 1000,
  sensorsPerPylon: 1,
  pylonHeight: 300.0,
  sensorOpeningDeg: 120.0,
  sensorHalfAngleRad: Math.PI / 3.0,
  // Écart maximal de visée par rapport à l'axe pylône → centre du disque.
  sensorAimingToleranceDeg: 10.0,
  sensorTiltDeg: 5.0,
  sensorRadius: 25000.0,
  // Pylône témoin migré vers le senseur à lobes de l'ADR-0011 amendée.
  antennaVerticalHalfAngleRad: (32.5 * Math.PI) / 180.0,
  antennaSideLobeCount: 1,
  antennaSideLobeRatio: 0.35,
  antennaFrontToBackRatio: 0.25,
  targetSize: 15.0,
  targetHeight: 10.0,
  buildingHeight: 2000.0,
  // Mur d'occlusion : 150 km de long pour couper un large faisceau de lignes
  // de vue, 200 m d'épaisseur et 2000 m de haut.
  buildingWidth: 150000.0,
  buildingDepth: 200.0,
  buildingDistance: 1200.0,
  seed: 20261117,
});

/**
 * Générateur pseudo-aléatoire reproductible (mulberry32).
 *
 * @param {number} seed Graine entière.
 * @returns {function(): number} Générateur dans [0, 1).
 */
export function createRandom(seed) {
  let state = seed >>> 0;
  return function random() {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Normalise un nombre de pylônes demandé.
 *
 * Une valeur absente ou non numérique retombe sur le nombre par défaut. Le
 * résultat est un entier borné entre 1 et `maxPylonCount`.
 *
 * @param {number|string|null|undefined} value Nombre demandé.
 * @returns {number} Nombre entier de pylônes à générer.
 */
export function normalizePylonCount(value) {
  if (value === null || value === undefined || String(value).trim() === "") {
    return SIMULATION.pylonCount;
  }
  const count = Number(value);
  if (!Number.isFinite(count)) {
    return SIMULATION.pylonCount;
  }
  return Math.min(SIMULATION.maxPylonCount, Math.max(1, Math.floor(count)));
}

export function normalizeDegrees(degrees) {
  return ((degrees % 360.0) + 360.0) % 360.0;
}

/**
 * Génère les pylônes et leur senseur.
 *
 * Chaque pylône reçoit un seul senseur orienté vers le centre du disque, avec
 * une déviation d'azimut aléatoire de ±10°. Chaque senseur est incliné de +5°
 * ou -5° par rapport à l'horizon. Le premier pylône sert de témoin : son
 * senseur utilise le type `antenna`, les autres restent au type `conic`.
 * `azimuthDeg` et `tiltDeg` demeurent des entrées d'interface, indépendantes
 * du type du volume.
 *
 * @param {number} [seed] Graine de génération.
 * @param {number} [count] Nombre de pylônes à générer.
 * @param {object} [options] Options de génération.
 * @param {boolean} [options.behindWall] Si vrai, les pylônes sont placés
 *   derrière le mur d'occlusion (segment pylône→cible intersecte le mur).
 * @returns {object[]} Pylônes en coordonnées ENU relatives au centre du disque.
 */
export function generatePylons(
  seed = SIMULATION.seed,
  count = SIMULATION.pylonCount,
  options = {},
) {
  const random = createRandom(seed);
  const behindWall = options.behindWall ?? false;

  // Mur de référence : en mode "derrière le mur", on utilise la génération
  // "partout" pour déterminer un placement provisoire du mur, puis on
  // rejette les pylônes qui ne sont pas derrière ce mur.
  let referenceBuilding = null;
  if (behindWall) {
    const provisionalPylons = generatePylons(seed, count, {
      behindWall: false,
    });
    referenceBuilding = selectBuildingPlacement(provisionalPylons);
  }

  const targetPoint = [0.0, 0.0, SIMULATION.targetHeight * 0.5];
  const pylons = [];
  let attempts = 0;
  const maxAttempts = count * 1000;

  while (pylons.length < count && attempts < maxAttempts) {
    attempts++;
    const pylonIndex = pylons.length + 1;

    // Répartition uniforme en surface : r = R * sqrt(U).
    // En mode "derrière le mur", on restreint au disque de portée des
    // senseurs (25 km) pour accroître le taux d'acceptation.
    const maxRadius = behindWall
      ? SIMULATION.sensorRadius
      : SIMULATION.discRadius;
    const distance = maxRadius * Math.sqrt(random());
    const bearingRad = random() * Math.PI * 2.0;
    const east = distance * Math.sin(bearingRad);
    const north = distance * Math.cos(bearingRad);
    const colorHue = random();

    // En mode "derrière le mur", on rejette les pylônes dont la ligne de vue
    // vers la cible ne traverse pas le mur.
    if (
      referenceBuilding &&
      !segmentIntersectsBuilding(
        [east, north, SIMULATION.pylonHeight],
        targetPoint,
        referenceBuilding,
      )
    ) {
      continue;
    }

    // Visée : le senseur pointe vers le centre du disque (bearing + 180°),
    // avec une déviation d'azimut aléatoire de ±10°.
    const bearingDeg = (bearingRad * 180.0) / Math.PI;
    const centerAzimuthDeg = normalizeDegrees(bearingDeg + 180.0);
    const azimuthDeg = normalizeDegrees(
      centerAzimuthDeg +
        (random() * 2.0 - 1.0) * SIMULATION.sensorAimingToleranceDeg,
    );
    const tiltSign = random() < 0.5 ? -1.0 : 1.0;

    const sensors = [
      {
        id: `pylon-${pylonIndex}-sensor-1`,
        type: pylonIndex === 1 ? "antenna" : "conic",
        sector: 0,
        azimuthDeg,
        tiltDeg: tiltSign * SIMULATION.sensorTiltDeg,
        colorHue: random(),
      },
    ];

    pylons.push({
      id: `pylon-${pylonIndex}`,
      index: pylonIndex - 1,
      east,
      north,
      distance,
      bearingDeg,
      colorHue,
      sensors,
    });
  }

  return pylons;
}

/**
 * Teste l'intersection d'un segment avec une boîte alignée sur les axes.
 *
 * Les trois arguments utilisent le même repère. Le segment est fermé : un
 * segment qui commence ou finit dans la boîte est considéré comme intersecté.
 *
 * @param {number[]} start Extrémité de départ `[x, y, z]`.
 * @param {number[]} end Extrémité d'arrivée `[x, y, z]`.
 * @param {number[]} boxCenter Centre de la boîte `[x, y, z]`.
 * @param {number[]} halfExtents Demi-dimensions `[x, y, z]`.
 * @returns {boolean} Vrai si le segment traverse ou touche la boîte.
 */
export function segmentIntersectsBox(start, end, boxCenter, halfExtents) {
  let tMin = 0.0;
  let tMax = 1.0;

  for (let axis = 0; axis < 3; axis++) {
    const origin = start[axis];
    const direction = end[axis] - origin;
    const min = boxCenter[axis] - halfExtents[axis];
    const max = boxCenter[axis] + halfExtents[axis];

    if (Math.abs(direction) < 1e-12) {
      if (origin < min || origin > max) {
        return false;
      }
      continue;
    }

    let near = (min - origin) / direction;
    let far = (max - origin) / direction;
    if (near > far) {
      const swap = near;
      near = far;
      far = swap;
    }

    if (near > tMin) {
      tMin = near;
    }
    if (far < tMax) {
      tMax = far;
    }
    if (tMin > tMax) {
      return false;
    }
  }

  return true;
}

/**
 * Convertit un point ENU dans le repère local du mur d'occlusion.
 *
 * L'axe X local suit la longueur du mur (tangente au disque) et l'axe Y local
 * son épaisseur (radial). L'origine locale est le centre du mur.
 *
 * @param {number[]} point Point ENU `[est, nord, hauteur]`.
 * @param {object} building Mur avec `east`, `north` et `bearingDeg`.
 * @returns {number[]} Point local `[longueur, épaisseur, hauteur]`.
 */
export function buildingLocalCoordinates(point, building) {
  const bearingRad = (building.bearingDeg * Math.PI) / 180.0;
  const east = point[0] - building.east;
  const north = point[1] - building.north;
  return [
    east * Math.cos(bearingRad) - north * Math.sin(bearingRad),
    east * Math.sin(bearingRad) + north * Math.cos(bearingRad),
    point[2],
  ];
}

/**
 * Teste si un segment traverse le mur d'occlusion.
 *
 * Le mur est une boîte orientée : sa longueur est tangente au disque et son
 * épaisseur suit le rayon. Le segment et le mur sont exprimés en ENU.
 *
 * @param {number[]} start Extrémité de départ `[est, nord, hauteur]`.
 * @param {number[]} end Extrémité d'arrivée `[est, nord, hauteur]`.
 * @param {object} building Mur avec `east`, `north`, `bearingDeg`, `width`,
 *   `depth` et `height`.
 * @returns {boolean} Vrai si le segment traverse ou touche le mur.
 */
export function segmentIntersectsBuilding(start, end, building) {
  return segmentIntersectsBox(
    buildingLocalCoordinates(start, building),
    buildingLocalCoordinates(end, building),
    [0.0, 0.0, building.height * 0.5],
    [building.width * 0.5, building.depth * 0.5, building.height * 0.5],
  );
}

/**
 * Calcule le paramètre t de la première intersection d'un segment avec le mur.
 *
 * Le segment va de `start` (typiquement le sommet d'un pylône) à `end`
 * (typiquement la cible). La valeur retournée est le t dans [0, 1] du point
 * d'entrée dans la boîte du mur, ou null si le segment ne traverse pas le mur.
 *
 * @param {number[]} start Extrémité de départ `[est, nord, hauteur]`.
 * @param {number[]} end Extrémité d'arrivée `[est, nord, hauteur]`.
 * @param {object} building Mur avec `east`, `north`, `bearingDeg`, `width`,
 *   `depth` et `height`.
 * @returns {number|null} Paramètre t du point d'entrée, ou null.
 */
export function segmentBuildingHitT(start, end, building) {
  const localStart = buildingLocalCoordinates(start, building);
  const localEnd = buildingLocalCoordinates(end, building);
  const center = [0.0, 0.0, building.height * 0.5];
  const halfExtents = [
    building.width * 0.5,
    building.depth * 0.5,
    building.height * 0.5,
  ];

  let tMin = 0.0;
  let tMax = 1.0;

  for (let axis = 0; axis < 3; axis++) {
    const origin = localStart[axis] - center[axis];
    const direction = localEnd[axis] - localStart[axis];
    const min = -halfExtents[axis];
    const max = halfExtents[axis];

    if (Math.abs(direction) < 1e-12) {
      if (origin < min || origin > max) {
        return null;
      }
      continue;
    }

    let near = (min - origin) / direction;
    let far = (max - origin) / direction;
    if (near > far) {
      const swap = near;
      near = far;
      far = swap;
    }

    if (near > tMin) {
      tMin = near;
    }
    if (far < tMax) {
      tMax = far;
    }
    if (tMin > tMax) {
      return null;
    }
  }

  return tMin;
}

/**
 * Place le mur d'occlusion.
 *
 * Le mur est positionné à distance fixe du centre et orienté tangentiellement
 * au disque. Son azimut est choisi pour maximiser le nombre de senseurs dont la
 * ligne de vue vers la cible traverse le mur. Cela garantit une démonstration
 * d'occlusion visible sans dépendre du hasard des positions.
 *
 * @param {object[]} pylons Pylônes générés.
 * @param {object} [target] Cible en coordonnées ENU.
 * @param {number} [target.east]
 * @param {number} [target.north]
 * @param {number} [target.height]
 * @returns {object} Mur (position ENU, dimensions, azimut, bilan).
 */
export function selectBuildingPlacement(
  pylons,
  target = { east: 0.0, north: 0.0, height: SIMULATION.targetHeight * 0.5 },
  options = {},
) {
  // En mode "derrière le mur", la position du mur doit toujours être calculée
  // sur la génération "partout" de référence pour rester cohérente.
  if (options.behindWall) {
    const basePylons = generatePylons(SIMULATION.seed, pylons.length, {
      behindWall: false,
    });
    return selectBuildingPlacement(basePylons, target);
  }

  const targetPoint = [target.east, target.north, target.height];

  let best = null;

  for (let bearingDeg = 0.0; bearingDeg < 360.0; bearingDeg += 0.5) {
    const bearingRad = (bearingDeg * Math.PI) / 180.0;
    const east = SIMULATION.buildingDistance * Math.sin(bearingRad);
    const north = SIMULATION.buildingDistance * Math.cos(bearingRad);
    const building = {
      east,
      north,
      bearingDeg,
      width: SIMULATION.buildingWidth,
      depth: SIMULATION.buildingDepth,
      height: SIMULATION.buildingHeight,
    };

    let blockedSensors = 0;
    let blockedPylons = 0;

    for (let i = 0; i < pylons.length; i++) {
      const pylon = pylons[i];
      // Les pylônes hors de portée ne peuvent pas voir la cible.
      if (pylon.distance > SIMULATION.sensorRadius - 1.0) {
        continue;
      }
      const start = [pylon.east, pylon.north, SIMULATION.pylonHeight];
      if (segmentIntersectsBuilding(start, targetPoint, building)) {
        blockedPylons++;
        blockedSensors += pylon.sensors.length;
      }
    }

    if (best === null || blockedSensors > best.blockedSensors) {
      best = {
        east,
        north,
        distance: SIMULATION.buildingDistance,
        bearingDeg,
        width: SIMULATION.buildingWidth,
        depth: SIMULATION.buildingDepth,
        height: SIMULATION.buildingHeight,
        blockedPylons,
        blockedSensors,
      };
    }
  }

  return best;
}
