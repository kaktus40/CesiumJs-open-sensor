/**
 * Kernel WebGL2 (GLSL ES 300) d'occlusion terrain par Max-Pyramid Hi-Z
 * (`R32F` mipmapée via `texelFetch(..., mip)`) et ray-marching hiérarchique,
 * avec fusion `min(t)` avec une page existante de `SensorVisibilityAtlas`.
 *
 * @module gpu/shaders/occlusionTerrain-glsl
 */

import { ATLAS_ENCODING_GLSL } from "../AtlasEncoding.js";
import { OCTAHEDRAL_GLSL } from "../OctahedralMapping.js";
import { DF64_GLSL } from "./df64.glsl.js";

export const OCCLUSION_TERRAIN_VERT_GLSL = /* glsl */ `#version 300 es
const vec2 FULLSCREEN_POS[3] = vec2[3](
  vec2(-1.0, -1.0),
  vec2(3.0, -1.0),
  vec2(-1.0, 3.0)
);
out vec2 v_uv;
void main() {
  vec2 p = FULLSCREEN_POS[gl_VertexID];
  v_uv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

export const OCCLUSION_TERRAIN_FRAG_GLSL = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

${DF64_GLSL}
${OCTAHEDRAL_GLSL}
${ATLAS_ENCODING_GLSL}

const highp float WGS84_INV_A_HI = 1.5678558895615424e-7;
const highp float WGS84_INV_A_LO = 5.332585704931857e-15;
const highp float WGS84_INV_B_HI = 1.5731303903976368e-7;
const highp float WGS84_INV_B_LO = -3.929201189130198e-15;
const highp float WGS84_A2_OVER_B2 = 1.0067394967422764;
const highp float UNKNOWN_THRESHOLD = -1e10;

uniform vec3 u_originHi;
uniform vec3 u_originLo;
uniform float u_maxDistance;
uniform float u_zMax;
uniform vec4 u_ellip;       // c0, rScale, epsilon, globalMaxHeight
uniform vec4 u_rect;        // west, south, invLonSpan, invLatSpan
uniform vec4 u_grid;        // width, height, maxMip, baseCellMeters
uniform mat3 u_rotMat;
uniform int u_projection;   // 0 = angular, 1 = octahedral
uniform vec4 u_domain;      // clockMin, clockSpan, elevMin, elevSpan
uniform int u_mergeExisting;
uniform int u_hasMask;
uniform int u_maxSteps;
uniform vec4 u_atlasPageRect; // u0, v0, uSpan, vSpan

uniform sampler2D u_terrainPyramid;
uniform sampler2D u_patternMaskTex;
uniform sampler2D u_existingAtlasTex;

in vec2 v_uv;
out vec4 outColor;

float fetchMip(int mip, int cx, int cy) {
  ivec2 sz = textureSize(u_terrainPyramid, mip);
  ivec2 c = clamp(ivec2(cx, cy), ivec2(0), sz - ivec2(1));
  return texelFetch(u_terrainPyramid, c, mip).r;
}

float sampleHeightUv(vec2 uv) {
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    return -1e20;
  }
  ivec2 sz = textureSize(u_terrainPyramid, 0);
  float fx = uv.x * float(sz.x) - 0.5;
  float fy = uv.y * float(sz.y) - 0.5;
  int x0 = clamp(int(floor(fx)), 0, sz.x - 1);
  int y0 = clamp(int(floor(fy)), 0, sz.y - 1);
  int x1 = min(sz.x - 1, x0 + 1);
  int y1 = min(sz.y - 1, y0 + 1);
  float tx = clamp(fx - float(x0), 0.0, 1.0);
  float ty = clamp(fy - float(y0), 0.0, 1.0);

  float h00 = texelFetch(u_terrainPyramid, ivec2(x0, y0), 0).r;
  float h10 = texelFetch(u_terrainPyramid, ivec2(x1, y0), 0).r;
  float h01 = texelFetch(u_terrainPyramid, ivec2(x0, y1), 0).r;
  float h11 = texelFetch(u_terrainPyramid, ivec2(x1, y1), 0).r;

  float w00 = (1.0 - tx) * (1.0 - ty);
  float w10 = tx * (1.0 - ty);
  float w01 = (1.0 - tx) * ty;
  float w11 = tx * ty;

  float sum = 0.0;
  float wsum = 0.0;
  if (h00 > UNKNOWN_THRESHOLD) { sum += h00 * w00; wsum += w00; }
  if (h10 > UNKNOWN_THRESHOLD) { sum += h10 * w10; wsum += w10; }
  if (h01 > UNKNOWN_THRESHOLD) { sum += h01 * w01; wsum += w01; }
  if (h11 > UNKNOWN_THRESHOLD) { sum += h11 * w11; wsum += w11; }
  return wsum > 1e-6 ? sum / wsum : -1e20;
}

vec2 pointUv(float t, vec3 dirW) {
  vec3 p = u_originHi + (u_originLo + t * dirW);
  float rxy = max(length(p.xy), 1.0);
  float lon = atan(p.y, p.x);
  float lat = atan(p.z * WGS84_A2_OVER_B2, rxy);
  return vec2(
    (lon - u_rect.x) * u_rect.z,
    (lat - u_rect.y) * u_rect.w
  );
}

float rayAlt(float t, float c0, float b0, float a0, float rScale) {
  float u = c0 + t * (2.0 * b0 + t * a0);
  return (u / (sqrt(max(0.0, 1.0 + u)) + 1.0)) * rScale;
}

float minRayAlt(float t0, float t1, float c0, float b0, float a0, float tApex, float rScale) {
  float m = min(rayAlt(t0, c0, b0, a0, rScale), rayAlt(t1, c0, b0, a0, rScale));
  if (tApex > t0 && tApex < t1) {
    m = min(m, rayAlt(tApex, c0, b0, a0, rScale));
  }
  return m;
}

void main() {
  vec4 existingRaw = vec4(0.0);
  float existingT = u_maxDistance;
  uint existingKind = 0u;

  if (u_mergeExisting != 0) {
    vec2 atlasUv = u_atlasPageRect.xy + v_uv * u_atlasPageRect.zw;
    existingRaw = texture(u_existingAtlasTex, atlasUv);
    AtlasTexel prev = decode_atlas_rgba8(existingRaw, u_maxDistance);
    if (!prev.inPattern) {
      outColor = existingRaw;
      return;
    }
    if (prev.valid) {
      existingT = prev.distance;
      existingKind = prev.occludedKind;
    }
  } else if (u_hasMask != 0) {
    if (texture(u_patternMaskTex, v_uv).r < 0.5) {
      outColor = encode_atlas_rgba8(0.0, u_maxDistance, true, false, 0u);
      return;
    }
  }

  vec3 localDir;
  if (u_projection == 1) {
    localDir = oct_decode(v_uv);
  } else {
    float clk = u_domain.x + v_uv.x * u_domain.y;
    float elev = u_domain.z + v_uv.y * u_domain.w;
    float ce = cos(elev);
    localDir = vec3(ce * cos(clk), ce * sin(clk), sin(elev));
  }

  vec3 worldDir = normalize(u_rotMat * localDir);
  float tBound = localDir.z > 1e-6
    ? min(u_maxDistance, u_zMax / max(localDir.z, 1e-6))
    : u_maxDistance;
  float tMax = (u_mergeExisting != 0) ? min(tBound, existingT) : tBound;

  vec2 invA = vec2(WGS84_INV_A_HI, WGS84_INV_A_LO);
  vec2 invB = vec2(WGS84_INV_B_HI, WGS84_INV_B_LO);
  vec2 ox = df64_mul(vec2(u_originHi.x, u_originLo.x), invA);
  vec2 oy = df64_mul(vec2(u_originHi.y, u_originLo.y), invA);
  vec2 oz = df64_mul(vec2(u_originHi.z, u_originLo.z), invB);
  vec2 dx = df64_mul(vec2(worldDir.x, 0.0), invA);
  vec2 dy = df64_mul(vec2(worldDir.y, 0.0), invA);
  vec2 dz = df64_mul(vec2(worldDir.z, 0.0), invB);

  vec2 b0Df = df64_add(df64_add(df64_mul(ox, dx), df64_mul(oy, dy)), df64_mul(oz, dz));
  float b0 = b0Df.x + b0Df.y;
  vec2 a0Df = df64_add(df64_add(df64_mul(dx, dx), df64_mul(dy, dy)), df64_mul(dz, dz));
  float a0 = a0Df.x + a0Df.y;
  float tApex = a0 > 1e-24 ? -b0 / a0 : -1.0;

  float c0 = u_ellip.x;
  float rScale = u_ellip.y;
  float eps = u_ellip.z;
  float globalMaxH = u_ellip.w;

  float hitT = tMax;
  bool hitFound = false;

  if (globalMaxH > UNKNOWN_THRESHOLD &&
      minRayAlt(0.0, tMax, c0, b0, a0, tApex, rScale) <= globalMaxH + eps) {
    int maxMip = int(floor(u_grid.z + 0.5));
    float baseCell = u_grid.w;
    int mip = min(maxMip, 4);
    float t = min(0.5, tMax * 1e-4);
    bool entered = false;

    for (int step = 0; step < 512; step++) {
      if (step >= u_maxSteps || t >= tMax) { break; }

      vec3 p = u_originHi + (u_originLo + t * worldDir);
      float rxy = max(length(p.xy), 1.0);
      float lon = atan(p.y, p.x);
      float lat = atan(p.z * WGS84_A2_OVER_B2, rxy);
      vec2 uv = vec2(
        (lon - u_rect.x) * u_rect.z,
        (lat - u_rect.y) * u_rect.w
      );
      bool inside = uv.x >= 0.0 && uv.x <= 1.0 && uv.y >= 0.0 && uv.y <= 1.0;

      float rxy2 = rxy * rxy;
      float dLonDt = (p.x * worldDir.y - p.y * worldDir.x) / rxy2;
      float r2 = max(rxy2 + p.z * p.z, 1.0);
      float dRxyDt = (p.x * worldDir.x + p.y * worldDir.y) / rxy;
      float dLatDt = (worldDir.z * rxy - p.z * dRxyDt) / r2;
      float duDt = dLonDt * u_rect.z;
      float dvDt = dLatDt * u_rect.w;

      if (!inside) {
        if (entered) { break; }
        float tEnterU = uv.x < 0.0
          ? (duDt > 1e-12 ? -uv.x / duDt : 1e30)
          : (uv.x > 1.0 ? (duDt < -1e-12 ? (1.0 - uv.x) / duDt : 1e30) : 0.0);
        float tEnterV = uv.y < 0.0
          ? (dvDt > 1e-12 ? -uv.y / dvDt : 1e30)
          : (uv.y > 1.0 ? (dvDt < -1e-12 ? (1.0 - uv.y) / dvDt : 1e30) : 0.0);
        float dtJump = max(tEnterU, tEnterV);
        if (dtJump >= 1e29 || t + dtJump >= tMax) { break; }
        t += max(dtJump, baseCell * 0.25) + 1e-2;
        continue;
      }
      entered = true;

      ivec2 sz = textureSize(u_terrainPyramid, mip);
      float lw = float(sz.x);
      float lh = float(sz.y);
      int cx = clamp(int(floor(uv.x * lw)), 0, sz.x - 1);
      int cy = clamp(int(floor(uv.y * lh)), 0, sz.y - 1);

      float uMin = float(cx) / lw;
      float uMax = float(cx + 1) / lw;
      float vMin = float(cy) / lh;
      float vMax = float(cy + 1) / lh;

      float dtU = duDt > 1e-12
        ? (uMax - uv.x) / duDt
        : (duDt < -1e-12 ? (uMin - uv.x) / duDt : 1e30);
      float dtV = dvDt > 1e-12
        ? (vMax - uv.y) / dvDt
        : (dvDt < -1e-12 ? (vMin - uv.y) / dvDt : 1e30);

      float cellM = baseCell * float(1 << mip);
      float rawDt = min(dtU, dtV);
      float rem = tMax - t;
      float stepDt = rawDt < 1e29 ? rawDt + cellM * 0.002 : rem;
      float dtCell = min(rem, max(min(cellM * 0.1, rem), stepDt));
      float tNext = min(tMax, t + dtCell);

      float hCellMax = fetchMip(mip, cx, cy);
      float hRayMin = minRayAlt(t, tNext, c0, b0, a0, tApex, rScale);

      if (hCellMax < UNKNOWN_THRESHOLD || hRayMin > hCellMax + eps) {
        t = tNext;
        if (mip < maxMip) { mip++; }
        continue;
      }

      if (mip > 0) {
        mip--;
        continue;
      }

      float hT0 = sampleHeightUv(uv);
      if (hT0 > UNKNOWN_THRESHOLD && rayAlt(t, c0, b0, a0, rScale) <= hT0 + eps) {
        hitT = t;
        hitFound = true;
        break;
      }

      float tMid = 0.5 * (t + tNext);
      float hMid = sampleHeightUv(pointUv(tMid, worldDir));
      float hT1 = sampleHeightUv(pointUv(tNext, worldDir));

      float hitEnd = -1.0;
      if (hMid > UNKNOWN_THRESHOLD && rayAlt(tMid, c0, b0, a0, rScale) <= hMid + eps) {
        hitEnd = tMid;
      } else if (hT1 > UNKNOWN_THRESHOLD && rayAlt(tNext, c0, b0, a0, rScale) <= hT1 + eps) {
        hitEnd = tNext;
      }

      if (hitEnd >= 0.0) {
        float lo = t;
        float hi = hitEnd;
        for (int k = 0; k < 5; k++) {
          float mid = 0.5 * (lo + hi);
          float hm = sampleHeightUv(pointUv(mid, worldDir));
          if (hm > UNKNOWN_THRESHOLD && rayAlt(mid, c0, b0, a0, rScale) <= hm + eps) {
            hi = mid;
          } else {
            lo = mid;
          }
        }
        hitT = hi;
        hitFound = true;
        break;
      }

      t = tNext;
    }
  }

  if (hitFound) {
    outColor = encode_atlas_rgba8(hitT, u_maxDistance, true, true, 3u);
  } else if (u_mergeExisting != 0) {
    outColor = existingRaw;
  } else {
    outColor = encode_atlas_rgba8(tBound, u_maxDistance, true, true, existingKind);
  }
}
`;
