/**
 * Moteur de requêtes batch de visibilité GPGPU (`queryVisibilityBatch`) sur
 * WebGPU Compute, WebGL2 (render-to-texture `RGBA8` + `AsyncReadbackQueue`
 * PBO/`fenceSync`, zéro `gl.finish()`) et repli CPU exact.
 *
 * Évalue en un seul passage toutes les paires `(senseur, cible)` contre le
 * Méga-Atlas 2D `SensorVisibilityAtlas` et les métadonnées `SensorMetadataTexture`,
 * avec prise en charge de l'auto-exclusion `targetId`, des senseurs masqués
 * (`show: false`), de `includeOccludedVolume` et de `requestRenderMode: true`.
 *
 * @module queries/GpuVisibilityQuery
 */

import { ATLAS_PROJECTION } from "../core/DetailedSensor.js";
import { AsyncReadbackQueue } from "../gpu/AsyncReadback.js";
import {
  ATLAS_ENCODING_GLSL,
  ATLAS_ENCODING_WGSL,
  OCCLUDED_KIND,
  decodeAtlasTexel,
} from "../gpu/AtlasEncoding.js";
import { GPU_BACKEND_LEVEL } from "../gpu/GpuDeviceManager.js";
import {
  intersectEllipsoidWgs84Cpu,
  raycastLbvhCpu,
} from "../gpu/LbvhBuilder.js";
import {
  OCTAHEDRAL_GLSL,
  OCTAHEDRAL_WGSL,
  octEncode,
} from "../gpu/OctahedralMapping.js";
import { splitVec3 } from "../gpu/PrecisionRtcDf64.js";
import { SENSOR_METADATA_FLOATS } from "../gpu/SensorMetadataTexture.js";

const TWO_PI = 2.0 * Math.PI;
const GPU_USAGE_COPY_SRC = 0x0004;
const GPU_USAGE_COPY_DST = 0x0008;
const GPU_USAGE_UNIFORM = 0x0040;
const GPU_USAGE_STORAGE = 0x0080;

const PAIR_FLAG_IN_GEO = 0x80;
const PAIR_FLAG_OCCLUDED = 0x40;
const PAIR_FLAG_HAS_HIT = 0x20;
const PAIR_KIND_MASK = 0x07;

export const OCCLUDED_BY_LABEL = Object.freeze({
  [OCCLUDED_KIND.NONE]: null,
  [OCCLUDED_KIND.ELLIPSOID]: "ellipsoid",
  [OCCLUDED_KIND.ENTITY]: "entity",
  [OCCLUDED_KIND.TERRAIN]: "terrain",
  [OCCLUDED_KIND.TILES3D]: "tiles3d",
});

const QUERY_VERT_GLSL = /* glsl */ `#version 300 es
const vec2 FULLSCREEN_POS[3] = vec2[3](
  vec2(-1.0, -1.0),
  vec2(3.0, -1.0),
  vec2(-1.0, 3.0)
);
void main() {
  gl_Position = vec4(FULLSCREEN_POS[gl_VertexID], 0.0, 1.0);
}
`;

const QUERY_FRAG_GLSL = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

${OCTAHEDRAL_GLSL}
${ATLAS_ENCODING_GLSL}

const float TWO_PI_VAL = 6.28318530717958647692;

uniform sampler2D u_atlasTex;
uniform sampler2D u_metadataTex;
uniform sampler2D u_targetsTex; // width = targetCount, height = 2 (row 0 = hi, row 1 = lo)
uniform int u_sensorCount;
uniform int u_sensorOffset;
uniform int u_targetCount;
uniform int u_targetOffset;
uniform int u_includeHidden;
uniform float u_atlasTexelSize;

out vec4 outColor;

float wrapAngleNear(float a, float minA, float spanA) {
  float d = mod(a - minA, TWO_PI_VAL);
  if (d < 0.0) {
    d += TWO_PI_VAL;
  }
  if (d > spanA && (d - TWO_PI_VAL) >= -1e-4) {
    d -= TWO_PI_VAL;
  }
  return d;
}

vec4 packPair(float hitDist, float maxDist, bool inGeo, bool occluded, bool hasHit, uint kind) {
  float norm = maxDist > 0.0 ? clamp(hitDist / maxDist, 0.0, 1.0) : 1.0;
  uint q = uint(floor(norm * 16777215.0 + 0.5));
  float r = float((q >> 16u) & 255u) / 255.0;
  float g = float((q >> 8u) & 255u) / 255.0;
  float b = float(q & 255u) / 255.0;
  uint flags = (inGeo ? 128u : 0u) | (occluded ? 64u : 0u) | (hasHit ? 32u : 0u) | (kind & 7u);
  return vec4(r, g, b, float(flags) / 255.0);
}

void main() {
  int tIdx = int(gl_FragCoord.x) + u_targetOffset;
  int localS = int(gl_FragCoord.y);
  if (localS >= u_sensorCount || tIdx >= u_targetCount) {
    outColor = vec4(0.0);
    return;
  }
  int sIdx = localS + u_sensorOffset;

  vec4 t0 = texelFetch(u_metadataTex, ivec2(0, sIdx), 0); // originHi, maxDist
  vec4 t1 = texelFetch(u_metadataTex, ivec2(1, sIdx), 0); // originLo, zMin
  vec4 t2 = texelFetch(u_metadataTex, ivec2(2, sIdx), 0); // atlas u0, v0, uSpan, vSpan
  vec4 t3 = texelFetch(u_metadataTex, ivec2(3, sIdx), 0); // clockMin, clockSpan, elevMin, elevSpan
  vec4 t4 = texelFetch(u_metadataTex, ivec2(4, sIdx), 0); // invRotRow0, zMax
  vec4 t5 = texelFetch(u_metadataTex, ivec2(5, sIdx), 0); // invRotRow1, attenR
  vec4 t6 = texelFetch(u_metadataTex, ivec2(6, sIdx), 0); // invRotRow2, flags

  int flags = int(t6.w + 0.5);
  bool isShown = (flags & 1) != 0;
  if ((!isShown && u_includeHidden == 0) || t2.z <= 0.0 || t2.w <= 0.0) {
    outColor = vec4(0.0);
    return;
  }
  bool isOctahedral = (flags & 8) != 0;

  vec3 tgtHi = texelFetch(u_targetsTex, ivec2(tIdx - u_targetOffset, 0), 0).xyz;
  vec3 tgtLo = texelFetch(u_targetsTex, ivec2(tIdx - u_targetOffset, 1), 0).xyz;
  vec3 relWC = (tgtHi - t0.xyz) + (tgtLo - t1.xyz);

  vec3 localP = vec3(
    dot(t4.xyz, relWC),
    dot(t5.xyz, relWC),
    dot(t6.xyz, relWC)
  );
  float dist = length(localP);
  float maxDist = t0.w;
  if (dist < 1e-4 || dist > maxDist) {
    outColor = vec4(0.0);
    return;
  }

  float zMin = t1.w;
  float zMax = t4.w;
  if (!isOctahedral && (localP.z < zMin || localP.z > zMax)) {
    outColor = vec4(0.0);
    return;
  }

  vec3 localDir = localP / dist;
  vec2 localUv;
  if (isOctahedral) {
    localUv = oct_encode(localDir);
  } else {
    float elev = asin(clamp(localDir.z, -1.0, 1.0));
    float clk = atan(localDir.y, localDir.x);
    float dClk = wrapAngleNear(clk, t3.x, t3.y);
    if (
      dClk < -1e-4 ||
      dClk > t3.y + 1e-4 ||
      elev < t3.z - 1e-5 ||
      elev > t3.z + t3.w + 1e-5
    ) {
      outColor = vec4(0.0);
      return;
    }
    float u = t3.y > 1e-6 ? clamp(dClk / t3.y, 0.0, 1.0) : 0.5;
    float v = t3.w > 1e-6 ? clamp((elev - t3.z) / t3.w, 0.0, 1.0) : 0.5;
    localUv = vec2(u, v);
  }

  vec2 pad = vec2(0.5 * u_atlasTexelSize);
  vec2 atlasUv = clamp(t2.xy + localUv * t2.zw, t2.xy + pad, t2.xy + t2.zw - pad);
  AtlasTexel tex = decode_atlas_rgba8(texture(u_atlasTex, atlasUv), maxDist);
  if (!tex.valid || !tex.inPattern) {
    outColor = vec4(0.0);
    return;
  }

  float tol = max(0.05, dist * 5e-4);
  bool hasHit = tex.occludedKind != 0u;
  bool occluded = hasHit && (dist > tex.distance + tol);
  outColor = packPair(
    hasHit ? tex.distance : maxDist,
    maxDist,
    true,
    occluded,
    hasHit,
    occluded ? tex.occludedKind : 0u
  );
}
`;

const QUERY_WGSL = /* wgsl */ `
${OCTAHEDRAL_WGSL}
${ATLAS_ENCODING_WGSL}

const TWO_PI_VAL: f32 = 6.28318530717958647692;

struct QueryParams {
  sensor_count: u32,
  target_count: u32,
  atlas_size: u32,
  include_hidden: u32,
  sensor_offset: u32,
  _pad0: u32,
  _pad1: u32,
  _pad2: u32,
};

@group(0) @binding(0) var<uniform> params: QueryParams;
@group(0) @binding(1) var<storage, read> metadata: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read> targets: array<vec4<f32>>; // 2*t + 0 = hi, 2*t + 1 = lo
@group(0) @binding(3) var<storage, read> atlas_rgba8: array<u32>;
@group(0) @binding(4) var<storage, read_write> out_pairs: array<u32>;

fn wrap_angle_near(a: f32, min_a: f32, span_a: f32) -> f32 {
  var d = (a - min_a) - TWO_PI_VAL * floor((a - min_a) / TWO_PI_VAL);
  if (d < 0.0) { d += TWO_PI_VAL; }
  if (d > span_a && (d - TWO_PI_VAL) >= -1e-4) { d -= TWO_PI_VAL; }
  return d;
}

fn unpack_rgba8(packed: u32) -> vec4<f32> {
  return vec4<f32>(
    f32(packed & 255u) / 255.0,
    f32((packed >> 8u) & 255u) / 255.0,
    f32((packed >> 16u) & 255u) / 255.0,
    f32((packed >> 24u) & 255u) / 255.0
  );
}

fn pack_pair(hit_dist: f32, max_dist: f32, in_geo: bool, occluded: bool, has_hit: bool, kind: u32) -> u32 {
  let norm = select(1.0, clamp(hit_dist / max_dist, 0.0, 1.0), max_dist > 0.0);
  let q = u32(floor(norm * 16777215.0 + 0.5));
  let r = (q >> 16u) & 255u;
  let g = (q >> 8u) & 255u;
  let b = q & 255u;
  let flags = select(0u, 128u, in_geo) | select(0u, 64u, occluded) | select(0u, 32u, has_hit) | (kind & 7u);
  return r | (g << 8u) | (b << 16u) | (flags << 24u);
}

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let total = params.sensor_count * params.target_count;
  let pair_idx = gid.x;
  if (pair_idx >= total) { return; }

  let s_idx = params.sensor_offset + pair_idx / params.target_count;
  let t_idx = pair_idx % params.target_count;
  let m_base = s_idx * 10u;

  let t0 = metadata[m_base + 0u];
  let t1 = metadata[m_base + 1u];
  let t2 = metadata[m_base + 2u];
  let t3 = metadata[m_base + 3u];
  let t4 = metadata[m_base + 4u];
  let t5 = metadata[m_base + 5u];
  let t6 = metadata[m_base + 6u];

  let flags = u32(t6.w + 0.5);
  let is_shown = (flags & 1u) != 0u;
  if ((!is_shown && params.include_hidden == 0u) || t2.z <= 0.0 || t2.w <= 0.0) {
    out_pairs[pair_idx] = 0u;
    return;
  }
  let is_oct = (flags & 8u) != 0u;

  let tgt_hi = targets[t_idx * 2u].xyz;
  let tgt_lo = targets[t_idx * 2u + 1u].xyz;
  let rel_wc = (tgt_hi - t0.xyz) + (tgt_lo - t1.xyz);
  let local_p = vec3<f32>(dot(t4.xyz, rel_wc), dot(t5.xyz, rel_wc), dot(t6.xyz, rel_wc));
  let dist = length(local_p);
  let max_dist = t0.w;
  if (dist < 1e-4 || dist > max_dist) {
    out_pairs[pair_idx] = 0u;
    return;
  }
  if (!is_oct && (local_p.z < t1.w || local_p.z > t4.w)) {
    out_pairs[pair_idx] = 0u;
    return;
  }

  let local_dir = local_p / dist;
  var local_uv: vec2<f32>;
  if (is_oct) {
    local_uv = oct_encode(local_dir);
  } else {
    let elev = asin(clamp(local_dir.z, -1.0, 1.0));
    let clk = atan2(local_dir.y, local_dir.x);
    let d_clk = wrap_angle_near(clk, t3.x, t3.y);
    if (
      d_clk < -1e-4 ||
      d_clk > t3.y + 1e-4 ||
      elev < t3.z - 1e-5 ||
      elev > t3.z + t3.w + 1e-5
    ) {
      out_pairs[pair_idx] = 0u;
      return;
    }
    let u = select(0.5, clamp(d_clk / t3.y, 0.0, 1.0), t3.y > 1e-6);
    let v = select(0.5, clamp((elev - t3.z) / t3.w, 0.0, 1.0), t3.w > 1e-6);
    local_uv = vec2<f32>(u, v);
  }

  let asz = f32(params.atlas_size);
  let px = clamp(u32(floor((t2.x + local_uv.x * t2.z) * asz)), 0u, params.atlas_size - 1u);
  let py = clamp(u32(floor((t2.y + local_uv.y * t2.w) * asz)), 0u, params.atlas_size - 1u);
  let tex = decode_atlas_rgba8(unpack_rgba8(atlas_rgba8[py * params.atlas_size + px]), max_dist);
  if (!tex.valid || !tex.in_pattern) {
    out_pairs[pair_idx] = 0u;
    return;
  }

  let tol = max(0.05, dist * 5e-4);
  let has_hit = tex.occluded_kind != 0u;
  let occluded = has_hit && (dist > tex.distance + tol);
  out_pairs[pair_idx] = pack_pair(
    select(max_dist, tex.distance, has_hit),
    max_dist,
    true,
    occluded,
    has_hit,
    select(0u, tex.occluded_kind, occluded)
  );
}
`;

function compileGlProgram(gl, vsSrc, fsSrc) {
  const compile = (type, src) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader) || "Query shader compile error";
      gl.deleteShader(shader);
      throw new Error(log);
    }
    return shader;
  };
  const vs = compile(gl.VERTEX_SHADER, vsSrc);
  const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) || "Query program link error";
    gl.deleteProgram(prog);
    throw new Error(log);
  }
  return prog;
}

function wrapAngleNearCpu(a, minA, spanA) {
  let d = (a - minA) % TWO_PI;
  if (d < 0.0) {
    d += TWO_PI;
  }
  if (d > spanA && d - TWO_PI >= -1e-4) {
    d -= TWO_PI;
  }
  return d;
}

function normalizeTarget(entry, fallbackId) {
  if (!entry) {
    return null;
  }
  if (typeof entry.x === "number" && typeof entry.y === "number") {
    return {
      x: entry.x,
      y: entry.y,
      z: entry.z || 0.0,
      id: fallbackId ?? null,
    };
  }
  if (entry.position && typeof entry.position.x === "number") {
    return {
      x: entry.position.x,
      y: entry.position.y,
      z: entry.position.z || 0.0,
      id: entry.id ?? fallbackId ?? null,
    };
  }
  return null;
}

/**
 * Évalue géométriquement et contre un snapshot de page d'atlas (ou raycast CPU
 * de secours) la visibilité d'un point cible unique depuis un senseur.
 * Partagé entre `DetailedSensor.prototype.viewOf()` et l'oracle CPU de
 * `GpuVisibilityQuery`.
 *
 * @param {object} sensor Instance `DetailedSensor`.
 * @param {{x: number, y: number, z: number}} target Position monde ECEF.
 * @param {object} [context]
 * @param {object|null} [context.page] Page `SensorVisibilityAtlas` (avec `cpuMirror`).
 * @param {object|null} [context.lbvh] LBVH courant (pour fallback ou auto-exclusion `targetId`).
 * @param {object|null} [context.terrainField] `TerrainGpuField` courant (fallback).
 * @param {object|null} [context.registry] `OccluderRegistry` (résolution `targetId` → tag).
 * @param {boolean} [context.ellipsoid=true] Activer l'occlusion ellipsoïde en fallback.
 * @param {string|number|null} [context.targetId=null] Identifiant cible auto-exclu.
 * @param {boolean} [context.includeHidden=false]
 * @param {boolean} [context.includeOccludedVolume=false]
 * @returns {object} Résultat `{ inGeoVolume, inVolume, occluded, occludedKind, occludedBy, distance, hitDistance }`.
 */
export function evaluateSensorTargetCpu(sensor, target, context = {}) {
  const empty = {
    inGeoVolume: false,
    inVolume: false,
    occluded: false,
    occludedKind: OCCLUDED_KIND.NONE,
    occludedBy: null,
    distance: NaN,
    hitDistance: NaN,
  };
  if (!sensor || !target || (!sensor.show && !context.includeHidden)) {
    return empty;
  }

  const rx = target.x - sensor.origin.x;
  const ry = target.y - sensor.origin.y;
  const rz = target.z - sensor.origin.z;
  const inv = sensor.inverseModelMatrix;
  const lx = inv[0] * rx + inv[4] * ry + inv[8] * rz;
  const ly = inv[1] * rx + inv[5] * ry + inv[9] * rz;
  const lz = inv[2] * rx + inv[6] * ry + inv[10] * rz;
  const dist = Math.hypot(lx, ly, lz);
  const maxDist = sensor.bounds.maxDistance;

  if (!(dist > 1e-4) || dist > maxDist) {
    return { ...empty, distance: dist };
  }

  const isOct = sensor.projection === ATLAS_PROJECTION.OCTAHEDRAL;
  if (!isOct && (lz < sensor.zMin || lz > sensor.zMax)) {
    return { ...empty, distance: dist };
  }

  const invD = 1.0 / dist;
  const dx = lx * invD;
  const dy = ly * invD;
  const dz = lz * invD;

  let u;
  let v;
  if (isOct) {
    const uv = octEncode(dx, dy, dz);
    u = uv[0];
    v = uv[1];
  } else {
    const elev = Math.asin(Math.max(-1.0, Math.min(1.0, dz)));
    const clk = Math.atan2(dy, dx);
    const dClk = wrapAngleNearCpu(
      clk,
      sensor.pattern.clockMin,
      sensor.pattern.clockSpan,
    );
    if (
      dClk < -1e-4 ||
      dClk > sensor.pattern.clockSpan + 1e-4 ||
      elev < sensor.pattern.elevationMin - 1e-5 ||
      elev > sensor.pattern.elevationMin + sensor.pattern.elevationSpan + 1e-5
    ) {
      return { ...empty, distance: dist };
    }
    u =
      sensor.pattern.clockSpan > 1e-6
        ? Math.max(0.0, Math.min(1.0, dClk / sensor.pattern.clockSpan))
        : 0.5;
    v =
      sensor.pattern.elevationSpan > 1e-6
        ? Math.max(
            0.0,
            Math.min(
              1.0,
              (elev - sensor.pattern.elevationMin) /
                sensor.pattern.elevationSpan,
            ),
          )
        : 0.5;
  }

  const page = context.page || null;
  let inPattern = false;
  let hitDist = maxDist;
  let hitKind = OCCLUDED_KIND.NONE;
  let usedAtlas = false;

  if (page && page.cpuMirror) {
    const px = Math.max(
      0,
      Math.min(page.width - 1, Math.floor(u * page.width)),
    );
    const py = Math.max(
      0,
      Math.min(page.height - 1, Math.floor(v * page.height)),
    );
    const off = (py * page.width + px) * 4;
    const tex = decodeAtlasTexel(
      page.cpuMirror[off],
      page.cpuMirror[off + 1],
      page.cpuMirror[off + 2],
      page.cpuMirror[off + 3],
      maxDist,
    );
    if (tex.valid) {
      usedAtlas = true;
      inPattern = tex.inPattern;
      hitDist = tex.distance;
      hitKind = tex.occludedKind;
    }
  }

  if (!usedAtlas) {
    if (isOct) {
      const elev = Math.asin(Math.max(-1.0, Math.min(1.0, dz)));
      const clk = Math.atan2(dy, dx);
      inPattern = sensor.pattern.contains(clk, elev);
    } else {
      const elev = Math.asin(Math.max(-1.0, Math.min(1.0, dz)));
      const clk = Math.atan2(dy, dx);
      inPattern = sensor.pattern.contains(clk, elev);
    }
  }

  if (!inPattern) {
    return { ...empty, distance: dist };
  }

  const targetTag =
    context.targetId !== null &&
    context.targetId !== undefined &&
    context.registry
      ? context.registry.getEntityTag(context.targetId)
      : 0;

  // Fallback raycast unitaire si pas d'atlas OU si auto-exclusion sur entité ciblée
  const needsExactRaycast =
    !usedAtlas || (targetTag > 0 && hitKind === OCCLUDED_KIND.ENTITY);

  if (needsExactRaycast) {
    const dirW = { x: rx * invD, y: ry * invD, z: rz * invD };
    hitDist = maxDist;
    hitKind = OCCLUDED_KIND.NONE;

    if (context.ellipsoid !== false) {
      const eT = intersectEllipsoidWgs84Cpu(sensor.origin, dirW, hitDist);
      if (Number.isFinite(eT) && eT < hitDist) {
        hitDist = eT;
        hitKind = OCCLUDED_KIND.ELLIPSOID;
      }
    }
    if (context.lbvh && context.lbvh.nodeCount > 0) {
      let excluded = targetTag > 0 ? new Set([targetTag]) : null;
      if (context.registry) {
        const extraIds = [];
        if (Array.isArray(sensor.excludedEntityIds)) {
          extraIds.push(...sensor.excludedEntityIds);
        }
        if (Array.isArray(sensor.excludedOccluderIds)) {
          extraIds.push(...sensor.excludedOccluderIds);
        }
        for (let i = 0; i < extraIds.length; i++) {
          const t = context.registry.getEntityTag(extraIds[i]);
          if (t > 0) {
            if (!excluded) {
              excluded = new Set();
            }
            excluded.add(t);
          }
        }
      }
      const bHit = raycastLbvhCpu(context.lbvh, sensor.origin, dirW, hitDist, {
        excludedTags: excluded,
        tangencyEpsilon: sensor.tangencyEpsilon,
      });
      if (bHit.hit && bHit.distance < hitDist) {
        hitDist = bHit.distance;
        hitKind = bHit.kind;
      }
    }
    if (context.terrainField && context.terrainField.sampledCount > 0) {
      const tHit = context.terrainField.raycastCpu(
        sensor.origin,
        dirW,
        hitDist,
      );
      if (tHit.hit && tHit.distance < hitDist) {
        hitDist = tHit.distance;
        hitKind = OCCLUDED_KIND.TERRAIN;
      }
    }
  }

  const tol = Math.max(0.05, dist * 5e-4);
  const occluded = hitKind !== OCCLUDED_KIND.NONE && dist > hitDist + tol;
  const finalKind = occluded ? hitKind : OCCLUDED_KIND.NONE;

  return {
    inGeoVolume: true,
    inVolume: !occluded || Boolean(context.includeOccludedVolume),
    occluded,
    occludedKind: finalKind,
    occludedBy: OCCLUDED_BY_LABEL[finalKind] ?? null,
    distance: dist,
    hitDistance: occluded ? hitDist : NaN,
  };
}

/**
 * Exécuteur GPGPU de requêtes de visibilité par lots (`queryVisibilityBatch`).
 */
export class GpuVisibilityQuery {
  /**
   * @param {object} options
   * @param {object} options.atlas Instance `SensorVisibilityAtlas`.
   * @param {object} options.metadata Instance `SensorMetadataTexture`.
   * @param {object} [options.gpuManager] Instance `GpuDeviceManager`.
   * @param {WebGL2RenderingContext} [options.webgl2Context] Contexte WebGL2 Cesium.
   * @param {AsyncReadbackQueue} [options.readback] File asynchrone partagée.
   * @param {Function} [options.requestRender] Callback `scene.requestRender()`.
   */
  constructor(options = {}) {
    if (!options.atlas || !options.metadata) {
      throw new Error("GpuVisibilityQuery requires atlas and metadata.");
    }
    this._atlas = options.atlas;
    this._metadata = options.metadata;
    this._gpuManager = options.gpuManager || null;
    this._externalGl = options.webgl2Context || null;
    this._ownsReadback = !options.readback;
    this._readback =
      options.readback ||
      new AsyncReadbackQueue({ requestRender: options.requestRender });

    // Ressources WebGL2
    this._gl = null;
    this._glProgram = null;
    this._glUniforms = null;
    this._glFbo = null;
    this._glOutTex = null;
    this._glOutW = 0;
    this._glOutH = 0;
    this._glTargetsTex = null;

    // Ressources WebGPU
    this._gpuPipeline = null;
    this._gpuParamsBuf = null;

    this._destroyed = false;
  }

  isDestroyed() {
    return this._destroyed;
  }

  _resolveGl() {
    if (this._externalGl) {
      return this._externalGl;
    }
    return (
      this._atlas._context?._gl ||
      this._gpuManager?.getWebGl2Context?.() ||
      null
    );
  }

  _ensureWebGl2(gl) {
    if (this._gl === gl && this._glProgram) {
      return;
    }
    this._gl = gl;
    this._glProgram = compileGlProgram(gl, QUERY_VERT_GLSL, QUERY_FRAG_GLSL);
    const loc = (name) => gl.getUniformLocation(this._glProgram, name);
    this._glUniforms = {
      atlasTex: loc("u_atlasTex"),
      metadataTex: loc("u_metadataTex"),
      targetsTex: loc("u_targetsTex"),
      sensorCount: loc("u_sensorCount"),
      sensorOffset: loc("u_sensorOffset"),
      targetCount: loc("u_targetCount"),
      targetOffset: loc("u_targetOffset"),
      includeHidden: loc("u_includeHidden"),
      atlasTexelSize: loc("u_atlasTexelSize"),
    };
    this._glFbo = gl.createFramebuffer();
    this._glTargetsTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this._glTargetsTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  _ensureWebGpu(device) {
    if (this._gpuPipeline) {
      return;
    }
    const module = device.createShaderModule({ code: QUERY_WGSL });
    this._gpuPipeline = device.createComputePipeline({
      layout: "auto",
      compute: { module, entryPoint: "main" },
    });
    this._gpuParamsBuf = device.createBuffer({
      size: 32,
      usage: GPU_USAGE_UNIFORM | GPU_USAGE_COPY_DST,
    });
  }

  /**
   * Évalue en lot toutes les paires `(sensor, target)`.
   *
   * @param {object[]} sensors Liste ordonnée des senseurs (alignée sur `metadata`).
   * @param {Array<object>} rawTargets Positions `Cartesian3` ou `{ position, id }`.
   * @param {object} [options]
   * @param {Array<string|number|null>} [options.targetIds]
   * @param {boolean} [options.includeOccludedVolume=false]
   * @param {boolean} [options.includeHidden=false]
   * @param {object|null} [options.registry] `OccluderRegistry` (auto-exclusion `targetId`).
   * @param {object|null} [options.lbvh] LBVH courant (auto-exclusion `targetId` / fallback).
   * @param {object|null} [options.terrainField] `TerrainGpuField` courant (fallback).
   * @param {boolean} [options.ellipsoid=true]
   * @param {"webgpu"|"webgl2"|"cpu"} [options.forceBackend]
   * @returns {Promise<object>} Résultat `{ sensorCount, targetCount, inVolume, occluded, occludedKind, distance, hitDistance, backend }`.
   */
  async queryBatch(sensors, rawTargets, options = {}) {
    if (this._destroyed) {
      throw new Error("GpuVisibilityQuery is destroyed.");
    }
    const sList = Array.isArray(sensors) ? sensors : [];
    const tList = Array.isArray(rawTargets) ? rawTargets : [];
    const sensorCount = sList.length;
    const targetCount = tList.length;
    const pairCount = sensorCount * targetCount;

    const inVolume = new Uint8Array(pairCount);
    const occluded = new Uint8Array(pairCount);
    const occludedKind = new Uint8Array(pairCount);
    const distance = new Float32Array(pairCount);
    const hitDistance = new Float32Array(pairCount);
    hitDistance.fill(NaN);

    if (pairCount === 0) {
      return {
        sensorCount,
        targetCount,
        inVolume,
        occluded,
        occludedKind,
        distance,
        hitDistance,
        backend: GPU_BACKEND_LEVEL.CPU,
      };
    }

    const targets = new Array(targetCount);
    const optIds = Array.isArray(options.targetIds) ? options.targetIds : null;
    for (let t = 0; t < targetCount; t++) {
      targets[t] = normalizeTarget(tList[t], optIds ? optIds[t] : null);
    }

    const includeOccludedVolume = options.includeOccludedVolume === true;
    const includeHidden = options.includeHidden === true;
    const sensorOffset =
      Number.isInteger(options.sensorOffset) && options.sensorOffset >= 0
        ? options.sensorOffset
        : 0;

    const requestedBackend =
      options.forceBackend ||
      this._gpuManager?.getLevel?.() ||
      (this._resolveGl() ? GPU_BACKEND_LEVEL.WEBGL2 : GPU_BACKEND_LEVEL.CPU);

    const atlasGlTex = this._atlas.getCesiumTexture()?._texture;
    const metaGlTex = this._metadata.getCesiumTexture()?._texture;
    const gl = this._resolveGl();

    if (
      requestedBackend === GPU_BACKEND_LEVEL.WEBGPU &&
      this._gpuManager?.getWebGpuDevice?.() &&
      options.atlasRgba8Buffer
    ) {
      const device = this._gpuManager.getWebGpuDevice();
      const rawBytes = await this._runWebGpu(
        device,
        sList,
        targets,
        options.atlasRgba8Buffer,
        includeHidden,
        sensorOffset,
      );
      this._unpackPairs(
        rawBytes,
        sList,
        targets,
        inVolume,
        occluded,
        occludedKind,
        distance,
        hitDistance,
        includeOccludedVolume,
        options,
      );
      return {
        sensorCount,
        targetCount,
        inVolume,
        occluded,
        occludedKind,
        distance,
        hitDistance,
        backend: GPU_BACKEND_LEVEL.WEBGPU,
      };
    }

    if (
      requestedBackend !== GPU_BACKEND_LEVEL.CPU &&
      gl &&
      atlasGlTex &&
      metaGlTex
    ) {
      const rawBytes = await this._runWebGl2(
        gl,
        atlasGlTex,
        metaGlTex,
        sensorCount,
        targets,
        includeHidden,
        sensorOffset,
      );
      this._unpackPairs(
        rawBytes,
        sList,
        targets,
        inVolume,
        occluded,
        occludedKind,
        distance,
        hitDistance,
        includeOccludedVolume,
        options,
      );
      return {
        sensorCount,
        targetCount,
        inVolume,
        occluded,
        occludedKind,
        distance,
        hitDistance,
        backend: GPU_BACKEND_LEVEL.WEBGL2,
      };
    }

    // Oracle / repli CPU exact
    for (let s = 0; s < sensorCount; s++) {
      const sensor = sList[s];
      const page = this._atlas.getPage(sensor);
      const rowOff = s * targetCount;
      for (let t = 0; t < targetCount; t++) {
        const tgt = targets[t];
        const idx = rowOff + t;
        if (!tgt) {
          distance[idx] = NaN;
          continue;
        }
        const res = evaluateSensorTargetCpu(sensor, tgt, {
          page,
          lbvh: options.lbvh,
          terrainField: options.terrainField,
          registry: options.registry,
          ellipsoid: options.ellipsoid,
          targetId: tgt.id,
          includeHidden,
          includeOccludedVolume,
        });
        inVolume[idx] = res.inVolume ? 1 : 0;
        occluded[idx] = res.occluded ? 1 : 0;
        occludedKind[idx] = res.occludedKind;
        distance[idx] = res.distance;
        hitDistance[idx] = res.hitDistance;
      }
    }

    return {
      sensorCount,
      targetCount,
      inVolume,
      occluded,
      occludedKind,
      distance,
      hitDistance,
      backend: GPU_BACKEND_LEVEL.CPU,
    };
  }

  async _runWebGl2(
    gl,
    atlasGlTex,
    metaGlTex,
    sensorCount,
    targets,
    includeHidden,
    sensorOffset = 0,
  ) {
    this._ensureWebGl2(gl);
    const u = this._glUniforms;
    const totalTargets = targets.length;
    const maxTex = Math.min(4096, gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096);
    const fullOut = new Uint8Array(sensorCount * totalTargets * 4);

    const hi = new Float32Array(3);
    const lo = new Float32Array(3);

    for (let offset = 0; offset < totalTargets; offset += maxTex) {
      const chunkW = Math.min(maxTex, totalTargets - offset);
      const targetFloats = new Float32Array(chunkW * 2 * 4);
      for (let i = 0; i < chunkW; i++) {
        const tgt = targets[offset + i];
        if (!tgt) {
          continue;
        }
        splitVec3(tgt, hi, lo);
        const topBase = i * 4;
        const botBase = (chunkW + i) * 4;
        targetFloats[topBase] = hi[0];
        targetFloats[topBase + 1] = hi[1];
        targetFloats[topBase + 2] = hi[2];
        targetFloats[botBase] = lo[0];
        targetFloats[botBase + 1] = lo[1];
        targetFloats[botBase + 2] = lo[2];
      }

      gl.bindTexture(gl.TEXTURE_2D, this._glTargetsTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA32F,
        chunkW,
        2,
        0,
        gl.RGBA,
        gl.FLOAT,
        targetFloats,
      );

      if (
        !this._glOutTex ||
        this._glOutW !== chunkW ||
        this._glOutH !== sensorCount
      ) {
        if (this._glOutTex) {
          gl.deleteTexture(this._glOutTex);
        }
        this._glOutTex = gl.createTexture();
        this._glOutW = chunkW;
        this._glOutH = sensorCount;
        gl.bindTexture(gl.TEXTURE_2D, this._glOutTex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA8,
          chunkW,
          sensorCount,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          null,
        );
      }

      const prevFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING);
      const prevProgram = gl.getParameter(gl.CURRENT_PROGRAM);
      const prevActiveTex = gl.getParameter(gl.ACTIVE_TEXTURE);
      const prevVao = gl.getParameter(gl.VERTEX_ARRAY_BINDING);
      gl.activeTexture(gl.TEXTURE0);
      const prevTex0 = gl.getParameter(gl.TEXTURE_BINDING_2D);
      gl.activeTexture(gl.TEXTURE1);
      const prevTex1 = gl.getParameter(gl.TEXTURE_BINDING_2D);
      gl.activeTexture(gl.TEXTURE2);
      const prevTex2 = gl.getParameter(gl.TEXTURE_BINDING_2D);
      const prevViewport = gl.getParameter(gl.VIEWPORT);
      const prevScissor = gl.isEnabled(gl.SCISSOR_TEST);
      const prevBlend = gl.isEnabled(gl.BLEND);
      const prevDepth = gl.isEnabled(gl.DEPTH_TEST);

      gl.bindVertexArray(null);
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this._glFbo);
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D,
        this._glOutTex,
        0,
      );
      gl.viewport(0, 0, chunkW, sensorCount);

      gl.useProgram(this._glProgram);
      gl.uniform1i(u.sensorCount, sensorCount);
      gl.uniform1i(u.sensorOffset, sensorOffset);
      gl.uniform1i(u.targetCount, totalTargets);
      gl.uniform1i(u.targetOffset, offset);
      gl.uniform1i(u.includeHidden, includeHidden ? 1 : 0);
      gl.uniform1f(u.atlasTexelSize, 1.0 / Math.max(1, this._atlas.size));

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, atlasGlTex);
      gl.uniform1i(u.atlasTex, 0);

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, metaGlTex);
      gl.uniform1i(u.metadataTex, 1);

      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this._glTargetsTex);
      gl.uniform1i(u.targetsTex, 2);

      gl.drawArrays(gl.TRIANGLES, 0, 3);

      // Lecture asynchrone non bloquante via PIXEL_PACK_BUFFER + fenceSync
      const chunkBytesPromise = this._readback.readWebGl2Framebuffer(gl, {
        framebuffer: this._glFbo,
        width: chunkW,
        height: sensorCount,
      });

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, prevTex0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, prevTex1);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, prevTex2);
      gl.activeTexture(prevActiveTex);
      gl.useProgram(prevProgram);
      gl.bindVertexArray(prevVao);
      gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo);
      gl.viewport(
        prevViewport[0],
        prevViewport[1],
        prevViewport[2],
        prevViewport[3],
      );
      if (prevScissor) gl.enable(gl.SCISSOR_TEST);
      if (prevBlend) gl.enable(gl.BLEND);
      if (prevDepth) gl.enable(gl.DEPTH_TEST);

      const chunkBytes = await chunkBytesPromise;
      if (offset === 0 && chunkW === totalTargets) {
        return chunkBytes;
      }
      for (let s = 0; s < sensorCount; s++) {
        const srcOff = s * chunkW * 4;
        const dstOff = (s * totalTargets + offset) * 4;
        fullOut.set(chunkBytes.subarray(srcOff, srcOff + chunkW * 4), dstOff);
      }
    }

    return fullOut;
  }

  async _runWebGpu(
    device,
    sensors,
    targets,
    atlasBuffer,
    includeHidden,
    sensorOffset = 0,
  ) {
    this._ensureWebGpu(device);
    const sensorCount = sensors.length;
    const targetCount = targets.length;
    const pairCount = sensorCount * targetCount;

    const paramsData = new Uint32Array([
      sensorCount,
      targetCount,
      this._atlas.size,
      includeHidden ? 1 : 0,
      sensorOffset,
      0,
      0,
      0,
    ]);
    device.queue.writeBuffer(this._gpuParamsBuf, 0, paramsData);

    const metaSlice = this._metadata
      .getData()
      .subarray(0, (sensorOffset + sensorCount) * SENSOR_METADATA_FLOATS);
    const metaBuf = device.createBuffer({
      size: Math.max(16, metaSlice.byteLength),
      usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_DST,
    });
    device.queue.writeBuffer(metaBuf, 0, metaSlice);

    const targetFloats = new Float32Array(targetCount * 8);
    const hi = new Float32Array(3);
    const lo = new Float32Array(3);
    for (let i = 0; i < targetCount; i++) {
      if (!targets[i]) continue;
      splitVec3(targets[i], hi, lo);
      targetFloats.set(hi, i * 8);
      targetFloats.set(lo, i * 8 + 4);
    }
    const targetsBuf = device.createBuffer({
      size: Math.max(16, targetFloats.byteLength),
      usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_DST,
    });
    device.queue.writeBuffer(targetsBuf, 0, targetFloats);

    const outBuf = device.createBuffer({
      size: pairCount * 4,
      usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_SRC,
    });

    const bindGroup = device.createBindGroup({
      layout: this._gpuPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this._gpuParamsBuf } },
        { binding: 1, resource: { buffer: metaBuf } },
        { binding: 2, resource: { buffer: targetsBuf } },
        { binding: 3, resource: { buffer: atlasBuffer } },
        { binding: 4, resource: { buffer: outBuf } },
      ],
    });

    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(this._gpuPipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(Math.ceil(pairCount / 64), 1, 1);
    pass.end();
    device.queue.submit([enc.finish()]);

    const bytes = await this._readback.readWebGpuBuffer(
      device,
      outBuf,
      pairCount * 4,
    );
    metaBuf.destroy?.();
    targetsBuf.destroy?.();
    outBuf.destroy?.();
    return bytes;
  }

  _unpackPairs(
    rawBytes,
    sensors,
    targets,
    inVolume,
    occluded,
    occludedKind,
    distance,
    hitDistance,
    includeOccludedVolume,
    options,
  ) {
    const sensorCount = sensors.length;
    const targetCount = targets.length;
    const registry = options.registry || null;

    for (let s = 0; s < sensorCount; s++) {
      const sensor = sensors[s];
      const maxDist = sensor.bounds.maxDistance;
      const ox = sensor.origin.x;
      const oy = sensor.origin.y;
      const oz = sensor.origin.z;
      const rowOff = s * targetCount;

      for (let t = 0; t < targetCount; t++) {
        const tgt = targets[t];
        const idx = rowOff + t;
        if (!tgt) {
          distance[idx] = NaN;
          continue;
        }
        distance[idx] = Math.hypot(tgt.x - ox, tgt.y - oy, tgt.z - oz);

        const o = idx * 4;
        const flags = rawBytes[o + 3];
        if ((flags & PAIR_FLAG_IN_GEO) === 0) {
          continue;
        }

        let isOcc = (flags & PAIR_FLAG_OCCLUDED) !== 0;
        let kind = flags & PAIR_KIND_MASK;
        const hasHit = (flags & PAIR_FLAG_HAS_HIT) !== 0;
        let hDist = hasHit
          ? (((rawBytes[o] << 16) | (rawBytes[o + 1] << 8) | rawBytes[o + 2]) /
              16777215.0) *
            maxDist
          : NaN;

        // Auto-exclusion exacte de la cible si son ID correspond à une entité occultante
        if (
          isOcc &&
          kind === OCCLUDED_KIND.ENTITY &&
          tgt.id !== null &&
          registry &&
          registry.getEntityTag(tgt.id) > 0
        ) {
          const exact = evaluateSensorTargetCpu(sensor, tgt, {
            page: null,
            lbvh: options.lbvh,
            terrainField: options.terrainField,
            registry,
            ellipsoid: options.ellipsoid,
            targetId: tgt.id,
            includeHidden: options.includeHidden,
            includeOccludedVolume,
          });
          isOcc = exact.occluded;
          kind = exact.occludedKind;
          hDist = exact.hitDistance;
        }

        occluded[idx] = isOcc ? 1 : 0;
        occludedKind[idx] = isOcc ? kind : OCCLUDED_KIND.NONE;
        inVolume[idx] = !isOcc || includeOccludedVolume ? 1 : 0;
        hitDistance[idx] = isOcc ? hDist : NaN;
      }
    }
  }

  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    const gl = this._gl;
    if (gl) {
      if (this._glProgram) gl.deleteProgram(this._glProgram);
      if (this._glTargetsTex) gl.deleteTexture(this._glTargetsTex);
      if (this._glOutTex) gl.deleteTexture(this._glOutTex);
      if (this._glFbo) gl.deleteFramebuffer(this._glFbo);
    }
    this._gpuParamsBuf?.destroy?.();
    if (this._ownsReadback && this._readback) {
      this._readback.destroy();
    }
    this._gl = null;
    this._glProgram = null;
  }
}
