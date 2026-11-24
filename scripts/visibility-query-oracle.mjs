/**
 * Oracle indépendant de `SensorManager.viewOf()` pour la qualification G3.
 *
 * Le chemin de production est réécrit ici sans réutiliser sa boucle : mêmes
 * primitives géométriques, même `_firstHitInfo()` exhaustif, mais résolution de
 * rasterisation configurable et calcul NED séparé. Deux comparaisons sont ainsi
 * possibles : exactitude de l'implémentation à 256 × 256 et convergence de
 * l'échantillonnage vers une grille plus fine.
 *
 * Ce module est réservé aux scripts et aux specs : aucune exportation publique.
 */
import { Cartesian3, defined, Ellipsoid, Matrix4, Transforms } from "cesium";

import { resolveTargetPosition } from "../src/core/EntityAdapter.js";
import { entityToOccluder } from "../src/core/EntityOccluder.js";
import {
  segmentBox,
  segmentCylinder,
  segmentEllipsoid,
  segmentTriangles,
} from "../src/core/RayShapes.js";
import { nudgeIntoPattern } from "../src/core/SensorPattern.js";
import { ellipsoidOcclusion } from "../src/core/SensorOcclusion.js";

const TWO_PI = 2.0 * Math.PI;
const EPSILON = 1e-9;
const VOLUME_TOLERANCE = 1e-6;
const ANALYTIC_KINDS = new Set(["box", "ellipsoid", "cylinder", "plane"]);

/**
 * Contexte d'oracle reconstruit indépendamment de `createContext()`.
 *
 * @private
 */
function createContext(target, options) {
  const position = resolveTargetPosition(target, options.time);
  if (!position) {
    return null;
  }
  const targetId = defined(options.targetId)
    ? options.targetId
    : defined(target) && typeof target === "object"
      ? target.id
      : undefined;
  const descriptor =
    target instanceof Cartesian3 || !target || typeof target !== "object"
      ? null
      : entityToOccluder(target, options.time);
  const pointFacet = {
    index: 0,
    kind: "point",
    point: Cartesian3.clone(position),
  };
  let facets = [pointFacet];
  let radius = 0.0;
  let pointLike = true;
  if (descriptor) {
    const extracted = [];
    if (descriptor.kind === "triangles" && descriptor.triangles) {
      for (
        let offset = 0;
        offset + 8 < descriptor.triangles.length;
        offset += 9
      ) {
        extracted.push({
          index: extracted.length,
          kind: "triangles",
          triangles: descriptor.triangles.slice(offset, offset + 9),
        });
      }
    } else if (ANALYTIC_KINDS.has(descriptor.kind)) {
      extracted.push({
        index: 0,
        kind: descriptor.kind,
        descriptor: descriptor,
      });
    }
    if (extracted.length > 0) {
      facets = extracted;
      pointLike = false;
      const rawRadius = descriptor.boundingSphere
        ? descriptor.boundingSphere.radius
        : 0.0;
      radius = Number.isFinite(rawRadius) && rawRadius > 0.0 ? rawRadius : 0.0;
    }
  }
  const ellipsoid = options.ellipsoid || Ellipsoid.WGS84;
  return {
    position: Cartesian3.clone(position),
    targetId: targetId,
    facets: facets,
    radius: radius,
    pointLike: pointLike,
    ellipsoid: ellipsoid,
    inverseRadii: defined(options.ellipsoid)
      ? ellipsoid.oneOverRadii
      : undefined,
  };
}

/**
 * Appartenance au volume, recalculée sans `volumeAt()`.
 *
 * @private
 */
function volumeAt(sensor, worldPoint) {
  const local = Matrix4.multiplyByPoint(
    sensor.inverseModelMatrix,
    worldPoint,
    new Cartesian3(),
  );
  const localDistance = Cartesian3.magnitude(local);
  if (!(localDistance > EPSILON)) {
    return { localDistance: 0.0, direction: Cartesian3.clone(Cartesian3.ZERO) };
  }
  const direction = Cartesian3.divideByScalar(
    local,
    localDistance,
    new Cartesian3(),
  );
  if (
    local.z < sensor.zMin - VOLUME_TOLERANCE ||
    local.z > sensor.zMax + VOLUME_TOLERANCE ||
    !(direction.z > EPSILON)
  ) {
    return null;
  }
  let clock = Math.atan2(direction.y, direction.x);
  if (clock < 0.0) {
    clock += TWO_PI;
  }
  const elevation = Math.asin(Math.min(1.0, direction.z));
  const sample = nudgeIntoPattern(sensor.pattern, clock, elevation);
  if (!sensor.pattern.contains(sample.clock, sample.elevation)) {
    return null;
  }
  return { localDistance: localDistance, direction: direction };
}

/**
 * Premier occulteur exhaustif, obtenu par la primitive privée du senseur.
 *
 * @private
 */
function firstHit(sensor, direction, maxT, targetId) {
  return sensor._firstHitInfo(direction, maxT, targetId, {
    exactTiles3D: true,
  });
}

/**
 * Test d'occlusion du faisceau, réécrit sans `beamBlocked()`.
 *
 * @private
 */
function blocked(sensor, volume, worldPoint, context) {
  if (volume.localDistance > EPSILON) {
    const first = firstHit(
      sensor,
      volume.direction,
      volume.localDistance,
      context.targetId,
    );
    if (
      first &&
      Number.isFinite(first.distance) &&
      first.distance < volume.localDistance - VOLUME_TOLERANCE
    ) {
      return true;
    }
  }
  if (
    volume.localDistance > EPSILON &&
    context.inverseRadii &&
    sensor._occlusionOptions.ellipsoid
  ) {
    const ellipsoid = ellipsoidOcclusion(
      sensor.origin,
      worldPoint,
      context.inverseRadii,
      true,
    );
    if (ellipsoid.occluded) {
      return true;
    }
  }
  return false;
}

/**
 * Intersection rayon/facette, réécrite sans `intersectFacet()`.
 *
 * @private
 */
function intersect(origin, direction, facet, farDistance) {
  const end = Cartesian3.add(
    origin,
    Cartesian3.multiplyByScalar(direction, farDistance, new Cartesian3()),
    new Cartesian3(),
  );
  let result = null;
  if (facet.kind === "triangles") {
    result = segmentTriangles(origin, end, facet.triangles);
  } else if (facet.kind === "box") {
    result = segmentBox(origin, end, facet.descriptor);
  } else if (facet.kind === "ellipsoid") {
    result = segmentEllipsoid(origin, end, facet.descriptor);
  } else if (facet.kind === "cylinder") {
    result = segmentCylinder(origin, end, facet.descriptor);
  } else if (facet.kind === "plane") {
    const localOrigin = Matrix4.multiplyByPoint(
      facet.descriptor.inverseMatrix,
      origin,
      new Cartesian3(),
    );
    const localEnd = Matrix4.multiplyByPoint(
      facet.descriptor.inverseMatrix,
      end,
      new Cartesian3(),
    );
    const dz = localEnd.z - localOrigin.z;
    if (Math.abs(dz) <= EPSILON) {
      return null;
    }
    const t = -localOrigin.z / dz;
    if (t <= EPSILON || t >= 1.0 - EPSILON) {
      return null;
    }
    result = { hit: true, t: t };
  }
  if (!result || !result.hit || !Number.isFinite(result.t)) {
    return null;
  }
  const distance = result.t * farDistance;
  return {
    distance: distance,
    point: Cartesian3.add(
      origin,
      Cartesian3.multiplyByScalar(direction, distance, new Cartesian3()),
      new Cartesian3(),
    ),
  };
}

/**
 * Composantes NED calculées séparément de `nedView()`.
 *
 * @private
 */
function viewFor(sensor, context, hit) {
  const delta = Cartesian3.subtract(
    sensor.origin,
    context.position,
    new Cartesian3(),
  );
  const distance = Cartesian3.magnitude(delta);
  let azimuth = 0.0;
  let elevation = 0.0;
  if (distance > EPSILON) {
    const frame = Transforms.northEastDownToFixedFrame(
      context.position,
      context.ellipsoid,
      new Matrix4(),
    );
    const inverse = Matrix4.inverseTransformation(frame, new Matrix4());
    const local = Matrix4.multiplyByPointAsVector(
      inverse,
      delta,
      new Cartesian3(),
    );
    azimuth = Math.atan2(local.y, local.x);
    if (azimuth < 0.0) {
      azimuth += TWO_PI;
    }
    if (azimuth > TWO_PI - 1e-9) {
      azimuth = 0.0;
    }
    elevation = Math.atan2(-local.z, Math.hypot(local.x, local.y));
  }
  return {
    sensor: sensor,
    distance: distance,
    azimuth: azimuth,
    elevation: elevation,
    occluded: hit === null,
    hit: hit,
  };
}

function visible(sensor, context, facet, worldPoint, beamDistance) {
  return {
    status: "visible",
    view: viewFor(sensor, context, {
      facet: facet,
      point: Cartesian3.clone(worldPoint),
      beamDistance: beamDistance,
    }),
  };
}

/**
 * Cible ponctuelle : faisceau exact origine senseur → cible.
 *
 * @private
 */
function oraclePoint(sensor, context) {
  if (sensor._destroyed || sensor.show === false) {
    return { status: "skip" };
  }
  const localTarget = Matrix4.multiplyByPoint(
    sensor.inverseModelMatrix,
    context.position,
    new Cartesian3(),
  );
  if (!(Cartesian3.magnitude(localTarget) > EPSILON)) {
    return visible(sensor, context, 0, context.position, 0.0);
  }
  const volume = volumeAt(sensor, context.position);
  if (!volume) {
    return { status: "out" };
  }
  if (blocked(sensor, volume, context.position, context)) {
    return { status: "occluded" };
  }
  return visible(
    sensor,
    context,
    0,
    context.position,
    Cartesian3.distance(sensor.origin, context.position),
  );
}

/**
 * Cible volumique : rasterisation indépendante, à la résolution demandée.
 *
 * @private
 */
function oracleRaster(sensor, context, rasterSize) {
  if (sensor._destroyed || sensor.show === false) {
    return { status: "skip" };
  }
  const origin = sensor.origin;
  const toTarget = Cartesian3.subtract(
    context.position,
    origin,
    new Cartesian3(),
  );
  const distanceToTarget = Cartesian3.magnitude(toTarget);
  if (!(distanceToTarget > EPSILON)) {
    return oraclePoint(sensor, context);
  }
  const forward = Cartesian3.divideByScalar(
    toTarget,
    distanceToTarget,
    new Cartesian3(),
  );
  const extent =
    context.radius > 0.0
      ? Math.min(context.radius, distanceToTarget)
      : Math.max(1.0, distanceToTarget * 1e-3);
  const halfAngle = Math.atan2(extent, distanceToTarget);
  const tanHalf = Math.tan(Math.min(halfAngle, 1.0));
  const reference =
    Math.abs(forward.z) < 0.9 ? Cartesian3.UNIT_Z : Cartesian3.UNIT_Y;
  const right = Cartesian3.normalize(
    Cartesian3.cross(forward, reference, new Cartesian3()),
    new Cartesian3(),
  );
  const up = Cartesian3.normalize(
    Cartesian3.cross(right, forward, new Cartesian3()),
    new Cartesian3(),
  );
  const farDistance =
    distanceToTarget + 2.0 * extent + Math.max(1.0, extent) + 10.0;
  let sawInVolume = false;
  let samples = 0;
  let accepted = 0;

  for (let row = 0; row < rasterSize; row++) {
    const v = ((row + 0.5) / rasterSize) * 2.0 - 1.0;
    for (let column = 0; column < rasterSize; column++) {
      const u = ((column + 0.5) / rasterSize) * 2.0 - 1.0;
      samples += 1;
      const direction = Cartesian3.normalize(
        Cartesian3.add(
          forward,
          Cartesian3.add(
            Cartesian3.multiplyByScalar(right, u * tanHalf, new Cartesian3()),
            Cartesian3.multiplyByScalar(up, v * tanHalf, new Cartesian3()),
            new Cartesian3(),
          ),
          new Cartesian3(),
        ),
        new Cartesian3(),
      );
      for (const facet of context.facets) {
        const intersection = intersect(origin, direction, facet, farDistance);
        if (!intersection) {
          continue;
        }
        const volume = volumeAt(sensor, intersection.point);
        if (!volume) {
          continue;
        }
        sawInVolume = true;
        if (!blocked(sensor, volume, intersection.point, context)) {
          accepted += 1;
          return {
            status: "visible",
            view: visible(
              sensor,
              context,
              facet.index,
              intersection.point,
              intersection.distance,
            ).view,
            samples: samples,
            accepted: accepted,
          };
        }
      }
    }
  }
  return {
    status: sawInVolume ? "occluded" : "out",
    samples: samples,
    accepted: accepted,
  };
}

/**
 * Calcule la vue oracle d'un senseur.
 *
 * @param {object} sensor Senseur à interroger.
 * @param {object|Cartesian3} target Cible.
 * @param {object} options Options de requête.
 * @param {number} [rasterSize] Résolution de l'oracle.
 * @returns {{status: string, view?: object, samples?: number, accepted?: number}}
 */
export function oracleView(sensor, target, options = {}, rasterSize = 256) {
  const context = createContext(target, options);
  if (!context) {
    return { status: "skip" };
  }
  return context.pointLike
    ? oraclePoint(sensor, context)
    : oracleRaster(sensor, context, rasterSize);
}

/**
 * Liste oracle des vues d'un manager, filtrée comme la requête publique.
 *
 * @param {object} manager Gestionnaire à interroger.
 * @param {object|Cartesian3} target Cible.
 * @param {object} options Options de requête.
 * @param {number} [rasterSize] Résolution de l'oracle.
 * @returns {object[]}
 */
export function oracleViews(manager, target, options = {}, rasterSize = 256) {
  if (!manager || manager._destroyed) {
    return [];
  }
  const views = [];
  const diagnostics = [];
  for (const sensor of manager.getSensors()) {
    const result = oracleView(sensor, target, options, rasterSize);
    diagnostics.push({
      sensorId: sensor.id,
      pointLike: createContext(target, options).pointLike,
      status: result.status,
      samples: result.samples || 0,
    });
    if (result.status === "visible") {
      views.push(result.view);
    } else if (result.status === "occluded" && options.includeOccludedVolume) {
      views.push(viewFor(sensor, createContext(target, options), null));
    }
  }
  return views;
}
