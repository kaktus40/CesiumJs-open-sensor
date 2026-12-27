/**
 * Passe unique `Cesium.PostProcessStage` Clustered/Tiled (`16 × 16` px) pour
 * l'empreinte au sol/bâtiments, le liseré d'intersection exact, la heatmap de
 * N-couverture et le mode viewshed.
 *
 * - Lit `uniform sampler2D depthTexture;` (profondeur complète : globe + 3D
 *   Tiles + entités opaques) via `czm_readDepth` + `czm_screenToEyeCoordinates`
 *   + reconstruction RTC sub-millimétrique (`u_cameraHi`, `u_cameraLo`).
 * - Court-circuite proprement (`stage.enabled = false`) hors `SceneMode.SCENE3D`
 *   (aucun rendu, aucune erreur en 2D / Columbus View / Morphing).
 *
 * @module render/SensorDeferredStage
 */

import { getCesium } from "../cesium.js";
import {
  getGlobeDepthTexture,
  getViewportDimensions,
} from "../cesiumAdapter.js";
import { ATLAS_ENCODING_GLSL } from "../gpu/AtlasEncoding.js";
import { SAMPLE_GAIN_LUT_GLSL } from "../gpu/GainLutTexture.js";
import { OCTAHEDRAL_GLSL } from "../gpu/OctahedralMapping.js";
import { splitVec3 } from "../gpu/PrecisionRtcDf64.js";
import {
  DEFAULT_FIELD_EVALUATOR_GLSL,
  OPEN_SENSOR_FIELD_SAMPLE_GLSL,
  validateCustomFieldHook,
} from "./FieldHookContract.js";
import { ScreenTileClusterer } from "./ScreenTileClusterer.js";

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

function renderModeToInt(mode) {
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

function falloffScaleToInt(scale) {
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
  // Gère le cas où l'angle est juste en dessous de minA (bord périodique)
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
  inout float weightSum
) {
  vec2 uv = clamp(centerUv + offsetUv, pageMin, pageMax);
  AtlasTexel t = decode_atlas_rgba8(texture(u_atlasTex, uv), maxDist);
  if (t.valid && t.inPattern) {
    weightSum += 1.0;
    return (dist <= t.distance + bias) ? 1.0 : 0.0;
  }
  return 0.0;
}

vec3 heatmapRamp(float t) {
  float x = clamp(t, 0.0, 1.0);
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

void main() {
  vec4 baseColor = texture(colorTexture, v_textureCoordinates);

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
  int coverageCount = 0;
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

    vec4 t0 = texelFetch(u_metadataTex, ivec2(0, sIdx), 0); // originHi, maxDist
    vec4 t1 = texelFetch(u_metadataTex, ivec2(1, sIdx), 0); // originLo, zMin
    vec4 t2 = texelFetch(u_metadataTex, ivec2(2, sIdx), 0); // atlas u0, v0, uSpan, vSpan
    vec4 t3 = texelFetch(u_metadataTex, ivec2(3, sIdx), 0); // clockMin, clockSpan, elevMin, elevSpan
    vec4 t4 = texelFetch(u_metadataTex, ivec2(4, sIdx), 0); // invRotRow0, zMax
    vec4 t5 = texelFetch(u_metadataTex, ivec2(5, sIdx), 0); // invRotRow1, attenR
    vec4 t6 = texelFetch(u_metadataTex, ivec2(6, sIdx), 0); // invRotRow2, flags
    vec4 t7 = texelFetch(u_metadataTex, ivec2(7, sIdx), 0); // color
    vec4 t8 = texelFetch(u_metadataTex, ivec2(8, sIdx), 0); // intersectionColor, width

    int flags = int(t6.w + 0.5);
    if ((flags & 1) == 0 || t2.z <= 0.0 || t2.w <= 0.0) {
      continue;
    }
    bool showIntersection = (flags & 4) != 0;
    bool isOctahedral = (flags & 8) != 0;

    // Position RTC exacte par rapport à l'origine du senseur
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

    // Clamp demi-texel dans la page d'atlas (zéro bavure inter-pages)
    vec2 pad = vec2(0.5 * u_atlasTexelSize);
    vec2 pageMin = t2.xy + pad;
    vec2 pageMax = t2.xy + t2.zw - pad;
    vec2 atlasUv = clamp(t2.xy + localUv * t2.zw, pageMin, pageMax);

    vec4 rawTexel = texture(u_atlasTex, atlasUv);
    AtlasTexel tex = decode_atlas_rgba8(rawTexel, maxDist);
    if (!tex.valid || !tex.inPattern) {
      continue;
    }

    // Tolérance géométrique anti-acné sur la surface impactée
    float bias = max(0.75, dist * 0.0025);
    bool visible = dist <= tex.distance + bias;

    if (visible) {
      coverageCount++;
      anyVisible = true;
    } else {
      anyOccluded = true;
    }

    if (u_renderMode == 2) {
      float visFactor = visible ? 1.0 : 0.0;
      if (u_pcfEnabled == 1) {
        float visSum = visFactor;
        float weightSum = 1.0;
        vec2 pcfStep = vec2(u_atlasTexelSize * max(0.5, u_pcfRadius));
        visSum += samplePcfTap(atlasUv, vec2(-pcfStep.x, -pcfStep.y), pageMin, pageMax, maxDist, dist, bias, weightSum);
        visSum += samplePcfTap(atlasUv, vec2(pcfStep.x, -pcfStep.y), pageMin, pageMax, maxDist, dist, bias, weightSum);
        visSum += samplePcfTap(atlasUv, vec2(-pcfStep.x, pcfStep.y), pageMin, pageMax, maxDist, dist, bias, weightSum);
        visSum += samplePcfTap(atlasUv, vec2(pcfStep.x, pcfStep.y), pageMin, pageMax, maxDist, dist, bias, weightSum);
        visFactor = visSum / weightSum;
      }
      bestViewshedVis = max(bestViewshedVis, visFactor);
    }

    float angularFalloff = 0.0;
    float mediaAttenPerMeter = 0.0;
    float lobeEdge = 1.0;
    float lobeGain = 1.0;
    if (u_renderMode == 0 || u_renderMode == 3 || u_renderMode == 4) {
      vec4 t11 = texelFetch(u_metadataTex, ivec2(11, sIdx), 0); // angularFalloff, mediaAttenuationPerMeter
      angularFalloff = max(0.0, t11.x);
      mediaAttenPerMeter = max(0.0, t11.y);
      if (angularFalloff > 0.0) {
        float radialNorm = isOctahedral
          ? clamp(acos(clamp(localDir.z, -1.0, 1.0)) / 3.141592653589793, 0.0, 1.0)
          : clamp(length((localUv - vec2(0.5)) * 2.0), 0.0, 1.0);
        lobeEdge = clamp(1.0 - radialNorm * radialNorm, 0.0, 1.0);
        lobeGain = pow(lobeEdge, angularFalloff);
      }
    }

    if (u_renderMode == 3 || u_renderMode == 4) {
      vec4 t10 = texelFetch(u_metadataTex, ivec2(10, sIdx), 0); // weight, exp, refDist, occludedTransmission
      float w = t10.x;
      float expVal = max(0.0, t10.y);
      float refDist = max(1e-3, t10.z);
      float occTrans = max(0.0, t10.w);
      if (visible || occTrans > 0.0) {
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
        fieldSample.falloffScale = u_falloffScale;
        fieldSample.shadowDepthM = visible ? 0.0 : max(0.0, dist - tex.distance);
        fieldSample.grazingAngleRad = 0.0;
        fieldSample.shadowClearanceM = 0.0;
        #ifdef OPEN_SENSOR_HAS_CUSTOM_FIELD
        if (!visible) {
          vec2 gz = computeShadowGrazing(t2, t3, isOctahedral, localDir, dist, maxDist);
          fieldSample.grazingAngleRad = gz.x;
          fieldSample.shadowClearanceM = gz.y;
        }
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
        float contrib = evaluateCustomField(fieldSample);
        if ((flags & 16) != 0) {
          vec2 hv = sampleGainLutHV(sIdx, fieldSample.azimuthRad, fieldSample.elevationRad);
          if ((flags & 32) != 0) {
            float dbSum = hv.x + hv.y;
            contrib = (u_falloffScale == 1) ? (contrib + dbSum) : (contrib * pow(10.0, dbSum * 0.1));
          } else {
            float linProd = max(0.0, hv.x * hv.y);
            contrib = (u_falloffScale == 1) ? (contrib + 10.0 * (log(max(linProd, 1e-6)) / 2.302585092994046)) : (contrib * linProd);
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

    if (u_renderMode == 0 && visible) {
      float attenR = t5.w;
      float atten = attenR > 0.0 ? 1.0 / (1.0 + pow(dist / attenR, 2.0)) : 1.0;
      float alpha = clamp(t7.a * atten * lobeGain, 0.0, 0.95);
      accumRgb = mix(accumRgb, t7.rgb, alpha);

      if (showIntersection && t8.w > 0.0) {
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

  if (u_renderMode == 1 && coverageCount > 0 && u_fieldOpacity > 0.0) {
    float norm = float(coverageCount) / max(u_heatmapMax, 1.0);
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

/**
 * Normalizes and clamps `fieldOpacity` to `[0.0, 1.0]` (default `0.65`).
 *
 * @param {number} [value=0.65] Requested overlay blend opacity.
 * @returns {number} Clamped opacity in `[0.0, 1.0]`.
 */
export function normalizeFieldOpacity(value) {
  return Number.isFinite(value)
    ? Math.max(0.0, Math.min(1.0, Number(value)))
    : 0.65;
}

/**
 * Passe `PostProcessStage` unique pour l'empreinte, le liseré, la heatmap et
 * le viewshed en scène 3D.
 */
export class SensorDeferredStage {
  /**
   * @param {object} options
   * @param {object} options.scene Instance `Cesium.Scene`.
   * @param {object} options.atlas Instance `SensorVisibilityAtlas`.
   * @param {object} options.metadata Instance `SensorMetadataTexture`.
   * @param {Function} options.getSensors Fournisseur des senseurs actifs (ordre = lignes de `metadata`).
   * @param {string} [options.renderMode=RENDER_MODE.FOOTPRINT]
   * @param {number} [options.heatmapMax=5]
   * @param {number} [options.tileSize=16]
   */
  constructor(options = {}) {
    if (!options.scene || !options.atlas || !options.metadata) {
      throw new Error(
        "SensorDeferredStage requires scene, atlas, and metadata.",
      );
    }
    const Cesium = getCesium();
    const {
      Cartesian2,
      Cartesian3,
      Cartesian4,
      PixelDatatype,
      PixelFormat,
      PostProcessStage,
      Sampler,
      SceneMode,
      Texture,
      TextureMagnificationFilter,
      TextureMinificationFilter,
      TextureWrap,
    } = Cesium;

    this._scene = options.scene;
    this._atlas = options.atlas;
    this._metadata = options.metadata;
    this._getSensors =
      typeof options.getSensors === "function" ? options.getSensors : () => [];

    this._renderMode = options.renderMode || RENDER_MODE.FOOTPRINT;
    this._heatmapMax = Math.max(1, options.heatmapMax || 5);
    this._enabled = options.enabled !== false;
    this._pcfEnabled = Boolean(options.pcfEnabled);
    this._pcfRadius = Number.isFinite(options.pcfRadius)
      ? Math.max(0.5, Number(options.pcfRadius))
      : 1.25;
    this._Vec4Ctor =
      Cartesian4 ||
      function Vec4(x, y, z, w) {
        this.x = x;
        this.y = y;
        this.z = z;
        this.w = w;
      };
    this._viewshedVisibleColor = this._toVec4(
      options.viewshedVisibleColor,
      [0.15, 0.85, 0.35, 0.45],
    );
    this._viewshedOccludedColor = this._toVec4(
      options.viewshedOccludedColor,
      [0.9, 0.18, 0.18, 0.45],
    );
    this._viewshedOutOfRangeColor = this._toVec4(
      options.viewshedOutOfRangeColor,
      [0.55, 0.55, 0.6, 0.0],
    );
    this._falloffScale =
      options.falloffScale === FALLOFF_SCALE.LOG
        ? FALLOFF_SCALE.LOG
        : FALLOFF_SCALE.POWER;
    this._fieldNormalization =
      options.fieldNormalization === "log10" ? "log10" : "linear";
    this._fieldOpacity = normalizeFieldOpacity(options.fieldOpacity);
    this._fieldMin = Number.isFinite(options.fieldMin)
      ? Number(options.fieldMin)
      : 0.0;
    this._fieldMax = Number.isFinite(options.fieldMax)
      ? Number(options.fieldMax)
      : 1.0;
    this._fieldThreshold = Number.isFinite(options.fieldThreshold)
      ? Number(options.fieldThreshold)
      : -1e30;
    this._belowThresholdColor = this._toVec4(
      options.belowThresholdColor,
      [0.25, 0.25, 0.3, 0.0],
    );
    this._customField = validateCustomFieldHook(options.customField);
    this._gainLut = options.gainLut || null;
    this._getTerrainField = options.getTerrainField || (() => null);
    this._getAttenuationField = options.getAttenuationField || (() => null);
    this._getAttenuationSteps = options.getAttenuationSteps || (() => 12);
    this._dummyRect = { x: 0, y: 0, z: 0, w: 0 };
    this._terrainRectUniform = { x: 0, y: 0, z: 0, w: 0 };
    this._attenRectUniform = { x: 0, y: 0, z: 0, w: 0 };

    const maxSensorsPerTile = Math.max(
      1,
      Math.min(256, Math.floor(Number(options.maxSensorsPerTile) || 64)),
    );
    this._clusterer = new ScreenTileClusterer({
      tileSize: options.tileSize,
      maxSensorsPerTile,
    });
    this._cameraHi = new Cartesian3();
    this._cameraLo = new Cartesian3();
    this._viewportSize = new Cartesian2(1, 1);
    this._tileGridSize = new Cartesian2(1, 1);
    this._scratchHi = new Float32Array(3);
    this._scratchLo = new Float32Array(3);
    this._dummyRgba8 = null;
    this._dummyRgba32f = null;
    this._destroyed = false;

    const ensureDummies = () => {
      const ctx = this._scene.context;
      if (!ctx) {
        return;
      }
      if (!this._dummyRgba8 || this._dummyRgba8.isDestroyed?.()) {
        this._dummyRgba8 = new Texture({
          context: ctx,
          width: 1,
          height: 1,
          pixelFormat: PixelFormat.RGBA,
          pixelDatatype: PixelDatatype.UNSIGNED_BYTE,
          flipY: false,
          sampler: new Sampler({
            wrapS: TextureWrap.CLAMP_TO_EDGE,
            wrapT: TextureWrap.CLAMP_TO_EDGE,
            minificationFilter: TextureMinificationFilter.NEAREST,
            magnificationFilter: TextureMagnificationFilter.NEAREST,
          }),
          source: {
            width: 1,
            height: 1,
            arrayBufferView: new Uint8Array([0, 0, 0, 0]),
          },
        });
      }
      if (!this._dummyRgba32f || this._dummyRgba32f.isDestroyed?.()) {
        this._dummyRgba32f = new Texture({
          context: ctx,
          width: 1,
          height: 1,
          pixelFormat: PixelFormat.RGBA,
          pixelDatatype: PixelDatatype.FLOAT,
          flipY: false,
          sampler: new Sampler({
            wrapS: TextureWrap.CLAMP_TO_EDGE,
            wrapT: TextureWrap.CLAMP_TO_EDGE,
            minificationFilter: TextureMinificationFilter.NEAREST,
            magnificationFilter: TextureMagnificationFilter.NEAREST,
          }),
          source: {
            width: 1,
            height: 1,
            arrayBufferView: new Float32Array([0, 0, 0, 0]),
          },
        });
      }
    };

    ensureDummies();

    this._stage = new PostProcessStage({
      name: options.name || "open_sensor_deferred_stage",
      fragmentShader: buildDeferredFragmentShader(
        maxSensorsPerTile,
        this._customField,
      ),
      uniforms: {
        u_atlasTex: () => {
          ensureDummies();
          return this._atlas.getCesiumTexture() || this._dummyRgba8;
        },
        u_metadataTex: () => {
          ensureDummies();
          return this._metadata.getCesiumTexture() || this._dummyRgba32f;
        },
        u_tileMetaTex: () => {
          ensureDummies();
          return this._clusterer.metaTexture || this._dummyRgba32f;
        },
        u_tileIndicesTex: () => {
          ensureDummies();
          return this._clusterer.indicesTexture || this._dummyRgba32f;
        },
        u_globeDepthTex: () => {
          ensureDummies();
          return getGlobeDepthTexture(this._scene) || this._dummyRgba8;
        },
        u_gainLutTex: () => {
          ensureDummies();
          return this._gainLut?.getCesiumTexture?.() || this._dummyRgba32f;
        },
        u_cameraHi: () => this._cameraHi,
        u_cameraLo: () => this._cameraLo,
        u_viewportSize: () => this._viewportSize,
        u_tileGridSize: () => this._tileGridSize,
        u_tileSize: () => this._clusterer.tileSize,
        u_indexTexWidth: () => this._clusterer.indexTextureWidth,
        u_renderMode: () => renderModeToInt(this._renderMode),
        u_heatmapMax: () => this._heatmapMax,
        u_atlasTexelSize: () => 1.0 / Math.max(1, this._atlas.size),
        u_pcfEnabled: () => (this._pcfEnabled ? 1 : 0),
        u_pcfRadius: () => this._pcfRadius,
        u_viewshedVisibleColor: () => this._viewshedVisibleColor,
        u_viewshedOccludedColor: () => this._viewshedOccludedColor,
        u_viewshedOutOfRangeColor: () => this._viewshedOutOfRangeColor,
        u_falloffScale: () => falloffScaleToInt(this._falloffScale),
        u_fieldNormalization: () =>
          this._fieldNormalization === "log10" ? 1 : 0,
        u_fieldOpacity: () => this._fieldOpacity,
        u_fieldMin: () => this._fieldMin,
        u_fieldMax: () => this._fieldMax,
        u_fieldThreshold: () => this._fieldThreshold,
        u_belowThresholdColor: () => this._belowThresholdColor,
        u_terrainTex: () => {
          ensureDummies();
          const tf = this._getTerrainField();
          return (
            (tf && tf.sampledCount > 0 ? tf.getCesiumTexture?.() : null) ||
            this._dummyRgba32f
          );
        },
        u_hasTerrain: () => {
          const tf = this._getTerrainField();
          return tf && tf.sampledCount > 0 && tf.getCesiumTexture?.() ? 1 : 0;
        },
        u_terrainRect: () => {
          const tf = this._getTerrainField();
          if (tf && tf.sampledCount > 0 && tf.rectangle) {
            this._terrainRectUniform.x = tf.rectangle.west;
            this._terrainRectUniform.y = tf.rectangle.south;
            this._terrainRectUniform.z = tf.rectangle.east;
            this._terrainRectUniform.w = tf.rectangle.north;
            return this._terrainRectUniform;
          }
          return this._dummyRect;
        },
        u_attenuationTex: () => {
          ensureDummies();
          const af = this._getAttenuationField();
          return (
            (af && af.sampledCount > 0 ? af.getCesiumTexture?.() : null) ||
            this._dummyRgba32f
          );
        },
        u_hasAttenuation: () => {
          const af = this._getAttenuationField();
          return af && af.sampledCount > 0 && af.getCesiumTexture?.() ? 1 : 0;
        },
        u_attenuationRect: () => {
          const af = this._getAttenuationField();
          if (af && af.sampledCount > 0 && af.rectangle) {
            this._attenRectUniform.x = af.rectangle.west;
            this._attenRectUniform.y = af.rectangle.south;
            this._attenRectUniform.z = af.rectangle.east;
            this._attenRectUniform.w = af.rectangle.north;
            return this._attenRectUniform;
          }
          return this._dummyRect;
        },
        u_attenuationSteps: () => this._getAttenuationSteps(),
      },
    });
    this._stage.enabled = false;
    this._scene.postProcessStages.add(this._stage);

    this._removePreRender = this._scene.preRender.addEventListener(() => {
      this._onPreRender(SceneMode);
    });
  }

  get stage() {
    return this._stage;
  }

  get clusterer() {
    return this._clusterer;
  }

  get enabled() {
    return this._enabled;
  }

  set enabled(val) {
    this._enabled = Boolean(val);
    if (!this._enabled && this._stage) {
      this._stage.enabled = false;
    }
    this._scene?.requestRender?.();
  }

  get renderMode() {
    return this._renderMode;
  }

  set renderMode(mode) {
    this._renderMode = mode || RENDER_MODE.FOOTPRINT;
    this._scene?.requestRender?.();
  }

  get heatmapMax() {
    return this._heatmapMax;
  }

  set heatmapMax(val) {
    this._heatmapMax = Math.max(1, Number(val) || 1);
    this._scene?.requestRender?.();
  }

  get pcfEnabled() {
    return this._pcfEnabled;
  }

  get fieldNormalization() {
    return this._fieldNormalization;
  }

  set fieldNormalization(mode) {
    this._fieldNormalization = mode === "log10" ? "log10" : "linear";
    this._scene?.requestRender?.();
  }

  /**
   * Overlay blend opacity for `HEATMAP`, `WEIGHTED_MAX`, and `WEIGHTED_SUM` in `[0.0, 1.0]`.
   *
   * @returns {number}
   */
  get fieldOpacity() {
    return this._fieldOpacity;
  }

  /**
   * Updates `u_fieldOpacity` immediately without recompiling shaders or rebuilding the atlas.
   *
   * @param {number} val
   */
  set fieldOpacity(val) {
    this._fieldOpacity = normalizeFieldOpacity(val);
    this._scene?.requestRender?.();
  }

  set pcfEnabled(val) {
    this._pcfEnabled = Boolean(val);
    this._scene?.requestRender?.();
  }

  get pcfRadius() {
    return this._pcfRadius;
  }

  set pcfRadius(val) {
    if (Number.isFinite(val)) {
      this._pcfRadius = Math.max(0.5, Number(val));
      this._scene?.requestRender?.();
    }
  }

  get viewshedVisibleColor() {
    return this._viewshedVisibleColor;
  }

  set viewshedVisibleColor(color) {
    this._viewshedVisibleColor = this._toVec4(
      color,
      [0.15, 0.85, 0.35, 0.45],
      this._viewshedVisibleColor,
    );
    this._scene?.requestRender?.();
  }

  get viewshedOccludedColor() {
    return this._viewshedOccludedColor;
  }

  set viewshedOccludedColor(color) {
    this._viewshedOccludedColor = this._toVec4(
      color,
      [0.9, 0.18, 0.18, 0.45],
      this._viewshedOccludedColor,
    );
    this._scene?.requestRender?.();
  }

  get falloffScale() {
    return this._falloffScale;
  }

  set falloffScale(scale) {
    this._falloffScale =
      scale === FALLOFF_SCALE.LOG ? FALLOFF_SCALE.LOG : FALLOFF_SCALE.POWER;
    this._scene?.requestRender?.();
  }

  get fieldMin() {
    return this._fieldMin;
  }

  set fieldMin(val) {
    if (Number.isFinite(val)) {
      this._fieldMin = Number(val);
      this._scene?.requestRender?.();
    }
  }

  get fieldMax() {
    return this._fieldMax;
  }

  set fieldMax(val) {
    if (Number.isFinite(val)) {
      this._fieldMax = Number(val);
      this._scene?.requestRender?.();
    }
  }

  get fieldThreshold() {
    return this._fieldThreshold;
  }

  set fieldThreshold(val) {
    if (Number.isFinite(val)) {
      this._fieldThreshold = Number(val);
      this._scene?.requestRender?.();
    }
  }

  get belowThresholdColor() {
    return this._belowThresholdColor;
  }

  set belowThresholdColor(color) {
    this._belowThresholdColor = this._toVec4(
      color,
      [0.25, 0.25, 0.3, 0.0],
      this._belowThresholdColor,
    );
    this._scene?.requestRender?.();
  }

  get viewshedOutOfRangeColor() {
    return this._viewshedOutOfRangeColor;
  }

  set viewshedOutOfRangeColor(color) {
    this._viewshedOutOfRangeColor = this._toVec4(
      color,
      [0.55, 0.55, 0.6, 0.0],
      this._viewshedOutOfRangeColor,
    );
    this._scene?.requestRender?.();
  }

  _toVec4(color, fallback, target = null) {
    const out =
      target ||
      new this._Vec4Ctor(fallback[0], fallback[1], fallback[2], fallback[3]);
    if (!color) {
      out.x = fallback[0];
      out.y = fallback[1];
      out.z = fallback[2];
      out.w = fallback[3];
      return out;
    }
    if (Array.isArray(color)) {
      out.x = Number.isFinite(color[0]) ? color[0] : fallback[0];
      out.y = Number.isFinite(color[1]) ? color[1] : fallback[1];
      out.z = Number.isFinite(color[2]) ? color[2] : fallback[2];
      out.w = Number.isFinite(color[3]) ? color[3] : fallback[3];
      return out;
    }
    out.x = Number.isFinite(color.red)
      ? color.red
      : Number.isFinite(color.x)
        ? color.x
        : fallback[0];
    out.y = Number.isFinite(color.green)
      ? color.green
      : Number.isFinite(color.y)
        ? color.y
        : fallback[1];
    out.z = Number.isFinite(color.blue)
      ? color.blue
      : Number.isFinite(color.z)
        ? color.z
        : fallback[2];
    out.w = Number.isFinite(color.alpha)
      ? color.alpha
      : Number.isFinite(color.w)
        ? color.w
        : fallback[3];
    return out;
  }

  isDestroyed() {
    return this._destroyed;
  }

  _onPreRender(SceneMode) {
    if (this._destroyed || !this._stage) {
      return;
    }
    const scene = this._scene;
    // Court-circuit propre hors SceneMode.SCENE3D
    if (!this._enabled || scene.mode !== SceneMode.SCENE3D) {
      this._stage.enabled = false;
      return;
    }

    const sensors = this._getSensors();
    if (!sensors || sensors.length === 0) {
      this._stage.enabled = false;
      return;
    }

    const ctx = scene.context;
    const { width: vw, height: vh } = getViewportDimensions(scene);
    const cam = scene.camera;

    this._metadata.syncToCesiumContext(ctx);
    const tf = this._getTerrainField();
    if (tf && tf.sampledCount > 0) {
      tf.syncToCesiumContext?.(ctx);
    }
    const af = this._getAttenuationField();
    if (af && af.sampledCount > 0) {
      af.syncToCesiumContext?.(ctx);
    }
    const stats = this._clusterer.cluster(sensors, {
      viewMatrix: cam.viewMatrix,
      projectionMatrix: cam.frustum.projectionMatrix,
      viewportWidth: vw,
      viewportHeight: vh,
      near: cam.frustum.near || 1.0,
    });
    if (stats.activeSensors === 0) {
      this._stage.enabled = false;
      return;
    }
    this._clusterer.syncToCesiumContext(ctx);

    splitVec3(cam.positionWC, this._scratchHi, this._scratchLo);
    this._cameraHi.x = this._scratchHi[0];
    this._cameraHi.y = this._scratchHi[1];
    this._cameraHi.z = this._scratchHi[2];
    this._cameraLo.x = this._scratchLo[0];
    this._cameraLo.y = this._scratchLo[1];
    this._cameraLo.z = this._scratchLo[2];
    this._viewportSize.x = vw;
    this._viewportSize.y = vh;
    this._tileGridSize.x = stats.tilesX;
    this._tileGridSize.y = stats.tilesY;

    this._stage.enabled = true;
  }

  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._removePreRender?.();
    this._removePreRender = null;
    if (this._stage && this._scene?.postProcessStages) {
      try {
        this._scene.postProcessStages.remove(this._stage);
      } catch {
        // Déjà retiré lors de la destruction de la scène
      }
    }
    this._stage = null;
    this._clusterer.destroy();
    if (this._dummyRgba8 && !this._dummyRgba8.isDestroyed?.()) {
      this._dummyRgba8.destroy();
    }
    if (this._dummyRgba32f && !this._dummyRgba32f.isDestroyed?.()) {
      this._dummyRgba32f.destroy();
    }
    this._dummyRgba8 = null;
    this._dummyRgba32f = null;
    this._scene = null;
  }
}
