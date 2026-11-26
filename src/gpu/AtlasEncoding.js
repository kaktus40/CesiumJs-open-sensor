/**
 * Encodage canonique `RGBA8` des texels du Méga-Atlas 2D de visibilité.
 *
 * Format (4 octets/texel, compatible 100 % WebGL2 / WebGPU / OffscreenCanvas) :
 * - `R`, `G`, `B` : distance normalisée sur 24 bits entiers (`0..16 777 215`),
 *   précision < 6 mm à 100 km.
 * - `A` (8 bits) :
 *   - bit 7 (`0x80`) : `valid` (texel calculé) ;
 *   - bit 6 (`0x40`) : `inPattern` (direction dans le motif du senseur) ;
 *   - bits 2..0 (`0x07`) : `occludedKind` (famille du premier occulteur).
 *
 * @module gpu/AtlasEncoding
 */

export const OCCLUDED_KIND = Object.freeze({
  NONE: 0,
  ELLIPSOID: 1,
  ENTITY: 2,
  TERRAIN: 3,
  TILES3D: 4,
});

export const ATLAS_MAX_DISTANCE_INT = 16777215; // 2^24 - 1
export const ATLAS_FLAG_VALID = 0x80;
export const ATLAS_FLAG_IN_PATTERN = 0x40;
export const ATLAS_KIND_MASK = 0x07;

/**
 * Encode un texel d'atlas en 4 octets `RGBA8`.
 *
 * @param {number} distance Distance de premier hit en mètres (ou `maxDistance`
 *   si dégagé).
 * @param {number} maxDistance Portée de normalisation (> 0).
 * @param {object} [flags]
 * @param {boolean} [flags.valid=true]
 * @param {boolean} [flags.inPattern=true]
 * @param {number} [flags.occludedKind=OCCLUDED_KIND.NONE]
 * @param {Uint8Array} [out] Tampon cible optionnel.
 * @param {number} [offset=0] Décalage en octets dans `out`.
 * @returns {Uint8Array}
 */
export function encodeAtlasTexel(
  distance,
  maxDistance,
  flags = {},
  out = new Uint8Array(4),
  offset = 0,
) {
  const valid = flags.valid !== false;
  const inPattern = flags.inPattern !== false;
  const kind = (flags.occludedKind ?? OCCLUDED_KIND.NONE) & ATLAS_KIND_MASK;

  let ratio = 1.0;
  if (Number.isFinite(maxDistance) && maxDistance > 0.0) {
    if (Number.isFinite(distance)) {
      ratio = Math.max(0.0, Math.min(1.0, distance / maxDistance));
    }
  } else {
    ratio = 0.0;
  }

  const q = Math.round(ratio * ATLAS_MAX_DISTANCE_INT);
  out[offset] = (q >>> 16) & 0xff;
  out[offset + 1] = (q >>> 8) & 0xff;
  out[offset + 2] = q & 0xff;
  out[offset + 3] =
    (valid ? ATLAS_FLAG_VALID : 0) |
    (inPattern ? ATLAS_FLAG_IN_PATTERN : 0) |
    kind;
  return out;
}

/**
 * Décode 4 octets `RGBA8` d'atlas en métriques de visibilité.
 *
 * @param {number} r Octet rouge `0..255`.
 * @param {number} g Octet vert `0..255`.
 * @param {number} b Octet bleu `0..255`.
 * @param {number} a Octet alpha `0..255`.
 * @param {number} maxDistance Portée de normalisation (> 0).
 * @returns {object} Métriques `{ distance, normalizedDistance, valid, inPattern, occludedKind }`.
 */
export function decodeAtlasTexel(r, g, b, a, maxDistance) {
  const q = ((r & 0xff) << 16) | ((g & 0xff) << 8) | (b & 0xff);
  const normalizedDistance = q / ATLAS_MAX_DISTANCE_INT;
  const distance =
    Number.isFinite(maxDistance) && maxDistance > 0.0
      ? normalizedDistance * maxDistance
      : 0.0;
  const aByte = a & 0xff;
  return {
    distance,
    normalizedDistance,
    valid: (aByte & ATLAS_FLAG_VALID) !== 0,
    inPattern: (aByte & ATLAS_FLAG_IN_PATTERN) !== 0,
    occludedKind: aByte & ATLAS_KIND_MASK,
  };
}

/**
 * Fonctions WGSL strictement alignées sur `encodeAtlasTexel` / `decodeAtlasTexel`.
 */
export const ATLAS_ENCODING_WGSL = /* wgsl */ `
const ATLAS_MAX_DIST_INT: f32 = 16777215.0;

fn encode_atlas_rgba8(
  distance: f32,
  max_distance: f32,
  valid: bool,
  in_pattern: bool,
  occluded_kind: u32
) -> vec4<f32> {
  let ratio = select(0.0, clamp(distance / max_distance, 0.0, 1.0), max_distance > 0.0);
  let q = min(16777215u, u32(round(ratio * ATLAS_MAX_DIST_INT)));
  let r = f32((q >> 16u) & 255u) / 255.0;
  let g = f32((q >> 8u) & 255u) / 255.0;
  let b = f32(q & 255u) / 255.0;
  let a_u = (select(0u, 128u, valid) | select(0u, 64u, in_pattern) | (occluded_kind & 7u));
  return vec4<f32>(r, g, b, f32(a_u) / 255.0);
}

struct AtlasTexel {
  distance: f32,
  normalized_distance: f32,
  valid: bool,
  in_pattern: bool,
  occluded_kind: u32,
};

fn decode_atlas_rgba8(texel: vec4<f32>, max_distance: f32) -> AtlasTexel {
  let r = u32(round(clamp(texel.r, 0.0, 1.0) * 255.0));
  let g = u32(round(clamp(texel.g, 0.0, 1.0) * 255.0));
  let b = u32(round(clamp(texel.b, 0.0, 1.0) * 255.0));
  let a = u32(round(clamp(texel.a, 0.0, 1.0) * 255.0));
  let q = (r << 16u) | (g << 8u) | b;
  let norm = f32(q) / ATLAS_MAX_DIST_INT;
  return AtlasTexel(
    norm * max_distance,
    norm,
    (a & 128u) != 0u,
    (a & 64u) != 0u,
    a & 7u
  );
}
`;

/**
 * Fonctions GLSL ES 300 strictement alignées sur `encodeAtlasTexel` / `decodeAtlasTexel`.
 */
export const ATLAS_ENCODING_GLSL = /* glsl */ `
const highp float ATLAS_MAX_DIST_INT = 16777215.0;

highp vec4 encode_atlas_rgba8(
  highp float distanceVal,
  highp float maxDistance,
  bool isValid,
  bool inPattern,
  uint occludedKind
) {
  highp float ratio = maxDistance > 0.0
    ? clamp(distanceVal / maxDistance, 0.0, 1.0)
    : 0.0;
  // En float32, 16777215.0 + 0.5 arrondit à 16777216.0 (0x01000000) : borner à 16777215u
  // empêche le débordement silencieux vers (R=0, G=0, B=0) à ratio == 1.0.
  uint q = min(16777215u, uint(floor(ratio * ATLAS_MAX_DIST_INT + 0.5)));
  highp float r = float((q >> 16u) & 255u) / 255.0;
  highp float g = float((q >> 8u) & 255u) / 255.0;
  highp float b = float(q & 255u) / 255.0;
  uint a_u = (isValid ? 128u : 0u) | (inPattern ? 64u : 0u) | (occludedKind & 7u);
  return vec4(r, g, b, float(a_u) / 255.0);
}

struct AtlasTexel {
  highp float distance;
  highp float normalizedDistance;
  bool valid;
  bool inPattern;
  uint occludedKind;
};

AtlasTexel decode_atlas_rgba8(highp vec4 texel, highp float maxDistance) {
  uint r = uint(floor(clamp(texel.r, 0.0, 1.0) * 255.0 + 0.5));
  uint g = uint(floor(clamp(texel.g, 0.0, 1.0) * 255.0 + 0.5));
  uint b = uint(floor(clamp(texel.b, 0.0, 1.0) * 255.0 + 0.5));
  uint a = uint(floor(clamp(texel.a, 0.0, 1.0) * 255.0 + 0.5));
  uint q = (r << 16u) | (g << 8u) | b;
  highp float norm = float(q) / ATLAS_MAX_DIST_INT;
  AtlasTexel res;
  res.normalizedDistance = norm;
  res.distance = norm * maxDistance;
  res.valid = (a & 128u) != 0u;
  res.inPattern = (a & 64u) != 0u;
  res.occludedKind = a & 7u;
  return res;
}
`;
