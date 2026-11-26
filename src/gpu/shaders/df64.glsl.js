/**
 * Bibliothèque GLSL ES 300 d'arithmétique Double-Float (`DF64` = `vec2`).
 *
 * Compatible WebGL2 / CesiumJS 1.147. Utilise le split de Veltkamp (`4097.0`)
 * pour `twoProd` et Knuth `twoSum` pour l'addition en `highp float`.
 *
 * @module gpu/shaders/df64-glsl
 */

export const DF64_GLSL = /* glsl */ `
const highp float DF64_VELTKAMP_SPLIT = 4097.0;

highp vec2 df64_two_sum(highp float a, highp float b) {
  highp float s = a + b;
  highp float bb = s - a;
  highp float e = (a - (s - bb)) + (b - bb);
  return vec2(s, e);
}

highp vec2 df64_quick_two_sum(highp float a, highp float b) {
  highp float s = a + b;
  highp float e = b - (s - a);
  return vec2(s, e);
}

highp vec2 df64_two_prod(highp float a, highp float b) {
  highp float p = a * b;
  highp float ca = DF64_VELTKAMP_SPLIT * a;
  highp float a_hi = ca - (ca - a);
  highp float a_lo = a - a_hi;
  highp float cb = DF64_VELTKAMP_SPLIT * b;
  highp float b_hi = cb - (cb - b);
  highp float b_lo = b - b_hi;
  highp float err = ((a_hi * b_hi - p) + a_hi * b_lo + a_lo * b_hi) + a_lo * b_lo;
  return vec2(p, err);
}

highp vec2 df64_add(highp vec2 a, highp vec2 b) {
  highp vec2 s = df64_two_sum(a.x, b.x);
  highp vec2 t = df64_two_sum(a.y, b.y);
  highp float c = s.y + t.x;
  highp vec2 v = df64_quick_two_sum(s.x, c);
  highp float w = t.y + v.y;
  return df64_quick_two_sum(v.x, w);
}

highp vec2 df64_sub(highp vec2 a, highp vec2 b) {
  return df64_add(a, vec2(-b.x, -b.y));
}

highp vec2 df64_mul(highp vec2 a, highp vec2 b) {
  highp vec2 p = df64_two_prod(a.x, b.x);
  highp float cross_term = a.x * b.y + a.y * b.x;
  return df64_quick_two_sum(p.x, p.y + cross_term);
}

highp vec3 df64_vec3_sub_rtc(
  highp vec3 a_hi,
  highp vec3 a_lo,
  highp vec3 b_hi,
  highp vec3 b_lo
) {
  highp vec2 dx = df64_sub(vec2(a_hi.x, a_lo.x), vec2(b_hi.x, b_lo.x));
  highp vec2 dy = df64_sub(vec2(a_hi.y, a_lo.y), vec2(b_hi.y, b_lo.y));
  highp vec2 dz = df64_sub(vec2(a_hi.z, a_lo.z), vec2(b_hi.z, b_lo.z));
  return vec3(dx.x + dx.y, dy.x + dy.y, dz.x + dz.y);
}

highp vec2 df64_vec3_dot(
  highp vec3 a_hi,
  highp vec3 a_lo,
  highp vec3 b_hi,
  highp vec3 b_lo
) {
  highp vec2 px = df64_mul(vec2(a_hi.x, a_lo.x), vec2(b_hi.x, b_lo.x));
  highp vec2 py = df64_mul(vec2(a_hi.y, a_lo.y), vec2(b_hi.y, b_lo.y));
  highp vec2 pz = df64_mul(vec2(a_hi.z, a_lo.z), vec2(b_hi.z, b_lo.z));
  return df64_add(df64_add(px, py), pz);
}
`;
