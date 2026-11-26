/**
 * Kernel WebGL2 (GLSL ES 300) d'occlusion par ellipsoïde WGS84 (`DF64`) et
 * LBVH plat en repère RTC. Rend directement les texels `RGBA8` dans la page
 * cible de `SensorVisibilityAtlas` (zéro copie, zéro readback).
 *
 * @module gpu/shaders/occlusionEntities.glsl
 */

import { ATLAS_ENCODING_GLSL } from "../AtlasEncoding.js";
import { OCTAHEDRAL_GLSL } from "../OctahedralMapping.js";
import { DF64_GLSL } from "./df64.glsl.js";

export const LBVH_NODE_TEX_WIDTH = 1024; // 512 nœuds/ligne (2 texels/nœud)
export const LBVH_PRIM_TEX_WIDTH = 1025; // 205 primitives/ligne (5 texels/prim)

export const OCCLUSION_ENTITIES_VERT_GLSL = /* glsl */ `#version 300 es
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

export const OCCLUSION_ENTITIES_FRAG_GLSL = /* glsl */ `#version 300 es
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

const int NODE_TEX_WIDTH = ${LBVH_NODE_TEX_WIDTH};
const int PRIM_TEX_WIDTH = ${LBVH_PRIM_TEX_WIDTH};

uniform vec3 u_originHi;
uniform vec3 u_originLo;
uniform float u_maxDistance;
uniform float u_zMax;
uniform vec3 u_lbvhOriginHi;
uniform vec3 u_lbvhOriginLo;
uniform float u_tangencyEpsilon;
uniform int u_nodeCount;
uniform mat3 u_rotMat;
uniform int u_projection; // 0 = angular, 1 = octahedral
uniform vec4 u_domain;    // clockMin, clockSpan, elevMin, elevSpan
uniform int u_useEllipsoid;
uniform int u_hasMask;
uniform ivec4 u_excludedTags[4];

uniform sampler2D u_nodesTex;
uniform sampler2D u_primsTex;
uniform sampler2D u_patternMaskTex;

in vec2 v_uv;
out vec4 outColor;

vec4 fetchNodeTexel(int nodeIdx, int sub) {
  int linear = nodeIdx * 2 + sub;
  int y = linear / NODE_TEX_WIDTH;
  int x = linear - y * NODE_TEX_WIDTH;
  return texelFetch(u_nodesTex, ivec2(x, y), 0);
}

vec4 fetchPrimTexel(int primIdx, int sub) {
  int linear = primIdx * 5 + sub;
  int y = linear / PRIM_TEX_WIDTH;
  int x = linear - y * PRIM_TEX_WIDTH;
  return texelFetch(u_primsTex, ivec2(x, y), 0);
}

bool isExcludedTag(int tag) {
  if (tag <= 0) { return false; }
  for (int i = 0; i < 4; i++) {
    ivec4 e = u_excludedTags[i];
    if (tag == e.x || tag == e.y || tag == e.z || tag == e.w) {
      return true;
    }
  }
  return false;
}

float intersectEllipsoidWgs84Df64(vec3 dirW, float maxT) {
  vec2 invA = vec2(WGS84_INV_A_HI, WGS84_INV_A_LO);
  vec2 invB = vec2(WGS84_INV_B_HI, WGS84_INV_B_LO);

  vec2 ox = df64_mul(vec2(u_originHi.x, u_originLo.x), invA);
  vec2 oy = df64_mul(vec2(u_originHi.y, u_originLo.y), invA);
  vec2 oz = df64_mul(vec2(u_originHi.z, u_originLo.z), invB);

  vec2 dx = df64_mul(vec2(dirW.x, 0.0), invA);
  vec2 dy = df64_mul(vec2(dirW.y, 0.0), invA);
  vec2 dz = df64_mul(vec2(dirW.z, 0.0), invB);

  vec2 a = df64_add(df64_add(df64_mul(dx, dx), df64_mul(dy, dy)), df64_mul(dz, dz));
  float aF = a.x + a.y;
  if (aF <= 0.0) { return 1e30; }

  vec2 b = df64_add(df64_add(df64_mul(ox, dx), df64_mul(oy, dy)), df64_mul(oz, dz));
  vec2 oo = df64_add(df64_add(df64_mul(ox, ox), df64_mul(oy, oy)), df64_mul(oz, oz));
  vec2 c = df64_sub(oo, vec2(1.0, 0.0));

  vec2 disc = df64_sub(df64_mul(b, b), df64_mul(a, c));
  float discF = disc.x + disc.y;
  if (discF < 0.0) { return 1e30; }

  float sqrtD = sqrt(discF);
  float bF = b.x + b.y;
  float t0 = (-bF - sqrtD) / aF;
  if (t0 > 1e-4 && t0 < maxT) { return t0; }
  float t1 = (-bF + sqrtD) / aF;
  if (t1 > 1e-4 && t1 < maxT && (c.x + c.y) < 0.0) { return t1; }
  return 1e30;
}

float intersectAabb(vec3 o, vec3 invD, vec3 bmin, vec3 bmax, float tMax) {
  vec3 t1 = (bmin - o) * invD;
  vec3 t2 = (bmax - o) * invD;
  vec3 tLo = min(t1, t2);
  vec3 tHi = max(t1, t2);
  float tNear = max(max(tLo.x, tLo.y), tLo.z);
  float tFar = min(min(tHi.x, tHi.y), tHi.z);
  if (tFar >= max(0.0, tNear) && tNear < tMax) {
    return tNear;
  }
  return 1e30;
}

float intersectPrim(int primIdx, vec3 o, vec3 d, float tMax) {
  vec4 p0 = fetchPrimTexel(primIdx, 0);
  vec4 p1 = fetchPrimTexel(primIdx, 1);
  vec4 p2 = fetchPrimTexel(primIdx, 2);
  vec4 p3 = fetchPrimTexel(primIdx, 3);
  vec4 p4 = fetchPrimTexel(primIdx, 4);

  int ptype = int(floor(p0.w + 0.5));
  float minPen = max(0.0, u_tangencyEpsilon) * p4.w;

  if (ptype == 3) {
    vec3 v0 = p0.xyz;
    vec3 e1 = p1.xyz;
    vec3 e2 = p2.xyz;
    vec3 pvec = cross(d, e2);
    float det = dot(e1, pvec);
    if (abs(det) < 1e-8) { return 1e30; }
    float invDet = 1.0 / det;
    vec3 tvec = o - v0;
    float u = dot(tvec, pvec) * invDet;
    if (u < 0.0 || u > 1.0) { return 1e30; }
    vec3 qvec = cross(tvec, e1);
    float v = dot(d, qvec) * invDet;
    if (v < 0.0 || u + v > 1.0) { return 1e30; }
    float t = dot(e2, qvec) * invDet;
    return (t > 1e-4 && t < tMax) ? t : 1e30;
  }

  vec3 rel = o - p0.xyz;
  vec3 lo = vec3(dot(p1.xyz, rel), dot(p2.xyz, rel), dot(p3.xyz, rel));
  vec3 ld = vec3(dot(p1.xyz, d), dot(p2.xyz, d), dot(p3.xyz, d));
  vec3 dim = p4.xyz;

  if (ptype == 0) {
    vec3 invLd = vec3(
      abs(ld.x) > 1e-12 ? 1.0 / ld.x : 1e12,
      abs(ld.y) > 1e-12 ? 1.0 / ld.y : 1e12,
      abs(ld.z) > 1e-12 ? 1.0 / ld.z : 1e12
    );
    vec3 t1 = (-dim - lo) * invLd;
    vec3 t2 = (dim - lo) * invLd;
    vec3 tLo = min(t1, t2);
    vec3 tHi = max(t1, t2);
    float tNear = max(max(tLo.x, tLo.y), tLo.z);
    float tFar = min(min(tHi.x, tHi.y), tHi.z);
    if (tFar < max(0.0, tNear) || tNear >= tMax) { return 1e30; }
    if (tFar - max(0.0, tNear) < minPen) { return 1e30; }
    float hitT = tNear > 1e-4 ? tNear : (tFar > 1e-4 ? tFar : 1e30);
    return hitT < tMax ? hitT : 1e30;
  }

  if (ptype == 1) {
    vec3 invR = 1.0 / max(dim, vec3(1e-6));
    vec3 so = lo * invR;
    vec3 sd = ld * invR;
    float a = dot(sd, sd);
    float b = dot(so, sd);
    float c = dot(so, so) - 1.0;
    float disc = b * b - a * c;
    if (disc < 0.0) { return 1e30; }
    float s = sqrt(disc);
    float tNear = (-b - s) / a;
    float tFar = (-b + s) / a;
    if (tFar < 1e-4 || tNear >= tMax) { return 1e30; }
    if (tFar - max(0.0, tNear) < minPen) { return 1e30; }
    float hitT = tNear > 1e-4 ? tNear : tFar;
    return hitT < tMax ? hitT : 1e30;
  }

  if (ptype == 2) {
    float topR = dim.x;
    float botR = dim.y;
    float halfH = max(dim.z, 1e-6);
    float tBest = 1e30;
    float tEnter = 1e30;
    float tExit = -1e30;

    float rMid = 0.5 * (topR + botR);
    float slope = (topR - botR) / (2.0 * halfH);
    float r0 = rMid + slope * lo.z;
    float dr = slope * ld.z;
    float a = ld.x * ld.x + ld.y * ld.y - dr * dr;
    float b = lo.x * ld.x + lo.y * ld.y - r0 * dr;
    float c = lo.x * lo.x + lo.y * lo.y - r0 * r0;
    if (abs(a) > 1e-12) {
      float disc = b * b - a * c;
      if (disc >= 0.0) {
        float s = sqrt(disc);
        for (int k = 0; k < 2; k++) {
          float t = (k == 0) ? (-b - s) / a : (-b + s) / a;
          float z = lo.z + t * ld.z;
          if (z >= -halfH && z <= halfH) {
            tEnter = min(tEnter, t);
            tExit = max(tExit, t);
            if (t > 1e-4 && t < tBest) { tBest = t; }
          }
        }
      }
    }
    if (abs(ld.z) > 1e-12) {
      for (int k = 0; k < 2; k++) {
        float zc = (k == 0) ? halfH : -halfH;
        float rc = (k == 0) ? topR : botR;
        float t = (zc - lo.z) / ld.z;
        float x = lo.x + t * ld.x;
        float y = lo.y + t * ld.y;
        if (x * x + y * y <= rc * rc) {
          tEnter = min(tEnter, t);
          tExit = max(tExit, t);
          if (t > 1e-4 && t < tBest) { tBest = t; }
        }
      }
    }
    if (tBest >= tMax || (tExit - max(0.0, tEnter)) < minPen) {
      return 1e30;
    }
    return tBest;
  }

  return 1e30;
}

void main() {
  if (u_hasMask != 0) {
    float m = texture(u_patternMaskTex, v_uv).r;
    if (m < 0.5) {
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

  float bestT = tBound;
  uint bestKind = 0u;

  if (u_useEllipsoid != 0) {
    float te = intersectEllipsoidWgs84Df64(worldDir, bestT);
    if (te < bestT) {
      bestT = te;
      bestKind = 1u;
    }
  }

  if (u_nodeCount > 0) {
    vec3 rayO = df64_vec3_sub_rtc(
      u_originHi, u_originLo,
      u_lbvhOriginHi, u_lbvhOriginLo
    );
    vec3 invD = vec3(
      abs(worldDir.x) > 1e-12 ? 1.0 / worldDir.x : 1e12,
      abs(worldDir.y) > 1e-12 ? 1.0 / worldDir.y : 1e12,
      abs(worldDir.z) > 1e-12 ? 1.0 / worldDir.z : 1e12
    );

    int stack[32];
    int sp = 0;
    stack[sp++] = 0;

    while (sp > 0) {
      int nodeIdx = stack[--sp];
      vec4 n0 = fetchNodeTexel(nodeIdx, 0);
      vec4 n1 = fetchNodeTexel(nodeIdx, 1);

      float hitBox = intersectAabb(rayO, invD, n0.xyz, n1.xyz, bestT);
      if (hitBox >= bestT) { continue; }

      if (n1.w < 0.0) {
        int pStart = int(floor(n0.w + 0.5));
        int pCount = int(floor(-n1.w + 0.5));
        for (int i = 0; i < pCount; i++) {
          int pIdx = pStart + i;
          vec4 p1 = fetchPrimTexel(pIdx, 1);
          int tag = int(floor(p1.w + 0.5));
          if (isExcludedTag(tag)) { continue; }
          float t = intersectPrim(pIdx, rayO, worldDir, bestT);
          if (t < bestT) {
            bestT = t;
            vec4 p2 = fetchPrimTexel(pIdx, 2);
            bestKind = uint(floor(p2.w + 0.5));
          }
        }
      } else {
        if (sp + 2 <= 32) {
          stack[sp++] = int(floor(n1.w + 0.5));
          stack[sp++] = int(floor(n0.w + 0.5));
        }
      }
    }
  }

  outColor = encode_atlas_rgba8(bestT, u_maxDistance, true, true, bestKind);
}
`;
