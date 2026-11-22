import { getCesium } from "../cesium.js";

import { getModelBounds } from "./GltfBounds.js";

const Cesium = getCesium();
const {
  Cartesian3 = Cesium.Cartesian3,
  Ellipsoid = Cesium.Ellipsoid,
  JulianDate = Cesium.JulianDate,
  Matrix4 = Cesium.Matrix4,
  defined = Cesium.defined,
} = Cesium;

/**
 * Lit une propriété Cesium (valeur brute ou `Property`) à un instant donné.
 *
 * @private
 */
function getValue(property, time, fallback) {
  if (!defined(property)) {
    return fallback;
  }
  if (typeof property.getValue === "function") {
    const value = property.getValue(time);
    return defined(value) ? value : fallback;
  }
  return property;
}

function resolveTime(time) {
  if (defined(time)) {
    return time;
  }
  return defined(JulianDate) && typeof JulianDate.now === "function"
    ? JulianDate.now()
    : undefined;
}

function translation(matrix) {
  return Matrix4.getTranslation(matrix, new Cartesian3());
}

function inverseOf(matrix) {
  if (Matrix4.equals(matrix, Matrix4.IDENTITY)) {
    return Matrix4.clone(Matrix4.IDENTITY);
  }
  return Matrix4.inverse(matrix, new Matrix4());
}

function halfExtentsOf(dimensions) {
  return new Cartesian3(
    dimensions.x * 0.5,
    dimensions.y * 0.5,
    dimensions.z * 0.5,
  );
}

function boundingSphereFromExtents(center, extents) {
  return {
    center: center,
    radius: Cartesian3.magnitude(extents),
  };
}

function boxDescriptor(entity, matrix, time) {
  const dimensions = getValue(entity.box.dimensions, time);
  if (!(dimensions instanceof Cartesian3)) {
    return null;
  }
  if (!(dimensions.x > 0.0) || !(dimensions.y > 0.0) || !(dimensions.z > 0.0)) {
    return null;
  }

  const halfExtents = halfExtentsOf(dimensions);
  const center = translation(matrix);
  return {
    id: entity.id,
    kind: "box",
    inverseMatrix: inverseOf(matrix),
    minimum: Cartesian3.negate(halfExtents, new Cartesian3()),
    maximum: halfExtents,
    boundingSphere: boundingSphereFromExtents(center, halfExtents),
  };
}

function ellipsoidDescriptor(entity, matrix, time) {
  const radii = getValue(entity.ellipsoid.radii, time);
  if (!(radii instanceof Cartesian3)) {
    return null;
  }
  if (!(radii.x > 0.0) || !(radii.y > 0.0) || !(radii.z > 0.0)) {
    return null;
  }

  const radius = Math.max(radii.x, radii.y, radii.z);
  return {
    id: entity.id,
    kind: "ellipsoid",
    inverseMatrix: inverseOf(matrix),
    radii: Cartesian3.clone(radii),
    boundingSphere: { center: translation(matrix), radius: radius },
  };
}

function cylinderDescriptor(entity, matrix, time) {
  const length = getValue(entity.cylinder.length, time);
  const topRadius = getValue(entity.cylinder.topRadius, time);
  const bottomRadius = getValue(entity.cylinder.bottomRadius, time);
  if (!(length > 0.0)) {
    return null;
  }
  if (!(topRadius >= 0.0) || !(bottomRadius >= 0.0)) {
    return null;
  }

  const maxRadius = Math.max(topRadius, bottomRadius);
  const halfLength = length * 0.5;
  return {
    id: entity.id,
    kind: "cylinder",
    inverseMatrix: inverseOf(matrix),
    length: length,
    topRadius: topRadius,
    bottomRadius: bottomRadius,
    boundingSphere: {
      center: translation(matrix),
      radius: Math.sqrt(halfLength * halfLength + maxRadius * maxRadius),
    },
  };
}

function resolveModelUri(uri) {
  if (typeof uri === "string") {
    return uri;
  }
  if (defined(uri) && typeof uri.url === "string") {
    return uri.url;
  }
  return null;
}

/**
 * Boîte englobante du glTF d’un modèle, exprimée dans le repère local de
 * l’entité.
 *
 * Les bornes sont lues dans le glTF (accesseurs `POSITION`, transformations
 * des nœuds comprises) la première fois que le modèle est rencontré ; tant
 * qu’elles ne sont pas chargées, le modèle n’occulte rien plutôt que d’occulter
 * à tort.
 *
 * Approximation documentée : un modèle non parallélépipédique est représenté
 * par sa boîte englobante orientée, donc les coins vides de cette boîte sont
 * traités comme opaques. Le repère glTF est converti de Y haut vers Z haut :
 * `(x, y, z) -> (x, -z, y)`.
 *
 * @private
 */
function modelDescriptor(entity, matrix, time) {
  const model = entity.model;
  const uri = resolveModelUri(getValue(model.uri, time));
  if (!defined(uri)) {
    return null;
  }

  const color = getValue(model.color, time);
  if (defined(color) && typeof color.alpha === "number" && color.alpha < 1.0) {
    return null;
  }

  const bounds = getModelBounds(uri);
  if (!defined(bounds)) {
    return null;
  }

  const rawScale = Number(getValue(model.scale, time, 1.0));
  const scale = Number.isFinite(rawScale) && rawScale > 0.0 ? rawScale : 1.0;

  const minimum = new Cartesian3(
    bounds.min.x * scale,
    -bounds.max.z * scale,
    bounds.min.y * scale,
  );
  const maximum = new Cartesian3(
    bounds.max.x * scale,
    -bounds.min.z * scale,
    bounds.max.y * scale,
  );
  const localCenter = Cartesian3.midpoint(minimum, maximum, new Cartesian3());
  const halfExtents = Cartesian3.multiplyByScalar(
    Cartesian3.subtract(maximum, minimum, new Cartesian3()),
    0.5,
    new Cartesian3(),
  );

  return {
    id: entity.id,
    kind: "box",
    inverseMatrix: inverseOf(matrix),
    minimum: minimum,
    maximum: maximum,
    boundingSphere: {
      center: Matrix4.multiplyByPoint(matrix, localCenter, new Cartesian3()),
      radius: Cartesian3.magnitude(halfExtents),
    },
  };
}

function planeDescriptor(entity, matrix) {
  return {
    id: entity.id,
    kind: "plane",
    inverseMatrix: inverseOf(matrix),
    boundingSphere: { center: translation(matrix), radius: Infinity },
  };
}

function cartesianAtHeight(position, height) {
  if (typeof Ellipsoid === "undefined" || !defined(Ellipsoid.WGS84)) {
    return Cartesian3.clone(position);
  }
  const cartographic = Ellipsoid.WGS84.cartesianToCartographic(position);
  if (!defined(cartographic)) {
    return null;
  }
  cartographic.height = height;
  return Ellipsoid.WGS84.cartographicToCartesian(
    cartographic,
    new Cartesian3(),
  );
}

function heightAt(heights, index) {
  if (!defined(heights)) {
    return 0.0;
  }
  const value = heights[index];
  return typeof value === "number" && Number.isFinite(value) ? value : 0.0;
}

/**
 * Altitude portée par une position, lue sur l’ellipsoïde de référence.
 *
 * @private
 */
function heightOfPosition(position) {
  if (
    typeof Ellipsoid === "undefined" ||
    !defined(Ellipsoid.WGS84) ||
    typeof Ellipsoid.WGS84.cartesianToCartographic !== "function"
  ) {
    return 0.0;
  }
  const cartographic = Ellipsoid.WGS84.cartesianToCartographic(position);
  return defined(cartographic) && Number.isFinite(cartographic.height)
    ? cartographic.height
    : 0.0;
}

/**
 * Normale géodésique d’un point, utilisée pour orienter les volumes.
 *
 * @private
 */
function surfaceNormal(point) {
  if (
    typeof Ellipsoid !== "undefined" &&
    defined(Ellipsoid.WGS84) &&
    typeof Ellipsoid.WGS84.geodeticSurfaceNormal === "function"
  ) {
    return Ellipsoid.WGS84.geodeticSurfaceNormal(point, new Cartesian3());
  }
  return Cartesian3.normalize(point, new Cartesian3());
}

function pushTriangle(triangles, a, b, c) {
  if (!defined(a) || !defined(b) || !defined(c)) {
    return false;
  }
  triangles.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
  return true;
}

function pushQuad(triangles, a, b, c, d) {
  const first = pushTriangle(triangles, a, b, c);
  const second = pushTriangle(triangles, a, c, d);
  return first && second;
}

/**
 * Descripteur de triangles monde, avec sphère englobante déduite des sommets.
 *
 * @private
 */
function trianglesDescriptor(entity, matrix, triangles) {
  if (!defined(triangles) || triangles.length < 9) {
    return null;
  }

  const min = new Cartesian3(Infinity, Infinity, Infinity);
  const max = new Cartesian3(-Infinity, -Infinity, -Infinity);
  for (let i = 0; i + 2 < triangles.length; i += 3) {
    min.x = Math.min(min.x, triangles[i]);
    min.y = Math.min(min.y, triangles[i + 1]);
    min.z = Math.min(min.z, triangles[i + 2]);
    max.x = Math.max(max.x, triangles[i]);
    max.y = Math.max(max.y, triangles[i + 1]);
    max.z = Math.max(max.z, triangles[i + 2]);
  }

  const center = new Cartesian3(
    (min.x + max.x) * 0.5,
    (min.y + max.y) * 0.5,
    (min.z + max.z) * 0.5,
  );
  return {
    id: entity.id,
    kind: "triangles",
    inverseMatrix: inverseOf(matrix),
    triangles: triangles,
    boundingSphere: {
      center: center,
      radius: Cartesian3.distance(center, max),
    },
  };
}

function wallDescriptor(entity, matrix, time) {
  const positions = getValue(entity.wall.positions, time);
  if (!defined(positions) || positions.length < 2) {
    return null;
  }
  const minimumHeights = getValue(entity.wall.minimumHeights, time);
  const maximumHeights = getValue(entity.wall.maximumHeights, time);

  const triangles = [];
  let hasArea = false;

  for (let i = 0; i + 1 < positions.length; i++) {
    const baseA = positions[i];
    const baseB = positions[i + 1];
    const bottomA = cartesianAtHeight(baseA, heightAt(minimumHeights, i));
    const bottomB = cartesianAtHeight(baseB, heightAt(minimumHeights, i + 1));
    const topA = cartesianAtHeight(baseA, heightAt(maximumHeights, i));
    const topB = cartesianAtHeight(baseB, heightAt(maximumHeights, i + 1));
    if (
      !defined(bottomA) ||
      !defined(bottomB) ||
      !defined(topA) ||
      !defined(topB)
    ) {
      continue;
    }

    if (pushQuad(triangles, bottomA, bottomB, topB, topA)) {
      hasArea = true;
    }
  }

  return hasArea ? trianglesDescriptor(entity, matrix, triangles) : null;
}

/**
 * Quartet de coins d’une bande de largeur `2 * halfWidth` autour d’un segment,
 * dans le plan horizontal local. L’ordre du tableau forme un quadrilatère :
 * gauche début, gauche fin, droite fin, droite début.
 *
 * @private
 */
function segmentRing(start, end, halfWidth) {
  const direction = Cartesian3.subtract(end, start, new Cartesian3());
  const length = Cartesian3.magnitude(direction);
  if (!(length > 0.0)) {
    return null;
  }
  Cartesian3.divideByScalar(direction, length, direction);

  const normal = surfaceNormal(start);
  const perpendicular = Cartesian3.cross(normal, direction, new Cartesian3());
  const magnitude = Cartesian3.magnitude(perpendicular);
  if (!(magnitude > 0.0)) {
    return null;
  }
  Cartesian3.divideByScalar(perpendicular, magnitude, perpendicular);

  const offset = Cartesian3.multiplyByScalar(
    perpendicular,
    halfWidth,
    new Cartesian3(),
  );
  return [
    Cartesian3.add(start, offset, new Cartesian3()),
    Cartesian3.add(end, offset, new Cartesian3()),
    Cartesian3.subtract(end, offset, new Cartesian3()),
    Cartesian3.subtract(start, offset, new Cartesian3()),
  ];
}

/**
 * Replace les coins d’un anneau à des altitudes données.
 *
 * @private
 */
function ringAtHeights(ring, heights) {
  const result = [];
  for (let i = 0; i < ring.length; i++) {
    const point = cartesianAtHeight(ring[i], heights[i]);
    if (!defined(point)) {
      return null;
    }
    result.push(point);
  }
  return result;
}

/**
 * Ajoute un prisme fermé entre deux anneaux de quatre coins.
 *
 * @private
 */
function pushPrism(triangles, bottom, top) {
  if (
    !defined(bottom) ||
    !defined(top) ||
    bottom.length < 4 ||
    top.length < 4
  ) {
    return false;
  }

  let added = pushQuad(triangles, bottom[0], bottom[1], bottom[2], bottom[3]);
  const capped = pushQuad(triangles, top[0], top[1], top[2], top[3]);
  added = capped && added;
  for (let i = 0; i < 4; i++) {
    const next = (i + 1) % 4;
    const side = pushQuad(
      triangles,
      bottom[i],
      bottom[next],
      top[next],
      top[i],
    );
    added = side && added;
  }
  return added;
}

function corridorDescriptor(entity, matrix, time) {
  const geometry = entity.corridor;
  const positions = getValue(geometry.positions, time);
  const width = getValue(geometry.width, time);
  if (!defined(positions) || positions.length < 2 || !(width > 0.0)) {
    return null;
  }

  const perPositionHeight = getValue(geometry.perPositionHeight, time) === true;
  const rawHeight = Number(getValue(geometry.height, time, 0.0));
  const baseHeight = Number.isFinite(rawHeight) ? rawHeight : 0.0;
  const rawExtrudedHeight = Number(
    getValue(geometry.extrudedHeight, time, NaN),
  );
  const topHeight =
    !perPositionHeight && rawExtrudedHeight > baseHeight
      ? rawExtrudedHeight
      : null;
  const halfWidth = width * 0.5;
  const triangles = [];

  for (let i = 0; i + 1 < positions.length; i++) {
    const ring = segmentRing(positions[i], positions[i + 1], halfWidth);
    if (!defined(ring)) {
      continue;
    }

    if (perPositionHeight) {
      // Les positions portent déjà leurs altitudes : la nappe les suit.
      pushQuad(triangles, ring[0], ring[1], ring[2], ring[3]);
    } else if (topHeight !== null) {
      pushPrism(
        triangles,
        ringAtHeights(ring, [baseHeight, baseHeight, baseHeight, baseHeight]),
        ringAtHeights(ring, [topHeight, topHeight, topHeight, topHeight]),
      );
    } else {
      const surface = ringAtHeights(ring, [
        baseHeight,
        baseHeight,
        baseHeight,
        baseHeight,
      ]);
      if (defined(surface)) {
        pushQuad(triangles, surface[0], surface[1], surface[2], surface[3]);
      }
    }
  }

  return trianglesDescriptor(entity, matrix, triangles);
}

function cross2(a, b, c) {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function planarPoints(positions) {
  const center = new Cartesian3();
  for (let i = 0; i < positions.length; i++) {
    Cartesian3.add(center, positions[i], center);
  }
  Cartesian3.divideByScalar(center, positions.length, center);

  const normal = surfaceNormal(center);
  const reference =
    Math.abs(normal.z) < 0.9
      ? new Cartesian3(0.0, 0.0, 1.0)
      : new Cartesian3(1.0, 0.0, 0.0);
  const east = Cartesian3.normalize(
    Cartesian3.cross(reference, normal, new Cartesian3()),
    new Cartesian3(),
  );
  const north = Cartesian3.cross(normal, east, new Cartesian3());

  const points = [];
  for (let i = 0; i < positions.length; i++) {
    const dx = positions[i].x - center.x;
    const dy = positions[i].y - center.y;
    const dz = positions[i].z - center.z;
    points.push({
      x: dx * east.x + dy * east.y + dz * east.z,
      y: dx * north.x + dy * north.y + dz * north.z,
    });
  }
  return points;
}

function signedArea(points) {
  let area = 0.0;
  for (let i = 0; i < points.length; i++) {
    const next = (i + 1) % points.length;
    area += points[i].x * points[next].y - points[next].x * points[i].y;
  }
  return area * 0.5;
}

function pointInTriangle(point, a, b, c) {
  const d1 = cross2(a, b, point);
  const d2 = cross2(b, c, point);
  const d3 = cross2(c, a, point);
  const hasNegative = d1 < 0.0 || d2 < 0.0 || d3 < 0.0;
  const hasPositive = d1 > 0.0 || d2 > 0.0 || d3 > 0.0;
  return !(hasNegative && hasPositive);
}

/**
 * Triangulation d’un anneau simple, éventuellement concave (ear clipping).
 * Les trous (`holes`) ne sont pas pris en compte : approximation documentée.
 * En cas d’anneau non simple, retour à un éventail depuis le premier sommet.
 *
 * @private
 */
function triangulateRing(points) {
  const indices = points.map((point, index) => index);
  if (signedArea(points) < 0.0) {
    indices.reverse();
  }

  const triangles = [];
  let guard = 0;
  while (indices.length > 3 && guard < points.length * points.length) {
    guard++;
    let clipped = false;

    for (let i = 0; i < indices.length; i++) {
      const previous = indices[(i + indices.length - 1) % indices.length];
      const current = indices[i];
      const next = indices[(i + 1) % indices.length];
      const a = points[previous];
      const b = points[current];
      const c = points[next];
      if (cross2(a, b, c) <= 0.0) {
        continue; // sommet réflexe ou aligné
      }

      let blocked = false;
      for (let j = 0; j < indices.length; j++) {
        const other = indices[j];
        if (other === previous || other === current || other === next) {
          continue;
        }
        if (pointInTriangle(points[other], a, b, c)) {
          blocked = true;
          break;
        }
      }
      if (blocked) {
        continue;
      }

      triangles.push(previous, current, next);
      indices.splice(i, 1);
      clipped = true;
      break;
    }

    if (!clipped) {
      break;
    }
  }

  if (indices.length === 3) {
    triangles.push(indices[0], indices[1], indices[2]);
    return triangles;
  }

  // Anneau non simple : éventail, moins fidèle mais déterministe.
  const fallback = [];
  for (let i = 1; i + 1 < points.length; i++) {
    fallback.push(0, i, i + 1);
  }
  return fallback;
}

function pushIndexedTriangles(triangles, ring, indices) {
  for (let i = 0; i + 2 < indices.length; i += 3) {
    pushTriangle(
      triangles,
      ring[indices[i]],
      ring[indices[i + 1]],
      ring[indices[i + 2]],
    );
  }
}

function polygonDescriptor(entity, matrix, time) {
  const geometry = entity.polygon;
  const hierarchy = getValue(geometry.hierarchy, time);
  const positions = defined(hierarchy) ? hierarchy.positions : undefined;
  if (!defined(positions) || positions.length < 3) {
    return null;
  }

  const perPositionHeight = getValue(geometry.perPositionHeight, time) === true;
  const rawHeight = Number(getValue(geometry.height, time, 0.0));
  const baseHeight = Number.isFinite(rawHeight) ? rawHeight : 0.0;
  const rawExtrudedHeight = Number(
    getValue(geometry.extrudedHeight, time, NaN),
  );
  const extruded = !perPositionHeight && rawExtrudedHeight > baseHeight;
  const triangles = [];

  if (!extruded) {
    const surface = perPositionHeight
      ? positions.slice()
      : ringAtHeights(
          positions,
          positions.map(() => baseHeight),
        );
    if (!defined(surface)) {
      return null;
    }
    pushIndexedTriangles(
      triangles,
      surface,
      triangulateRing(planarPoints(surface)),
    );
    return trianglesDescriptor(entity, matrix, triangles);
  }

  const bottom = ringAtHeights(
    positions,
    positions.map(() => baseHeight),
  );
  const top = ringAtHeights(
    positions,
    positions.map(() => rawExtrudedHeight),
  );
  if (!defined(bottom) || !defined(top)) {
    return null;
  }

  const indices = triangulateRing(planarPoints(top));
  pushIndexedTriangles(triangles, bottom, indices);
  pushIndexedTriangles(triangles, top, indices);
  for (let i = 0; i < bottom.length; i++) {
    const next = (i + 1) % bottom.length;
    pushQuad(triangles, bottom[i], bottom[next], top[next], top[i]);
  }

  return trianglesDescriptor(entity, matrix, triangles);
}

function polylineVolumeDescriptor(entity, matrix, time) {
  const geometry = entity.polylineVolume;
  const positions = getValue(geometry.positions, time);
  const shape = getValue(geometry.shape, time);
  if (!defined(positions) || positions.length < 2) {
    return null;
  }
  if (!defined(shape) || shape.length < 3) {
    return null;
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < shape.length; i++) {
    const point = shape[i];
    if (
      !defined(point) ||
      !Number.isFinite(point.x) ||
      !Number.isFinite(point.y)
    ) {
      return null;
    }
    minX = Math.min(minX, point.x);
    maxX = Math.max(maxX, point.x);
    minY = Math.min(minY, point.y);
    maxY = Math.max(maxY, point.y);
  }

  // Approximation : rectangle englobant de la section, centré sur la ligne.
  const halfWidth = (maxX - minX) * 0.5;
  const halfHeight = (maxY - minY) * 0.5;
  if (!(halfWidth > 0.0) || !(halfHeight > 0.0)) {
    return null;
  }

  const triangles = [];
  for (let i = 0; i + 1 < positions.length; i++) {
    const start = positions[i];
    const end = positions[i + 1];
    const ring = segmentRing(start, end, halfWidth);
    if (!defined(ring)) {
      continue;
    }

    const startHeight = heightOfPosition(start);
    const endHeight = heightOfPosition(end);
    pushPrism(
      triangles,
      ringAtHeights(ring, [
        startHeight - halfHeight,
        endHeight - halfHeight,
        endHeight - halfHeight,
        startHeight - halfHeight,
      ]),
      ringAtHeights(ring, [
        startHeight + halfHeight,
        endHeight + halfHeight,
        endHeight + halfHeight,
        startHeight + halfHeight,
      ]),
    );
  }

  return trianglesDescriptor(entity, matrix, triangles);
}

/**
 * Convertit une entité Cesium en descripteur d’occluder testable par
 * {@link segmentOccluder}.
 *
 * Formes prises en charge : `box`, `ellipsoid`, `cylinder`, `plane`, `wall`,
 * `corridor`, `polygon` et `polylineVolume`. Les trois dernières sont
 * approchées par des triangles :
 *
 * - `wall` : deux faces et arête haute par segment, à partir de `positions` et
 *   `minimumHeights`/`maximumHeights` ;
 * - `corridor` : prisme par segment (largeur `width`, de `height` à
 *   `extrudedHeight`), ou simple nappe sans extrusion ; `perPositionHeight`
 *   est respecté ;
 * - `polygon` : nappe triangulée (ear clipping, polygones concaves acceptés,
 *   trous ignorés) et, si `extrudedHeight` dépasse `height`, fond, dessus et
 *   flancs ;
 * - `polylineVolume` : prisme par segment autour du rectangle englobant de
 *   `shape`, sans orientation locale de la section.
 *
 * Les modèles (`model`) sont représentés par la boîte englobante de leur
 * glTF, lue à la volée et mise en cache (`GltfBounds`). Tant que le chargement
 * n’a pas abouti, le modèle n’occulte pas : aucun faux positif. Un modèle
 * transparent (`model.color` d’alpha < 1) est ignoré.
 *
 * L’entité est ignorée si elle n’est pas affichée (`isShowing === false`,
 * `graphics.show === false`) ou indisponible à l’instant demandé.
 *
 * @param {Entity} entity Entité porteuse d’un graphisme volumique.
 * @param {JulianDate} [time] Instant d’évaluation des propriétés.
 * @returns {object|null} Descripteur d’occluder, ou null si l’entité ne peut
 *   pas occulter.
 */
export function entityToOccluder(entity, time) {
  if (!defined(entity) || !defined(entity.id)) {
    return null;
  }
  const evaluationTime = resolveTime(time);
  if (entity.isShowing === false) {
    return null;
  }
  if (
    defined(entity.availability) &&
    typeof entity.isAvailable === "function" &&
    !entity.isAvailable(evaluationTime)
  ) {
    return null;
  }

  let matrix;
  if (typeof entity.computeModelMatrix === "function") {
    try {
      matrix = entity.computeModelMatrix(evaluationTime);
    } catch {
      matrix = undefined;
    }
  }
  if (!defined(matrix)) {
    return null;
  }

  if (defined(entity.box) && getValue(entity.box.show, evaluationTime, true)) {
    return boxDescriptor(entity, matrix, evaluationTime);
  }
  if (
    defined(entity.ellipsoid) &&
    getValue(entity.ellipsoid.show, evaluationTime, true)
  ) {
    return ellipsoidDescriptor(entity, matrix, evaluationTime);
  }
  if (
    defined(entity.cylinder) &&
    getValue(entity.cylinder.show, evaluationTime, true)
  ) {
    return cylinderDescriptor(entity, matrix, evaluationTime);
  }
  if (
    defined(entity.plane) &&
    getValue(entity.plane.show, evaluationTime, true)
  ) {
    return planeDescriptor(entity, matrix);
  }
  if (
    defined(entity.wall) &&
    getValue(entity.wall.show, evaluationTime, true)
  ) {
    return wallDescriptor(entity, matrix, evaluationTime);
  }
  if (
    defined(entity.corridor) &&
    getValue(entity.corridor.show, evaluationTime, true)
  ) {
    return corridorDescriptor(entity, matrix, evaluationTime);
  }
  if (
    defined(entity.polygon) &&
    getValue(entity.polygon.show, evaluationTime, true)
  ) {
    return polygonDescriptor(entity, matrix, evaluationTime);
  }
  if (
    defined(entity.polylineVolume) &&
    getValue(entity.polylineVolume.show, evaluationTime, true)
  ) {
    return polylineVolumeDescriptor(entity, matrix, evaluationTime);
  }
  if (
    defined(entity.model) &&
    getValue(entity.model.show, evaluationTime, true)
  ) {
    return modelDescriptor(entity, matrix, evaluationTime);
  }

  return null;
}
