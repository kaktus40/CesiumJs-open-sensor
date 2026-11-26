/**
 * Projection octaédrique (Cigolle et al., 2014) : bijection continue entre la
 * sphère unité `S²` et le carré `[0, 1]²`.
 *
 * Utilisée pour les senseurs `omni` (360°) afin de représenter toutes les
 * directions dans une seule page 2D du Méga-Atlas sans coutures ni 6 passes
 * cubemap.
 *
 * @module gpu/OctahedralMapping
 */

function signNotZero(v) {
  return v >= 0.0 ? 1.0 : -1.0;
}

/**
 * Projette une direction 3D (normalisée ou non) sur `[0, 1]²`.
 *
 * @param {number} x
 * @param {number} y
 * @param {number} z
 * @param {Float32Array} [out] Tampon de sortie optionnel (longueur >= 2).
 * @returns {Float32Array} Coordonnées `(u, v)` dans `[0, 1]²`.
 */
export function octEncode(x, y, z, out = new Float32Array(2)) {
  const l1 = Math.abs(x) + Math.abs(y) + Math.abs(z);
  if (!(l1 > 0.0)) {
    out[0] = 0.5;
    out[1] = 0.5;
    return out;
  }
  let px = x / l1;
  let py = y / l1;
  if (z < 0.0) {
    const ox = (1.0 - Math.abs(py)) * signNotZero(px);
    const oy = (1.0 - Math.abs(px)) * signNotZero(py);
    px = ox;
    py = oy;
  }
  out[0] = px * 0.5 + 0.5;
  out[1] = py * 0.5 + 0.5;
  return out;
}

/**
 * Décode des coordonnées octaédriques `(u, v) ∈ [0, 1]²` en vecteur unitaire.
 *
 * @param {number} u
 * @param {number} v
 * @param {Float32Array} [out] Tampon de sortie optionnel (longueur >= 3).
 * @returns {Float32Array} Direction unitaire `(x, y, z)`.
 */
export function octDecode(u, v, out = new Float32Array(3)) {
  let px = u * 2.0 - 1.0;
  let py = v * 2.0 - 1.0;
  const pz = 1.0 - Math.abs(px) - Math.abs(py);
  if (pz < 0.0) {
    const ox = (1.0 - Math.abs(py)) * signNotZero(px);
    const oy = (1.0 - Math.abs(px)) * signNotZero(py);
    px = ox;
    py = oy;
  }
  const len = Math.hypot(px, py, pz);
  if (len > 0.0) {
    out[0] = px / len;
    out[1] = py / len;
    out[2] = pz / len;
  } else {
    out[0] = 0.0;
    out[1] = 0.0;
    out[2] = 1.0;
  }
  return out;
}

/**
 * Implémentation WGSL alignée bit-à-bit sur `octEncode` / `octDecode`.
 */
export const OCTAHEDRAL_WGSL = /* wgsl */ `
fn oct_sign_not_zero(v: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(select(-1.0, 1.0, v.x >= 0.0), select(-1.0, 1.0, v.y >= 0.0));
}

fn oct_encode(dir: vec3<f32>) -> vec2<f32> {
  let l1 = abs(dir.x) + abs(dir.y) + abs(dir.z);
  if (l1 <= 0.0) {
    return vec2<f32>(0.5, 0.5);
  }
  var p = dir.xy / l1;
  if (dir.z < 0.0) {
    p = (1.0 - abs(p.yx)) * oct_sign_not_zero(p);
  }
  return p * 0.5 + 0.5;
}

fn oct_decode(uv: vec2<f32>) -> vec3<f32> {
  var p = uv * 2.0 - 1.0;
  let z = 1.0 - abs(p.x) - abs(p.y);
  if (z < 0.0) {
    p = (1.0 - abs(p.yx)) * oct_sign_not_zero(p);
  }
  return normalize(vec3<f32>(p.x, p.y, z));
}
`;

/**
 * Implémentation GLSL ES 300 alignée bit-à-bit sur `octEncode` / `octDecode`.
 */
export const OCTAHEDRAL_GLSL = /* glsl */ `
highp vec2 oct_sign_not_zero(highp vec2 v) {
  return vec2(v.x >= 0.0 ? 1.0 : -1.0, v.y >= 0.0 ? 1.0 : -1.0);
}

highp vec2 oct_encode(highp vec3 dir) {
  highp float l1 = abs(dir.x) + abs(dir.y) + abs(dir.z);
  if (l1 <= 0.0) {
    return vec2(0.5, 0.5);
  }
  highp vec2 p = dir.xy / l1;
  if (dir.z < 0.0) {
    p = (1.0 - abs(p.yx)) * oct_sign_not_zero(p);
  }
  return p * 0.5 + 0.5;
}

highp vec3 oct_decode(highp vec2 uv) {
  highp vec2 p = uv * 2.0 - 1.0;
  highp float z = 1.0 - abs(p.x) - abs(p.y);
  if (z < 0.0) {
    p = (1.0 - abs(p.yx)) * oct_sign_not_zero(p);
  }
  return normalize(vec3(p.x, p.y, z));
}
`;
