import process from "node:process";
import * as Cesium from "cesium";
import { configureCesium } from "../src/cesium.js";

// Injection explicite avant l'import dynamique des modules de la bibliothèque.
configureCesium(Cesium);

const { Cartesian3, Matrix4, Transforms } = Cesium;
const {
  buildTerrainHorizonMap,
  createMaxPyramid,
  createTerrainFirstHitSampler,
  encodeTerrainHorizonTexture,
  TERRAIN_OCCLUSION_DEFAULTS,
} = await import("../src/core/TerrainOcclusion.js");
const { createTerrainHeightField } =
  await import("../src/core/TerrainHeightField.js");

// Banc de cadrage de la carte d'horizon adaptative (TODO.md, section 5.2).
// Aucune modification de production : on compare les paliers 16/32/64 à la
// référence 64 sur un champ synthétique reproductible.
const reportPath =
  process.env.OPEN_SENSOR_HORIZON_REPORT ||
  "docs/performance/runs/horizon-resolution.json";
const repetitions = 3;
const sensorCounts = [100, 500];
const resolutions = [16, 32, 64];
const referenceResolution = 64;
const fieldWidth = 96;
const fieldHeight = 96;
// Même ordre de grandeur que la fixture du prototype : disque de 35 km,
// champ 96x96, soit environ 730 m par cellule.
const fieldRectangle = {
  west: -0.0065,
  south: -0.0065,
  east: 0.0065,
  north: 0.0065,
};
const discRadius = 35000.0;
const sensorHeight = 120.0;
const maximumRadius = 120000.0;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[
    Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))
  ];
}

function elapsedMs(fn) {
  const start = process.hrtime.bigint();
  fn();
  return Number(process.hrtime.bigint() - start) / 1_000_000;
}

function makeField() {
  const heights = new Float64Array(fieldWidth * fieldHeight);
  for (let j = 0; j < fieldHeight; j++) {
    const v = j / (fieldHeight - 1);
    for (let i = 0; i < fieldWidth; i++) {
      const u = i / (fieldWidth - 1);
      const crest = 0.5 + 0.18 * Math.sin(4.0 * Math.PI * u);
      const ridge = 650.0 * Math.exp(-Math.pow((v - crest) / 0.06, 2.0));
      const peak =
        900.0 *
        Math.exp(-(Math.pow(u - 0.7, 2.0) + Math.pow(v - 0.3, 2.0)) / 0.005);
      heights[j * fieldWidth + i] = 40.0 + ridge + peak;
    }
  }
  return createTerrainHeightField({
    rectangle: fieldRectangle,
    width: fieldWidth,
    height: fieldHeight,
    heights,
  });
}

function makeOrigins(count) {
  const origins = [];
  const goldenAngle = Math.PI * (3.0 - Math.sqrt(5.0));
  for (let i = 0; i < count; i++) {
    const radius = discRadius * Math.sqrt((i + 0.5) / count);
    const angle = i * goldenAngle;
    const longitude = (radius * Math.cos(angle)) / 6378137.0;
    const latitude = (radius * Math.sin(angle)) / 6378137.0;
    origins.push(Cartesian3.fromRadians(longitude, latitude, sensorHeight));
  }
  return origins;
}

function buildMaps(pyramid, origins, azimuthCount) {
  const maps = [];
  for (const origin of origins) {
    maps.push(
      buildTerrainHorizonMap(pyramid, origin, {
        azimuthCount,
        maximumRadius,
        modelMatrix: Transforms.eastNorthUpToFixedFrame(origin),
      }),
    );
  }
  return maps;
}

function directionFromLocal(basis, azimuth, elevation) {
  const horizontal = Math.cos(elevation);
  const x = horizontal * Math.cos(azimuth);
  const y = horizontal * Math.sin(azimuth);
  const z = Math.sin(elevation);
  const direction = new Cartesian3();
  for (let i = 0; i < 3; i++) {
    const axis = basis[i];
    direction.x += axis.x * (i === 0 ? x : i === 1 ? y : z);
    direction.y += axis.y * (i === 0 ? x : i === 1 ? y : z);
    direction.z += axis.z * (i === 0 ? x : i === 1 ? y : z);
  }
  return Cartesian3.normalize(direction, direction);
}

function compareMaps(candidateMaps, referenceMaps, origins) {
  const elevationErrors = [];
  const distanceErrors = [];
  let disagreements = 0;
  let compared = 0;
  const elevations = [-0.04, 0.0, 0.04];

  for (let s = 0; s < origins.length; s++) {
    const candidate = candidateMaps[s];
    const reference = referenceMaps[s];
    const origin = origins[s];

    for (let k = 0; k < reference.elevations.length; k++) {
      const elevation = reference.elevations[k];
      if (!Number.isFinite(elevation)) {
        continue;
      }
      const azimuth = ((k + 0.5) / reference.azimuthCount) * 2.0 * Math.PI;
      const bin = Math.min(
        candidate.azimuthCount - 1,
        Math.floor(azimuth / candidate.binWidth),
      );
      const candidateElevation = candidate.elevations[bin];
      if (!Number.isFinite(candidateElevation)) {
        disagreements++;
        continue;
      }
      elevationErrors.push(Math.abs(candidateElevation - elevation));
    }

    const candidateSampler = createTerrainFirstHitSampler(candidate);
    const referenceSampler = createTerrainFirstHitSampler(reference);
    for (let k = 0; k < reference.azimuthCount; k++) {
      const azimuth = ((k + 0.5) / reference.azimuthCount) * 2.0 * Math.PI;
      for (const elevation of elevations) {
        const direction = directionFromLocal(
          reference.basis,
          azimuth,
          elevation,
        );
        const hitCandidate = candidateSampler(origin, direction, maximumRadius);
        const hitReference = referenceSampler(origin, direction, maximumRadius);
        compared++;
        if ((hitCandidate === null) !== (hitReference === null)) {
          disagreements++;
        } else if (hitCandidate !== null) {
          distanceErrors.push(Math.abs(hitCandidate - hitReference));
        }
      }
    }
  }

  const toDegrees = (radians) => (radians * 180.0) / Math.PI;
  return {
    angularErrorDeg: {
      samples: elevationErrors.length,
      max: toDegrees(Math.max(0.0, ...elevationErrors)),
      p95: toDegrees(percentile(elevationErrors, 0.95)),
      mean: toDegrees(
        elevationErrors.reduce((sum, value) => sum + value, 0) /
          Math.max(1, elevationErrors.length),
      ),
    },
    hitErrorMeters: {
      samples: distanceErrors.length,
      max: Math.max(0.0, ...distanceErrors),
      p95: percentile(distanceErrors, 0.95),
      mean:
        distanceErrors.reduce((sum, value) => sum + value, 0) /
        Math.max(1, distanceErrors.length),
    },
    disagreements: disagreements,
    comparedDirections: compared,
  };
}

// ---------------------------------------------------------------------------
// ADR-0013 — variante « précalculé ». Tout ce qui suit est une réplique locale
// du banc : aucune modification de src/core/TerrainOcclusion.js. Les positions
// monde dépendent uniquement de la max-pyramid et des options de conversion ;
// elles sont calculées une fois puis réutilisées pour tous les senseurs.
// ---------------------------------------------------------------------------

/** Réplique de la conversion WGS84 de production (sans convertisseur injecté). */
function cartesianApprox(longitude, latitude, height, options, target) {
  const equatorialRadius =
    options.equatorialRadius ?? TERRAIN_OCCLUSION_DEFAULTS.equatorialRadius;
  const flattening =
    options.flattening ?? TERRAIN_OCCLUSION_DEFAULTS.flattening;
  const eccentricitySquared = flattening * (2.0 - flattening);
  const sinLatitude = Math.sin(latitude);
  const cosLatitude = Math.cos(latitude);
  const primeVertical =
    equatorialRadius /
    Math.sqrt(1.0 - eccentricitySquared * sinLatitude * sinLatitude);
  const radial = (primeVertical + height) * cosLatitude;
  target.x = radial * Math.cos(longitude);
  target.y = radial * Math.sin(longitude);
  target.z =
    (primeVertical * (1.0 - eccentricitySquared) + height) * sinLatitude;
  return target;
}

/**
 * Précalcule les positions fines et les positions de borne d'ancêtre pour
 * chaque cellule du niveau le plus fin.
 */
function precomputePositions(pyramid, options) {
  const finest = pyramid.levels[0];
  const cellCount = finest.width * finest.height;
  const levelCount = pyramid.levels.length - 1;
  const finePoints = new Float64Array(cellCount * 3);
  const boundPoints = [];
  for (let level = 0; level < levelCount; level++) {
    boundPoints.push(new Float64Array(cellCount * 3));
  }
  const point = new Cartesian3();

  for (let j = 0; j < finest.height; j++) {
    const latitude = finest.latitudes[j];
    for (let i = 0; i < finest.width; i++) {
      const index = j * finest.width + i;
      const offset = index * 3;
      const longitude = finest.longitudes[i];
      const height = finest.heights[index];
      if (Number.isFinite(height)) {
        cartesianApprox(longitude, latitude, height, options, point);
        finePoints[offset] = point.x;
        finePoints[offset + 1] = point.y;
        finePoints[offset + 2] = point.z;
      }

      let fineI = i;
      let fineJ = j;
      for (let level = 1; level < pyramid.levels.length; level++) {
        fineI = Math.floor(fineI / 2);
        fineJ = Math.floor(fineJ / 2);
        const ancestor = pyramid.levels[level];
        const boundHeight = ancestor.heights[fineJ * ancestor.width + fineI];
        if (!Number.isFinite(boundHeight)) {
          continue;
        }
        cartesianApprox(longitude, latitude, boundHeight, options, point);
        const target = boundPoints[level - 1];
        target[offset] = point.x;
        target[offset + 1] = point.y;
        target[offset + 2] = point.z;
      }
    }
  }

  let bytes = finePoints.byteLength;
  for (const array of boundPoints) {
    bytes += array.byteLength;
  }
  return {
    finePoints,
    boundPoints,
    cellCount,
    levelCount,
    pointCount: cellCount * (1 + levelCount),
    bytes,
  };
}

/** Réplique de resolveBasis() de production. */
function resolveBasisLocal(options) {
  const fallback = [Cartesian3.UNIT_X, Cartesian3.UNIT_Y, Cartesian3.UNIT_Z];
  if (Array.isArray(options.basis) && options.basis.length === 3) {
    return options.basis.map((axis) =>
      Cartesian3.normalize(
        new Cartesian3(axis.x, axis.y, axis.z),
        new Cartesian3(),
      ),
    );
  }
  if (options.modelMatrix && Cesium.Matrix4) {
    return fallback.map((_, index) =>
      Cartesian3.normalize(
        Cesium.Matrix4.getColumn(options.modelMatrix, index, new Cartesian3()),
        new Cartesian3(),
      ),
    );
  }
  return fallback.map((axis) => Cartesian3.clone(axis, new Cartesian3()));
}

function localComponentsLocal(vector, basis, target) {
  target.x = Cartesian3.dot(vector, basis[0]);
  target.y = Cartesian3.dot(vector, basis[1]);
  target.z = Cartesian3.dot(vector, basis[2]);
  return target;
}

/**
 * Carte d'horizon construite à partir des positions précalculées. La suite
 * des opérations (soustraction, projection, atan2, comparaisons) est identique
 * à buildTerrainHorizonMap() ; seule la conversion géodétique est externalisée.
 */
function buildMapPrecomputed(precomputed, pyramid, origin, options) {
  const azimuthCount = referenceResolution;
  const binWidth = (2.0 * Math.PI) / azimuthCount;
  const epsilon =
    options.horizonEpsilon ?? TERRAIN_OCCLUSION_DEFAULTS.horizonEpsilon;
  const maximumRadius = options.maximumRadius ?? Infinity;
  const basis = resolveBasisLocal(options);
  const elevations = new Float64Array(azimuthCount);
  const distances = new Float64Array(azimuthCount);
  elevations.fill(-Infinity);
  distances.fill(Infinity);

  const finest = pyramid.levels[0];
  const delta = new Cartesian3();
  const local = new Cartesian3();
  const fine = new Cartesian3();
  const bound = new Cartesian3();
  let visitedCells = 0;
  let skippedCells = 0;

  for (let j = 0; j < finest.height; j++) {
    for (let i = 0; i < finest.width; i++) {
      const index = j * finest.width + i;
      const offset = index * 3;
      const height = finest.heights[index];
      if (!Number.isFinite(height)) {
        skippedCells++;
        continue;
      }

      fine.x = precomputed.finePoints[offset];
      fine.y = precomputed.finePoints[offset + 1];
      fine.z = precomputed.finePoints[offset + 2];
      Cartesian3.subtract(fine, origin, delta);
      localComponentsLocal(delta, basis, local);
      let azimuth = Math.atan2(local.y, local.x) % (2.0 * Math.PI);
      if (azimuth < 0.0) {
        azimuth += 2.0 * Math.PI;
      }
      const bin = Math.min(azimuthCount - 1, Math.floor(azimuth / binWidth));

      let bounded = false;
      let fineI = i;
      let fineJ = j;
      for (let level = 1; level < pyramid.levels.length; level++) {
        fineI = Math.floor(fineI / 2);
        fineJ = Math.floor(fineJ / 2);
        const ancestor = pyramid.levels[level];
        const boundHeight = ancestor.heights[fineJ * ancestor.width + fineI];
        if (!Number.isFinite(boundHeight)) {
          continue;
        }
        const boundPoints = precomputed.boundPoints[level - 1];
        bound.x = boundPoints[offset];
        bound.y = boundPoints[offset + 1];
        bound.z = boundPoints[offset + 2];
        Cartesian3.subtract(bound, origin, delta);
        localComponentsLocal(delta, basis, local);
        const boundRho = Math.hypot(local.x, local.y);
        const boundElevation = Math.atan2(local.z, boundRho);
        if (boundElevation <= elevations[bin] + epsilon) {
          bounded = true;
          break;
        }
      }
      if (bounded) {
        skippedCells++;
        continue;
      }

      // La position fine est relue : la boucle d'ancêtres a écrasé `local`.
      fine.x = precomputed.finePoints[offset];
      fine.y = precomputed.finePoints[offset + 1];
      fine.z = precomputed.finePoints[offset + 2];
      Cartesian3.subtract(fine, origin, delta);
      localComponentsLocal(delta, basis, local);
      const rho = Math.hypot(local.x, local.y);
      if (!(rho > 1e-6)) {
        skippedCells++;
        continue;
      }
      const distance = Cartesian3.magnitude(delta);
      if (!(distance <= maximumRadius)) {
        skippedCells++;
        continue;
      }
      const elevation = Math.atan2(local.z, rho);
      if (
        elevation > elevations[bin] ||
        (elevation === elevations[bin] && distance < distances[bin])
      ) {
        elevations[bin] = elevation;
        distances[bin] = distance;
      }
      visitedCells++;
    }
  }

  return {
    origin: new Cartesian3(origin.x, origin.y, origin.z),
    basis,
    azimuthCount,
    binWidth,
    elevations,
    distances,
    maximumRadius,
    epsilon,
    visitedCells,
    skippedCells,
  };
}

function buildPrecomputedMaps(precomputed, origins) {
  return origins.map((origin) =>
    buildMapPrecomputed(precomputed, pyramid, origin, {
      azimuthCount: referenceResolution,
      maximumRadius,
      modelMatrix: Transforms.eastNorthUpToFixedFrame(origin),
    }),
  );
}

/** Compare les deux chemins à 1e-12, sans désaccord de classification. */
function compareDirectPrecomputed(directMaps, precomputedMaps) {
  let compared = 0;
  let disagreements = 0;
  let maxElevationError = 0;
  let maxDistanceError = 0;

  for (let s = 0; s < directMaps.length; s++) {
    const direct = directMaps[s];
    const precomputed = precomputedMaps[s];
    for (let k = 0; k < direct.elevations.length; k++) {
      compared++;
      const directElevation = direct.elevations[k];
      const precomputedElevation = precomputed.elevations[k];
      const directDistance = direct.distances[k];
      const precomputedDistance = precomputed.distances[k];
      const directFinite = Number.isFinite(directElevation);
      const precomputedFinite = Number.isFinite(precomputedElevation);
      if (directFinite !== precomputedFinite) {
        disagreements++;
        continue;
      }
      if (!directFinite) {
        continue;
      }
      maxElevationError = Math.max(
        maxElevationError,
        Math.abs(directElevation - precomputedElevation),
      );
      if (
        !Number.isFinite(directDistance) ||
        !Number.isFinite(precomputedDistance)
      ) {
        disagreements++;
        continue;
      }
      maxDistanceError = Math.max(
        maxDistanceError,
        Math.abs(directDistance - precomputedDistance),
      );
    }
    if (
      direct.visitedCells !== precomputed.visitedCells ||
      direct.skippedCells !== precomputed.skippedCells
    ) {
      disagreements++;
    }
  }

  const tolerance = 1e-12;
  return {
    comparedSectors: compared,
    disagreements,
    maxElevationError,
    maxDistanceError,
    tolerance,
    identical:
      disagreements === 0 &&
      maxElevationError <= tolerance &&
      maxDistanceError <= tolerance,
  };
}

function measurePrecompute() {
  const precomputeOptions = {
    equatorialRadius: TERRAIN_OCCLUSION_DEFAULTS.equatorialRadius,
    flattening: TERRAIN_OCCLUSION_DEFAULTS.flattening,
  };

  // Mesure de tas isolée : une seule construction conservée, depuis un état
  // sans aucun précalcul. Les tableaux typés sont comptés dans `arrayBuffers`.
  if (typeof global.gc === "function") {
    global.gc();
  }
  const heapBefore = process.memoryUsage();
  const precomputed = precomputePositions(pyramid, precomputeOptions);
  if (typeof global.gc === "function") {
    global.gc();
  }
  const heapAfter = process.memoryUsage();
  const heapDeltaBytes = heapAfter.heapUsed - heapBefore.heapUsed;
  const arrayBufferDeltaBytes =
    heapAfter.arrayBuffers - heapBefore.arrayBuffers;

  // Échauffement puis mesure de durée du précalcul, sans réutiliser les
  // constructions supplémentaires pour la mesure de tas.
  precomputePositions(pyramid, precomputeOptions);
  const precomputeRuns = Array.from({ length: repetitions }, () => {
    if (typeof global.gc === "function") {
      global.gc();
    }
    return elapsedMs(() => precomputePositions(pyramid, precomputeOptions));
  });

  const builds = [];
  for (const count of sensorCounts) {
    const origins = originsByCount.get(count);

    // Échauffement des deux chemins sur les mêmes origines.
    buildMaps(pyramid, origins, referenceResolution);
    buildPrecomputedMaps(precomputed, origins);
    if (typeof global.gc === "function") {
      global.gc();
    }

    // Un gc avant chaque mesure évite qu'une collection déclenchée par la
    // série précédente ne soit imputée à la suivante.
    const directRuns = [];
    const precomputedRuns = [];
    for (let run = 0; run < repetitions; run++) {
      if (typeof global.gc === "function") {
        global.gc();
      }
      directRuns.push(
        elapsedMs(() => buildMaps(pyramid, origins, referenceResolution)),
      );
      if (typeof global.gc === "function") {
        global.gc();
      }
      precomputedRuns.push(
        elapsedMs(() => buildPrecomputedMaps(precomputed, origins)),
      );
    }

    const directMaps = buildMaps(pyramid, origins, referenceResolution);
    const precomputedMaps = buildPrecomputedMaps(precomputed, origins);
    const directMedianMs = median(directRuns);
    const precomputedMedianMs = median(precomputedRuns);

    builds.push({
      sensors: count,
      directMedianMs,
      precomputedMedianMs,
      speedup:
        precomputedMedianMs > 0 ? directMedianMs / precomputedMedianMs : null,
      equivalence: compareDirectPrecomputed(directMaps, precomputedMaps),
    });
  }

  return {
    precomputeMedianMs: median(precomputeRuns),
    precomputeRunsMs: precomputeRuns,
    heapDeltaBytes,
    arrayBufferDeltaBytes,
    totalDeltaBytes: heapDeltaBytes + arrayBufferDeltaBytes,
    points: {
      cells: precomputed.cellCount,
      levels: precomputed.levelCount,
      total: precomputed.pointCount,
      bytes: precomputed.bytes,
    },
    builds,
  };
}

const field = makeField();
const pyramid = createMaxPyramid(field);
const originsByCount = new Map(
  sensorCounts.map((count) => [count, makeOrigins(count)]),
);
const mapsByResolution = new Map();

for (const count of sensorCounts) {
  const origins = originsByCount.get(count);
  for (const resolution of resolutions) {
    buildMaps(pyramid, origins, resolution);
  }
}

// Mesuré avant la constitution de `mapsByResolution` : le delta de tas du
// précalcul n'est alors pas masqué par les cartes conservées des autres paliers.
const precompute = measurePrecompute();

// Les cartes 500 senseurs de tous les paliers servent à la fois au comptage des
// textures et à la comparaison avec la référence 64.
for (const resolution of resolutions) {
  mapsByResolution.set(
    resolution,
    buildMaps(pyramid, originsByCount.get(500), resolution),
  );
}

const results = [];
for (const resolution of resolutions) {
  const buildRuns = [];
  let heapDeltaBytes = 0;
  for (const count of sensorCounts) {
    const origins = originsByCount.get(count);
    buildMaps(pyramid, origins, resolution);
    if (typeof global.gc === "function") {
      global.gc();
    }
    const before = process.memoryUsage().heapUsed;
    buildRuns.push({
      sensors: count,
      medianMs: median(
        Array.from({ length: repetitions }, () =>
          elapsedMs(() => buildMaps(pyramid, origins, resolution)),
        ),
      ),
    });
    heapDeltaBytes += process.memoryUsage().heapUsed - before;
  }

  const origins = originsByCount.get(500);
  const textures = mapsByResolution
    .get(resolution)
    .map((map) => encodeTerrainHorizonTexture(map));
  results.push({
    azimuthCount: resolution,
    buildMs: buildRuns,
    heapDeltaBytes: heapDeltaBytes,
    precision:
      resolution === referenceResolution
        ? null
        : compareMaps(
            mapsByResolution.get(resolution),
            mapsByResolution.get(referenceResolution),
            origins,
          ),
    texture: {
      width: resolution,
      bytesPerSensor: resolution * 4,
      totalBytes500: textures.reduce(
        (sum, texture) => sum + texture.data.byteLength,
        0,
      ),
      distinctWidths: new Set(textures.map((texture) => texture.width)).size,
    },
  });
}

const report = {
  recordedAt: new Date().toISOString(),
  source: "scripts/benchmark-horizon-resolution.mjs",
  criterion:
    "Comparaison des paliers 16/32/64 sur un champ synthétique 96x96 avec crête, 100 et 500 senseurs, trois exécutions.",
  precomputeCriterion:
    "ADR-0013 : comparaison du chemin direct et du chemin précalculé à azimuthCount=64, sur le même champ, à 100 et 500 senseurs, trois exécutions avec échauffement et global.gc(). Le chemin précalculé est répliqué dans le banc ; aucune modification de production. Seuil de gain arrêté après lecture du rapport.",
  environment: {
    node: process.version,
    renderer: "Node.js sans WebGL",
    browser: "aucun (banc Node)",
    resolution: "non applicable",
  },
  field: {
    width: fieldWidth,
    height: fieldHeight,
    rectangle: fieldRectangle,
    discRadius,
    sensorHeight,
    maximumRadius,
  },
  results,
  precompute,
};

if (reportPath) {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { dirname } = await import("node:path");
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");
}

for (const entry of results) {
  const build = entry.buildMs.find((run) => run.sensors === 500);
  console.log(
    "Palier " +
      entry.azimuthCount +
      " — 500 senseurs : " +
      build.medianMs.toFixed(2) +
      " ms, texture " +
      entry.texture.totalBytes500 +
      " octets" +
      (entry.precision
        ? ", erreur angulaire max " +
          entry.precision.angularErrorDeg.max.toFixed(2) +
          "°, désaccords " +
          entry.precision.disagreements +
          "/" +
          entry.precision.comparedDirections
        : " (référence)"),
  );
}

console.log("\nADR-0013 — direct vs précalculé (azimuthCount 64)\n");
console.log(
  "Précalcul unique : " +
    precompute.precomputeMedianMs.toFixed(2) +
    " ms, " +
    precompute.points.total +
    " points (" +
    (precompute.points.bytes / 1_000_000).toFixed(2) +
    " Mo), delta tas " +
    (precompute.heapDeltaBytes / 1_000_000).toFixed(2) +
    " Mo + arrayBuffers " +
    (precompute.arrayBufferDeltaBytes / 1_000_000).toFixed(2) +
    " Mo",
);
console.log(
  "Senseurs | Direct (ms) | Précalculé (ms) | Gain | Désaccords | Err. élévation | Err. distance",
);
console.log(
  "---------|-------------|-----------------|------|------------|----------------|---------------",
);
for (const build of precompute.builds) {
  console.log(
    `${String(build.sensors).padStart(8)} | ${String(
      build.directMedianMs.toFixed(2),
    ).padStart(11)} | ${String(build.precomputedMedianMs.toFixed(2)).padStart(
      15,
    )} | ${String(build.speedup.toFixed(2) + "x").padStart(4)} | ${String(
      build.equivalence.disagreements,
    ).padStart(10)} | ${String(
      build.equivalence.maxElevationError.toExponential(2),
    ).padStart(14)} | ${String(
      build.equivalence.maxDistanceError.toExponential(2),
    ).padStart(13)}`,
  );
}
