/**
 * GLSL fragment shader and mode enums for the clustered deferred
 * `Cesium.PostProcessStage` (`SensorDeferredStage`).
 *
 * @module gpu/shaders/sensorDeferredStage
 */

import { ATLAS_ENCODING_GLSL } from "../AtlasEncoding.js";
import { SAMPLE_GAIN_LUT_GLSL } from "../GainLutTexture.js";
import { OCTAHEDRAL_GLSL } from "../OctahedralMapping.js";
import {
  DEFAULT_FIELD_EVALUATOR_GLSL,
  OPEN_SENSOR_FIELD_SAMPLE_GLSL,
  validateCustomFieldHook,
} from "../../render/FieldHookContract.js";

export const RENDER_MODE = Object.freeze({
  FOOTPRINT: "footprint",
  HEATMAP: "heatmap",
  VIEWSHED: "viewshed",
  WEIGHTED_MAX: "weightedMax",
  WEIGHTED_SUM: "weightedSum",
});

/**
 * Generic scalar falloff law used by `WEIGHTED_MAX` and `WEIGHTED_SUM` modes.
 *
 * - `POWER`: `weight / (1 + (dist / refDist)^exponent)` with multiplicative `occludedTransmission` (`[0..1]`).
 * - `LOG`: `weight - exponent * log10(max(dist, refDist) / refDist)` with subtractive `occludedTransmission` penalty when `> 0`.
 */
export const FALLOFF_SCALE = Object.freeze({
  POWER: "power",
  LOG: "log",
});

export function renderModeToInt(mode) {
  if (mode === RENDER_MODE.HEATMAP) {
    return 1;
  }
  if (mode === RENDER_MODE.VIEWSHED) {
    return 2;
  }
  if (mode === RENDER_MODE.WEIGHTED_MAX) {
    return 3;
  }
  if (mode === RENDER_MODE.WEIGHTED_SUM) {
    return 4;
  }
  return 0;
}

export function falloffScaleToInt(scale) {
  return scale === FALLOFF_SCALE.LOG ? 1 : 0;
}

export const SENSOR_DEFERRED_FRAG_GLSL = /* glsl */ `
uniform sampler2D colorTexture;
uniform sampler2D depthTexture;

uniform sampler2D u_atlasTex;
uniform sampler2D u_metadataTex;
uniform sampler2D u_tileMetaTex;
uniform sampler2D u_tileIndicesTex;
uniform sampler2D u_globeDepthTex;
uniform sampler2D u_gainLutTex;

uniform vec3 u_cameraHi;
uniform vec3 u_cameraLo;
uniform vec2 u_viewportSize;
uniform vec2 u_tileGridSize;
uniform float u_tileSize;
uniform int u_indexTexWidth;
uniform int u_renderMode;
uniform float u_heatmapMax;
uniform float u_atlasTexelSize;
uniform int u_pcfEnabled;
uniform float u_pcfRadius;
uniform int u_pcfTaps;
uniform int u_pcssEnabled;
uniform float u_pcssScale;
uniform float u_observerHeightOffsetM;
uniform int u_observerHeightReference;
uniform vec4 u_viewshedVisibleColor;
uniform vec4 u_viewshedOccludedColor;
uniform vec4 u_viewshedOutOfRangeColor;
uniform int u_falloffScale;
uniform int u_fieldNormalization;
uniform float u_fieldOpacity;
uniform float u_fieldMin;
uniform float u_fieldMax;
uniform float u_fieldThreshold;
uniform vec4 u_belowThresholdColor;
uniform sampler2D u_terrainTex;
uniform int u_hasTerrain;
uniform vec4 u_terrainRect;
uniform sampler2D u_attenuationTex;
uniform int u_hasAttenuation;
uniform vec4 u_attenuationRect;
uniform int u_attenuationSteps;
uniform vec4 u_fieldParams;
uniform sampler2D u_colorRampTex;
uniform int u_hasColorRamp;

in vec2 v_textureCoordinates;

${OCTAHEDRAL_GLSL}
${ATLAS_ENCODING_GLSL}
__OPEN_SENSOR_FIELD_CONTRACT__
${SAMPLE_GAIN_LUT_GLSL}

const float PI_VAL = 3.14159265358979323846;
const float TWO_PI_VAL = 6.28318530717958647692;

float wrapAngleNear(float a, float minA, float spanA) {
  float d = a - minA;
  d = mod(d, TWO_PI_VAL);
  if (d < 0.0) {
    d += TWO_PI_VAL;
  }
  // Handle angles wrapped just below minA across the periodic seam
  if (d > spanA && (d - TWO_PI_VAL) >= -1e-4) {
    d -= TWO_PI_VAL;
  }
  return d;
}

float sampleFieldGridBilinear(sampler2D gridTex, vec4 rect, float lon, float lat) {
  float tu = (lon - rect.x) / max(1e-9, rect.z - rect.x);
  float tv = (lat - rect.y) / max(1e-9, rect.w - rect.y);
  if (tu < 0.0 || tu > 1.0 || tv < 0.0 || tv > 1.0) {
    return -1e20;
  }
  ivec2 tSize = textureSize(gridTex, 0);
  vec2 fxy = vec2(tu * float(tSize.x) - 0.5, tv * float(tSize.y) - 0.5);
  ivec2 i0 = clamp(ivec2(floor(fxy)), ivec2(0), tSize - ivec2(1));
  ivec2 i1 = min(tSize - ivec2(1), i0 + ivec2(1));
  vec2 frac = clamp(fxy - vec2(i0), vec2(0.0), vec2(1.0));
  float h00 = texelFetch(gridTex, i0, 0).r;
  float h10 = texelFetch(gridTex, ivec2(i1.x, i0.y), 0).r;
  float h01 = texelFetch(gridTex, ivec2(i0.x, i1.y), 0).r;
  float h11 = texelFetch(gridTex, i1, 0).r;
  float wsum = 0.0;
  float hsum = 0.0;
  if (h00 > -1e15) { float w = (1.0 - frac.x) * (1.0 - frac.y); hsum += h00 * w; wsum += w; }
  if (h10 > -1e15) { float w = frac.x * (1.0 - frac.y); hsum += h10 * w; wsum += w; }
  if (h01 > -1e15) { float w = (1.0 - frac.x) * frac.y; hsum += h01 * w; wsum += w; }
  if (h11 > -1e15) { float w = frac.x * frac.y; hsum += h11 * w; wsum += w; }
  return (wsum > 1e-6) ? (hsum / wsum) : -1e20;
}

vec3 ecefToGeodeticApprox(vec3 p) {
  float a = 6378137.0;
  float b = 6356752.314245179;
  float e2 = 0.0066943799901413165;
  float ep2 = 0.006739496742276434;
  float rxy = length(p.xy);
  float lon = atan(p.y, p.x);
  float theta = atan(p.z * a, max(rxy, 1e-6) * b);
  float st = sin(theta);
  float ct = cos(theta);
  float lat = atan(p.z + ep2 * b * st * st * st, rxy - e2 * a * ct * ct * ct);
  float sinLat = sin(lat);
  float cosLat = cos(lat);
  float h = rxy * cosLat + p.z * sinLat - a * sqrt(1.0 - e2 * sinLat * sinLat);
  return vec3(lon, lat, h);
}

float computeMediaPathLength(vec3 originWC, vec3 dirWC, float dist) {
  if (u_hasAttenuation == 0 || dist <= 1e-3) {
    return 0.0;
  }
  int steps = clamp(u_attenuationSteps, 1, 32);
  float stepLen = dist / float(steps);
  float totalLen = 0.0;
  for (int i = 0; i < 32; i++) {
    if (i >= steps) break;
    float t = (float(i) + 0.5) * stepLen;
    vec3 geo = ecefToGeodeticApprox(originWC + dirWC * t);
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

int fetchClusterSensorIndex(int slot) {
  int texelIdx = slot >> 2;
  int chan = slot & 3;
  int tx = texelIdx % u_indexTexWidth;
  int ty = texelIdx / u_indexTexWidth;
  vec4 packed = texelFetch(u_tileIndicesTex, ivec2(tx, ty), 0);
  float val = chan == 0 ? packed.x : (chan == 1 ? packed.y : (chan == 2 ? packed.z : packed.w));
  return int(val + 0.5);
}

float samplePcfTap(
  vec2 centerUv,
  vec2 offsetUv,
  vec2 pageMin,
  vec2 pageMax,
  float maxDist,
  float dist,
  float bias,
  float tapWeight,
  inout float weightSum
) {
  vec2 uv = clamp(centerUv + offsetUv, pageMin, pageMax);
  AtlasTexel t = decode_atlas_rgba8(texture(u_atlasTex, uv), maxDist);
  if (t.valid && t.inPattern) {
    weightSum += tapWeight;
    return (dist <= t.distance + bias) ? tapWeight : 0.0;
  }
  return 0.0;
}

float interleavedGradientNoise(vec2 fragCoord) {
  vec3 magic = vec3(0.06711056, 0.00583715, 52.9829189);
  return fract(magic.z * fract(dot(fragCoord, magic.xy)));
}

float estimatePcssBlockerDist(
  vec2 centerUv,
  vec2 pageMin,
  vec2 pageMax,
  float maxDist,
  float centerOccDist,
  float searchRadiusPx
) {
  float minOcc = centerOccDist;
  vec2 stepUv = vec2(u_atlasTexelSize * searchRadiusPx);
  vec2 offsets[4];
  offsets[0] = vec2(-stepUv.x, 0.0);
  offsets[1] = vec2(stepUv.x, 0.0);
  offsets[2] = vec2(0.0, -stepUv.y);
  offsets[3] = vec2(0.0, stepUv.y);
  for (int i = 0; i < 4; i++) {
    vec2 uv = clamp(centerUv + offsets[i], pageMin, pageMax);
    AtlasTexel t = decode_atlas_rgba8(texture(u_atlasTex, uv), maxDist);
    if (t.valid && t.inPattern && t.distance < minOcc) {
      minOcc = t.distance;
    }
  }
  return minOcc;
}

float computePcfVisibility(
  vec2 atlasUv,
  vec2 pageMin,
  vec2 pageMax,
  vec2 pageSpanUv,
  float maxDist,
  float dist,
  float bias,
  float centerVis,
  float centerOccDist
) {
  float baseRadius = max(0.5, u_pcfRadius);
  float effectiveRadius = baseRadius;
  if (u_pcssEnabled == 1) {
    float minPageTexels = min(pageSpanUv.x, pageSpanUv.y) / max(u_atlasTexelSize, 1e-6);
    float maxSafeRadius = min(6.0, max(1.0, 0.25 * minPageTexels));
    float searchPx = min(maxSafeRadius, baseRadius * 2.0);
    float blockerDist = estimatePcssBlockerDist(
      atlasUv,
      pageMin,
      pageMax,
      maxDist,
      centerOccDist,
      searchPx
    );
    float penumbraRatio = clamp((dist - blockerDist) / max(1.0, blockerDist), 0.0, 1.0);
    effectiveRadius = min(baseRadius * (1.0 + max(0.0, u_pcssScale) * penumbraRatio), maxSafeRadius);
  }

  vec2 pcfStep = vec2(u_atlasTexelSize * effectiveRadius);
  if (u_pcfTaps == 9) {
    float visSum = centerVis * 4.0;
    float weightSum = 4.0;
    visSum += samplePcfTap(atlasUv, vec2(-pcfStep.x, 0.0), pageMin, pageMax, maxDist, dist, bias, 2.0, weightSum);
    visSum += samplePcfTap(atlasUv, vec2(pcfStep.x, 0.0), pageMin, pageMax, maxDist, dist, bias, 2.0, weightSum);
    visSum += samplePcfTap(atlasUv, vec2(0.0, -pcfStep.y), pageMin, pageMax, maxDist, dist, bias, 2.0, weightSum);
    visSum += samplePcfTap(atlasUv, vec2(0.0, pcfStep.y), pageMin, pageMax, maxDist, dist, bias, 2.0, weightSum);
    visSum += samplePcfTap(atlasUv, vec2(-pcfStep.x, -pcfStep.y), pageMin, pageMax, maxDist, dist, bias, 1.0, weightSum);
    visSum += samplePcfTap(atlasUv, vec2(pcfStep.x, -pcfStep.y), pageMin, pageMax, maxDist, dist, bias, 1.0, weightSum);
    visSum += samplePcfTap(atlasUv, vec2(-pcfStep.x, pcfStep.y), pageMin, pageMax, maxDist, dist, bias, 1.0, weightSum);
    visSum += samplePcfTap(atlasUv, vec2(pcfStep.x, pcfStep.y), pageMin, pageMax, maxDist, dist, bias, 1.0, weightSum);
    return visSum / weightSum;
  }

  if (u_pcfTaps == 12) {
    float angle = interleavedGradientNoise(gl_FragCoord.xy) * 6.283185307179586;
    float ca = cos(angle);
    float sa = sin(angle);
    vec2 poisson[12];
    poisson[0] = vec2(-0.326212, -0.405810);
    poisson[1] = vec2(-0.840144, -0.073580);
    poisson[2] = vec2(-0.695914, 0.457137);
    poisson[3] = vec2(-0.203345, 0.620716);
    poisson[4] = vec2(0.962340, -0.194983);
    poisson[5] = vec2(0.473434, -0.480026);
    poisson[6] = vec2(0.519456, 0.767022);
    poisson[7] = vec2(0.185461, -0.893124);
    poisson[8] = vec2(0.507431, 0.064425);
    poisson[9] = vec2(0.896420, 0.412458);
    poisson[10] = vec2(-0.321940, -0.932615);
    poisson[11] = vec2(-0.791559, -0.597710);
    float visSum = centerVis;
    float weightSum = 1.0;
    for (int i = 0; i < 12; i++) {
      vec2 p = poisson[i];
      vec2 rot = vec2(p.x * ca - p.y * sa, p.x * sa + p.y * ca);
      visSum += samplePcfTap(atlasUv, rot * pcfStep, pageMin, pageMax, maxDist, dist, bias, 1.0, weightSum);
    }
    return visSum / weightSum;
  }

  float visSum = centerVis;
  float weightSum = 1.0;
  visSum += samplePcfTap(atlasUv, vec2(-pcfStep.x, -pcfStep.y), pageMin, pageMax, maxDist, dist, bias, 1.0, weightSum);
  visSum += samplePcfTap(atlasUv, vec2(pcfStep.x, -pcfStep.y), pageMin, pageMax, maxDist, dist, bias, 1.0, weightSum);
  visSum += samplePcfTap(atlasUv, vec2(-pcfStep.x, pcfStep.y), pageMin, pageMax, maxDist, dist, bias, 1.0, weightSum);
  visSum += samplePcfTap(atlasUv, vec2(pcfStep.x, pcfStep.y), pageMin, pageMax, maxDist, dist, bias, 1.0, weightSum);
  return visSum / weightSum;
}

vec3 heatmapRamp(float t) {
  float x = clamp(t, 0.0, 1.0);
  if (u_hasColorRamp == 1) {
    return texture(u_colorRampTex, vec2(x, 0.5)).rgb;
  }
  vec3 c0 = vec3(0.12, 0.36, 0.88);
  vec3 c1 = vec3(0.08, 0.78, 0.75);
  vec3 c2 = vec3(0.95, 0.84, 0.16);
  vec3 c3 = vec3(0.92, 0.18, 0.14);
  if (x < 0.333) {
    return mix(c0, c1, x * 3.0);
  }
  if (x < 0.666) {
    return mix(c1, c2, (x - 0.333) * 3.0);
  }
  return mix(c2, c3, (x - 0.666) * 3.0);
}

float applyGainLutContribution(int sIdx, int flags, float azRad, float elRad, float contrib) {
  if ((flags & 16) == 0) {
    return contrib;
  }
  vec2 hv = sampleGainLutHV(sIdx, azRad, elRad);
  if ((flags & 32) != 0) {
    float dbSum = hv.x + hv.y;
    return (u_falloffScale == 1) ? (contrib + dbSum) : (contrib * pow(10.0, dbSum * 0.1));
  }
  float linProd = max(0.0, hv.x * hv.y);
  return (u_falloffScale == 1)
    ? (contrib + 10.0 * (log(max(linProd, 1e-6)) / 2.302585092994046))
    : (contrib * linProd);
}

float evalSampleContribution(
  OpenSensorFieldSample fs,
  int sIdx,
  int flags,
  bool isVisible,
  float occluderDist,
  vec4 t2,
  vec4 t3,
  bool isOctahedral
) {
  fs.visible = isVisible;
  fs.shadowDepthM = isVisible ? 0.0 : max(0.0, fs.dist - occluderDist);
  fs.grazingAngleRad = 0.0;
  fs.shadowClearanceM = 0.0;
  #ifdef OPEN_SENSOR_HAS_CUSTOM_FIELD
  if (!isVisible) {
    vec2 gz = computeShadowGrazing(t2, t3, isOctahedral, fs.localDir, fs.dist, fs.maxDist);
    fs.grazingAngleRad = gz.x;
    fs.shadowClearanceM = gz.y;
  }
  #endif
  float c = evaluateCustomField(fs);
  return applyGainLutContribution(sIdx, flags, fs.azimuthRad, fs.elevationRad, c);
}

void main() {
  vec4 baseColor = texture(colorTexture, v_textureCoordinates);
  if (
    u_fieldOpacity <= 0.0 &&
    (u_renderMode == 1 ||
      ((u_renderMode == 3 || u_renderMode == 4) && u_belowThresholdColor.a <= 0.0))
  ) {
    out_FragColor = baseColor;
    return;
  }

  float sceneRawDepth = texture(depthTexture, v_textureCoordinates).r;
  float globeRawDepth = czm_unpackDepth(
    texture(u_globeDepthTex, v_textureCoordinates)
  );
  float rawDepth = sceneRawDepth;
  if (globeRawDepth > 0.0 && globeRawDepth < 1.0 && globeRawDepth < rawDepth) {
    rawDepth = globeRawDepth;
  }
  if (rawDepth >= 0.999999) {
    out_FragColor = baseColor;
    return;
  }

  vec4 posEC = czm_windowToEyeCoordinates(gl_FragCoord.xy, rawDepth);
  if (abs(posEC.w) < 1e-12) {
    out_FragColor = baseColor;
    return;
  }
  vec3 eyeXYZ = posEC.xyz / posEC.w;
  vec3 offsetWC = czm_inverseViewRotation * eyeXYZ;
  if (u_observerHeightReference == 1 && u_hasTerrain == 1) {
    vec3 surfWC = (u_cameraHi + offsetWC) + u_cameraLo;
    vec3 geo = ecefToGeodeticApprox(surfWC);
    float gh = sampleFieldGridBilinear(u_terrainTex, u_terrainRect, geo.x, geo.y);
    float dh = (gh > -1e15) ? ((gh - geo.z) + max(0.0, u_observerHeightOffsetM)) : max(0.0, u_observerHeightOffsetM);
    if (abs(dh) > 1e-4) {
      offsetWC += normalize(surfWC) * dh;
    }
  } else if (u_observerHeightOffsetM > 0.0) {
    vec3 upWC = normalize((u_cameraHi + offsetWC) + u_cameraLo);
    offsetWC += upWC * u_observerHeightOffsetM;
  }

  ivec2 tileCoord = clamp(
    ivec2(floor((v_textureCoordinates * u_viewportSize) / max(u_tileSize, 1.0))),
    ivec2(0),
    ivec2(u_tileGridSize) - ivec2(1)
  );
  vec4 tileMeta = texelFetch(u_tileMetaTex, tileCoord, 0);
  int startSlot = int(tileMeta.x + 0.5);
  int sensorCount = int(tileMeta.y + 0.5);

  if (sensorCount <= 0) {
    out_FragColor = baseColor;
    return;
  }

  vec3 accumRgb = baseColor.rgb;
  float coverageSum = 0.0;
  bool anyVisible = false;
  bool anyOccluded = false;
  bool anyOutOfRange = false;
  float bestViewshedVis = -1.0;
  bool anyWeighted = false;
  float weightedAcc = (u_renderMode == 3) ? -1e30 : 0.0;

  for (int k = 0; k < __MAX_SENSORS_PER_TILE__; k++) {
    if (k >= sensorCount) {
      break;
    }
    int sIdx = fetchClusterSensorIndex(startSlot + k);

    vec4 t0 = texelFetch(u_metadataTex, ivec2(0, sIdx), 0);
    vec4 t1 = texelFetch(u_metadataTex, ivec2(1, sIdx), 0);
    vec4 t2 = texelFetch(u_metadataTex, ivec2(2, sIdx), 0);
    vec4 t3 = texelFetch(u_metadataTex, ivec2(3, sIdx), 0);
    vec4 t4 = texelFetch(u_metadataTex, ivec2(4, sIdx), 0);
    vec4 t5 = texelFetch(u_metadataTex, ivec2(5, sIdx), 0);
    vec4 t6 = texelFetch(u_metadataTex, ivec2(6, sIdx), 0);
    vec4 t7 = texelFetch(u_metadataTex, ivec2(7, sIdx), 0);
    vec4 t8 = texelFetch(u_metadataTex, ivec2(8, sIdx), 0);

    int flags = int(t6.w + 0.5);
    if ((flags & 1) == 0 || t2.z <= 0.0 || t2.w <= 0.0) {
      continue;
    }
    bool showIntersection = (flags & 4) != 0;
    bool isOctahedral = (flags & 8) != 0;

    // Exact RTC offset relative to sensor origin
    vec3 camMinusOrigin = (u_cameraHi - t0.xyz) + (u_cameraLo - t1.xyz);
    vec3 relWC = camMinusOrigin + offsetWC;

    vec3 localP = vec3(
      dot(t4.xyz, relWC),
      dot(t5.xyz, relWC),
      dot(t6.xyz, relWC)
    );

    float dist = length(localP);
    float maxDist = t0.w;
    if (dist < 1e-3 || dist > maxDist) {
      if (dist > maxDist) {
        anyOutOfRange = true;
      }
      continue;
    }

    float zMin = t1.w;
    float zMax = t4.w;
    if (!isOctahedral) {
      if (localP.z < zMin || localP.z > zMax) {
        anyOutOfRange = true;
        continue;
      }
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
        continue;
      }
      float u = t3.y > 1e-6 ? clamp(dClk / t3.y, 0.0, 1.0) : 0.5;
      float v = t3.w > 1e-6 ? clamp((elev - t3.z) / t3.w, 0.0, 1.0) : 0.5;
      localUv = vec2(u, v);
    }

    // Half-texel clamp inside atlas page (zero inter-page bleeding)
    vec2 pad = vec2(0.5 * u_atlasTexelSize);
    vec2 pageMin = t2.xy + pad;
    vec2 pageMax = t2.xy + t2.zw - pad;
    vec2 atlasUv = clamp(t2.xy + localUv * t2.zw, pageMin, pageMax);

    vec4 rawTexel = texture(u_atlasTex, atlasUv);
    AtlasTexel tex = decode_atlas_rgba8(rawTexel, maxDist);
    if (!tex.valid || !tex.inPattern) {
      continue;
    }

    // Geometric anti-acne tolerance on hit surfaces
    float bias = max(0.75, dist * 0.0025);
    bool visible = dist <= tex.distance + bias;
    float visFactor = visible ? 1.0 : 0.0;
    if (u_pcfEnabled == 1) {
      visFactor = computePcfVisibility(
        atlasUv,
        pageMin,
        pageMax,
        t2.zw,
        maxDist,
        dist,
        bias,
        visFactor,
        tex.distance
      );
    }

    if (visFactor > 0.001) {
      coverageSum += visFactor;
      anyVisible = true;
    } else {
      anyOccluded = true;
    }

    if (u_renderMode == 2) {
      bestViewshedVis = max(bestViewshedVis, visFactor);
    }

    float angularFalloff = 0.0;
    float mediaAttenPerMeter = 0.0;
    float userData = 0.0;
    float userData2 = 0.0;
    float lobeEdge = 1.0;
    float lobeGain = 1.0;
    if (u_renderMode == 0 || u_renderMode == 3 || u_renderMode == 4) {
      vec4 t11 = texelFetch(u_metadataTex, ivec2(11, sIdx), 0);
      angularFalloff = max(0.0, t11.x);
      mediaAttenPerMeter = max(0.0, t11.y);
      userData = t11.z;
      userData2 = t11.w;
      if (angularFalloff > 0.0) {
        float radialNorm = isOctahedral
          ? clamp(acos(clamp(localDir.z, -1.0, 1.0)) / 3.141592653589793, 0.0, 1.0)
          : clamp(length((localUv - vec2(0.5)) * 2.0), 0.0, 1.0);
        lobeEdge = clamp(1.0 - radialNorm * radialNorm, 0.0, 1.0);
        lobeGain = pow(lobeEdge, angularFalloff);
      }
    }

    if (u_renderMode == 3 || u_renderMode == 4) {
      vec4 t10 = texelFetch(u_metadataTex, ivec2(10, sIdx), 0);
      float w = t10.x;
      float expVal = max(0.0, t10.y);
      float refDist = max(1e-3, t10.z);
      float occTrans = max(0.0, t10.w);
      if (visFactor > 0.001 || occTrans > 0.0) {
        OpenSensorFieldSample fieldSample;
        fieldSample.dist = dist;
        fieldSample.maxDist = maxDist;
        fieldSample.localDir = localDir;
        fieldSample.localUv = isOctahedral
          ? vec2(
              0.5 + 0.5 * (acos(clamp(localDir.z, -1.0, 1.0)) / 3.141592653589793),
              0.5
            )
          : localUv;
        fieldSample.azimuthRad = atan(localDir.y, localDir.x);
        fieldSample.elevationRad = asin(clamp(localDir.z, -1.0, 1.0));
        fieldSample.visible = visible;
        fieldSample.occludedKind = tex.occludedKind;
        fieldSample.occluderDist = tex.distance;
        fieldSample.weight = w;
        fieldSample.falloffExponent = expVal;
        fieldSample.falloffRefDist = refDist;
        fieldSample.occludedTransmission = occTrans;
        fieldSample.angularFalloff = angularFalloff;
        fieldSample.mediaAttenuationPerMeter = mediaAttenPerMeter;
        fieldSample.userData = userData;
        fieldSample.userData2 = userData2;
        fieldSample.fieldParams = u_fieldParams;
        fieldSample.falloffScale = u_falloffScale;
        fieldSample.shadowDepthM = 0.0;
        fieldSample.grazingAngleRad = 0.0;
        fieldSample.shadowClearanceM = 0.0;
        #ifdef OPEN_SENSOR_HAS_CUSTOM_FIELD
        if (u_hasAttenuation == 1) {
          vec3 originWC = t0.xyz + t1.xyz;
          vec3 worldDir = relWC / dist;
          fieldSample.mediaPathLength = computeMediaPathLength(originWC, worldDir, dist);
        } else {
          fieldSample.mediaPathLength = 0.0;
        }
        #else
        if (u_hasAttenuation == 1 && mediaAttenPerMeter > 0.0) {
          vec3 originWC = t0.xyz + t1.xyz;
          vec3 worldDir = relWC / dist;
          fieldSample.mediaPathLength = computeMediaPathLength(originWC, worldDir, dist);
        } else {
          fieldSample.mediaPathLength = 0.0;
        }
        #endif
        float contrib;
        if (visFactor >= 0.999) {
          contrib = evalSampleContribution(fieldSample, sIdx, flags, true, tex.distance, t2, t3, isOctahedral);
        } else if (visFactor <= 0.001) {
          contrib = evalSampleContribution(fieldSample, sIdx, flags, false, tex.distance, t2, t3, isOctahedral);
        } else {
          float contribLit = evalSampleContribution(fieldSample, sIdx, flags, true, tex.distance, t2, t3, isOctahedral);
          if (occTrans > 0.0) {
            float contribShadow = evalSampleContribution(fieldSample, sIdx, flags, false, tex.distance, t2, t3, isOctahedral);
            if (u_falloffScale == 1) {
              float pLit = pow(10.0, clamp(contribLit, -300.0, 300.0) * 0.1);
              float pShd = pow(10.0, clamp(contribShadow, -300.0, 300.0) * 0.1);
              contrib = 10.0 * (log(max(mix(pShd, pLit, visFactor), 1e-30)) / 2.302585092994046);
            } else {
              contrib = mix(contribShadow, contribLit, visFactor);
            }
          } else {
            contrib = (u_falloffScale == 1)
              ? (contribLit + 10.0 * (log(max(visFactor, 1e-4)) / 2.302585092994046))
              : (contribLit * visFactor);
          }
        }
        if (u_renderMode == 3) {
          weightedAcc = anyWeighted ? max(weightedAcc, contrib) : contrib;
        } else {
          weightedAcc += contrib;
        }
        anyWeighted = true;
      }
    }

    if (u_renderMode == 0 && visFactor > 0.001) {
      float attenR = t5.w;
      float atten = attenR > 0.0 ? 1.0 / (1.0 + pow(dist / attenR, 2.0)) : 1.0;
      float alpha = clamp(t7.a * atten * lobeGain * visFactor, 0.0, 0.95);
      accumRgb = mix(accumRgb, t7.rgb, alpha);

      if (showIntersection && t8.w > 0.0 && visFactor >= 0.5) {
        float wPx = max(1.0, t8.w);
        float dDist = max(fwidth(dist), 0.25);
        bool nearFar = (!isOctahedral && (zMax - localP.z) <= max(fwidth(localP.z) * wPx, 0.5))
          || ((maxDist - dist) <= dDist * wPx)
          || (tex.occludedKind != 0u && abs(tex.distance - dist) <= dDist * wPx * 1.5);

        bool nearPatternEdge = false;
        vec2 stepUv = vec2(u_atlasTexelSize);
        if (localUv.x <= 0.02 || localUv.x >= 0.98 || localUv.y <= 0.02 || localUv.y >= 0.98) {
          nearPatternEdge = true;
        } else {
          vec4 nL = texture(u_atlasTex, clamp(atlasUv - vec2(stepUv.x, 0.0), pageMin, pageMax));
          vec4 nR = texture(u_atlasTex, clamp(atlasUv + vec2(stepUv.x, 0.0), pageMin, pageMax));
          vec4 nD = texture(u_atlasTex, clamp(atlasUv - vec2(0.0, stepUv.y), pageMin, pageMax));
          vec4 nU = texture(u_atlasTex, clamp(atlasUv + vec2(0.0, stepUv.y), pageMin, pageMax));
          if (!decode_atlas_rgba8(nL, maxDist).inPattern ||
              !decode_atlas_rgba8(nR, maxDist).inPattern ||
              !decode_atlas_rgba8(nD, maxDist).inPattern ||
              !decode_atlas_rgba8(nU, maxDist).inPattern) {
            nearPatternEdge = true;
          }
        }

        if (nearFar || nearPatternEdge) {
          accumRgb = mix(accumRgb, t8.rgb, 0.92);
        }
      }
    }
  }

  if (u_renderMode == 1 && coverageSum > 0.001 && u_fieldOpacity > 0.0) {
    float norm = coverageSum / max(u_heatmapMax, 1.0);
    vec3 heat = heatmapRamp(norm);
    accumRgb = mix(baseColor.rgb, heat, clamp(u_fieldOpacity, 0.0, 1.0));
  } else if (u_renderMode == 2) {
    if (bestViewshedVis >= 0.0) {
      vec4 vsColor = mix(
        u_viewshedOccludedColor,
        u_viewshedVisibleColor,
        clamp(bestViewshedVis, 0.0, 1.0)
      );
      accumRgb = mix(baseColor.rgb, vsColor.rgb, clamp(vsColor.a, 0.0, 1.0));
    } else if (anyOutOfRange && u_viewshedOutOfRangeColor.a > 0.0) {
      accumRgb = mix(
        baseColor.rgb,
        u_viewshedOutOfRangeColor.rgb,
        clamp(u_viewshedOutOfRangeColor.a, 0.0, 1.0)
      );
    }
  } else if (u_renderMode == 3 || u_renderMode == 4) {
    if (anyWeighted) {
      if (weightedAcc < u_fieldThreshold) {
        if (u_belowThresholdColor.a > 0.0) {
          accumRgb = mix(
            baseColor.rgb,
            u_belowThresholdColor.rgb,
            clamp(u_belowThresholdColor.a, 0.0, 1.0)
          );
        }
      } else {
        float norm;
        if (u_fieldNormalization == 1) {
          float lMin = log(max(u_fieldMin, 1e-12)) / 2.302585092994046;
          float lMax = log(max(u_fieldMax, 1e-12)) / 2.302585092994046;
          float lVal = log(max(weightedAcc, 1e-12)) / 2.302585092994046;
          norm = clamp((lVal - lMin) / max(lMax - lMin, 1e-6), 0.0, 1.0);
        } else {
          float span = max(u_fieldMax - u_fieldMin, 1e-6);
          norm = clamp((weightedAcc - u_fieldMin) / span, 0.0, 1.0);
        }
        if (u_fieldOpacity > 0.0) {
          vec3 heat = heatmapRamp(norm);
          accumRgb = mix(baseColor.rgb, heat, clamp(u_fieldOpacity, 0.0, 1.0));
        }
      }
    } else if (anyOccluded && u_belowThresholdColor.a > 0.0) {
      accumRgb = mix(
        baseColor.rgb,
        u_belowThresholdColor.rgb,
        clamp(u_belowThresholdColor.a, 0.0, 1.0)
      );
    }
  }

  out_FragColor = vec4(accumRgb, baseColor.a);
}
`;

/**
 * Builds the deferred fragment shader with a compile-time loop bound matching
 * `ScreenTileClusterer.maxSensorsPerTile` (clamped to `[1, 256]`).
 *
 * @param {number} [maxSensorsPerTile=64]
 * @param {object|null} [customField=null]
 * @returns {string}
 */
export function buildDeferredFragmentShader(
  maxSensorsPerTile = 64,
  customField = null,
) {
  const cap = Math.max(
    1,
    Math.min(256, Math.floor(Number(maxSensorsPerTile) || 64)),
  );
  const validated = validateCustomFieldHook(customField);
  const customDefine = validated
    ? "#define OPEN_SENSOR_HAS_CUSTOM_FIELD 1\n"
    : "";
  const contractBlock = `${customDefine}${OPEN_SENSOR_FIELD_SAMPLE_GLSL}\n${
    validated ? validated.glsl : DEFAULT_FIELD_EVALUATOR_GLSL
  }`;
  return SENSOR_DEFERRED_FRAG_GLSL.replace(
    "__MAX_SENSORS_PER_TILE__",
    String(cap),
  ).replace("__OPEN_SENSOR_FIELD_CONTRACT__", contractBlock);
}
