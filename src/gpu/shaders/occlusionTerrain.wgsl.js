/**
 * Kernel WebGPU Compute (WGSL) d'occlusion terrain par Max-Pyramid Hi-Z en
 * VRAM et ray-marching hiérarchique, avec fusion `min(t)` dans la page
 * `RGBA8` de l'atlas.
 *
 * @module gpu/shaders/occlusionTerrain-wgsl
 */

import { ATLAS_ENCODING_WGSL } from "../AtlasEncoding.js";
import { OCTAHEDRAL_WGSL } from "../OctahedralMapping.js";
import { DF64_WGSL } from "./df64.wgsl.js";

export const OCCLUSION_TERRAIN_WGSL = /* wgsl */ `
${DF64_WGSL}
${OCTAHEDRAL_WGSL}
${ATLAS_ENCODING_WGSL}

const WGS84_INV_A_HI: f32 = 1.5678558895615424e-7;
const WGS84_INV_A_LO: f32 = 5.332585704931857e-15;
const WGS84_INV_B_HI: f32 = 1.5731303903976368e-7;
const WGS84_INV_B_LO: f32 = -3.929201189130198e-15;
const WGS84_A2_OVER_B2: f32 = 1.0067394967422764;
const UNKNOWN_THRESHOLD: f32 = -1e10;

struct TerrainParams {
  origin_hi: vec4<f32>,    // xyz = originHi, w = maxDistance
  origin_lo: vec4<f32>,    // xyz = originLo, w = zMax
  ellip: vec4<f32>,        // x = c0, y = rScale, z = epsilon, w = maxHeight
  rect: vec4<f32>,         // x = west, y = south, z = invLonSpan, w = invLatSpan
  grid: vec4<f32>,         // x = width, y = height, z = maxMip, w = baseCellMeters
  rot_col0: vec4<f32>,     // xyz = col0, w = pageWidth
  rot_col1: vec4<f32>,     // xyz = col1, w = pageHeight
  rot_col2: vec4<f32>,     // xyz = col2, w = projection (0=angular, 1=oct)
  domain: vec4<f32>,       // x = clockMin, y = clockSpan, z = elevMin, w = elevSpan
  flags: vec4<u32>,        // x = mergeExisting, y = hasMask, z = maxSteps, w = 0
};

@group(0) @binding(0) var<uniform> params: TerrainParams;
@group(0) @binding(1) var<storage, read> pyramid_data: array<f32>;
@group(0) @binding(2) var<storage, read> level_offsets: array<vec4<u32>>;
@group(0) @binding(3) var<storage, read> pattern_mask: array<u32>;
@group(0) @binding(4) var<storage, read_write> out_rgba8: array<u32>;

fn fetch_mip(mip: u32, cx: i32, cy: i32) -> f32 {
  let levelMeta = level_offsets[mip];
  let w = i32(levelMeta.y);
  let h = i32(levelMeta.z);
  let x = clamp(cx, 0, w - 1);
  let y = clamp(cy, 0, h - 1);
  return pyramid_data[levelMeta.x + u32(y * w + x)];
}

fn sample_height_uv(uv: vec2<f32>) -> f32 {
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    return -1e20;
  }
  let levelMeta = level_offsets[0u];
  let w = i32(levelMeta.y);
  let h = i32(levelMeta.z);
  let fx = uv.x * f32(w) - 0.5;
  let fy = uv.y * f32(h) - 0.5;
  let x0 = clamp(i32(floor(fx)), 0, w - 1);
  let y0 = clamp(i32(floor(fy)), 0, h - 1);
  let x1 = min(w - 1, x0 + 1);
  let y1 = min(h - 1, y0 + 1);
  let tx = clamp(fx - f32(x0), 0.0, 1.0);
  let ty = clamp(fy - f32(y0), 0.0, 1.0);

  let h00 = pyramid_data[levelMeta.x + u32(y0 * w + x0)];
  let h10 = pyramid_data[levelMeta.x + u32(y0 * w + x1)];
  let h01 = pyramid_data[levelMeta.x + u32(y1 * w + x0)];
  let h11 = pyramid_data[levelMeta.x + u32(y1 * w + x1)];

  let w00 = (1.0 - tx) * (1.0 - ty);
  let w10 = tx * (1.0 - ty);
  let w01 = (1.0 - tx) * ty;
  let w11 = tx * ty;

  var sum: f32 = 0.0;
  var wsum: f32 = 0.0;
  if (h00 > UNKNOWN_THRESHOLD) { sum += h00 * w00; wsum += w00; }
  if (h10 > UNKNOWN_THRESHOLD) { sum += h10 * w10; wsum += w10; }
  if (h01 > UNKNOWN_THRESHOLD) { sum += h01 * w01; wsum += w01; }
  if (h11 > UNKNOWN_THRESHOLD) { sum += h11 * w11; wsum += w11; }
  return select(-1e20, sum / wsum, wsum > 1e-6);
}

fn point_uv(t: f32, dir_w: vec3<f32>) -> vec2<f32> {
  let p = params.origin_hi.xyz + (params.origin_lo.xyz + t * dir_w);
  let rxy = max(length(p.xy), 1.0);
  let lon = atan2(p.y, p.x);
  let lat = atan2(p.z * WGS84_A2_OVER_B2, rxy);
  return vec2<f32>(
    (lon - params.rect.x) * params.rect.z,
    (lat - params.rect.y) * params.rect.w
  );
}

fn ray_alt(t: f32, c0: f32, b0: f32, a0: f32, r_scale: f32) -> f32 {
  let u = c0 + t * (2.0 * b0 + t * a0);
  return (u / (sqrt(max(0.0, 1.0 + u)) + 1.0)) * r_scale;
}

fn min_ray_alt(t0: f32, t1: f32, c0: f32, b0: f32, a0: f32, t_apex: f32, r_scale: f32) -> f32 {
  var m = min(ray_alt(t0, c0, b0, a0, r_scale), ray_alt(t1, c0, b0, a0, r_scale));
  if (t_apex > t0 && t_apex < t1) {
    m = min(m, ray_alt(t_apex, c0, b0, a0, r_scale));
  }
  return m;
}

fn unpack_u32_to_vec4(packed: u32) -> vec4<f32> {
  return vec4<f32>(
    f32(packed & 255u) / 255.0,
    f32((packed >> 8u) & 255u) / 255.0,
    f32((packed >> 16u) & 255u) / 255.0,
    f32((packed >> 24u) & 255u) / 255.0
  );
}

fn pack_vec4_to_u32(rgba: vec4<f32>) -> u32 {
  let r = u32(round(rgba.r * 255.0));
  let g = u32(round(rgba.g * 255.0));
  let b = u32(round(rgba.b * 255.0));
  let a = u32(round(rgba.a * 255.0));
  return r | (g << 8u) | (b << 16u) | (a << 24u);
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let width = u32(params.rot_col0.w);
  let height = u32(params.rot_col1.w);
  if (gid.x >= width || gid.y >= height) { return; }

  let idx = gid.y * width + gid.x;
  let max_dist = params.origin_hi.w;
  let merge_existing = params.flags.x != 0u;

  var existing_t: f32 = max_dist;
  var existing_kind: u32 = 0u;
  if (merge_existing) {
    let prev = decode_atlas_rgba8(unpack_u32_to_vec4(out_rgba8[idx]), max_dist);
    if (!prev.in_pattern) {
      return;
    }
    if (prev.valid) {
      existing_t = prev.distance;
      existing_kind = prev.occluded_kind;
    }
  } else if (params.flags.y != 0u) {
    let word = pattern_mask[idx >> 5u];
    if (((word >> (idx & 31u)) & 1u) == 0u) {
      out_rgba8[idx] = pack_vec4_to_u32(encode_atlas_rgba8(0.0, max_dist, true, false, 0u));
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
  let t_max = select(t_bound, min(t_bound, existing_t), merge_existing);

  let inv_a = vec2<f32>(WGS84_INV_A_HI, WGS84_INV_A_LO);
  let inv_b = vec2<f32>(WGS84_INV_B_HI, WGS84_INV_B_LO);
  let ox = df64_mul(vec2<f32>(params.origin_hi.x, params.origin_lo.x), inv_a);
  let oy = df64_mul(vec2<f32>(params.origin_hi.y, params.origin_lo.y), inv_a);
  let oz = df64_mul(vec2<f32>(params.origin_hi.z, params.origin_lo.z), inv_b);
  let dx = df64_mul(vec2<f32>(world_dir.x, 0.0), inv_a);
  let dy = df64_mul(vec2<f32>(world_dir.y, 0.0), inv_a);
  let dz = df64_mul(vec2<f32>(world_dir.z, 0.0), inv_b);

  let b0_df = df64_add(df64_add(df64_mul(ox, dx), df64_mul(oy, dy)), df64_mul(oz, dz));
  let b0 = b0_df.x + b0_df.y;
  let a0_df = df64_add(df64_add(df64_mul(dx, dx), df64_mul(dy, dy)), df64_mul(dz, dz));
  let a0 = a0_df.x + a0_df.y;
  let t_apex = select(-1.0, -b0 / a0, a0 > 1e-24);

  let c0 = params.ellip.x;
  let r_scale = params.ellip.y;
  let eps = params.ellip.z;
  let global_max_h = params.ellip.w;

  var hit_t: f32 = t_max;
  var hit_found: bool = false;

  if (global_max_h > UNKNOWN_THRESHOLD &&
      min_ray_alt(0.0, t_max, c0, b0, a0, t_apex, r_scale) <= global_max_h + eps) {
    let max_mip = u32(params.grid.z);
    let base_cell = params.grid.w;
    let max_steps = params.flags.z;
    var mip: u32 = min(max_mip, 4u);
    var t: f32 = min(0.5, t_max * 1e-4);
    var entered: bool = false;

    for (var step: u32 = 0u; step < max_steps && t < t_max; step = step + 1u) {
      let p = params.origin_hi.xyz + (params.origin_lo.xyz + t * world_dir);
      let rxy = max(length(p.xy), 1.0);
      let lon = atan2(p.y, p.x);
      let lat = atan2(p.z * WGS84_A2_OVER_B2, rxy);
      let uv = vec2<f32>(
        (lon - params.rect.x) * params.rect.z,
        (lat - params.rect.y) * params.rect.w
      );
      let inside = uv.x >= 0.0 && uv.x <= 1.0 && uv.y >= 0.0 && uv.y <= 1.0;

      let rxy2 = rxy * rxy;
      let d_lon_dt = (p.x * world_dir.y - p.y * world_dir.x) / rxy2;
      let r2 = max(rxy2 + p.z * p.z, 1.0);
      let d_rxy_dt = (p.x * world_dir.x + p.y * world_dir.y) / rxy;
      let d_lat_dt = (world_dir.z * rxy - p.z * d_rxy_dt) / r2;
      let du_dt = d_lon_dt * params.rect.z;
      let dv_dt = d_lat_dt * params.rect.w;

      if (!inside) {
        if (entered) { break; }
        let t_enter_u = select(
          select(0.0, select(1e30, (1.0 - uv.x) / du_dt, du_dt < -1e-12), uv.x > 1.0),
          select(1e30, -uv.x / du_dt, du_dt > 1e-12),
          uv.x < 0.0
        );
        let t_enter_v = select(
          select(0.0, select(1e30, (1.0 - uv.y) / dv_dt, dv_dt < -1e-12), uv.y > 1.0),
          select(1e30, -uv.y / dv_dt, dv_dt > 1e-12),
          uv.y < 0.0
        );
        let dt_jump = max(t_enter_u, t_enter_v);
        if (dt_jump >= 1e29 || t + dt_jump >= t_max) { break; }
        t += max(dt_jump, base_cell * 0.25) + 1e-2;
        continue;
      }
      entered = true;

      let levelMeta = level_offsets[mip];
      let lw = f32(levelMeta.y);
      let lh = f32(levelMeta.z);
      let cx = clamp(i32(floor(uv.x * lw)), 0, i32(levelMeta.y) - 1);
      let cy = clamp(i32(floor(uv.y * lh)), 0, i32(levelMeta.z) - 1);

      let u_min = f32(cx) / lw;
      let u_max = f32(cx + 1) / lw;
      let v_min = f32(cy) / lh;
      let v_max = f32(cy + 1) / lh;

      let dt_u = select(
        select(1e30, (u_min - uv.x) / du_dt, du_dt < -1e-12),
        (u_max - uv.x) / du_dt,
        du_dt > 1e-12
      );
      let dt_v = select(
        select(1e30, (v_min - uv.y) / dv_dt, dv_dt < -1e-12),
        (v_max - uv.y) / dv_dt,
        dv_dt > 1e-12
      );

      let cell_m = base_cell * f32(1u << mip);
      let raw_dt = min(dt_u, dt_v);
      let rem = t_max - t;
      let step_dt = select(rem, raw_dt + cell_m * 0.002, raw_dt < 1e29);
      let dt_cell = min(rem, max(min(cell_m * 0.1, rem), step_dt));
      let t_next = min(t_max, t + dt_cell);

      let h_cell_max = fetch_mip(mip, cx, cy);
      let h_ray_min = min_ray_alt(t, t_next, c0, b0, a0, t_apex, r_scale);

      if (h_cell_max < UNKNOWN_THRESHOLD || h_ray_min > h_cell_max + eps) {
        t = t_next;
        if (mip < max_mip) { mip = mip + 1u; }
        continue;
      }

      if (mip > 0u) {
        mip = mip - 1u;
        continue;
      }

      let h_t0 = sample_height_uv(uv);
      if (h_t0 > UNKNOWN_THRESHOLD && ray_alt(t, c0, b0, a0, r_scale) <= h_t0 + eps) {
        hit_t = t;
        hit_found = true;
        break;
      }

      let t_mid = 0.5 * (t + t_next);
      let h_mid = sample_height_uv(point_uv(t_mid, world_dir));
      let h_t1 = sample_height_uv(point_uv(t_next, world_dir));

      var hit_end: f32 = -1.0;
      if (h_mid > UNKNOWN_THRESHOLD && ray_alt(t_mid, c0, b0, a0, r_scale) <= h_mid + eps) {
        hit_end = t_mid;
      } else if (h_t1 > UNKNOWN_THRESHOLD && ray_alt(t_next, c0, b0, a0, r_scale) <= h_t1 + eps) {
        hit_end = t_next;
      }

      if (hit_end >= 0.0) {
        var lo: f32 = t;
        var hi: f32 = hit_end;
        for (var k: i32 = 0; k < 5; k = k + 1) {
          let mid = 0.5 * (lo + hi);
          let hm = sample_height_uv(point_uv(mid, world_dir));
          if (hm > UNKNOWN_THRESHOLD && ray_alt(mid, c0, b0, a0, r_scale) <= hm + eps) {
            hi = mid;
          } else {
            lo = mid;
          }
        }
        hit_t = hi;
        hit_found = true;
        break;
      }

      t = t_next;
    }
  }

  if (hit_found) {
    out_rgba8[idx] = pack_vec4_to_u32(encode_atlas_rgba8(hit_t, max_dist, true, true, 3u));
  } else if (!merge_existing) {
    out_rgba8[idx] = pack_vec4_to_u32(encode_atlas_rgba8(t_bound, max_dist, true, true, existing_kind));
  }
}
`;
