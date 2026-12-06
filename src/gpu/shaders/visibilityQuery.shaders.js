/**
 * Shaders GLSL ES 300 et WGSL pour les requêtes batch de visibilité
 * (`GpuVisibilityQuery`) sur Méga-Atlas 2D `SensorVisibilityAtlas`.
 *
 * @module gpu/shaders/visibilityQuery
 */

import { ATLAS_ENCODING_GLSL, ATLAS_ENCODING_WGSL } from "../AtlasEncoding.js";
import { OCTAHEDRAL_GLSL, OCTAHEDRAL_WGSL } from "../OctahedralMapping.js";

export const QUERY_VERT_GLSL = /* glsl */ `#version 300 es
const vec2 FULLSCREEN_POS[3] = vec2[3](
  vec2(-1.0, -1.0),
  vec2(3.0, -1.0),
  vec2(-1.0, 3.0)
);
void main() {
  gl_Position = vec4(FULLSCREEN_POS[gl_VertexID], 0.0, 1.0);
}
`;

export const QUERY_FRAG_GLSL = /* glsl */ `#version 300 es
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

export const QUERY_WGSL = /* wgsl */ `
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

export function compileGlProgram(gl, vsSrc, fsSrc) {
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
