/**
 * Computes theoretical, visible (unoccluded), and occluded sensor volumes (in m³)
 * via spherical quadrature directly over the sensor's `RGBA8` Mega-Atlas page.
 *
 * Guarantees exact parity with the 3D volume rendered by `InstancedSensorVolume`
 * and with `viewOf()` / `queryVisibilityBatch()` queries.
 *
 * @module queries/SensorVolumeCalculator
 */

import { decodeAtlasTexel } from "../gpu/AtlasEncoding.js";
import { octDecode } from "../gpu/OctahedralMapping.js";

const TWO_PI = 2.0 * Math.PI;
const EPSILON = 1e-6;
const ONE_THIRD = 1.0 / 3.0;

/**
 * Calcule le volume théorique, le volume visible (non occulté) et le volume
 * occulté d'un senseur à partir des texels `RGBA8` de sa page d'atlas (ou
 * analytiquement sur une grille par défaut si `rgbaBytes` est absent).
 *
 * @param {object} sensor Instance `DetailedSensor`.
 * @param {Uint8Array|null} [rgbaBytes=null] Tampon `RGBA8` (`size * size * 4`).
 * @param {number} [pageSize=64] Résolution carrée de la page.
 * @returns {object} Volume breakdown `{ theoreticalVolume, visibleVolume, occludedVolume, occludedRatio, texelCount, occludedTexelCount }`.
 */
export function computeSensorVolumeFromAtlas(
  sensor,
  rgbaBytes = null,
  pageSize = 64,
) {
  const size = Math.max(1, Math.floor(pageSize));
  const isOct = sensor.projection === "octahedral";
  const maxDist = sensor.bounds.maxDistance;
  const zMin = Math.max(0.0, sensor.zMin || 0.0);
  const zMax = sensor.zMax;
  const invSize = 1.0 / size;
  const invSizeSq = invSize * invSize;

  const { clockMin, clockSpan, elevationMin, elevationSpan } = sensor.pattern;
  const dTheta = clockSpan * invSize;
  const dElev = elevationSpan * invSize;

  const dir = new Float32Array(3);
  let theoreticalVolume = 0.0;
  let visibleVolume = 0.0;
  let texelCount = 0;
  let occludedTexelCount = 0;

  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) * invSize;
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) * invSize;

      let inPattern = false;
      let dOmega = 0.0;
      let lz = 0.0;

      if (isOct) {
        octDecode(u, v, dir);
        lz = dir[2];
        const px = u * 2.0 - 1.0;
        const py = v * 2.0 - 1.0;
        const pz = 1.0 - Math.abs(px) - Math.abs(py);
        const qLenSq = px * px + py * py + pz * pz;
        const qLen = Math.sqrt(qLenSq);
        dOmega = qLen > EPSILON ? (4.0 / (qLen * qLenSq)) * invSizeSq : 0.0;
      } else {
        const elev = elevationMin + v * elevationSpan;
        lz = Math.sin(elev);
        dOmega = Math.max(0.0, Math.cos(elev)) * dTheta * dElev;
      }

      let rEff = 0.0;
      let rBound = 0.0;
      let rMin = 0.0;

      if (isOct) {
        rBound = maxDist;
        rMin =
          zMin > 0.0 && Math.abs(lz) > EPSILON
            ? Math.min(rBound, zMin / Math.abs(lz))
            : 0.0;
      } else {
        rBound = lz > EPSILON ? Math.min(maxDist, zMax / lz) : maxDist;
        rMin = zMin > 0.0 && lz > EPSILON ? Math.min(rBound, zMin / lz) : 0.0;
      }

      if (rgbaBytes) {
        const idx = (y * size + x) * 4;
        const tex = decodeAtlasTexel(
          rgbaBytes[idx],
          rgbaBytes[idx + 1],
          rgbaBytes[idx + 2],
          rgbaBytes[idx + 3],
          maxDist,
        );
        inPattern = tex.inPattern;
        if (inPattern) {
          if (tex.valid && tex.distance < rBound) {
            rEff = Math.max(rMin, tex.distance);
            occludedTexelCount++;
          } else {
            rEff = rBound;
          }
        }
      } else {
        if (isOct) {
          let clk = Math.atan2(dir[1], dir[0]);
          if (clk < 0.0) {
            clk += TWO_PI;
          }
          const elev = Math.asin(Math.max(-1.0, Math.min(1.0, lz)));
          inPattern = sensor.pattern.contains(clk, elev);
        } else {
          const clk = clockMin + u * clockSpan;
          const elev = elevationMin + v * elevationSpan;
          inPattern = sensor.pattern.contains(clk, elev);
        }
        rEff = rBound;
      }

      if (!inPattern || dOmega <= 0.0) {
        continue;
      }

      texelCount++;
      const rMin3 = rMin * rMin * rMin;
      const dVTheo = ONE_THIRD * (rBound * rBound * rBound - rMin3) * dOmega;
      const dVVis = ONE_THIRD * (rEff * rEff * rEff - rMin3) * dOmega;
      theoreticalVolume += dVTheo;
      visibleVolume += dVVis;
    }
  }

  const occludedVolume = Math.max(0.0, theoreticalVolume - visibleVolume);
  const occludedRatio =
    theoreticalVolume > 0.0 ? occludedVolume / theoreticalVolume : 0.0;

  return {
    theoreticalVolume,
    visibleVolume,
    occludedVolume,
    occludedRatio,
    texelCount,
    occludedTexelCount,
  };
}
