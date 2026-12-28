/**
 * Versioned, symmetric GLSL + WGSL + CPU shader hook contract for custom
 * scalar field laws (`WEIGHTED_MAX` / `WEIGHTED_SUM`, `SensorDeferredStage`,
 * and `SensorManager.evaluateScalarFieldGrid`).
 *
 * Enforces that any caller providing a `customField` hook supplies **both**
 * `glsl` (WebGL2) and `wgsl` (WebGPU) implementations so `backend: "auto"`
 * never breaks or silently diverges across backends.
 *
 * @module render/FieldHookContract
 */

/**
 * Current version of the `OpenSensorFieldSample` shader struct contract.
 * @type {number}
 */
export const OPEN_SENSOR_FIELD_CONTRACT_VERSION = 2;

/**
 * GLSL ES 3.00 struct passed to `float evaluateCustomField(OpenSensorFieldSample s)`.
 */
export const OPEN_SENSOR_FIELD_SAMPLE_GLSL = /* glsl */ `
struct OpenSensorFieldSample {
  float dist;                  // Euclidean distance from sensor origin to target (m, > 0)
  float maxDist;               // Sensor maximum range zMax (m, > 0)
  vec3 localDir;               // Unit direction in sensor-local frame (+Z = boresight)
  vec2 localUv;                // Normalized pattern/atlas UV in [0, 1]^2
  float azimuthRad;            // Local azimuth atan(localDir.y, localDir.x) in [-pi, pi]
  float elevationRad;          // Local elevation asin(localDir.z) in [-pi/2, pi/2]
  bool visible;                // True when unoccluded (dist <= occluderDist + bias)
  uint occludedKind;           // 0=none, 1=ellipsoid, 2=entity, 3=terrain, 4=tiles3d
  float occluderDist;          // Atlas distance to first occluder (m, maxDist if clear)
  float weight;                // Sensor weight (Texel 10 .x)
  float falloffExponent;       // Sensor falloffExponent (Texel 10 .y)
  float falloffRefDist;        // Sensor falloffRefDist in meters (Texel 10 .z)
  float occludedTransmission;  // Sensor occludedTransmission (Texel 10 .w)
  float angularFalloff;        // Sensor angularFalloff (Texel 11 .x)
  float mediaAttenuationPerMeter; // Beer-Lambert media attenuation (m^-1, Texel 11 .y)
  float userData;              // Generic per-sensor user scalar 1 (Texel 11 .z)
  float userData2;             // Generic per-sensor user scalar 2 (Texel 11 .w)
  vec4 fieldParams;            // Global runtime user parameters (SensorManager.fieldParams)
  int falloffScale;            // 0 = power law, 1 = log10 scale
  float shadowDepthM;          // Penetration depth behind first occluder (m, 0 if visible)
  float grazingAngleRad;       // Angle from target ray up to horizon crest (rad, 0 if visible)
  float shadowClearanceM;      // Vertical drop below grazing horizon ray at dist (m, 0 if visible)
  float mediaPathLength;       // Traversed thickness through secondary attenuationGrid (m)
};
`;

/**
 * WGSL struct passed to `fn evaluateCustomField(s: OpenSensorFieldSample) -> f32`.
 */
export const OPEN_SENSOR_FIELD_SAMPLE_WGSL = /* wgsl */ `
struct OpenSensorFieldSample {
  dist: f32,                   // Euclidean distance from sensor origin to target (m, > 0)
  maxDist: f32,                // Sensor maximum range zMax (m, > 0)
  localDir: vec3<f32>,         // Unit direction in sensor-local frame (+Z = boresight)
  localUv: vec2<f32>,          // Normalized pattern/atlas UV in [0, 1]^2
  azimuthRad: f32,             // Local azimuth atan2(localDir.y, localDir.x) in [-pi, pi]
  elevationRad: f32,           // Local elevation asin(localDir.z) in [-pi/2, pi/2]
  visible: bool,               // True when unoccluded (dist <= occluderDist + bias)
  occludedKind: u32,           // 0=none, 1=ellipsoid, 2=entity, 3=terrain, 4=tiles3d
  occluderDist: f32,           // Atlas distance to first occluder (m, maxDist if clear)
  weight: f32,                 // Sensor weight (Texel 10 .x)
  falloffExponent: f32,        // Sensor falloffExponent (Texel 10 .y)
  falloffRefDist: f32,         // Sensor falloffRefDist in meters (Texel 10 .z)
  occludedTransmission: f32,   // Sensor occludedTransmission (Texel 10 .w)
  angularFalloff: f32,         // Sensor angularFalloff (Texel 11 .x)
  mediaAttenuationPerMeter: f32, // Beer-Lambert media attenuation (m^-1, Texel 11 .y)
  userData: f32,               // Generic per-sensor user scalar 1 (Texel 11 .z)
  userData2: f32,              // Generic per-sensor user scalar 2 (Texel 11 .w)
  fieldParams: vec4<f32>,      // Global runtime user parameters (SensorManager.fieldParams)
  falloffScale: i32,           // 0 = power law, 1 = log10 scale
  shadowDepthM: f32,           // Penetration depth behind first occluder (m, 0 if visible)
  grazingAngleRad: f32,        // Angle from target ray up to horizon crest (rad, 0 if visible)
  shadowClearanceM: f32,       // Vertical drop below grazing horizon ray at dist (m, 0 if visible)
  mediaPathLength: f32,        // Traversed thickness through secondary attenuationGrid (m)
};
`;

/**
 * Default built-in GLSL implementation of `evaluateCustomField` (used when no
 * custom hook is provided).
 */
export const DEFAULT_FIELD_EVALUATOR_GLSL = /* glsl */ `
float evaluateCustomField(OpenSensorFieldSample s) {
  float lobeEdge = 1.0;
  float lobeGain = 1.0;
  if (s.angularFalloff > 0.0) {
    float radialNorm = clamp(length((s.localUv - vec2(0.5)) * 2.0), 0.0, 1.0);
    lobeEdge = clamp(1.0 - radialNorm * radialNorm, 0.0, 1.0);
    lobeGain = pow(lobeEdge, s.angularFalloff);
  }
  float safeDist = max(s.dist, 1e-3);
  float refDist = max(1e-3, s.falloffRefDist);
  float expVal = max(0.0, s.falloffExponent);
  if (s.falloffScale == 1) {
    float ratio = max(safeDist, refDist) / refDist;
    float c = s.weight - expVal * (log(ratio) / 2.302585092994046);
    if (s.angularFalloff > 0.0) {
      c += 10.0 * s.angularFalloff * (log(max(lobeEdge, 1e-4)) / 2.302585092994046);
    }
    if (!s.visible) {
      c -= max(0.0, s.occludedTransmission);
    }
    if (s.mediaAttenuationPerMeter > 0.0 && s.mediaPathLength > 0.0) {
      c -= 4.342944819032518 * s.mediaAttenuationPerMeter * s.mediaPathLength;
    }
    return c;
  }
  float denom = 1.0 + pow(safeDist / refDist, expVal);
  float c = (s.weight * lobeGain) / max(denom, 1e-6);
  if (!s.visible) {
    c *= clamp(s.occludedTransmission, 0.0, 1.0);
  }
  if (s.mediaAttenuationPerMeter > 0.0 && s.mediaPathLength > 0.0) {
    c *= exp(-s.mediaAttenuationPerMeter * s.mediaPathLength);
  }
  return c;
}
`;

/**
 * Default built-in WGSL implementation of `evaluateCustomField`.
 */
export const DEFAULT_FIELD_EVALUATOR_WGSL = /* wgsl */ `
fn evaluateCustomField(s: OpenSensorFieldSample) -> f32 {
  var lobeEdge: f32 = 1.0;
  var lobeGain: f32 = 1.0;
  if (s.angularFalloff > 0.0) {
    let radialNorm = clamp(length((s.localUv - vec2<f32>(0.5)) * 2.0), 0.0, 1.0);
    lobeEdge = clamp(1.0 - radialNorm * radialNorm, 0.0, 1.0);
    lobeGain = pow(lobeEdge, s.angularFalloff);
  }
  let safeDist = max(s.dist, 1e-3);
  let refDist = max(1e-3, s.falloffRefDist);
  let expVal = max(0.0, s.falloffExponent);
  if (s.falloffScale == 1) {
    let ratio = max(safeDist, refDist) / refDist;
    var c = s.weight - expVal * (log(ratio) / 2.302585092994046);
    if (s.angularFalloff > 0.0) {
      c += 10.0 * s.angularFalloff * (log(max(lobeEdge, 1e-4)) / 2.302585092994046);
    }
    if (!s.visible) {
      c -= max(0.0, s.occludedTransmission);
    }
    if (s.mediaAttenuationPerMeter > 0.0 && s.mediaPathLength > 0.0) {
      c -= 4.342944819032518 * s.mediaAttenuationPerMeter * s.mediaPathLength;
    }
    return c;
  }
  let denom = 1.0 + pow(safeDist / refDist, expVal);
  var c = (s.weight * lobeGain) / max(denom, 1e-6);
  if (!s.visible) {
    c *= clamp(s.occludedTransmission, 0.0, 1.0);
  }
  if (s.mediaAttenuationPerMeter > 0.0 && s.mediaPathLength > 0.0) {
    c *= exp(-s.mediaAttenuationPerMeter * s.mediaPathLength);
  }
  return c;
}
`;

/**
 * Validates a `customField` hook object, enforcing symmetry between GLSL
 * (WebGL2) and WGSL (WebGPU) so `backend: "auto"` remains portable.
 *
 * @param {object|null|undefined} customField
 * @returns {{glsl: string, wgsl: string, cpu: Function|null}|null}
 */
export function validateCustomFieldHook(customField) {
  if (customField === null || customField === undefined) {
    return null;
  }
  if (typeof customField !== "object") {
    throw new Error(
      "customField must be an object with both `glsl` and `wgsl` strings.",
    );
  }
  const hasGlsl =
    typeof customField.glsl === "string" && customField.glsl.trim().length > 0;
  const hasWgsl =
    typeof customField.wgsl === "string" && customField.wgsl.trim().length > 0;
  if (!hasGlsl || !hasWgsl) {
    throw new Error(
      "customField requires BOTH `glsl` (WebGL2) and `wgsl` (WebGPU) implementations defining `evaluateCustomField(OpenSensorFieldSample)` to preserve `backend: 'auto'` parity.",
    );
  }
  if (!/\bevaluateCustomField\s*\(/.test(customField.glsl)) {
    throw new Error(
      "customField.glsl must define `float evaluateCustomField(OpenSensorFieldSample s)`.",
    );
  }
  if (!/\bfn\s+evaluateCustomField\s*\(/.test(customField.wgsl)) {
    throw new Error(
      "customField.wgsl must define `fn evaluateCustomField(s: OpenSensorFieldSample) -> f32`.",
    );
  }
  const cpu = typeof customField.cpu === "function" ? customField.cpu : null;
  return {
    glsl: customField.glsl,
    wgsl: customField.wgsl,
    cpu,
  };
}

/**
 * Evaluates the default built-in scalar field contribution on CPU (exact parity
 * with `DEFAULT_FIELD_EVALUATOR_GLSL` / `DEFAULT_FIELD_EVALUATOR_WGSL`).
 *
 * @param {object} s `OpenSensorFieldSample` object.
 * @returns {number}
 */
export function evaluateDefaultFieldCpu(s) {
  let lobeEdge = 1.0;
  let lobeGain = 1.0;
  if (s.angularFalloff > 0.0) {
    const du = (s.localUv[0] - 0.5) * 2.0;
    const dv = (s.localUv[1] - 0.5) * 2.0;
    const radialNorm = Math.min(1.0, Math.hypot(du, dv));
    lobeEdge = Math.max(0.0, Math.min(1.0, 1.0 - radialNorm * radialNorm));
    lobeGain = Math.pow(lobeEdge, s.angularFalloff);
  }
  const safeDist = Math.max(s.dist, 1e-3);
  const refDist = Math.max(1e-3, s.falloffRefDist);
  const expVal = Math.max(0.0, s.falloffExponent);
  if (s.falloffScale === 1) {
    const ratio = Math.max(safeDist, refDist) / refDist;
    let c = s.weight - expVal * Math.log10(ratio);
    if (s.angularFalloff > 0.0) {
      c += 10.0 * s.angularFalloff * Math.log10(Math.max(lobeEdge, 1e-4));
    }
    if (!s.visible) {
      c -= Math.max(0.0, s.occludedTransmission);
    }
    if (s.mediaAttenuationPerMeter > 0.0 && s.mediaPathLength > 0.0) {
      c -= 4.342944819032518 * s.mediaAttenuationPerMeter * s.mediaPathLength;
    }
    return c;
  }
  const denom = 1.0 + Math.pow(safeDist / refDist, expVal);
  let c = (s.weight * lobeGain) / Math.max(denom, 1e-6);
  if (!s.visible) {
    c *= Math.max(0.0, Math.min(1.0, s.occludedTransmission));
  }
  if (s.mediaAttenuationPerMeter > 0.0 && s.mediaPathLength > 0.0) {
    c *= Math.exp(-s.mediaAttenuationPerMeter * s.mediaPathLength);
  }
  return c;
}
