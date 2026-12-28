/**
 * GLSL ES 3.00 and WGSL compute shaders for `evaluateScalarFieldGrid()`.
 *
 * Extracted from `ScalarFieldGrid.js` for modularity (< 600 lines per module)
 * and shared reuse of `ATLAS_ENCODING_GLSL`, `OCTAHEDRAL_GLSL`,
 * `SAMPLE_GAIN_LUT_GLSL`, and `FieldHookContract`.
 *
 * @module gpu/shaders/scalarFieldGrid.shaders
 */

import {
  DEFAULT_FIELD_EVALUATOR_GLSL,
  DEFAULT_FIELD_EVALUATOR_WGSL,
  OPEN_SENSOR_FIELD_SAMPLE_GLSL,
  OPEN_SENSOR_FIELD_SAMPLE_WGSL,
} from "../../render/FieldHookContract.js";
import { ATLAS_ENCODING_GLSL } from "../AtlasEncoding.js";
import { SAMPLE_GAIN_LUT_GLSL } from "../GainLutTexture.js";
import { OCTAHEDRAL_GLSL } from "../OctahedralMapping.js";

export const GRID_VERT_GLSL = /* glsl */ `#version 300 es
precision highp float;
out vec2 v_uv;
void main() {
  vec2 pos = vec2(
    (gl_VertexID == 1) ? 3.0 : -1.0,
    (gl_VertexID == 2) ? 3.0 : -1.0
  );
  v_uv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

export function buildGridFragGlsl(maxSensors, customField) {
  const cap = Math.max(1, Math.min(512, Math.floor(maxSensors || 64)));
  const contractBlock = `${OPEN_SENSOR_FIELD_SAMPLE_GLSL}\n${
    customField ? customField.glsl : DEFAULT_FIELD_EVALUATOR_GLSL
  }`;
  return /* glsl */ `#version 300 es
precision highp float;
precision highp int;

in vec2 v_uv;
out vec4 out_val;

uniform sampler2D u_atlasTex;
uniform sampler2D u_metadataTex;
uniform sampler2D u_terrainTex;
uniform sampler2D u_gainLutTex;
uniform sampler2D u_attenuationTex;
uniform int u_hasTerrain;
uniform vec4 u_terrainRect;   // west, south, east, north (rad)
uniform int u_hasAttenuation;
uniform vec4 u_attenuationRect; // west, south, east, north (rad)
uniform int u_attenuationSteps;
uniform vec4 u_gridRect;      // west, south, east, north (rad)
uniform float u_heightAboveGroundM;
uniform int u_sensorCount;
uniform int u_mode;           // 0=weightedMax, 1=weightedSum, 2=coverageCount
uniform int u_falloffScale;   // 0=power, 1=log
uniform float u_atlasTexelSize;
uniform vec3 u_rtcCenterHi;
uniform vec3 u_rtcCenterLo;
uniform vec4 u_rtcGeo;        // lon0, lat0, halfLonSpan, halfLatSpan (rad)
uniform vec4 u_rtcTrig;       // sinLat0, cosLat0, sinLon0, cosLon0
uniform vec2 u_rtcN0;         // n0Hi, n0Lo (m)
uniform vec4 u_fieldParams;   // global runtime user parameters
uniform int u_hasPolyMask;
uniform sampler2D u_polyMaskTex;

${OCTAHEDRAL_GLSL}
${ATLAS_ENCODING_GLSL}
${contractBlock}
${SAMPLE_GAIN_LUT_GLSL}

float wrapAngleNear(float a, float minA, float spanA) {
  float d = mod(a - minA, 6.283185307179586);
  if (d < 0.0) d += 6.283185307179586;
  if (d > spanA && spanA < 6.283185307179586 - 1e-4) {
    float alt = d - 6.283185307179586;
    if (abs(alt) < abs(d - spanA)) return alt;
  }
  return d;
}

vec3 geodeticDeltaRtc(float dLon, float dLat, float h) {
  float sinLat0 = u_rtcTrig.x;
  float cosLat0 = u_rtcTrig.y;
  float sinLon0 = u_rtcTrig.z;
  float cosLon0 = u_rtcTrig.w;
  float sHalfLat = sin(0.5 * dLat);
  float sHalfLon = sin(0.5 * dLon);
  float dSinLat = -2.0 * sHalfLat * sHalfLat * sinLat0 + sin(dLat) * cosLat0;
  float dCosLat = -2.0 * sHalfLat * sHalfLat * cosLat0 - sin(dLat) * sinLat0;
  float dSinLon = -2.0 * sHalfLon * sHalfLon * sinLon0 + sin(dLon) * cosLon0;
  float dCosLon = -2.0 * sHalfLon * sHalfLon * cosLon0 - sin(dLon) * sinLon0;

  float sinLat = sinLat0 + dSinLat;
  float cosLat = cosLat0 + dCosLat;
  float e2 = 0.0066943799901413165;
  float n = 6378137.0 / sqrt(1.0 - e2 * sinLat * sinLat);
  float dn = (n - u_rtcN0.x) - u_rtcN0.y;
  float rXY0 = u_rtcN0.x * cosLat0;
  float dRxy = (dn + h) * cosLat + u_rtcN0.x * dCosLat;
  return vec3(
    rXY0 * dCosLon + dRxy * cosLon0 + dRxy * dCosLon,
    rXY0 * dSinLon + dRxy * sinLon0 + dRxy * dSinLon,
    (dn * (1.0 - e2) + h) * sinLat + (u_rtcN0.x * (1.0 - e2)) * dSinLat
  );
}

float sampleFieldGridBilinear(sampler2D tex, vec4 rect, float lon, float lat) {
  float tu = (lon - rect.x) / max(1e-9, rect.z - rect.x);
  float tv = (lat - rect.y) / max(1e-9, rect.w - rect.y);
  if (tu < 0.0 || tu > 1.0 || tv < 0.0 || tv > 1.0) {
    return -1e20;
  }
  ivec2 tSize = textureSize(tex, 0);
  vec2 fxy = vec2(tu * float(tSize.x) - 0.5, tv * float(tSize.y) - 0.5);
  ivec2 i0 = clamp(ivec2(floor(fxy)), ivec2(0), tSize - ivec2(1));
  ivec2 i1 = min(tSize - ivec2(1), i0 + ivec2(1));
  vec2 frac = clamp(fxy - vec2(i0), vec2(0.0), vec2(1.0));
  float h00 = texelFetch(tex, i0, 0).r;
  float h10 = texelFetch(tex, ivec2(i1.x, i0.y), 0).r;
  float h01 = texelFetch(tex, ivec2(i0.x, i1.y), 0).r;
  float h11 = texelFetch(tex, i1, 0).r;
  float wsum = 0.0;
  float hsum = 0.0;
  if (h00 > -1e15) { float w = (1.0 - frac.x) * (1.0 - frac.y); hsum += h00 * w; wsum += w; }
  if (h10 > -1e15) { float w = frac.x * (1.0 - frac.y); hsum += h10 * w; wsum += w; }
  if (h01 > -1e15) { float w = (1.0 - frac.x) * frac.y; hsum += h01 * w; wsum += w; }
  if (h11 > -1e15) { float w = frac.x * frac.y; hsum += h11 * w; wsum += w; }
  return (wsum > 1e-6) ? (hsum / wsum) : -1e20;
}

vec3 rtcRelToGeodetic(vec3 relRtc) {
  float sinLat0 = u_rtcTrig.x;
  float cosLat0 = u_rtcTrig.y;
  float sinLon0 = u_rtcTrig.z;
  float cosLon0 = u_rtcTrig.w;
  float e2 = 0.0066943799901413165;
  float n0 = u_rtcN0.x + u_rtcN0.y;
  float m0 = n0 * (1.0 - e2) / (1.0 - e2 * sinLat0 * sinLat0);
  float east = -sinLon0 * relRtc.x + cosLon0 * relRtc.y;
  float north = -sinLat0 * cosLon0 * relRtc.x - sinLat0 * sinLon0 * relRtc.y + cosLat0 * relRtc.z;
  float up = cosLat0 * cosLon0 * relRtc.x + cosLat0 * sinLon0 * relRtc.y + sinLat0 * relRtc.z;
  float lon = u_rtcGeo.x + east / max(1.0, n0 * cosLat0);
  float lat = u_rtcGeo.y + north / max(1.0, m0);
  float h = up + 0.5 * (east * east + north * north) / max(1.0, n0);
  return vec3(lon, lat, h);
}

float computeMediaPathLength(vec3 sensorRelRtc, vec3 dirWC, float dist) {
  if (u_hasAttenuation == 0 || dist <= 1e-3) {
    return 0.0;
  }
  int steps = clamp(u_attenuationSteps, 1, 32);
  float stepLen = dist / float(steps);
  float totalLen = 0.0;
  for (int i = 0; i < 32; i++) {
    if (i >= steps) break;
    float t = (float(i) + 0.5) * stepLen;
    vec3 geo = rtcRelToGeodetic(sensorRelRtc + dirWC * t);
    float thick = sampleFieldGridBilinear(u_attenuationTex, u_attenuationRect, geo.x, geo.y);
    if (thick > 0.0) {
      float groundH = 0.0;
      if (u_hasTerrain == 1) {
        float gh = sampleFieldGridBilinear(u_terrainTex, u_terrainRect, geo.x, geo.y);
        if (gh > -1e15) groundH = gh;
      }
      if (geo.z >= groundH - 0.5 && geo.z <= groundH + thick) {
        totalLen += stepLen;
      }
    }
  }
  return totalLen;
}

vec2 computeShadowGrazing(vec4 t2, vec4 t3, bool isOct, vec3 localDir, float dist, float maxDist) {
  float elev0 = asin(clamp(localDir.z, -1.0, 1.0));
  float clk = atan(localDir.y, localDir.x);
  float cosClk = cos(clk);
  float sinClk = sin(clk);
  vec2 pad = vec2(0.5 * u_atlasTexelSize);
  float bias = max(0.75, dist * 0.0025);
  float maxScan = 0.45;
  for (int k = 1; k <= 16; k++) {
    float dAng = (float(k) / 16.0) * maxScan;
    float elev = elev0 + dAng;
    if (elev >= 1.5707) {
      return vec2(dAng, dist * tan(min(dAng, 1.4)));
    }
    vec2 lUv;
    if (isOct) {
      float ce = cos(elev);
      vec3 probeDir = vec3(ce * cosClk, ce * sinClk, sin(elev));
      lUv = oct_encode(probeDir);
    } else {
      float dClk = wrapAngleNear(clk, t3.x, t3.y);
      if (elev > t3.z + t3.w) {
        return vec2(dAng, dist * tan(min(dAng, 1.4)));
      }
      lUv = vec2(
        t3.y > 1e-6 ? clamp(dClk / t3.y, 0.0, 1.0) : 0.5,
        t3.w > 1e-6 ? clamp((elev - t3.z) / t3.w, 0.0, 1.0) : 0.5
      );
    }
    vec2 aUv = clamp(t2.xy + lUv * t2.zw, t2.xy + pad, t2.xy + t2.zw - pad);
    AtlasTexel sTex = decode_atlas_rgba8(texture(u_atlasTex, aUv), maxDist);
    if (!sTex.valid || !sTex.inPattern || dist <= sTex.distance + bias) {
      return vec2(dAng, dist * tan(min(dAng, 1.4)));
    }
  }
  return vec2(maxScan, dist * tan(maxScan));
}

void main() {
  if (u_hasPolyMask == 1) {
    ivec2 cellCoord = ivec2(gl_FragCoord.xy);
    if (texelFetch(u_polyMaskTex, cellCoord, 0).r < 0.002) {
      out_val = vec4(0.0);
      return;
    }
  }
  float dLon = (v_uv.x * 2.0 - 1.0) * u_rtcGeo.z;
  // Row 0 = north (v_uv.y = 0 in FBO flipY=false -> north-to-south)
  float dLat = (1.0 - v_uv.y * 2.0) * u_rtcGeo.w;
  float lon = u_rtcGeo.x + dLon;
  float lat = u_rtcGeo.y + dLat;

  float h = 0.0;
  if (u_hasTerrain == 1) {
    float gh = sampleFieldGridBilinear(u_terrainTex, u_terrainRect, lon, lat);
    if (gh > -1e15) {
      h = gh;
    }
  }
  vec3 targetRelRtc = geodeticDeltaRtc(dLon, dLat, h + u_heightAboveGroundM);

  bool anyWeighted = false;
  bool anyOccluded = false;
  float acc = (u_mode == 0) ? -1e30 : 0.0;
  int covCount = 0;

  for (int sIdx = 0; sIdx < ${cap}; sIdx++) {
    if (sIdx >= u_sensorCount) break;
    vec4 t0 = texelFetch(u_metadataTex, ivec2(0, sIdx), 0);
    vec4 t1 = texelFetch(u_metadataTex, ivec2(1, sIdx), 0);
    vec4 t2 = texelFetch(u_metadataTex, ivec2(2, sIdx), 0);
    vec4 t3 = texelFetch(u_metadataTex, ivec2(3, sIdx), 0);
    vec4 t4 = texelFetch(u_metadataTex, ivec2(4, sIdx), 0);
    vec4 t5 = texelFetch(u_metadataTex, ivec2(5, sIdx), 0);
    vec4 t6 = texelFetch(u_metadataTex, ivec2(6, sIdx), 0);

    int flags = int(t6.w + 0.5);
    if ((flags & 1) == 0 || t2.z <= 0.0 || t2.w <= 0.0) continue;
    bool isOct = (flags & 8) != 0;

    vec3 sensorRelRtc = (t0.xyz - u_rtcCenterHi) + (t1.xyz - u_rtcCenterLo);
    vec3 relWC = targetRelRtc - sensorRelRtc;
    vec3 localP = vec3(dot(t4.xyz, relWC), dot(t5.xyz, relWC), dot(t6.xyz, relWC));
    float dist = length(localP);
    float maxDist = t0.w;
    if (dist < 1e-3 || dist > maxDist) continue;
    if (!isOct && (localP.z < t1.w || localP.z > t4.w)) continue;

    vec3 localDir = localP / dist;
    vec2 localUv;
    if (isOct) {
      localUv = oct_encode(localDir);
    } else {
      float elev = asin(clamp(localDir.z, -1.0, 1.0));
      float clk = atan(localDir.y, localDir.x);
      float dClk = wrapAngleNear(clk, t3.x, t3.y);
      if (dClk < -1e-4 || dClk > t3.y + 1e-4 || elev < t3.z - 1e-5 || elev > t3.z + t3.w + 1e-5) {
        continue;
      }
      localUv = vec2(
        t3.y > 1e-6 ? clamp(dClk / t3.y, 0.0, 1.0) : 0.5,
        t3.w > 1e-6 ? clamp((elev - t3.z) / t3.w, 0.0, 1.0) : 0.5
      );
    }

    vec2 pad = vec2(0.5 * u_atlasTexelSize);
    vec2 atlasUv = clamp(t2.xy + localUv * t2.zw, t2.xy + pad, t2.xy + t2.zw - pad);
    AtlasTexel tex = decode_atlas_rgba8(texture(u_atlasTex, atlasUv), maxDist);
    if (!tex.valid || !tex.inPattern) continue;

    float bias = max(0.75, dist * 0.0025);
    bool visible = dist <= tex.distance + bias;
    if (visible) {
      covCount++;
    } else {
      anyOccluded = true;
    }

    if (u_mode == 2) continue;

    vec4 t10 = texelFetch(u_metadataTex, ivec2(10, sIdx), 0);
    vec4 t11 = texelFetch(u_metadataTex, ivec2(11, sIdx), 0);
    if (visible || t10.w > 0.0) {
      OpenSensorFieldSample fs;
      fs.dist = dist;
      fs.maxDist = maxDist;
      fs.localDir = localDir;
      fs.localUv = isOct
        ? vec2(0.5 + 0.5 * (acos(clamp(localDir.z, -1.0, 1.0)) / 3.141592653589793), 0.5)
        : localUv;
      fs.azimuthRad = atan(localDir.y, localDir.x);
      fs.elevationRad = asin(clamp(localDir.z, -1.0, 1.0));
      fs.visible = visible;
      fs.occludedKind = tex.occludedKind;
      fs.occluderDist = tex.distance;
      fs.weight = t10.x;
      fs.falloffExponent = max(0.0, t10.y);
      fs.falloffRefDist = max(1e-3, t10.z);
      fs.occludedTransmission = max(0.0, t10.w);
      fs.angularFalloff = max(0.0, t11.x);
      fs.mediaAttenuationPerMeter = max(0.0, t11.y);
      fs.userData = t11.z;
      fs.userData2 = t11.w;
      fs.fieldParams = u_fieldParams;
      fs.falloffScale = u_falloffScale;
      fs.shadowDepthM = visible ? 0.0 : max(0.0, dist - tex.distance);
      fs.grazingAngleRad = 0.0;
      fs.shadowClearanceM = 0.0;
      ${
        customField
          ? `if (!visible) {
        vec2 gz = computeShadowGrazing(t2, t3, isOct, localDir, dist, maxDist);
        fs.grazingAngleRad = gz.x;
        fs.shadowClearanceM = gz.y;
      }
      fs.mediaPathLength = computeMediaPathLength(sensorRelRtc, relWC / dist, dist);`
          : `fs.mediaPathLength = (u_hasAttenuation == 1 && fs.mediaAttenuationPerMeter > 0.0)
        ? computeMediaPathLength(sensorRelRtc, relWC / dist, dist)
        : 0.0;`
      }
      float c = evaluateCustomField(fs);
      if ((flags & 16) != 0) {
        vec2 hv = sampleGainLutHV(sIdx, fs.azimuthRad, fs.elevationRad);
        if ((flags & 32) != 0) {
          float dbSum = hv.x + hv.y;
          c = (u_falloffScale == 1) ? (c + dbSum) : (c * pow(10.0, dbSum * 0.1));
        } else {
          float linProd = max(0.0, hv.x * hv.y);
          c = (u_falloffScale == 1) ? (c + 10.0 * (log(max(linProd, 1e-6)) / 2.302585092994046)) : (c * linProd);
        }
      }
      acc = (u_mode == 0 && anyWeighted) ? max(acc, c) : (u_mode == 0 ? c : acc + c);
      anyWeighted = true;
    }
  }

  float finalVal = (u_mode == 2) ? float(covCount) : (anyWeighted ? acc : 0.0);
  float stateFlag = (u_mode == 2)
    ? (covCount > 0 ? 1.0 : (anyOccluded ? 2.0 : 0.0))
    : (anyWeighted ? 1.0 : (anyOccluded ? 2.0 : 0.0));
  out_val = vec4(finalVal, stateFlag, 0.0, 1.0);
}
`;
}

export function buildGridComputeWgsl(customField) {
  const contractBlock = `${OPEN_SENSOR_FIELD_SAMPLE_WGSL}\n${
    customField ? customField.wgsl : DEFAULT_FIELD_EVALUATOR_WGSL
  }`;
  return /* wgsl */ `
struct GridParams {
  gridRect: vec4<f32>,       // west, south, east, north (rad)
  terrainRect: vec4<f32>,    // west, south, east, north (rad)
  dims: vec4<u32>,           // width, height, sensorCount, mode (0=max, 1=sum, 2=cov)
  scalars: vec4<f32>,        // heightAboveGroundM, atlasSize, falloffScale, hasTerrain
  terrainDims: vec4<u32>,    // tw, th, hasPolyMask, 0
  rtcCenterHi: vec4<f32>,    // x, y, z, n0Hi
  rtcCenterLo: vec4<f32>,    // x, y, z, n0Lo
  rtcGeo: vec4<f32>,         // lon0, lat0, halfLonSpan, halfLatSpan
  rtcTrig: vec4<f32>,        // sinLat0, cosLat0, sinLon0, cosLon0
  attenRect: vec4<f32>,      // west, south, east, north (rad)
  attenDims: vec4<u32>,      // aw, ah, hasAtten, attenSteps
  fieldParams: vec4<f32>,    // global runtime user parameters
};

@group(0) @binding(0) var<uniform> params: GridParams;
@group(0) @binding(1) var<storage, read> metadata: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read> atlas_rgba8: array<u32>;
@group(0) @binding(3) var<storage, read> terrain_h: array<f32>;
@group(0) @binding(4) var<storage, read_write> out_cells: array<vec2<f32>>;
@group(0) @binding(5) var<storage, read> gain_lut: array<f32>;
@group(0) @binding(6) var<storage, read> attenuation_h: array<f32>;
@group(0) @binding(7) var<storage, read> poly_mask: array<u32>;

${contractBlock}

fn sample_gain_lut_hv(sIdx: u32, azRad: f32, elRad: f32) -> vec2<f32> {
  let azNorm = fract(azRad / 6.283185307179586);
  let elNorm = clamp((elRad + 1.5707963267948966) / 3.141592653589793, 0.0, 1.0);
  let rowH = sIdx * 720u;
  let rowV = rowH + 360u;
  let hf = azNorm * 360.0;
  let hi0 = u32(floor(hf)) % 360u;
  let hi1 = (hi0 + 1u) % 360u;
  let ht = fract(hf);
  let hGain = mix(gain_lut[rowH + hi0], gain_lut[rowH + hi1], ht);

  let vf = elNorm * 359.0;
  let vi0 = clamp(u32(floor(vf)), 0u, 359u);
  let vi1 = min(359u, vi0 + 1u);
  let vt = vf - f32(vi0);
  let vGain = mix(gain_lut[rowV + vi0], gain_lut[rowV + vi1], vt);
  return vec2<f32>(hGain, vGain);
}

fn oct_encode(v: vec3<f32>) -> vec2<f32> {
  let l1 = abs(v.x) + abs(v.y) + abs(v.z);
  var p = v.xy / max(l1, 1e-12);
  if (v.z < 0.0) {
    let sx = select(-1.0, 1.0, p.x >= 0.0);
    let sy = select(-1.0, 1.0, p.y >= 0.0);
    p = (vec2<f32>(1.0) - abs(p.yx)) * vec2<f32>(sx, sy);
  }
  return p * 0.5 + 0.5;
}

fn wrap_angle_near(a: f32, min_a: f32, span_a: f32) -> f32 {
  let two_pi = 6.283185307179586;
  var d = a - min_a;
  d = d - two_pi * floor(d / two_pi);
  if (d < 0.0) { d += two_pi; }
  if (d > span_a && span_a < two_pi - 1e-4) {
    let alt = d - two_pi;
    if (abs(alt) < abs(d - span_a)) { return alt; }
  }
  return d;
}

fn geodetic_delta_rtc(dLon: f32, dLat: f32, h: f32) -> vec3<f32> {
  let sinLat0 = params.rtcTrig.x;
  let cosLat0 = params.rtcTrig.y;
  let sinLon0 = params.rtcTrig.z;
  let cosLon0 = params.rtcTrig.w;
  let sHalfLat = sin(0.5 * dLat);
  let sHalfLon = sin(0.5 * dLon);
  let dSinLat = -2.0 * sHalfLat * sHalfLat * sinLat0 + sin(dLat) * cosLat0;
  let dCosLat = -2.0 * sHalfLat * sHalfLat * cosLat0 - sin(dLat) * sinLat0;
  let dSinLon = -2.0 * sHalfLon * sHalfLon * sinLon0 + sin(dLon) * cosLon0;
  let dCosLon = -2.0 * sHalfLon * sHalfLon * cosLon0 - sin(dLon) * sinLon0;

  let sinLat = sinLat0 + dSinLat;
  let cosLat = cosLat0 + dCosLat;
  let e2 = 0.0066943799901413165;
  let n = 6378137.0 / sqrt(1.0 - e2 * sinLat * sinLat);
  let dn = (n - params.rtcCenterHi.w) - params.rtcCenterLo.w;
  let rXY0 = params.rtcCenterHi.w * cosLat0;
  let dRxy = (dn + h) * cosLat + params.rtcCenterHi.w * dCosLat;
  return vec3<f32>(
    rXY0 * dCosLon + dRxy * cosLon0 + dRxy * dCosLon,
    rXY0 * dSinLon + dRxy * sinLon0 + dRxy * dSinLon,
    (dn * (1.0 - e2) + h) * sinLat + (params.rtcCenterHi.w * (1.0 - e2)) * dSinLat
  );
}

fn sample_terrain_bilinear(lon: f32, lat: f32) -> f32 {
  let tu = (lon - params.terrainRect.x) / max(1e-9, params.terrainRect.z - params.terrainRect.x);
  let tv = (lat - params.terrainRect.y) / max(1e-9, params.terrainRect.w - params.terrainRect.y);
  if (tu < 0.0 || tu > 1.0 || tv < 0.0 || tv > 1.0) {
    return -1e20;
  }
  let tw = i32(params.terrainDims.x);
  let th = i32(params.terrainDims.y);
  let fx = tu * f32(tw) - 0.5;
  let fy = tv * f32(th) - 0.5;
  let x0 = clamp(i32(floor(fx)), 0, tw - 1);
  let y0 = clamp(i32(floor(fy)), 0, th - 1);
  let x1 = min(tw - 1, x0 + 1);
  let y1 = min(th - 1, y0 + 1);
  let tx = clamp(fx - f32(x0), 0.0, 1.0);
  let ty = clamp(fy - f32(y0), 0.0, 1.0);
  let h00 = terrain_h[u32(y0 * tw + x0)];
  let h10 = terrain_h[u32(y0 * tw + x1)];
  let h01 = terrain_h[u32(y1 * tw + x0)];
  let h11 = terrain_h[u32(y1 * tw + x1)];
  var wsum: f32 = 0.0;
  var hsum: f32 = 0.0;
  if (h00 > -1e15) { let ww = (1.0 - tx) * (1.0 - ty); hsum += h00 * ww; wsum += ww; }
  if (h10 > -1e15) { let ww = tx * (1.0 - ty); hsum += h10 * ww; wsum += ww; }
  if (h01 > -1e15) { let ww = (1.0 - tx) * ty; hsum += h01 * ww; wsum += ww; }
  if (h11 > -1e15) { let ww = tx * ty; hsum += h11 * ww; wsum += ww; }
  return select(-1e20, hsum / wsum, wsum > 1e-6);
}

fn sample_atten_bilinear(lon: f32, lat: f32) -> f32 {
  let tu = (lon - params.attenRect.x) / max(1e-9, params.attenRect.z - params.attenRect.x);
  let tv = (lat - params.attenRect.y) / max(1e-9, params.attenRect.w - params.attenRect.y);
  if (tu < 0.0 || tu > 1.0 || tv < 0.0 || tv > 1.0) {
    return -1e20;
  }
  let tw = i32(params.attenDims.x);
  let th = i32(params.attenDims.y);
  let fx = tu * f32(tw) - 0.5;
  let fy = tv * f32(th) - 0.5;
  let x0 = clamp(i32(floor(fx)), 0, tw - 1);
  let y0 = clamp(i32(floor(fy)), 0, th - 1);
  let x1 = min(tw - 1, x0 + 1);
  let y1 = min(th - 1, y0 + 1);
  let tx = clamp(fx - f32(x0), 0.0, 1.0);
  let ty = clamp(fy - f32(y0), 0.0, 1.0);
  let h00 = attenuation_h[u32(y0 * tw + x0)];
  let h10 = attenuation_h[u32(y0 * tw + x1)];
  let h01 = attenuation_h[u32(y1 * tw + x0)];
  let h11 = attenuation_h[u32(y1 * tw + x1)];
  var wsum: f32 = 0.0;
  var hsum: f32 = 0.0;
  if (h00 > -1e15) { let ww = (1.0 - tx) * (1.0 - ty); hsum += h00 * ww; wsum += ww; }
  if (h10 > -1e15) { let ww = tx * (1.0 - ty); hsum += h10 * ww; wsum += ww; }
  if (h01 > -1e15) { let ww = (1.0 - tx) * ty; hsum += h01 * ww; wsum += ww; }
  if (h11 > -1e15) { let ww = tx * ty; hsum += h11 * ww; wsum += ww; }
  return select(-1e20, hsum / wsum, wsum > 1e-6);
}

fn rtc_rel_to_geodetic(relRtc: vec3<f32>) -> vec3<f32> {
  let sinLat0 = params.rtcTrig.x;
  let cosLat0 = params.rtcTrig.y;
  let sinLon0 = params.rtcTrig.z;
  let cosLon0 = params.rtcTrig.w;
  let e2 = 0.0066943799901413165;
  let n0 = params.rtcCenterHi.w + params.rtcCenterLo.w;
  let m0 = n0 * (1.0 - e2) / (1.0 - e2 * sinLat0 * sinLat0);
  let east = -sinLon0 * relRtc.x + cosLon0 * relRtc.y;
  let north = -sinLat0 * cosLon0 * relRtc.x - sinLat0 * sinLon0 * relRtc.y + cosLat0 * relRtc.z;
  let up = cosLat0 * cosLon0 * relRtc.x + cosLat0 * sinLon0 * relRtc.y + sinLat0 * relRtc.z;
  let lon = params.rtcGeo.x + east / max(1.0, n0 * cosLat0);
  let lat = params.rtcGeo.y + north / max(1.0, m0);
  let h = up + 0.5 * (east * east + north * north) / max(1.0, n0);
  return vec3<f32>(lon, lat, h);
}

fn compute_media_path_length(sensorRelRtc: vec3<f32>, dirWC: vec3<f32>, dist: f32) -> f32 {
  if (params.attenDims.z == 0u || dist <= 1e-3) {
    return 0.0;
  }
  let steps = clamp(i32(params.attenDims.w), 1, 32);
  let stepLen = dist / f32(steps);
  var totalLen: f32 = 0.0;
  for (var i: i32 = 0; i < 32; i++) {
    if (i >= steps) { break; }
    let t = (f32(i) + 0.5) * stepLen;
    let geo = rtc_rel_to_geodetic(sensorRelRtc + dirWC * t);
    let thick = sample_atten_bilinear(geo.x, geo.y);
    if (thick > 0.0) {
      var groundH: f32 = 0.0;
      if (params.scalars.w > 0.5) {
        let gh = sample_terrain_bilinear(geo.x, geo.y);
        if (gh > -1e15) { groundH = gh; }
      }
      if (geo.z >= groundH - 0.5 && geo.z <= groundH + thick) {
        totalLen += stepLen;
      }
    }
  }
  return totalLen;
}

fn compute_shadow_grazing(t2: vec4<f32>, t3: vec4<f32>, isOct: bool, localDir: vec3<f32>, dist: f32, maxDist: f32, atlasSize: i32) -> vec2<f32> {
  let elev0 = asin(clamp(localDir.z, -1.0, 1.0));
  let clk = atan2(localDir.y, localDir.x);
  let cosClk = cos(clk);
  let sinClk = sin(clk);
  let bias = max(0.75, dist * 0.0025);
  let maxScan = 0.45;
  for (var k: i32 = 1; k <= 16; k++) {
    let dAng = (f32(k) / 16.0) * maxScan;
    let elev = elev0 + dAng;
    if (elev >= 1.5707) {
      return vec2<f32>(dAng, dist * tan(min(dAng, 1.4)));
    }
    var lUv: vec2<f32>;
    if (isOct) {
      let ce = cos(elev);
      let probeDir = vec3<f32>(ce * cosClk, ce * sinClk, sin(elev));
      lUv = oct_encode(probeDir);
    } else {
      let dClk = wrap_angle_near(clk, t3.x, t3.y);
      if (elev > t3.z + t3.w) {
        return vec2<f32>(dAng, dist * tan(min(dAng, 1.4)));
      }
      lUv = vec2<f32>(
        select(0.5, clamp(dClk / t3.y, 0.0, 1.0), t3.y > 1e-6),
        select(0.5, clamp((elev - t3.z) / t3.w, 0.0, 1.0), t3.w > 1e-6)
      );
    }
    let au = clamp(i32(floor((t2.x + lUv.x * t2.z) * f32(atlasSize))), 0, atlasSize - 1);
    let av = clamp(i32(floor((t2.y + lUv.y * t2.w) * f32(atlasSize))), 0, atlasSize - 1);
    let packed = atlas_rgba8[u32(av * atlasSize + au)];
    let r = packed & 0xFFu;
    let g = (packed >> 8u) & 0xFFu;
    let b = (packed >> 16u) & 0xFFu;
    let a = (packed >> 24u) & 0xFFu;
    if ((a & 0x80u) == 0u || (a & 0x40u) == 0u) {
      return vec2<f32>(dAng, dist * tan(min(dAng, 1.4)));
    }
    let qDist = (r << 16u) | (g << 8u) | b;
    let occDist = (f32(qDist) / 16777215.0) * maxDist;
    if (dist <= occDist + bias) {
      return vec2<f32>(dAng, dist * tan(min(dAng, 1.4)));
    }
  }
  return vec2<f32>(maxScan, dist * tan(maxScan));
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = params.dims.x;
  let h_dim = params.dims.y;
  if (gid.x >= w || gid.y >= h_dim) { return; }
  let cellIdx = gid.y * w + gid.x;
  if (params.terrainDims.z != 0u) {
    let word = poly_mask[cellIdx >> 5u];
    if (((word >> (cellIdx & 31u)) & 1u) == 0u) {
      out_cells[cellIdx] = vec2<f32>(0.0, 0.0);
      return;
    }
  }

  let u = (f32(gid.x) + 0.5) / f32(w);
  let v = (f32(gid.y) + 0.5) / f32(h_dim);
  let dLon = (u * 2.0 - 1.0) * params.rtcGeo.z;
  let dLat = (1.0 - v * 2.0) * params.rtcGeo.w;
  let lon = params.rtcGeo.x + dLon;
  let lat = params.rtcGeo.y + dLat;

  var groundH: f32 = 0.0;
  if (params.scalars.w > 0.5) {
    let gh = sample_terrain_bilinear(lon, lat);
    if (gh > -1e15) { groundH = gh; }
  }
  let targetRelRtc = geodetic_delta_rtc(dLon, dLat, groundH + params.scalars.x);

  let sCount = params.dims.z;
  let mode = params.dims.w;
  let atlasSize = i32(params.scalars.y);
  let falloffScale = i32(params.scalars.z);
  var anyWeighted = false;
  var anyOccluded = false;
  var acc: f32 = select(0.0, -1e30, mode == 0u);
  var covCount: u32 = 0u;

  for (var sIdx: u32 = 0u; sIdx < sCount; sIdx++) {
    let base = sIdx * 12u;
    let t0 = metadata[base + 0u];
    let t1 = metadata[base + 1u];
    let t2 = metadata[base + 2u];
    let t3 = metadata[base + 3u];
    let t4 = metadata[base + 4u];
    let t5 = metadata[base + 5u];
    let t6 = metadata[base + 6u];
    let flags = u32(t6.w + 0.5);
    if ((flags & 1u) == 0u || t2.z <= 0.0 || t2.w <= 0.0) { continue; }
    let isOct = (flags & 8u) != 0u;

    let sensorRelRtc = (t0.xyz - params.rtcCenterHi.xyz) + (t1.xyz - params.rtcCenterLo.xyz);
    let relWC = targetRelRtc - sensorRelRtc;
    let localP = vec3<f32>(dot(t4.xyz, relWC), dot(t5.xyz, relWC), dot(t6.xyz, relWC));
    let dist = length(localP);
    let maxDist = t0.w;
    if (dist < 1e-3 || dist > maxDist) { continue; }
    if (!isOct && (localP.z < t1.w || localP.z > t4.w)) { continue; }

    let localDir = localP / dist;
    var localUv: vec2<f32>;
    if (isOct) {
      localUv = oct_encode(localDir);
    } else {
      let elev = asin(clamp(localDir.z, -1.0, 1.0));
      let clk = atan2(localDir.y, localDir.x);
      let dClk = wrap_angle_near(clk, t3.x, t3.y);
      if (dClk < -1e-4 || dClk > t3.y + 1e-4 || elev < t3.z - 1e-5 || elev > t3.z + t3.w + 1e-5) {
        continue;
      }
      localUv = vec2<f32>(
        select(0.5, clamp(dClk / t3.y, 0.0, 1.0), t3.y > 1e-6),
        select(0.5, clamp((elev - t3.z) / t3.w, 0.0, 1.0), t3.w > 1e-6)
      );
    }

    let au = clamp(i32(floor((t2.x + localUv.x * t2.z) * f32(atlasSize))), 0, atlasSize - 1);
    let av = clamp(i32(floor((t2.y + localUv.y * t2.w) * f32(atlasSize))), 0, atlasSize - 1);
    let packed = atlas_rgba8[u32(av * atlasSize + au)];
    let r = packed & 0xFFu;
    let g = (packed >> 8u) & 0xFFu;
    let b = (packed >> 16u) & 0xFFu;
    let a = (packed >> 24u) & 0xFFu;
    if ((a & 0x80u) == 0u || (a & 0x40u) == 0u) { continue; }

    let qDist = (r << 16u) | (g << 8u) | b;
    let occDist = (f32(qDist) / 16777215.0) * maxDist;
    let occKind = a & 0x07u;
    let bias = max(0.75, dist * 0.0025);
    let visible = dist <= occDist + bias;
    if (visible) {
      covCount += 1u;
    } else {
      anyOccluded = true;
    }
    if (mode == 2u) { continue; }

    let t10 = metadata[base + 10u];
    let t11 = metadata[base + 11u];
    if (visible || t10.w > 0.0) {
      var fs: OpenSensorFieldSample;
      fs.dist = dist;
      fs.maxDist = maxDist;
      fs.localDir = localDir;
      fs.localUv = select(
        localUv,
        vec2<f32>(0.5 + 0.5 * (acos(clamp(localDir.z, -1.0, 1.0)) / 3.141592653589793), 0.5),
        isOct
      );
      fs.azimuthRad = atan2(localDir.y, localDir.x);
      fs.elevationRad = asin(clamp(localDir.z, -1.0, 1.0));
      fs.visible = visible;
      fs.occludedKind = occKind;
      fs.occluderDist = occDist;
      fs.weight = t10.x;
      fs.falloffExponent = max(0.0, t10.y);
      fs.falloffRefDist = max(1e-3, t10.z);
      fs.occludedTransmission = max(0.0, t10.w);
      fs.angularFalloff = max(0.0, t11.x);
      fs.mediaAttenuationPerMeter = max(0.0, t11.y);
      fs.userData = t11.z;
      fs.userData2 = t11.w;
      fs.fieldParams = params.fieldParams;
      fs.falloffScale = falloffScale;
      fs.shadowDepthM = select(max(0.0, dist - occDist), 0.0, visible);
      fs.grazingAngleRad = 0.0;
      fs.shadowClearanceM = 0.0;
      ${
        customField
          ? `if (!visible) {
        let gz = compute_shadow_grazing(t2, t3, isOct, localDir, dist, maxDist, atlasSize);
        fs.grazingAngleRad = gz.x;
        fs.shadowClearanceM = gz.y;
      }
      fs.mediaPathLength = compute_media_path_length(sensorRelRtc, relWC / dist, dist);`
          : `fs.mediaPathLength = select(
        0.0,
        compute_media_path_length(sensorRelRtc, relWC / dist, dist),
        params.attenDims.z != 0u && fs.mediaAttenuationPerMeter > 0.0
      );`
      }
      var c = evaluateCustomField(fs);
      if ((flags & 16u) != 0u) {
        let hv = sample_gain_lut_hv(sIdx, fs.azimuthRad, fs.elevationRad);
        if ((flags & 32u) != 0u) {
          let dbSum = hv.x + hv.y;
          c = select(c * pow(10.0, dbSum * 0.1), c + dbSum, falloffScale == 1);
        } else {
          let linProd = max(0.0, hv.x * hv.y);
          c = select(c * linProd, c + 10.0 * (log(max(linProd, 1e-6)) / 2.302585092994046), falloffScale == 1);
        }
      }
      if (mode == 0u) {
        acc = select(c, max(acc, c), anyWeighted);
      } else {
        acc += c;
      }
      anyWeighted = true;
    }
  }

  let finalVal = select(select(0.0, acc, anyWeighted), f32(covCount), mode == 2u);
  var stateFlag: f32 = 0.0;
  if (mode == 2u) {
    stateFlag = select(select(0.0, 2.0, anyOccluded), 1.0, covCount > 0u);
  } else {
    stateFlag = select(select(0.0, 2.0, anyOccluded), 1.0, anyWeighted);
  }
  out_cells[gid.y * w + gid.x] = vec2<f32>(finalVal, stateFlag);
}
`;
}
