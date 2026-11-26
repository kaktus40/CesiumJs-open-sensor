/**
 * Kernel WebGPU Compute (WGSL) d'occlusion par ellipsoïde WGS84 (`DF64`) et
 * LBVH plat en repère RTC (OBB, ellipsoïdes, cylindres, murs, polygones et
 * triangles glTF concaves / 3D Tiles).
 *
 * Sortie : 1 entier `u32` packé `RGBA8` (`R | G<<8 | B<<16 | A<<24`) par
 * texel de la page d'atlas, directement compatible avec `Uint8Array` /
 * `SensorVisibilityAtlas.uploadPageBytes()`.
 *
 * @module gpu/shaders/occlusionEntities.wgsl
 */

import { ATLAS_ENCODING_WGSL } from "../AtlasEncoding.js";
import { OCTAHEDRAL_WGSL } from "../OctahedralMapping.js";
import { DF64_WGSL } from "./df64.wgsl.js";

export const OCCLUSION_ENTITIES_WGSL = /* wgsl */ `
${DF64_WGSL}
${OCTAHEDRAL_WGSL}
${ATLAS_ENCODING_WGSL}

// Constantes WGS84 1/a et 1/b découpées en DF64 (hi, lo)
const WGS84_INV_A_HI: f32 = 1.5678558895615424e-7;
const WGS84_INV_A_LO: f32 = 5.332585704931857e-15;
const WGS84_INV_B_HI: f32 = 1.5731303903976368e-7;
const WGS84_INV_B_LO: f32 = -3.929201189130198e-15;

struct SensorParams {
  origin_hi: vec4<f32>,      // xyz = originHi, w = maxDistance
  origin_lo: vec4<f32>,      // xyz = originLo, w = zMax
  lbvh_origin_hi: vec4<f32>, // xyz = lbvhOriginHi, w = tangencyEpsilon
  lbvh_origin_lo: vec4<f32>, // xyz = lbvhOriginLo, w = nodeCount
  rot_col0: vec4<f32>,       // xyz = col0, w = pageWidth
  rot_col1: vec4<f32>,       // xyz = col1, w = pageHeight
  rot_col2: vec4<f32>,       // xyz = col2, w = projection (0=angular, 1=oct)
  domain: vec4<f32>,         // x=clockMin, y=clockSpan, z=elevMin, w=elevSpan
  flags: vec4<u32>,          // x=useEllipsoid, y=hasMask, z=0, w=0
  excluded0: vec4<i32>,
  excluded1: vec4<i32>,
  excluded2: vec4<i32>,
  excluded3: vec4<i32>,
};

@group(0) @binding(0) var<uniform> params: SensorParams;
@group(0) @binding(1) var<storage, read> lbvh_nodes: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read> lbvh_prims: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> pattern_mask: array<u32>;
@group(0) @binding(4) var<storage, read_write> out_rgba8: array<u32>;

fn is_excluded_tag(tag: i32) -> bool {
  if (tag <= 0) { return false; }
  let e0 = params.excluded0;
  if (tag == e0.x || tag == e0.y || tag == e0.z || tag == e0.w) { return true; }
  let e1 = params.excluded1;
  if (tag == e1.x || tag == e1.y || tag == e1.z || tag == e1.w) { return true; }
  let e2 = params.excluded2;
  if (tag == e2.x || tag == e2.y || tag == e2.z || tag == e2.w) { return true; }
  let e3 = params.excluded3;
  if (tag == e3.x || tag == e3.y || tag == e3.z || tag == e3.w) { return true; }
  return false;
}

fn intersect_ellipsoid_wgs84_df64(dir_w: vec3<f32>, max_t: f32) -> f32 {
  let inv_a = vec2<f32>(WGS84_INV_A_HI, WGS84_INV_A_LO);
  let inv_b = vec2<f32>(WGS84_INV_B_HI, WGS84_INV_B_LO);

  let ox = df64_mul(vec2<f32>(params.origin_hi.x, params.origin_lo.x), inv_a);
  let oy = df64_mul(vec2<f32>(params.origin_hi.y, params.origin_lo.y), inv_a);
  let oz = df64_mul(vec2<f32>(params.origin_hi.z, params.origin_lo.z), inv_b);

  let dx = df64_mul(vec2<f32>(dir_w.x, 0.0), inv_a);
  let dy = df64_mul(vec2<f32>(dir_w.y, 0.0), inv_a);
  let dz = df64_mul(vec2<f32>(dir_w.z, 0.0), inv_b);

  let a = df64_add(df64_add(df64_mul(dx, dx), df64_mul(dy, dy)), df64_mul(dz, dz));
  let a_f = a.x + a.y;
  if (a_f <= 0.0) { return 1e30; }

  let b = df64_add(df64_add(df64_mul(ox, dx), df64_mul(oy, dy)), df64_mul(oz, dz));
  let oo = df64_add(df64_add(df64_mul(ox, ox), df64_mul(oy, oy)), df64_mul(oz, oz));
  let c = df64_sub(oo, vec2<f32>(1.0, 0.0));

  let disc = df64_sub(df64_mul(b, b), df64_mul(a, c));
  let disc_f = disc.x + disc.y;
  if (disc_f < 0.0) { return 1e30; }

  let sqrt_d = sqrt(disc_f);
  let b_f = b.x + b.y;
  let t0 = (-b_f - sqrt_d) / a_f;
  if (t0 > 1e-4 && t0 < max_t) { return t0; }
  let t1 = (-b_f + sqrt_d) / a_f;
  if (t1 > 1e-4 && t1 < max_t && (c.x + c.y) < 0.0) { return t1; }
  return 1e30;
}

fn intersect_aabb(
  o: vec3<f32>,
  inv_d: vec3<f32>,
  bmin: vec3<f32>,
  bmax: vec3<f32>,
  t_max: f32
) -> f32 {
  let t1 = (bmin - o) * inv_d;
  let t2 = (bmax - o) * inv_d;
  let t_lo = min(t1, t2);
  let t_hi = max(t1, t2);
  let t_near = max(max(t_lo.x, t_lo.y), t_lo.z);
  let t_far = min(min(t_hi.x, t_hi.y), t_hi.z);
  if (t_far >= max(0.0, t_near) && t_near < t_max) {
    return t_near;
  }
  return 1e30;
}

fn intersect_prim(
  prim_idx: u32,
  o: vec3<f32>,
  d: vec3<f32>,
  t_max: f32,
  tangency_eps: f32
) -> f32 {
  let base = prim_idx * 5u;
  let p0 = lbvh_prims[base + 0u];
  let p1 = lbvh_prims[base + 1u];
  let p2 = lbvh_prims[base + 2u];
  let p3 = lbvh_prims[base + 3u];
  let p4 = lbvh_prims[base + 4u];

  let ptype = i32(round(p0.w));
  let min_pen = max(0.0, tangency_eps) * p4.w;

  if (ptype == 3) {
    // Triangle (Möller–Trumbore)
    let v0 = p0.xyz;
    let e1 = p1.xyz;
    let e2 = p2.xyz;
    let pvec = cross(d, e2);
    let det = dot(e1, pvec);
    if (abs(det) < 1e-8) { return 1e30; }
    let inv_det = 1.0 / det;
    let tvec = o - v0;
    let u = dot(tvec, pvec) * inv_det;
    if (u < 0.0 || u > 1.0) { return 1e30; }
    let qvec = cross(tvec, e1);
    let v = dot(d, qvec) * inv_det;
    if (v < 0.0 || u + v > 1.0) { return 1e30; }
    let t = dot(e2, qvec) * inv_det;
    if (t > 1e-4 && t < t_max) { return t; }
    return 1e30;
  }

  let rel = o - p0.xyz;
  let lo = vec3<f32>(dot(p1.xyz, rel), dot(p2.xyz, rel), dot(p3.xyz, rel));
  let ld = vec3<f32>(dot(p1.xyz, d), dot(p2.xyz, d), dot(p3.xyz, d));
  let dim = p4.xyz;

  if (ptype == 0) {
    // OBB
    let inv_ld = vec3<f32>(
      select(1e12, 1.0 / ld.x, abs(ld.x) > 1e-12),
      select(1e12, 1.0 / ld.y, abs(ld.y) > 1e-12),
      select(1e12, 1.0 / ld.z, abs(ld.z) > 1e-12)
    );
    let t1 = (-dim - lo) * inv_ld;
    let t2 = (dim - lo) * inv_ld;
    let t_lo = min(t1, t2);
    let t_hi = max(t1, t2);
    let t_near = max(max(t_lo.x, t_lo.y), t_lo.z);
    let t_far = min(min(t_hi.x, t_hi.y), t_hi.z);
    if (t_far < max(0.0, t_near) || t_near >= t_max) { return 1e30; }
    if (t_far - max(0.0, t_near) < min_pen) { return 1e30; }
    let hit_t = select(select(1e30, t_far, t_far > 1e-4), t_near, t_near > 1e-4);
    return select(1e30, hit_t, hit_t < t_max);
  }

  if (ptype == 1) {
    // Ellipsoïde analytique
    let inv_r = 1.0 / max(dim, vec3<f32>(1e-6));
    let so = lo * inv_r;
    let sd = ld * inv_r;
    let a = dot(sd, sd);
    let b = dot(so, sd);
    let c = dot(so, so) - 1.0;
    let disc = b * b - a * c;
    if (disc < 0.0) { return 1e30; }
    let s = sqrt(disc);
    let t_near = (-b - s) / a;
    let t_far = (-b + s) / a;
    if (t_far < 1e-4 || t_near >= t_max) { return 1e30; }
    if (t_far - max(0.0, t_near) < min_pen) { return 1e30; }
    let hit_t = select(t_far, t_near, t_near > 1e-4);
    return select(1e30, hit_t, hit_t < t_max);
  }

  if (ptype == 2) {
    // Cylindre tronqué
    let top_r = dim.x;
    let bot_r = dim.y;
    let half_h = max(dim.z, 1e-6);
    var t_best: f32 = 1e30;
    var t_enter: f32 = 1e30;
    var t_exit: f32 = -1e30;

    let r_mid = 0.5 * (top_r + bot_r);
    let slope = (top_r - bot_r) / (2.0 * half_h);
    let r0 = r_mid + slope * lo.z;
    let dr = slope * ld.z;
    let a = ld.x * ld.x + ld.y * ld.y - dr * dr;
    let b = lo.x * ld.x + lo.y * ld.y - r0 * dr;
    let c = lo.x * lo.x + lo.y * lo.y - r0 * r0;
    if (abs(a) > 1e-12) {
      let disc = b * b - a * c;
      if (disc >= 0.0) {
        let s = sqrt(disc);
        for (var k: i32 = 0; k < 2; k = k + 1) {
          let t = select((-b + s) / a, (-b - s) / a, k == 0);
          let z = lo.z + t * ld.z;
          if (z >= -half_h && z <= half_h) {
            t_enter = min(t_enter, t);
            t_exit = max(t_exit, t);
            if (t > 1e-4 && t < t_best) { t_best = t; }
          }
        }
      }
    }
    if (abs(ld.z) > 1e-12) {
      for (var k: i32 = 0; k < 2; k = k + 1) {
        let zc = select(-half_h, half_h, k == 0);
        let rc = select(bot_r, top_r, k == 0);
        let t = (zc - lo.z) / ld.z;
        let x = lo.x + t * ld.x;
        let y = lo.y + t * ld.y;
        if (x * x + y * y <= rc * rc) {
          t_enter = min(t_enter, t);
          t_exit = max(t_exit, t);
          if (t > 1e-4 && t < t_best) { t_best = t; }
        }
      }
    }
    if (t_best >= t_max || (t_exit - max(0.0, t_enter)) < min_pen) {
      return 1e30;
    }
    return t_best;
  }

  return 1e30;
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let width = u32(params.rot_col0.w);
  let height = u32(params.rot_col1.w);
  if (gid.x >= width || gid.y >= height) { return; }

  let idx = gid.y * width + gid.x;
  let max_dist = params.origin_hi.w;

  if (params.flags.y != 0u) {
    let word = pattern_mask[idx >> 5u];
    let bit = (word >> (idx & 31u)) & 1u;
    if (bit == 0u) {
      let rgba = encode_atlas_rgba8(0.0, max_dist, true, false, 0u);
      let r = u32(round(rgba.r * 255.0));
      let g = u32(round(rgba.g * 255.0));
      let b = u32(round(rgba.b * 255.0));
      let a = u32(round(rgba.a * 255.0));
      out_rgba8[idx] = r | (g << 8u) | (b << 16u) | (a << 24u);
      return;
    }
  }

  let u = (f32(gid.x) + 0.5) / f32(width);
  let v = (f32(gid.y) + 0.5) / f32(height);
  var local_dir: vec3<f32>;
  if (params.rot_col2.w > 0.5) {
    local_dir = oct_decode(vec2<f32>(u, v));
  } else {
    let clk = params.domain.x + u * params.domain.y;
    let elev = params.domain.z + v * params.domain.w;
    let ce = cos(elev);
    local_dir = vec3<f32>(ce * cos(clk), ce * sin(clk), sin(elev));
  }

  let world_dir = normalize(
    params.rot_col0.xyz * local_dir.x +
    params.rot_col1.xyz * local_dir.y +
    params.rot_col2.xyz * local_dir.z
  );

  let z_max = params.origin_lo.w;
  let t_bound = select(
    max_dist,
    min(max_dist, z_max / max(local_dir.z, 1e-6)),
    local_dir.z > 1e-6
  );

  var best_t: f32 = t_bound;
  var best_kind: u32 = 0u;

  if (params.flags.x != 0u) {
    let te = intersect_ellipsoid_wgs84_df64(world_dir, best_t);
    if (te < best_t) {
      best_t = te;
      best_kind = 1u;
    }
  }

  let node_count = u32(params.lbvh_origin_lo.w);
  if (node_count > 0u) {
    let ray_o = df64_vec3_sub_rtc(
      params.origin_hi.xyz, params.origin_lo.xyz,
      params.lbvh_origin_hi.xyz, params.lbvh_origin_lo.xyz
    );
    let inv_d = vec3<f32>(
      select(1e12, 1.0 / world_dir.x, abs(world_dir.x) > 1e-12),
      select(1e12, 1.0 / world_dir.y, abs(world_dir.y) > 1e-12),
      select(1e12, 1.0 / world_dir.z, abs(world_dir.z) > 1e-12)
    );
    let tangency_eps = params.lbvh_origin_hi.w;

    var stack: array<i32, 32>;
    var sp: i32 = 0;
    stack[0] = 0;
    sp = 1;

    while (sp > 0) {
      sp = sp - 1;
      let node_idx = u32(stack[sp]);
      let n0 = lbvh_nodes[node_idx * 2u + 0u];
      let n1 = lbvh_nodes[node_idx * 2u + 1u];

      let hit_box = intersect_aabb(ray_o, inv_d, n0.xyz, n1.xyz, best_t);
      if (hit_box >= best_t) { continue; }

      if (n1.w < 0.0) {
        let p_start = u32(round(n0.w));
        let p_count = u32(round(-n1.w));
        for (var i: u32 = 0u; i < p_count; i = i + 1u) {
          let p_idx = p_start + i;
          let p1 = lbvh_prims[p_idx * 5u + 1u];
          let tag = i32(round(p1.w));
          if (is_excluded_tag(tag)) { continue; }
          let t = intersect_prim(p_idx, ray_o, world_dir, best_t, tangency_eps);
          if (t < best_t) {
            best_t = t;
            let p2 = lbvh_prims[p_idx * 5u + 2u];
            best_kind = u32(round(p2.w));
          }
        }
      } else {
        if (sp + 2 <= 32) {
          stack[sp] = i32(round(n1.w));
          sp = sp + 1;
          stack[sp] = i32(round(n0.w));
          sp = sp + 1;
        }
      }
    }
  }

  let rgba = encode_atlas_rgba8(best_t, max_dist, true, true, best_kind);
  let r = u32(round(rgba.r * 255.0));
  let g = u32(round(rgba.g * 255.0));
  let b = u32(round(rgba.b * 255.0));
  let a = u32(round(rgba.a * 255.0));
  out_rgba8[idx] = r | (g << 8u) | (b << 16u) | (a << 24u);
}
`;
