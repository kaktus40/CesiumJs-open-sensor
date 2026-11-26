/**
 * Précision géospatiale sur GPU : repère local RTC (Relative-To-Center) et
 * émulation Double-Float (`DF64` = paire `(hi, lo)` de `float32`).
 *
 * Les fonctions JS utilisent explicitement `Math.fround` afin de reproduire
 * fidèlement l'arithmétique `f32` des shaders WGSL (`df64.wgsl.js`) et GLSL ES
 * 300 (`df64.glsl.js`) et servir d'oracle exact.
 *
 * @module gpu/PrecisionRtcDf64
 */

const VELTKAMP_SPLIT_F32 = 4097.0; // 2^12 + 1 pour binary32 (24 bits)

/**
 * Découpe un `Float64` JS en paire `(hi, lo)` de `float32` telle que
 * `hi + lo ≈ value` avec ~48 bits de mantisse effective.
 *
 * @param {number} value Valeur `Float64`.
 * @returns {{hi: number, lo: number}}
 */
export function splitFloat64(value) {
  const hi = Math.fround(value);
  const lo = Math.fround(value - hi);
  return { hi, lo };
}

/**
 * Recompose une paire `(hi, lo)` en `Float64`.
 *
 * @param {number} hi Partie haute `float32`.
 * @param {number} lo Partie basse `float32`.
 * @returns {number}
 */
export function joinDf64(hi, lo) {
  return hi + lo;
}

/**
 * Découpe un vecteur 3D `{x, y, z}` en deux `Float32Array(3)` `(hi, lo)`.
 *
 * @param {{x: number, y: number, z: number}} vec Vecteur ECEF `Float64`.
 * @param {Float32Array} [outHi] Tampon de sortie optionnel (longueur ≥ 3).
 * @param {Float32Array} [outLo] Tampon de sortie optionnel (longueur ≥ 3).
 * @returns {{hi: Float32Array, lo: Float32Array}}
 */
export function splitVec3(
  vec,
  outHi = new Float32Array(3),
  outLo = new Float32Array(3),
) {
  const sx = splitFloat64(vec.x);
  const sy = splitFloat64(vec.y);
  const sz = splitFloat64(vec.z);
  outHi[0] = sx.hi;
  outHi[1] = sy.hi;
  outHi[2] = sz.hi;
  outLo[0] = sx.lo;
  outLo[1] = sy.lo;
  outLo[2] = sz.lo;
  return { hi: outHi, lo: outLo };
}

/**
 * Exprime un point monde `Float64` dans le repère local RTC centré sur `origin`.
 * La soustraction est faite en double précision avant projection en `f32`.
 *
 * @param {{x: number, y: number, z: number}} worldPoint Point ECEF.
 * @param {{x: number, y: number, z: number}} origin Origine du repère RTC.
 * @param {Float32Array} [out] Tampon optionnel de longueur ≥ 3.
 * @returns {Float32Array} Coordonnées locales `f32`.
 */
export function toRtcLocal(worldPoint, origin, out = new Float32Array(3)) {
  out[0] = Math.fround(worldPoint.x - origin.x);
  out[1] = Math.fround(worldPoint.y - origin.y);
  out[2] = Math.fround(worldPoint.z - origin.z);
  return out;
}

/**
 * Somme exacte sans erreur de Knuth (`TwoSum`) en arithmétique `float32`.
 *
 * @param {number} a
 * @param {number} b
 * @returns {{hi: number, lo: number}}
 */
export function df64TwoSum(a, b) {
  const af = Math.fround(a);
  const bf = Math.fround(b);
  const s = Math.fround(af + bf);
  const bb = Math.fround(s - af);
  const e = Math.fround(
    Math.fround(af - Math.fround(s - bb)) + Math.fround(bf - bb),
  );
  return { hi: s, lo: e };
}

/**
 * Somme rapide (`QuickTwoSum`) supposant `|a| >= |b|`.
 *
 * @param {number} a
 * @param {number} b
 * @returns {{hi: number, lo: number}}
 */
export function df64QuickTwoSum(a, b) {
  const af = Math.fround(a);
  const bf = Math.fround(b);
  const s = Math.fround(af + bf);
  const e = Math.fround(bf - Math.fround(s - af));
  return { hi: s, lo: e };
}

/**
 * Produit exact (`TwoProd` de Dekker/Veltkamp) en arithmétique `float32`.
 *
 * @param {number} a
 * @param {number} b
 * @returns {{hi: number, lo: number}}
 */
export function df64TwoProd(a, b) {
  const af = Math.fround(a);
  const bf = Math.fround(b);
  const p = Math.fround(af * bf);

  const ca = Math.fround(VELTKAMP_SPLIT_F32 * af);
  const aHi = Math.fround(ca - Math.fround(ca - af));
  const aLo = Math.fround(af - aHi);

  const cb = Math.fround(VELTKAMP_SPLIT_F32 * bf);
  const bHi = Math.fround(cb - Math.fround(cb - bf));
  const bLo = Math.fround(bf - bHi);

  const err = Math.fround(
    Math.fround(
      Math.fround(Math.fround(aHi * bHi) - p) +
        Math.fround(aHi * bLo) +
        Math.fround(aLo * bHi),
    ) + Math.fround(aLo * bLo),
  );
  return { hi: p, lo: err };
}

/**
 * Addition `DF64` (`a + b`).
 *
 * @param {{hi: number, lo: number}} a
 * @param {{hi: number, lo: number}} b
 * @returns {{hi: number, lo: number}}
 */
export function df64Add(a, b) {
  const s = df64TwoSum(a.hi, b.hi);
  const t = df64TwoSum(a.lo, b.lo);
  const c = Math.fround(s.lo + t.hi);
  const v = df64QuickTwoSum(s.hi, c);
  const w = Math.fround(t.lo + v.lo);
  return df64QuickTwoSum(v.hi, w);
}

/**
 * Soustraction `DF64` (`a - b`).
 *
 * @param {{hi: number, lo: number}} a
 * @param {{hi: number, lo: number}} b
 * @returns {{hi: number, lo: number}}
 */
export function df64Sub(a, b) {
  return df64Add(a, { hi: Math.fround(-b.hi), lo: Math.fround(-b.lo) });
}

/**
 * Multiplication `DF64` (`a * b`).
 *
 * @param {{hi: number, lo: number}} a
 * @param {{hi: number, lo: number}} b
 * @returns {{hi: number, lo: number}}
 */
export function df64Mul(a, b) {
  const p = df64TwoProd(a.hi, b.hi);
  const cross = Math.fround(
    Math.fround(a.hi * b.lo) + Math.fround(a.lo * b.hi),
  );
  return df64QuickTwoSum(p.hi, Math.fround(p.lo + cross));
}

/**
 * Produit scalaire 3D `DF64` entre deux vecteurs décomposés `(hi, lo)`.
 *
 * @param {{hi: Float32Array, lo: Float32Array}} a
 * @param {{hi: Float32Array, lo: Float32Array}} b
 * @returns {{hi: number, lo: number}}
 */
export function df64Dot3(a, b) {
  const px = df64Mul(
    { hi: a.hi[0], lo: a.lo[0] },
    { hi: b.hi[0], lo: b.lo[0] },
  );
  const py = df64Mul(
    { hi: a.hi[1], lo: a.lo[1] },
    { hi: b.hi[1], lo: b.lo[1] },
  );
  const pz = df64Mul(
    { hi: a.hi[2], lo: a.lo[2] },
    { hi: b.hi[2], lo: b.lo[2] },
  );
  return df64Add(df64Add(px, py), pz);
}
