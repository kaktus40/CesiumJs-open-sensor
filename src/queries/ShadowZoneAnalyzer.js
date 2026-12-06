/**
 * Analyseur de zones d'ombre sur un polygone plaqué au sol à une hauteur donnée
 * (`SensorManager.prototype.analyzeShadowZones()`).
 *
 * Réutilise directement le pipeline GPGPU unifié (`queryVisibilityBatch` sur le
 * Méga-Atlas VRAM), de sorte que **tous** les occulteurs actifs au niveau du
 * gestionnaire (ellipsoïde WGS84, entités / modèles glTF concaves, relief
 * terrain Max-Pyramid Hi-Z et 3D Tiles `b3dm`/`glb`) sont pris en compte avec
 * la même exactitude que `DetailedSensor.prototype.viewOf()`.
 *
 * Produit à la fois :
 * - une grille raster géoréférencée (`shadowMask`, `shadowReason`,
 *   `coverageCount`, `dominantOccludedKind`, `groundHeights`) ;
 * - des statistiques agrégées (`summary` : surfaces en m², taux de couverture /
 *   d'ombre, ventilation par type d'occulteur) ;
 * - les polygones vectoriels fermés de chaque poche d'ombre (`shadowZones`,
 *   contours extérieurs + trous intérieurs directement utilisables par
 *   `Cesium.PolygonHierarchy`).
 *
 * @module queries/ShadowZoneAnalyzer
 */

import { getCesium } from "../cesium.js";
import { OCCLUDED_KIND } from "../gpu/AtlasEncoding.js";
import { TERRAIN_UNKNOWN_THRESHOLD } from "../gpu/TerrainGpuField.js";
import { OCCLUDED_BY_LABEL } from "./GpuVisibilityQuery.js";

const WGS84_A = 6378137.0;
const WGS84_B = 6356752.314245179;
const DEG_TO_RAD = Math.PI / 180.0;
const DEFAULT_MAX_CELLS = 65536;
const DEFAULT_GRID_DIM = 48;
const DEFAULT_MIN_VALID_HEIGHT = -12000.0;
const DEFAULT_MAX_VALID_HEIGHT = 10000.0;

/**
 * Raison de classification d'une cellule dans le polygone d'analyse.
 *
 * @readonly
 * @enum {number}
 */
export const SHADOW_REASON = Object.freeze({
  /** Cellule vue par au moins `minCoverage` senseur(s). */
  VISIBLE: 0,
  /** Cellule hors portée / hors motif de tous les senseurs enregistrés. */
  OUT_OF_RANGE: 1,
  /** Cellule dans le volume théorique d'au moins un senseur mais bloquée par un occulteur. */
  OCCLUDED: 2,
});

/**
 * Référence altimétrique appliquée aux points échantillonnés du polygone.
 *
 * @readonly
 * @enum {string}
 */
export const SHADOW_HEIGHT_REFERENCE = Object.freeze({
  /** Plaqué au sol + `height` mètres au-dessus du relief (AGL). */
  RELATIVE_TO_GROUND: "relative_to_ground",
  /** Altitude ellipsoïdale absolue `height` mètres au-dessus de WGS84. */
  ABSOLUTE: "absolute",
});

function toGeoPoint(pt, Cartographic) {
  if (Array.isArray(pt) && pt.length >= 2) {
    const lonDeg = Number(pt[0]);
    const latDeg = Number(pt[1]);
    if (!Number.isFinite(lonDeg) || !Number.isFinite(latDeg)) {
      throw new Error("Invalid [lon, lat] coordinate in polygon.");
    }
    return { lon: lonDeg * DEG_TO_RAD, lat: latDeg * DEG_TO_RAD };
  }
  if (pt && typeof pt === "object") {
    if (Number.isFinite(pt.longitude) && Number.isFinite(pt.latitude)) {
      return { lon: pt.longitude, lat: pt.latitude };
    }
    if (
      Number.isFinite(pt.x) &&
      Number.isFinite(pt.y) &&
      Number.isFinite(pt.z)
    ) {
      const carto = Cartographic.fromCartesian(pt);
      if (!carto) {
        throw new Error(
          "Unable to convert Cartesian3 point to Cartographic coordinates.",
        );
      }
      return { lon: carto.longitude, lat: carto.latitude };
    }
  }
  throw new Error(
    "Unsupported polygon vertex format. Expected Cartesian3, Cartographic, or [lonDeg, latDeg].",
  );
}

function normalizeRing(rawRing, Cartographic) {
  if (!Array.isArray(rawRing) || rawRing.length < 3) {
    throw new Error("A polygon ring requires at least 3 vertices.");
  }
  const ring = rawRing.map((pt) => toGeoPoint(pt, Cartographic));
  // Supprime un éventuel dernier sommet dupliqué (fermeture GeoJSON)
  if (ring.length > 3) {
    const first = ring[0];
    const last = ring[ring.length - 1];
    if (
      Math.abs(first.lon - last.lon) < 1e-12 &&
      Math.abs(first.lat - last.lat) < 1e-12
    ) {
      ring.pop();
    }
  }
  if (ring.length < 3) {
    throw new Error("A polygon ring requires at least 3 distinct vertices.");
  }
  return ring;
}

/**
 * Normalise un polygone d'entrée (`Cartesian3[]`, `Cartographic[]`,
 * `[lonDeg, latDeg][]` ou `Cesium.PolygonHierarchy`) en anneaux géographiques
 * en radians + rectangle englobant.
 *
 * @param {Array<object|number[]>|object} polygon
 * @returns {{outer: Array<{lon: number, lat: number}>, holes: Array<Array<{lon: number, lat: number}>>, rectangle: {west: number, south: number, east: number, north: number}}}
 */
export function normalizePolygonInput(polygon) {
  const { Cartographic } = getCesium();
  let rawOuter = null;
  let rawHoles = [];

  if (Array.isArray(polygon)) {
    rawOuter = polygon;
  } else if (polygon && Array.isArray(polygon.positions)) {
    rawOuter = polygon.positions;
    if (Array.isArray(polygon.holes)) {
      rawHoles = polygon.holes
        .map((h) => (Array.isArray(h) ? h : h?.positions))
        .filter((h) => Array.isArray(h) && h.length >= 3);
    }
  } else {
    throw new Error(
      "analyzeShadowZones requires a polygon array or PolygonHierarchy.",
    );
  }

  const outer = normalizeRing(rawOuter, Cartographic);
  const holes = rawHoles.map((h) => normalizeRing(h, Cartographic));

  let west = Infinity;
  let east = -Infinity;
  let south = Infinity;
  let north = -Infinity;
  for (let i = 0; i < outer.length; i++) {
    const p = outer[i];
    if (p.lon < west) west = p.lon;
    if (p.lon > east) east = p.lon;
    if (p.lat < south) south = p.lat;
    if (p.lat > north) north = p.lat;
  }
  if (!(east > west) || !(north > south)) {
    throw new Error("Polygon must have a non-zero geographic area.");
  }

  return {
    outer,
    holes,
    rectangle: Object.freeze({ west, south, east, north }),
  };
}

/**
 * Test point-dans-anneau par lancer de rayon (règle pair/impair).
 *
 * @param {number} lon
 * @param {number} lat
 * @param {Array<{lon: number, lat: number}>} ring
 * @returns {boolean}
 */
export function pointInRing(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].lon;
    const yi = ring[i].lat;
    const xj = ring[j].lon;
    const yj = ring[j].lat;
    const intersects =
      yi > lat !== yj > lat &&
      lon < ((xj - xi) * (lat - yi)) / (yj - yi + 0.0) + xi;
    if (intersects) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * Test point-dans-polygone avec prise en compte des trous éventuels.
 *
 * @param {number} lon
 * @param {number} lat
 * @param {Array<{lon: number, lat: number}>} outer
 * @param {Array<Array<{lon: number, lat: number}>>} [holes=[]]
 * @returns {boolean}
 */
export function pointInPolygon(lon, lat, outer, holes = []) {
  if (!pointInRing(lon, lat, outer)) {
    return false;
  }
  for (let i = 0; i < holes.length; i++) {
    if (pointInRing(lon, lat, holes[i])) {
      return false;
    }
  }
  return true;
}

function resolveGridDimensions(rectangle, options) {
  const midLat = 0.5 * (rectangle.south + rectangle.north);
  const widthMeters = Math.max(
    1e-3,
    (rectangle.east - rectangle.west) *
      WGS84_A *
      Math.max(Math.cos(midLat), 0.1),
  );
  const heightMeters = Math.max(
    1e-3,
    (rectangle.north - rectangle.south) * WGS84_B,
  );
  const maxCells = Math.max(
    16,
    Math.floor(options.maxCells || DEFAULT_MAX_CELLS),
  );

  let cols;
  let rows;
  if (
    Number.isFinite(options.gridWidth) &&
    Number.isFinite(options.gridHeight)
  ) {
    cols = Math.max(2, Math.floor(options.gridWidth));
    rows = Math.max(2, Math.floor(options.gridHeight));
  } else if (Number.isFinite(options.resolution) && options.resolution > 0) {
    cols = Math.max(2, Math.ceil(widthMeters / options.resolution));
    rows = Math.max(2, Math.ceil(heightMeters / options.resolution));
  } else {
    const aspect = widthMeters / heightMeters;
    if (aspect >= 1.0) {
      cols = DEFAULT_GRID_DIM;
      rows = Math.max(2, Math.round(DEFAULT_GRID_DIM / aspect));
    } else {
      rows = DEFAULT_GRID_DIM;
      cols = Math.max(2, Math.round(DEFAULT_GRID_DIM * aspect));
    }
  }

  if (cols * rows > maxCells) {
    const scale = Math.sqrt(maxCells / (cols * rows));
    cols = Math.max(2, Math.floor(cols * scale));
    rows = Math.max(2, Math.floor(rows * scale));
  }

  const cellWidthM = widthMeters / cols;
  const cellHeightM = heightMeters / rows;
  return {
    cols,
    rows,
    widthMeters,
    heightMeters,
    cellWidthM,
    cellHeightM,
    cellAreaM2: cellWidthM * cellHeightM,
    resolutionMeters: Math.sqrt(cellWidthM * cellHeightM),
  };
}

function createGroundSampler(terrainField, globe, customSampler, Cartographic) {
  const scratchCarto = new Cartographic(0, 0, 0);
  const hasField = Boolean(terrainField) && terrainField.sampledCount > 0;
  const fRect = hasField ? terrainField.rectangle : null;
  const hasGlobe = Boolean(globe) && typeof globe.getHeight === "function";

  return function sampleGroundHeight(lon, lat) {
    if (typeof customSampler === "function") {
      const h = customSampler(lon, lat);
      if (Number.isFinite(h) && h > TERRAIN_UNKNOWN_THRESHOLD) {
        return h;
      }
    }
    if (
      hasField &&
      lon >= fRect.west &&
      lon <= fRect.east &&
      lat >= fRect.south &&
      lat <= fRect.north
    ) {
      const u = (lon - fRect.west) / terrainField.lonSpan;
      const v = (lat - fRect.south) / terrainField.latSpan;
      const h = terrainField.sampleHeightUv(u, v);
      if (Number.isFinite(h) && h > TERRAIN_UNKNOWN_THRESHOLD) {
        return h;
      }
    }
    if (hasGlobe) {
      scratchCarto.longitude = lon;
      scratchCarto.latitude = lat;
      scratchCarto.height = 0.0;
      const rawH = globe.getHeight(scratchCarto);
      if (
        Number.isFinite(rawH) &&
        rawH >= DEFAULT_MIN_VALID_HEIGHT &&
        rawH <= DEFAULT_MAX_VALID_HEIGHT
      ) {
        return rawH;
      }
    }
    return 0.0;
  };
}

/**
 * Trace les boucles fermées (contour extérieur CCW + trous intérieurs CW) d'une
 * composante connexe sur une grille binaire, avec simplification des sommets
 * colinéaires.
 */
function traceComponentLoops(compCells, cols, rows, inCompSet) {
  // Clé entière d'un sommet de grille (gx in 0..cols, gy in 0..rows)
  const stride = cols + 1;
  const vKey = (gx, gy) => gy * stride + gx;
  const outgoing = new Map();

  const addEdge = (x0, y0, x1, y1) => {
    const k = vKey(x0, y0);
    let list = outgoing.get(k);
    if (!list) {
      list = [];
      outgoing.set(k, list);
    }
    list.push({ x0, y0, x1, y1, used: false });
  };

  for (let i = 0; i < compCells.length; i++) {
    const cellIdx = compCells[i];
    const x = cellIdx % cols;
    const y = (cellIdx / cols) | 0;
    // Intérieur à gauche de chaque arête orientée :
    // Sud (y-1 hors composante) : (x,y) -> (x+1,y)
    if (y === 0 || !inCompSet.has((y - 1) * cols + x)) {
      addEdge(x, y, x + 1, y);
    }
    // Est (x+1 hors composante) : (x+1,y) -> (x+1,y+1)
    if (x + 1 === cols || !inCompSet.has(y * cols + (x + 1))) {
      addEdge(x + 1, y, x + 1, y + 1);
    }
    // Nord (y+1 hors composante) : (x+1,y+1) -> (x,y+1)
    if (y + 1 === rows || !inCompSet.has((y + 1) * cols + x)) {
      addEdge(x + 1, y + 1, x, y + 1);
    }
    // Ouest (x-1 hors composante) : (x,y+1) -> (x,y)
    if (x === 0 || !inCompSet.has(y * cols + (x - 1))) {
      addEdge(x, y + 1, x, y);
    }
  }

  // Choix déterministe en cas de sommet pincé (degré sortant = 2) :
  // virage le plus à droite pour maintenir des boucles simples non croisées.
  const pickNextEdge = (edges, prevDx, prevDy) => {
    let best = null;
    let bestScore = -Infinity;
    for (let i = 0; i < edges.length; i++) {
      const e = edges[i];
      if (e.used) continue;
      const dx = e.x1 - e.x0;
      const dy = e.y1 - e.y0;
      // cross(prev, next) < 0 => virage à droite, == 0 => tout droit, > 0 => gauche
      const cross = prevDx * dy - prevDy * dx;
      const dot = prevDx * dx + prevDy * dy;
      let score;
      if (cross < 0) score = 3;
      else if (cross === 0 && dot > 0) score = 2;
      else if (cross > 0) score = 1;
      else score = 0;
      if (score > bestScore) {
        bestScore = score;
        best = e;
      }
    }
    return best;
  };

  const loops = [];
  for (const [, edges] of outgoing) {
    for (let i = 0; i < edges.length; i++) {
      if (edges[i].used) continue;
      const start = edges[i];
      const pts = [];
      let cur = start;
      let safety = 0;
      const maxSteps = compCells.length * 4 + 8;
      while (cur && !cur.used && safety++ < maxSteps) {
        cur.used = true;
        pts.push({ gx: cur.x0, gy: cur.y0 });
        const nextList = outgoing.get(vKey(cur.x1, cur.y1));
        if (!nextList) break;
        const prevDx = cur.x1 - cur.x0;
        const prevDy = cur.y1 - cur.y0;
        cur = pickNextEdge(nextList, prevDx, prevDy);
        if (cur && cur.x0 === start.x0 && cur.y0 === start.y0) {
          break;
        }
      }
      if (pts.length >= 3) {
        loops.push(simplifyGridLoop(pts));
      }
    }
  }
  return loops;
}

function simplifyGridLoop(pts) {
  const n = pts.length;
  if (n <= 3) return pts;
  const out = [];
  for (let i = 0; i < n; i++) {
    const prev = pts[(i - 1 + n) % n];
    const cur = pts[i];
    const next = pts[(i + 1) % n];
    const dx1 = cur.gx - prev.gx;
    const dy1 = cur.gy - prev.gy;
    const dx2 = next.gx - cur.gx;
    const dy2 = next.gy - cur.gy;
    if (dx1 * dy2 - dy1 * dx2 !== 0) {
      out.push(cur);
    }
  }
  return out.length >= 3 ? out : pts;
}

function signedLoopArea(loop) {
  let area2 = 0.0;
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
    area2 += loop[j].gx * loop[i].gy - loop[i].gx * loop[j].gy;
  }
  return 0.5 * area2;
}

/**
 * Extrait les composantes connexes d'ombre et leurs polygones vectoriels
 * (contour extérieur + trous éventuels) à partir de la grille binaire.
 */
function extractShadowZones(
  shadowMask,
  shadowReason,
  dominantOccludedKind,
  rectangle,
  gridDims,
  sampleGroundHeight,
  height,
  heightReference,
  Cartesian3,
) {
  const { cols, rows, cellAreaM2 } = gridDims;
  const total = cols * rows;
  const visited = new Uint8Array(total);
  const lonSpan = rectangle.east - rectangle.west;
  const latSpan = rectangle.north - rectangle.south;
  const isAbsolute = heightReference === SHADOW_HEIGHT_REFERENCE.ABSOLUTE;

  const gridVertexToWorld = (gx, gy) => {
    const lon = rectangle.west + (gx / cols) * lonSpan;
    const lat = rectangle.south + (gy / rows) * latSpan;
    const groundH = isAbsolute ? 0.0 : sampleGroundHeight(lon, lat);
    const alt = isAbsolute ? height : groundH + height;
    return {
      cartographic: { longitude: lon, latitude: lat, height: alt },
      cartesian: Cartesian3.fromRadians(lon, lat, alt),
    };
  };

  const zones = [];
  const queue = new Int32Array(total);

  for (let start = 0; start < total; start++) {
    if (shadowMask[start] !== 1 || visited[start]) {
      continue;
    }
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    visited[start] = 1;

    const compCells = [];
    const inCompSet = new Set();
    let occludedCount = 0;
    let outOfRangeCount = 0;
    const kindCounts = [0, 0, 0, 0, 0];
    let sumX = 0.0;
    let sumY = 0.0;

    while (head < tail) {
      const idx = queue[head++];
      compCells.push(idx);
      inCompSet.add(idx);

      const x = idx % cols;
      const y = (idx / cols) | 0;
      sumX += x + 0.5;
      sumY += y + 0.5;

      if (shadowReason[idx] === SHADOW_REASON.OCCLUDED) {
        occludedCount++;
        const k = dominantOccludedKind[idx];
        if (k >= 1 && k <= 4) {
          kindCounts[k]++;
        }
      } else {
        outOfRangeCount++;
      }

      if (x > 0) {
        const nIdx = idx - 1;
        if (shadowMask[nIdx] === 1 && !visited[nIdx]) {
          visited[nIdx] = 1;
          queue[tail++] = nIdx;
        }
      }
      if (x + 1 < cols) {
        const nIdx = idx + 1;
        if (shadowMask[nIdx] === 1 && !visited[nIdx]) {
          visited[nIdx] = 1;
          queue[tail++] = nIdx;
        }
      }
      if (y > 0) {
        const nIdx = idx - cols;
        if (shadowMask[nIdx] === 1 && !visited[nIdx]) {
          visited[nIdx] = 1;
          queue[tail++] = nIdx;
        }
      }
      if (y + 1 < rows) {
        const nIdx = idx + cols;
        if (shadowMask[nIdx] === 1 && !visited[nIdx]) {
          visited[nIdx] = 1;
          queue[tail++] = nIdx;
        }
      }
    }

    const loops = traceComponentLoops(compCells, cols, rows, inCompSet);
    let outerLoop = null;
    let outerArea = -Infinity;
    const holeLoops = [];

    for (let i = 0; i < loops.length; i++) {
      const area = signedLoopArea(loops[i]);
      if (area > 0) {
        if (area > outerArea) {
          if (outerLoop) {
            holeLoops.push(outerLoop);
          }
          outerLoop = loops[i];
          outerArea = area;
        } else {
          // Autre boucle extérieure (rare sur sommets pincés) : conservée
          holeLoops.push(loops[i]);
        }
      } else if (area < 0) {
        holeLoops.push(loops[i]);
      }
    }

    if (!outerLoop) {
      continue;
    }

    const positions = new Array(outerLoop.length);
    const cartographics = new Array(outerLoop.length);
    for (let i = 0; i < outerLoop.length; i++) {
      const v = gridVertexToWorld(outerLoop[i].gx, outerLoop[i].gy);
      positions[i] = v.cartesian;
      cartographics[i] = v.cartographic;
    }

    const holes = [];
    const holeCartographics = [];
    for (let h = 0; h < holeLoops.length; h++) {
      const hl = holeLoops[h];
      const hPos = new Array(hl.length);
      const hCarto = new Array(hl.length);
      for (let i = 0; i < hl.length; i++) {
        const v = gridVertexToWorld(hl[i].gx, hl[i].gy);
        hPos[i] = v.cartesian;
        hCarto[i] = v.cartographic;
      }
      holes.push(hPos);
      holeCartographics.push(hCarto);
    }

    let domKind = OCCLUDED_KIND.NONE;
    let domCount = 0;
    for (let k = 1; k <= 4; k++) {
      if (kindCounts[k] > domCount) {
        domCount = kindCounts[k];
        domKind = k;
      }
    }

    const cx = sumX / compCells.length;
    const cy = sumY / compCells.length;
    const cWorld = gridVertexToWorld(cx, cy);

    zones.push({
      id: `shadow-${zones.length}`,
      areaM2: compCells.length * cellAreaM2,
      cellCount: compCells.length,
      occludedCellCount: occludedCount,
      outOfRangeCellCount: outOfRangeCount,
      dominantOccludedKind: domKind,
      dominantOccludedBy:
        domKind !== OCCLUDED_KIND.NONE
          ? OCCLUDED_BY_LABEL[domKind]
          : "out_of_range",
      centroid: {
        longitude: cWorld.cartographic.longitude,
        latitude: cWorld.cartographic.latitude,
        height: cWorld.cartographic.height,
        cartesian: cWorld.cartesian,
      },
      positions,
      cartographics,
      holes,
      holeCartographics,
    });
  }

  zones.sort((a, b) => b.areaM2 - a.areaM2);
  for (let i = 0; i < zones.length; i++) {
    zones[i].id = `shadow-${i}`;
  }
  return zones;
}

/**
 * Exécute l'analyse complète des zones d'ombre sur un `SensorManager` pour un
 * polygone plaqué au sol à la hauteur `options.height`.
 *
 * @param {object} manager Instance `SensorManager`.
 * @param {Array<object|number[]>|object} polygon Polygone (`Cartesian3[]`,
 *   `Cartographic[]`, `[lonDeg, latDeg][]` ou `Cesium.PolygonHierarchy`).
 * @param {object} [options]
 * @param {number} [options.height=0] Hauteur (m) au-dessus du sol (ou absolue).
 * @param {"relative_to_ground"|"absolute"} [options.heightReference="relative_to_ground"]
 * @param {number} [options.resolution] Pas d'échantillonnage souhaité en mètres.
 * @param {number} [options.gridWidth] Largeur explicite de grille (prioritaire sur `resolution`).
 * @param {number} [options.gridHeight] Hauteur explicite de grille (prioritaire sur `resolution`).
 * @param {number} [options.maxCells=65536] Plafond de cellules pour protéger la VRAM.
 * @param {number} [options.minCoverage=1] Nombre minimal de senseurs voyant un point pour ne pas être en ombre.
 * @param {number} [options.surfaceOffset] Surélévation anti-auto-occlusion (m) lorsque `height === 0` en mode sol (`0.5` m par défaut).
 * @param {boolean} [options.extractPolygons=true] Extrait les polygones vectoriels de chaque zone d'ombre.
 * @param {Array<object>} [options.sensors] Sous-ensemble de senseurs enregistrés à prendre en compte.
 * @param {boolean} [options.includeHidden=false] Inclut les senseurs avec `show === false`.
 * @param {boolean} [options.flushDirty=true] Recuit les pages d'atlas sales avant l'analyse.
 * @param {Function} [options.elevationSampler] Échantillonneur d'altitude sol personnalisé `(lonRad, latRad) => number`.
 * @param {object} [options.time] Instant Cesium `JulianDate`.
 * @param {"webgpu"|"webgl2"|"cpu"} [options.forceBackend] Forçage de backend.
 * @returns {Promise<object>} Résultat `{ backend, height, heightReference, resolutionMeters, rectangle, grid, summary, shadowZones }`.
 */
export async function analyzeShadowZonesOnManager(
  manager,
  polygon,
  options = {},
) {
  if (!manager || manager.isDestroyed?.()) {
    throw new Error("SensorManager is destroyed.");
  }

  const { Cartesian3, Cartographic } = getCesium();
  const { outer, holes, rectangle } = normalizePolygonInput(polygon);

  const height = Number.isFinite(options.height) ? options.height : 0.0;
  const heightReference =
    options.heightReference === SHADOW_HEIGHT_REFERENCE.ABSOLUTE
      ? SHADOW_HEIGHT_REFERENCE.ABSOLUTE
      : SHADOW_HEIGHT_REFERENCE.RELATIVE_TO_GROUND;
  const minCoverage = Math.max(1, Math.floor(options.minCoverage || 1));
  const extractPolygons = options.extractPolygons !== false;
  const surfaceOffset =
    options.surfaceOffset !== undefined
      ? Number(options.surfaceOffset)
      : heightReference === SHADOW_HEIGHT_REFERENCE.RELATIVE_TO_GROUND &&
          Math.abs(height) < 1e-6
        ? 0.5
        : 0.0;

  const gridDims = resolveGridDimensions(rectangle, options);
  const { cols, rows, cellAreaM2, resolutionMeters } = gridDims;
  const totalGridCells = cols * rows;
  const lonSpan = rectangle.east - rectangle.west;
  const latSpan = rectangle.north - rectangle.south;

  const sampleGroundHeight = createGroundSampler(
    manager.terrainField,
    manager.scene?.globe || null,
    options.elevationSampler,
    Cartographic,
  );

  const insideMask = new Uint8Array(totalGridCells);
  const shadowMask = new Uint8Array(totalGridCells);
  const shadowReason = new Uint8Array(totalGridCells);
  const coverageCount = new Uint16Array(totalGridCells);
  const dominantOccludedKind = new Uint8Array(totalGridCells);
  const groundHeights = new Float32Array(totalGridCells);

  const insideIndices = [];
  const targets = [];
  const isAbsolute = heightReference === SHADOW_HEIGHT_REFERENCE.ABSOLUTE;

  for (let y = 0; y < rows; y++) {
    const lat = rectangle.south + ((y + 0.5) / rows) * latSpan;
    for (let x = 0; x < cols; x++) {
      const lon = rectangle.west + ((x + 0.5) / cols) * lonSpan;
      const cellIdx = y * cols + x;
      if (!pointInPolygon(lon, lat, outer, holes)) {
        continue;
      }
      insideMask[cellIdx] = 1;
      const groundH = isAbsolute ? 0.0 : sampleGroundHeight(lon, lat);
      groundHeights[cellIdx] = groundH;
      const sampleAlt = isAbsolute ? height : groundH + height + surfaceOffset;
      insideIndices.push(cellIdx);
      targets.push(Cartesian3.fromRadians(lon, lat, sampleAlt));
    }
  }

  const allSensors = manager.getSensors();
  let selectedSensorMask = null;
  if (Array.isArray(options.sensors)) {
    const allowed = new Set(options.sensors);
    selectedSensorMask = new Uint8Array(allSensors.length);
    for (let s = 0; s < allSensors.length; s++) {
      if (allowed.has(allSensors[s])) {
        selectedSensorMask[s] = 1;
      }
    }
  }

  let backend = manager.getBackend();
  const occludedByBreakdown = {
    ellipsoid: 0,
    entity: 0,
    terrain: 0,
    tiles3d: 0,
  };

  if (targets.length > 0 && allSensors.length > 0) {
    const batchRes = await manager.queryVisibilityBatch(targets, {
      includeOccludedVolume: true,
      includeHidden: Boolean(options.includeHidden),
      flushDirty: options.flushDirty !== false,
      time: options.time,
      forceBackend: options.forceBackend,
    });
    backend = batchRes.backend || backend;

    const sCount = batchRes.sensorCount;
    const tCount = batchRes.targetCount;
    const inVolArr = batchRes.inVolume;
    const occArr = batchRes.occluded;
    const kindArr = batchRes.occludedKind;

    for (let t = 0; t < tCount; t++) {
      const cellIdx = insideIndices[t];
      let visibleBy = 0;
      let occludedByAny = false;
      let kEllip = 0;
      let kEnt = 0;
      let kTerr = 0;
      let kTiles = 0;

      for (let s = 0; s < sCount; s++) {
        if (selectedSensorMask && !selectedSensorMask[s]) {
          continue;
        }
        const pairIdx = s * tCount + t;
        const isIn = inVolArr[pairIdx] === 1;
        const isOcc = occArr[pairIdx] === 1;
        if (isIn && !isOcc) {
          visibleBy++;
        } else if (isOcc) {
          occludedByAny = true;
          const k = kindArr[pairIdx];
          if (k === OCCLUDED_KIND.ELLIPSOID) kEllip++;
          else if (k === OCCLUDED_KIND.ENTITY) kEnt++;
          else if (k === OCCLUDED_KIND.TERRAIN) kTerr++;
          else if (k === OCCLUDED_KIND.TILES3D) kTiles++;
        }
      }

      coverageCount[cellIdx] = visibleBy;
      if (visibleBy >= minCoverage) {
        shadowMask[cellIdx] = 0;
        shadowReason[cellIdx] = SHADOW_REASON.VISIBLE;
      } else {
        shadowMask[cellIdx] = 1;
        if (occludedByAny) {
          shadowReason[cellIdx] = SHADOW_REASON.OCCLUDED;
          let domKind = OCCLUDED_KIND.NONE;
          let bestCnt = 0;
          if (kTerr > bestCnt) {
            bestCnt = kTerr;
            domKind = OCCLUDED_KIND.TERRAIN;
          }
          if (kTiles > bestCnt) {
            bestCnt = kTiles;
            domKind = OCCLUDED_KIND.TILES3D;
          }
          if (kEnt > bestCnt) {
            bestCnt = kEnt;
            domKind = OCCLUDED_KIND.ENTITY;
          }
          if (kEllip > bestCnt) {
            bestCnt = kEllip;
            domKind = OCCLUDED_KIND.ELLIPSOID;
          }
          dominantOccludedKind[cellIdx] = domKind;
          if (domKind === OCCLUDED_KIND.ELLIPSOID) {
            occludedByBreakdown.ellipsoid++;
          } else if (domKind === OCCLUDED_KIND.ENTITY) {
            occludedByBreakdown.entity++;
          } else if (domKind === OCCLUDED_KIND.TERRAIN) {
            occludedByBreakdown.terrain++;
          } else if (domKind === OCCLUDED_KIND.TILES3D) {
            occludedByBreakdown.tiles3d++;
          }
        } else {
          shadowReason[cellIdx] = SHADOW_REASON.OUT_OF_RANGE;
        }
      }
    }
  } else {
    // Aucun senseur enregistré : toute cellule dans le polygone est en ombre (hors portée)
    for (let i = 0; i < insideIndices.length; i++) {
      const cellIdx = insideIndices[i];
      shadowMask[cellIdx] = 1;
      shadowReason[cellIdx] = SHADOW_REASON.OUT_OF_RANGE;
    }
  }

  let visibleCells = 0;
  let shadowCells = 0;
  let occludedCells = 0;
  let outOfRangeCells = 0;
  for (let i = 0; i < insideIndices.length; i++) {
    const idx = insideIndices[i];
    if (shadowMask[idx] === 1) {
      shadowCells++;
      if (shadowReason[idx] === SHADOW_REASON.OCCLUDED) {
        occludedCells++;
      } else {
        outOfRangeCells++;
      }
    } else {
      visibleCells++;
    }
  }

  const totalCells = insideIndices.length;
  const totalAreaM2 = totalCells * cellAreaM2;
  const visibleAreaM2 = visibleCells * cellAreaM2;
  const shadowAreaM2 = shadowCells * cellAreaM2;

  const shadowZones =
    extractPolygons && shadowCells > 0
      ? extractShadowZones(
          shadowMask,
          shadowReason,
          dominantOccludedKind,
          rectangle,
          gridDims,
          sampleGroundHeight,
          height,
          heightReference,
          Cartesian3,
        )
      : [];

  return {
    backend,
    height,
    heightReference,
    resolutionMeters,
    rectangle,
    grid: {
      width: cols,
      height: rows,
      cellAreaM2,
      insideMask,
      shadowMask,
      shadowReason,
      coverageCount,
      dominantOccludedKind,
      groundHeights,
    },
    summary: {
      totalCells,
      visibleCells,
      shadowCells,
      occludedCells,
      outOfRangeCells,
      totalAreaM2,
      visibleAreaM2,
      shadowAreaM2,
      occludedAreaM2: occludedCells * cellAreaM2,
      outOfRangeAreaM2: outOfRangeCells * cellAreaM2,
      coverageRatio: totalCells > 0 ? visibleCells / totalCells : 0.0,
      shadowRatio: totalCells > 0 ? shadowCells / totalCells : 0.0,
      occludedByBreakdown,
    },
    shadowZones,
  };
}
