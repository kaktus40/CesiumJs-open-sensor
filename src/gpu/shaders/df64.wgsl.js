/**
 * Bibliothèque WGSL d'arithmétique Double-Float (`DF64` = `vec2<f32>`).
 *
 * Utilise `fma` natif WGSL pour `twoProd` (1 seul arrondi, immunisé contre la
 * réassociation algébrique) et Knuth `twoSum` pour l'addition.
 *
 * @module gpu/shaders/df64.wgsl
 */

export const DF64_WGSL = /* wgsl */ `
fn df64_two_sum(a: f32, b: f32) -> vec2<f32> {
  let s = a + b;
  let bb = s - a;
  let e = (a - (s - bb)) + (b - bb);
  return vec2<f32>(s, e);
}

fn df64_quick_two_sum(a: f32, b: f32) -> vec2<f32> {
  let s = a + b;
  let e = b - (s - a);
  return vec2<f32>(s, e);
}

fn df64_two_prod(a: f32, b: f32) -> vec2<f32> {
  let p = a * b;
  let e = fma(a, b, -p);
  return vec2<f32>(p, e);
}

fn df64_add(a: vec2<f32>, b: vec2<f32>) -> vec2<f32> {
  let s = df64_two_sum(a.x, b.x);
  let t = df64_two_sum(a.y, b.y);
  let c = s.y + t.x;
  let v = df64_quick_two_sum(s.x, c);
  let w = t.y + v.y;
  return df64_quick_two_sum(v.x, w);
}

fn df64_sub(a: vec2<f32>, b: vec2<f32>) -> vec2<f32> {
  return df64_add(a, vec2<f32>(-b.x, -b.y));
}

fn df64_mul(a: vec2<f32>, b: vec2<f32>) -> vec2<f32> {
  let p = df64_two_prod(a.x, b.x);
  let cross = a.x * b.y + a.y * b.x;
  return df64_quick_two_sum(p.x, p.y + cross);
}

fn df64_vec3_sub_rtc(a_hi: vec3<f32>, a_lo: vec3<f32>, b_hi: vec3<f32>, b_lo: vec3<f32>) -> vec3<f32> {
  let dx = df64_sub(vec2<f32>(a_hi.x, a_lo.x), vec2<f32>(b_hi.x, b_lo.x));
  let dy = df64_sub(vec2<f32>(a_hi.y, a_lo.y), vec2<f32>(b_hi.y, b_lo.y));
  let dz = df64_sub(vec2<f32>(a_hi.z, a_lo.z), vec2<f32>(b_hi.z, b_lo.z));
  return vec3<f32>(dx.x + dx.y, dy.x + dy.y, dz.x + dz.y);
}

fn df64_vec3_dot(a_hi: vec3<f32>, a_lo: vec3<f32>, b_hi: vec3<f32>, b_lo: vec3<f32>) -> vec2<f32> {
  let px = df64_mul(vec2<f32>(a_hi.x, a_lo.x), vec2<f32>(b_hi.x, b_lo.x));
  let py = df64_mul(vec2<f32>(a_hi.y, a_lo.y), vec2<f32>(b_hi.y, b_lo.y));
  let pz = df64_mul(vec2<f32>(a_hi.z, a_lo.z), vec2<f32>(b_hi.z, b_lo.z));
  return df64_add(df64_add(px, py), pz);
}
`;
