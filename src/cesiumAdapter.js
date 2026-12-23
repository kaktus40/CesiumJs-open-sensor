/**
 * Versioned CesiumJS internal API adapter for `cesiumjs-open-sensor`.
 *
 * Isolates all private/internal CesiumJS properties (`context._gl`,
 * `Texture._texture`, `uniformState.globeDepthTexture`, viewport buffer sizes)
 * behind documented helpers with multi-version fallbacks so upgrades across
 * CesiumJS minor/major releases remain maintainable in one place.
 *
 * @module cesiumAdapter
 */

import { getCesium } from "./cesium.js";

/**
 * Minimum and maximum CesiumJS versions covered by the adapter contract.
 * @type {{ min: string, maxExclusive: string }}
 */
export const SUPPORTED_CESIUM_RANGE = Object.freeze({
  min: "1.120.0",
  maxExclusive: "2.0.0",
});

/**
 * Parses a CesiumJS semantic version string (e.g. `"1.147.0"` or `"1.135.2-dev"`).
 *
 * @param {string|null|undefined} versionStr Raw `Cesium.VERSION` string.
 * @returns {{ major: number, minor: number, patch: number, raw: string }|null}
 */
export function parseCesiumVersion(versionStr) {
  if (typeof versionStr !== "string" || versionStr.trim().length === 0) {
    return null;
  }
  const match = versionStr.trim().match(/^(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) {
    return null;
  }
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: match[3] !== undefined ? Number.parseInt(match[3], 10) : 0,
    raw: versionStr.trim(),
  };
}

/**
 * Returns the parsed version of the injected CesiumJS namespace, or `null`
 * when running with a minimal mock/stub.
 *
 * @param {object} [cesium=getCesium()] Optional CesiumJS namespace override.
 * @returns {{ major: number, minor: number, patch: number, raw: string }|null}
 */
export function getCesiumVersion(cesium = getCesium()) {
  return parseCesiumVersion(cesium?.VERSION);
}

/**
 * Checks whether a parsed or raw CesiumJS version falls within
 * {@link SUPPORTED_CESIUM_RANGE}.
 *
 * @param {string|{ major: number, minor: number, patch: number }|null} version
 * @returns {boolean}
 */
export function isSupportedCesiumVersion(version) {
  const parsed =
    typeof version === "string" ? parseCesiumVersion(version) : version;
  if (!parsed) {
    return false;
  }
  const min = parseCesiumVersion(SUPPORTED_CESIUM_RANGE.min);
  const max = parseCesiumVersion(SUPPORTED_CESIUM_RANGE.maxExclusive);
  const toTuple = (v) => v.major * 1e6 + v.minor * 1e3 + v.patch;
  const val = toTuple(parsed);
  return val >= toTuple(min) && val < toTuple(max);
}

/**
 * Extracts the underlying `WebGL2RenderingContext` (or `WebGLRenderingContext`)
 * from a Cesium `Scene` or `Context` without spreading `._gl` accesses across
 * the codebase.
 *
 * @param {object|null|undefined} sceneOrContext `Cesium.Scene` or `Cesium.Context`.
 * @returns {WebGL2RenderingContext|null}
 */
export function getWebGl2Context(sceneOrContext) {
  if (!sceneOrContext) {
    return null;
  }
  const ctx = sceneOrContext.context || sceneOrContext;
  return ctx?._gl || ctx?.gl || null;
}

/**
 * Extracts the underlying native `WebGLTexture` handle from a `Cesium.Texture`.
 *
 * @param {object|null|undefined} cesiumTexture `Cesium.Texture` instance.
 * @returns {WebGLTexture|null}
 */
export function getNativeTextureHandle(cesiumTexture) {
  if (!cesiumTexture) {
    return null;
  }
  return cesiumTexture._texture || cesiumTexture.texture || null;
}

/**
 * Returns the CesiumJS globe depth texture from `scene.context.uniformState`
 * if available in the current render frame.
 *
 * @param {object|null|undefined} scene `Cesium.Scene` instance.
 * @returns {object|null} `Cesium.Texture` or `null`.
 */
export function getGlobeDepthTexture(scene) {
  const uniformState = scene?.context?.uniformState;
  if (!uniformState) {
    return null;
  }
  return (
    uniformState.globeDepthTexture || uniformState._globeDepthTexture || null
  );
}

/**
 * Returns the drawing buffer dimensions in physical pixels for a `Cesium.Scene`.
 *
 * @param {object|null|undefined} scene `Cesium.Scene` instance.
 * @returns {{ width: number, height: number }} Dimensions in pixels (>= 1).
 */
export function getViewportDimensions(scene) {
  const ctx = scene?.context;
  const width = Math.max(
    1,
    Number(ctx?.drawingBufferWidth || scene?.canvas?.width || 1),
  );
  const height = Math.max(
    1,
    Number(ctx?.drawingBufferHeight || scene?.canvas?.height || 1),
  );
  return { width, height };
}

/**
 * Picks the closest surface hit along a world-space `Cesium.Ray` against scene
 * primitives, 3D Tiles, and terrain using `scene.pickFromRayMostDetailed` when
 * available, falling back to `scene.pickFromRay`.
 *
 * @param {object|null|undefined} scene `Cesium.Scene` instance.
 * @param {object} ray `Cesium.Ray` (`{ origin, direction }`).
 * @param {object[]} [objectsToExclude] Optional primitives/entities to ignore.
 * @returns {Promise<{ object: unknown, position: object }|null>}
 */
export async function pickSceneRay(scene, ray, objectsToExclude = undefined) {
  if (!scene || !ray) {
    return null;
  }
  if (typeof scene.pickFromRayMostDetailed === "function") {
    try {
      const hit = await scene.pickFromRayMostDetailed(ray, objectsToExclude);
      if (hit && hit.position) {
        return hit;
      }
    } catch {
      // Fall through to synchronous pickFromRay when detailed picking is unsupported.
    }
  }
  if (typeof scene.pickFromRay === "function") {
    try {
      const hit = scene.pickFromRay(ray, objectsToExclude);
      if (hit && hit.position) {
        return hit;
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Picks the exact terrain surface intersection along a world-space `Cesium.Ray`
 * using `scene.globe.pick(ray, scene)` (pure CPU ray vs loaded quantized-mesh
 * terrain tiles, avoiding both WebGL offscreen picking and coarse Hi-Z bounds).
 *
 * @param {object|null|undefined} scene `Cesium.Scene` instance.
 * @param {object} ray `Cesium.Ray` (`{ origin, direction }`).
 * @returns {object|null} Hit ECEF `Cartesian3` position or `null`.
 */
export function pickGlobeRay(scene, ray) {
  if (!scene?.globe || !ray || typeof scene.globe.pick !== "function") {
    return null;
  }
  try {
    return scene.globe.pick(ray, scene) || null;
  } catch {
    return null;
  }
}

/**
 * Fetches binary content (`Response` or `ArrayBuffer`) using `Cesium.Resource`
 * when available (so custom Cesium resource hooks such as `pmtiles://` work
 * transparently), falling back to `globalThis.fetch`.
 *
 * @param {string} url Resource URL.
 * @returns {Promise<ArrayBuffer|Response|null>}
 */
export async function fetchBinaryResource(url) {
  const { Resource } = getCesium();
  if (typeof Resource?.fetchArrayBuffer === "function") {
    return Resource.fetchArrayBuffer({ url });
  }
  if (typeof globalThis.fetch === "function") {
    return globalThis.fetch(url);
  }
  return null;
}

/**
 * Samples terrain elevations for an array of `{ longitude, latitude, height }`
 * positions using `Cesium.sampleTerrainMostDetailed` (with `sampleTerrain`
 * fallback when a fixed `level` is requested), isolating CesiumJS terrain
 * provider calls behind the adapter boundary.
 *
 * @param {object|null|undefined} terrainProvider CesiumJS `TerrainProvider`.
 * @param {Array<{ longitude: number, latitude: number }>} positions Cartographic positions in radians.
 * @param {object} [options]
 * @param {number} [options.level] Optional fixed terrain LOD level (`sampleTerrain`).
 * @returns {Promise<Array<{ longitude: number, latitude: number, height: number }>>}
 */
export async function sampleTerrainGrid(
  terrainProvider,
  positions,
  options = {},
) {
  if (!terrainProvider || !Array.isArray(positions) || positions.length === 0) {
    return [];
  }
  const { Cartographic, sampleTerrain, sampleTerrainMostDetailed } =
    getCesium();
  const cartos = positions.map((p) =>
    typeof Cartographic === "function"
      ? new Cartographic(p.longitude, p.latitude, p.height || 0)
      : { longitude: p.longitude, latitude: p.latitude, height: p.height || 0 },
  );
  if (typeof terrainProvider.sampleTerrainMostDetailed === "function") {
    return terrainProvider.sampleTerrainMostDetailed(cartos);
  }
  if (Number.isFinite(options.level) && typeof sampleTerrain === "function") {
    return sampleTerrain(terrainProvider, Math.floor(options.level), cartos);
  }
  if (typeof sampleTerrainMostDetailed === "function") {
    return sampleTerrainMostDetailed(terrainProvider, cartos);
  }
  if (typeof sampleTerrain === "function") {
    return sampleTerrain(terrainProvider, 11, cartos);
  }
  return cartos;
}

/**
 * Returns diagnostic information about the active CesiumJS adapter state.
 *
 * @param {object} [cesium=getCesium()] Optional CesiumJS namespace override.
 * @returns {{ version: { major: number, minor: number, patch: number, raw: string }|null, supported: boolean, range: { min: string, maxExclusive: string } }}
 */
export function getCesiumAdapterInfo(cesium = getCesium()) {
  const version = getCesiumVersion(cesium);
  return {
    version,
    supported: isSupportedCesiumVersion(version),
    range: SUPPORTED_CESIUM_RANGE,
  };
}
