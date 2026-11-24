/**
 * Qualification G3 : exactitude de `SensorManager.viewOf()` face à un oracle
 * indépendant, puis convergence de la rasterisation 256 × 256 vers une grille
 * plus fine. Aucun GPU, aucun navigateur, aucune assertion de timing.
 */
import * as Cesium from "cesium";
import { configureCesium } from "../src/cesium.js";

configureCesium(Cesium);

const {
  Cartesian3,
  ConstantProperty,
  Event,
  JulianDate,
  Matrix3,
  Matrix4,
  Transforms,
} = Cesium;

const { DetailedSensor } = await import("../src/core/DetailedSensor.js");
const { SensorManager } = await import("../src/core/SensorManager.js");
const { VIEW_RASTER_SIZE } =
  await import("../src/core/SensorVisibilityQuery.js");
const { oracleView, oracleViews } =
  await import("./visibility-query-oracle.mjs");

// Ce module est partagé avec la page navigateur de qualification GPU : les
// entrées Node ne sont résolues que dans le bloc CLI, en fin de fichier.
const nodeEnvironment = typeof process === "undefined" ? {} : process.env;
const ORACLE_RASTER_SIZE = Number(
  nodeEnvironment.OPEN_SENSOR_QUERY_ORACLE_SIZE || 512,
);
const REPORT_PATH =
  nodeEnvironment.OPEN_SENSOR_QUERY_REPORT ||
  "docs/performance/runs/visibility-query-qualification.json";
const SENSOR_DISTANCE = 200.0;

/**
 * matrice local → monde orientant +Z vers la cible.
 *
 * @private
 */
function lookAt(origin, target) {
  const forward = Cartesian3.normalize(
    Cartesian3.subtract(target, origin, new Cartesian3()),
    new Cartesian3(),
  );
  const reference =
    Math.abs(forward.z) < 0.9 ? Cartesian3.UNIT_Z : Cartesian3.UNIT_Y;
  const x = Cartesian3.normalize(
    Cartesian3.cross(reference, forward, new Cartesian3()),
    new Cartesian3(),
  );
  const y = Cartesian3.cross(forward, x, new Cartesian3());
  const rotation = Matrix3.fromArray([
    x.x,
    x.y,
    x.z,
    y.x,
    y.y,
    y.z,
    forward.x,
    forward.y,
    forward.z,
  ]);
  return Matrix4.fromRotationTranslation(rotation, origin);
}

/**
 * Senseur conique dont l'axe pointe vers la cible.
 *
 * @private
 */
function makeSensor(id, origin, target, zMax = SENSOR_DISTANCE + 200.0) {
  return new DetailedSensor({
    id: id,
    conic: { elevationMin: 0.01, elevationMax: Math.PI / 2 - 1e-6 },
    zMin: 0.0,
    zMax: zMax,
    modelMatrix: lookAt(origin, target),
    lod: 2,
  });
}

/**
 * Entité minimale acceptée par `resolveTargetPosition()` et `entityToOccluder()`.
 *
 * @private
 */
function entityAt(id, position, frame, graphics) {
  const entity = {
    id: id,
    isShowing: true,
    position: new ConstantProperty(position),
    computeModelMatrix: function () {
      return frame;
    },
    definitionChanged: new Event(),
  };
  Object.assign(entity, graphics);
  return entity;
}

function inFrame(frame, x, y, z) {
  return Matrix4.multiplyByPoint(
    frame,
    new Cartesian3(x, y, z),
    new Cartesian3(),
  );
}

function sphereDescriptor(id, center, radius) {
  return {
    id: id,
    kind: "ellipsoid",
    inverseMatrix: Matrix4.fromTranslation(
      new Cartesian3(-center.x, -center.y, -center.z),
    ),
    radii: new Cartesian3(radius, radius, radius),
    boundingSphere: { center: center, radius: radius },
  };
}

function samplerToward(direction, cosine, distance) {
  return function (origin, ray, maximumRadius) {
    return Cartesian3.dot(ray, direction) > cosine
      ? Math.min(distance, maximumRadius * 0.5)
      : null;
  };
}

/**
 * Construit les scénarios de qualification, chacun avec son propre manager.
 *
 * @returns {object[]}
 */
export function buildScenarios() {
  const scenarios = [];
  const surface = Cartesian3.fromDegrees(-75.0, 40.0, 0.0);
  const frame = Transforms.eastNorthUpToFixedFrame(surface);
  const center = inFrame(frame, 0.0, 0.0, 5.0);
  const origin = inFrame(frame, 0.0, 0.0, SENSOR_DISTANCE);
  const time = JulianDate.fromIso8601("2026-11-23T00:00:00Z");

  function add(id, configure) {
    const initial = new SensorManager({ time: time });
    const scenario = { id: id, manager: initial, time: time, options: {} };
    configure(scenario, initial);
    if (scenario.manager !== initial) {
      initial.destroy();
    }
    scenarios.push(scenario);
  }

  add("ponctuel-degage", function (scenario, manager) {
    scenario.target = center;
    manager.addSensor(makeSensor("p1", origin, center));
  });

  add("ponctuel-ellipsoide", function (scenario, manager) {
    // Cible à l'intérieur de l'ellipsoïde, sous le senseur : l'occlusion
    // ellipsoidique doit être déclarée de la même manière par les deux chemins.
    const outward = Cartesian3.normalize(surface, new Cartesian3());
    const near = Cartesian3.multiplyByScalar(
      outward,
      ellipsoidRadius() + 100_000.0,
      new Cartesian3(),
    );
    const far = Cartesian3.add(
      near,
      Cartesian3.multiplyByScalar(outward, -400_000.0, new Cartesian3()),
      new Cartesian3(),
    );
    scenario.target = far;
    scenario.options = {
      time: time,
      ellipsoid: Cesium.Ellipsoid.WGS84,
      includeOccludedVolume: true,
    };
    const sensor = makeSensor("p2", near, far, 500_000.0);
    sensor.setOcclusionOptions({ ellipsoid: true });
    manager.addSensor(sensor);
  });

  add("ponctuel-entite", function (scenario, manager) {
    scenario.target = center;
    const blockerCenter = inFrame(frame, 0.0, 0.0, 100.0);
    const blocker = entityAt("b1", blockerCenter, frame, {
      box: { dimensions: new Cartesian3(80.0, 80.0, 40.0) },
    });
    manager.addOccluder(blocker);
    manager.addSensor(makeSensor("p3", origin, center));
  });

  add("ponctuel-terrain", function (scenario, manager) {
    const terrainManager = new SensorManager({ terrain: true, time: time });
    scenario.manager = terrainManager;
    scenario.target = center;
    scenario.options = { time: time, includeOccludedVolume: true };
    const sensor = makeSensor("p4", origin, center);
    const toward = Cartesian3.normalize(
      Cartesian3.subtract(center, origin, new Cartesian3()),
      new Cartesian3(),
    );
    terrainManager.addSensor(sensor);
    sensor.setTerrainSampler(samplerToward(toward, 0.9999, 50.0));
    sensor.setOcclusionOptions({ terrain: true });
  });

  add("ponctuel-tiles3d", function (scenario, manager) {
    const tilesManager = new SensorManager({ tiles3D: true, time: time });
    scenario.manager = tilesManager;
    scenario.target = center;
    scenario.options = { time: time, includeOccludedVolume: true };
    const sensor = makeSensor("p5", origin, center);
    const toward = Cartesian3.normalize(
      Cartesian3.subtract(center, origin, new Cartesian3()),
      new Cartesian3(),
    );
    tilesManager.addSensor(sensor);
    sensor.setTiles3DSampler(samplerToward(toward, 0.9995, 70.0));
  });

  add("boite-visible", function (scenario, manager) {
    scenario.target = entityAt("cible-boite", center, frame, {
      box: { dimensions: new Cartesian3(20.0, 20.0, 10.0) },
    });
    scenario.options = { time: time, targetId: "cible-boite" };
    manager.addSensor(makeSensor("v1", origin, center));
  });

  add("boite-occluse", function (scenario, manager) {
    scenario.target = entityAt("cible-boite2", center, frame, {
      box: { dimensions: new Cartesian3(20.0, 20.0, 10.0) },
    });
    scenario.options = {
      time: time,
      targetId: "cible-boite2",
      includeOccludedVolume: true,
    };
    // Géométrie de la spec validée. Le descripteur est assigné après
    // `addSensor()` : le rafraîchissement initial du manager écraserait sinon
    // les occulteurs posés directement sur le senseur.
    const sensor = makeSensor("v2", origin, center);
    manager.addSensor(sensor);
    sensor.setOccluders([
      sphereDescriptor("blocage", inFrame(frame, 0.0, 0.0, 100.0), 80.0),
    ]);
  });

  add("mur-triangule", function (scenario, manager) {
    // Même géométrie que la spec validée : le senseur est décalé en -Nord pour
    // que le mur soit traversé obliquement et que le premier pixel soit accepté.
    const offsetOrigin = inFrame(frame, 0.0, -100.0, SENSOR_DISTANCE);
    scenario.target = wallEntity("cible-mur", frame, 10.0, 20.0, center);
    scenario.options = { time: time, targetId: "cible-mur" };
    manager.addSensor(makeSensor("v3", offsetOrigin, center, 400.0));
  });

  add("ellipsoide-cible", function (scenario, manager) {
    scenario.target = entityAt("cible-ellipsoide", center, frame, {
      ellipsoid: { radii: new Cartesian3(12.0, 12.0, 8.0) },
    });
    scenario.options = { time: time, targetId: "cible-ellipsoide" };
    manager.addSensor(makeSensor("v4", origin, center));
  });

  add("cylindre-cible", function (scenario, manager) {
    scenario.target = entityAt("cible-cylindre", center, frame, {
      cylinder: {
        length: 16.0,
        topRadius: 10.0,
        bottomRadius: 10.0,
      },
    });
    scenario.options = { time: time, targetId: "cible-cylindre" };
    manager.addSensor(makeSensor("v5", origin, center));
  });

  add("plan-cible", function (scenario, manager) {
    scenario.target = entityAt("cible-plan", center, frame, { plane: {} });
    scenario.options = { time: time, targetId: "cible-plan" };
    manager.addSensor(makeSensor("v6", origin, center));
  });

  add("mur-fin-convergence", function (scenario, manager) {
    // Mur fin mais dont l'étendue reste supérieure au pas de la grille : le
    // premier pixel visible doit rester stable entre 256 × 256 et la grille fine.
    const offsetOrigin = inFrame(frame, 0.0, -100.0, SENSOR_DISTANCE);
    scenario.target = wallEntity("cible-mur-fin", frame, 2.0, 6.0, center);
    scenario.options = { time: time, targetId: "cible-mur-fin" };
    manager.addSensor(makeSensor("v7", offsetOrigin, center, 400.0));
  });

  return scenarios;
}

function ellipsoidRadius() {
  return 6_300_000.0;
}

function wallEntity(id, frame, height, halfWidth, center) {
  return entityAt(id, center, frame, {
    wall: {
      positions: [
        inFrame(frame, -halfWidth, 0.0, 0.0),
        inFrame(frame, halfWidth, 0.0, 0.0),
      ],
      minimumHeights: [0.0, 0.0],
      maximumHeights: [height, height],
    },
  });
}

/**
 * Compare une vue réelle et une vue oracle pour un même senseur.
 *
 * @private
 */
export function compareView(id, sensorId, actual, expected) {
  const issues = [];
  const tolerance = Math.max(1e-3, 1e-5 * expected.distance);
  if (actual.occluded !== expected.occluded) {
    issues.push({
      type: "occluded",
      detail: `${actual.occluded} au lieu de ${expected.occluded}`,
    });
  }
  if ((actual.hit === null) !== (expected.hit === null)) {
    issues.push({
      type: "hitNull",
      detail: `${actual.hit === null ? "null" : "hit"} au lieu de ${
        expected.hit === null ? "null" : "hit"
      }`,
    });
  }
  if (Math.abs(actual.distance - expected.distance) > tolerance) {
    issues.push({
      type: "distance",
      detail: `${actual.distance} au lieu de ${expected.distance}`,
      tolerance: tolerance,
    });
  }
  if (Math.abs(actual.azimuth - expected.azimuth) > 1e-9) {
    issues.push({ type: "azimuth", detail: `${actual.azimuth}` });
  }
  if (Math.abs(actual.elevation - expected.elevation) > 1e-9) {
    issues.push({ type: "elevation", detail: `${actual.elevation}` });
  }
  let beamDistanceDelta = null;
  if (actual.hit && expected.hit) {
    beamDistanceDelta = Math.abs(
      actual.hit.beamDistance - expected.hit.beamDistance,
    );
    if (actual.hit.facet !== expected.hit.facet) {
      issues.push({
        type: "facet",
        detail: `${actual.hit.facet} au lieu de ${expected.hit.facet}`,
      });
    }
  }
  return { id: id, sensorId: sensorId, issues: issues, beamDistanceDelta };
}

/**
 * Qualifie un scénario à une résolution d'oracle donnée.
 *
 * @param {object} scenario Scénario issu de {@link buildScenarios}.
 * @param {number} [oracleSize] Résolution de l'oracle.
 * @returns {Promise<object>}
 */
export async function evaluateScenario(
  scenario,
  oracleSize = ORACLE_RASTER_SIZE,
) {
  const actual = await scenario.manager.viewOf(
    scenario.target,
    scenario.options,
  );
  const expected = oracleViews(
    scenario.manager,
    scenario.target,
    scenario.options,
    oracleSize,
  );
  const actualBySensor = new Map(actual.map((view) => [view.sensor, view]));
  const expectedBySensor = new Map(expected.map((view) => [view.sensor, view]));
  const comparisons = [];
  const maxDistanceErrors = [];
  const beamDeltas = [];

  for (const [sensor, oracle] of expectedBySensor) {
    const view = actualBySensor.get(sensor);
    if (!view) {
      comparisons.push({
        id: scenario.id,
        sensorId: sensor.id,
        issues: [{ type: "missing", detail: "vue absente de la requête" }],
      });
      continue;
    }
    const comparison = compareView(scenario.id, sensor.id, view, oracle);
    comparisons.push(comparison);
    maxDistanceErrors.push(Math.abs(view.distance - oracle.distance));
    if (comparison.beamDistanceDelta !== null) {
      beamDeltas.push(comparison.beamDistanceDelta);
    }
    actualBySensor.delete(sensor);
  }
  for (const [sensor] of actualBySensor) {
    comparisons.push({
      id: scenario.id,
      sensorId: sensor.id,
      issues: [{ type: "extra", detail: "vue absente de l'oracle" }],
    });
  }

  const issueCounts = {};
  for (const comparison of comparisons) {
    for (const issue of comparison.issues) {
      issueCounts[issue.type] = (issueCounts[issue.type] || 0) + 1;
    }
  }
  return {
    id: scenario.id,
    oracleSize: oracleSize,
    sensors: scenario.manager.getSensors().length,
    actualViews: actual.length,
    oracleViews: expected.length,
    comparisons: comparisons,
    issueCounts: issueCounts,
    maxDistanceError: maxDistanceErrors.length
      ? Math.max(...maxDistanceErrors)
      : 0,
    maxBeamDistanceDelta: beamDeltas.length ? Math.max(...beamDeltas) : null,
  };
}

/**
 * Compare deux résolutions d'oracle sur le même scénario.
 *
 * @private
 */
function compareSampling(scenario, fineSize) {
  const base = [];
  const fine = [];
  for (const sensor of scenario.manager.getSensors()) {
    const coarse = oracleView(
      sensor,
      scenario.target,
      scenario.options,
      VIEW_RASTER_SIZE,
    );
    const precise = oracleView(
      sensor,
      scenario.target,
      scenario.options,
      fineSize,
    );
    base.push({ sensor: sensor, result: coarse });
    fine.push({ sensor: sensor, result: precise });
  }
  const mismatches = [];
  for (let i = 0; i < base.length; i++) {
    const a = base[i];
    const b = fine[i];
    const aHit = a.result.status === "visible";
    const bHit = b.result.status === "visible";
    if (aHit !== bHit) {
      mismatches.push({
        sensorId: a.sensor.id,
        coarse: a.result.status,
        fine: b.result.status,
      });
    }
  }
  return {
    id: scenario.id,
    coarseSize: VIEW_RASTER_SIZE,
    fineSize: fineSize,
    mismatches: mismatches,
  };
}

/**
 * Campagne complète : exactitude d'implémentation et convergence.
 *
 * @returns {Promise<object>}
 */
export async function runQualification() {
  const scenarios = buildScenarios();
  const implementation = [];
  const convergence = [];
  for (const scenario of scenarios) {
    implementation.push(await evaluateScenario(scenario, VIEW_RASTER_SIZE));
    convergence.push(compareSampling(scenario, ORACLE_RASTER_SIZE));
    scenario.manager.destroy();
  }
  const issueCounts = {};
  let comparisons = 0;
  for (const entry of implementation) {
    comparisons += entry.comparisons.length;
    for (const key of Object.keys(entry.issueCounts)) {
      issueCounts[key] = (issueCounts[key] || 0) + entry.issueCounts[key];
    }
  }
  const samplingMismatches = convergence.reduce(
    (sum, entry) => sum + entry.mismatches.length,
    0,
  );
  const maxDistanceError = Math.max(
    ...implementation.map((entry) => entry.maxDistanceError),
  );
  const beamDeltas = implementation
    .map((entry) => entry.maxBeamDistanceDelta)
    .filter((value) => value !== null);
  return {
    recordedAt: new Date().toISOString(),
    source: "scripts/qualify-visibility-query.mjs",
    criterion:
      "G3 : zéro désaccord hit/null, distance cible → origine dans " +
      "max(1e-3 m, 1e-5 × distance), angles NED identiques. La convergence " +
      "256 × 256 vers la grille fine est qualifiée séparément.",
    tolerance: "max(1e-3 m, 1e-5 × distance)",
    protocol: {
      productionRasterSize: VIEW_RASTER_SIZE,
      oracleRasterSize: ORACLE_RASTER_SIZE,
      scenarios: scenarios.length,
      renderer: "Node.js sans WebGL",
      timing: "aucune mesure",
    },
    totals: {
      scenarios: scenarios.length,
      sensors: implementation.reduce((sum, entry) => sum + entry.sensors, 0),
      comparisons: comparisons,
      issueCounts: issueCounts,
      samplingMismatches: samplingMismatches,
      maxDistanceError: maxDistanceError,
      maxBeamDistanceDelta: beamDeltas.length ? Math.max(...beamDeltas) : null,
    },
    verdict: {
      implementation: Object.keys(issueCounts).length === 0 ? "OK" : "KO",
      convergence: samplingMismatches === 0 ? "OK" : "KO",
    },
    implementation: implementation,
    convergence: convergence,
  };
}

if (
  typeof process !== "undefined" &&
  process.argv[1] &&
  import.meta.url ===
    (await import("node:url")).pathToFileURL(process.argv[1]).href
) {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { dirname } = await import("node:path");
  const report = await runQualification();
  mkdirSync(dirname(REPORT_PATH), { recursive: true });
  writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2) + "\n");
  console.log("Qualification G3 — requête de visibilité globale\n");
  console.log(
    `Scénarios : ${report.totals.scenarios} | Comparaisons : ${report.totals.comparisons} | ` +
      `Écarts implémentation : ${JSON.stringify(report.totals.issueCounts)} | ` +
      `Écarts échantillonnage : ${report.totals.samplingMismatches}`,
  );
  console.log(
    `Erreur distance max : ${report.totals.maxDistanceError.toFixed(6)} m`,
  );
  console.log(`Rapport : ${REPORT_PATH}`);
}
