/**
 * Primitive CesiumJS custom rendant tous les volumes aériens 3D de senseurs en
 * **1 seul `Cesium.DrawCommand` instancié** (`instanceCount = N`) via
 * _Vertex Texture Fetch_ (VTF) dans `SensorVisibilityAtlas` et
 * `SensorMetadataTexture`.
 *
 * Caractéristiques :
 * - Zéro reconstruction de maillage CPU et zéro recréation de primitive lors
 *   des mouvements ou changements d'occlusion.
 * - Atténuation physique radiale $\alpha(r) = \alpha_0 / (1 + (r / r_0)^2)$
 *   native par instance.
 * - Picking natif `scene.pick()` par instance (`context.createPickId(sensor)`
 *   stocké dans le texel 9 de `SensorMetadataTexture` et émis via `pickId`).
 * - Court-circuit propre sans erreur hors `SceneMode.SCENE3D`.
 *
 * @module render/InstancedSensorVolume
 */

import { getCesium } from "../cesium.js";
import { ATLAS_ENCODING_GLSL } from "../gpu/AtlasEncoding.js";
import { SAMPLE_GAIN_LUT_GLSL } from "../gpu/GainLutTexture.js";
import { OCTAHEDRAL_GLSL } from "../gpu/OctahedralMapping.js";
import { splitVec3 } from "../gpu/PrecisionRtcDf64.js";

const INSTANCED_VOLUME_VERT_GLSL = /* glsl */ `
in vec3 a_uvPart;

uniform sampler2D u_atlasTex;
uniform sampler2D u_metadataTex;
uniform sampler2D u_gainLutTex;
uniform vec3 u_cameraHi;
uniform vec3 u_cameraLo;
uniform float u_atlasTexelSize;

out vec4 v_color;
out vec4 v_pickColor;
out float v_range;
out float v_attenRadius;
out float v_maxDist;
out vec2 v_atlasUv;
out float v_isSkirt;
out float v_lobeGain;

${OCTAHEDRAL_GLSL}
${ATLAS_ENCODING_GLSL}
${SAMPLE_GAIN_LUT_GLSL}

void main() {
  int sIdx = gl_InstanceID;

  vec4 t0 = texelFetch(u_metadataTex, ivec2(0, sIdx), 0); // originHi, maxDist
  vec4 t1 = texelFetch(u_metadataTex, ivec2(1, sIdx), 0); // originLo, zMin
  vec4 t2 = texelFetch(u_metadataTex, ivec2(2, sIdx), 0); // atlas u0, v0, uSpan, vSpan
  vec4 t3 = texelFetch(u_metadataTex, ivec2(3, sIdx), 0); // clockMin, clockSpan, elevMin, elevSpan
  vec4 t4 = texelFetch(u_metadataTex, ivec2(4, sIdx), 0); // invRotRow0, zMax
  vec4 t5 = texelFetch(u_metadataTex, ivec2(5, sIdx), 0); // invRotRow1, attenR
  vec4 t6 = texelFetch(u_metadataTex, ivec2(6, sIdx), 0); // invRotRow2, flags
  vec4 t7 = texelFetch(u_metadataTex, ivec2(7, sIdx), 0); // color
  vec4 t9 = texelFetch(u_metadataTex, ivec2(9, sIdx), 0); // pickColor

  int flags = int(t6.w + 0.5);
  bool visible = (flags & 1) != 0 && (flags & 2) != 0 && t2.z > 0.0 && t2.w > 0.0;
  // Step 1: Identify which part of the template mesh this vertex belongs to.
  // - shellPart = 0 : outer spherical cap (at distance tEnd)
  // - shellPart = 1 : lower elevation rim wall (connects tStart to tEnd)
  // - shellPart = 2 : upper elevation rim wall (closes torus / lidar / SAR)
  // - shellPart = 3, 4 : left/right azimuthal walls for partial clock wedges
  bool isOctahedral = (flags & 8) != 0;
  bool isRimSkirt = a_uvPart.z > 0.5 && a_uvPart.z < 2.5;
  bool isUpperSkirt = a_uvPart.z > 1.5 && a_uvPart.z < 2.5;
  bool isClockWall = a_uvPart.z > 2.5;
  bool isMaxClockWall = a_uvPart.z > 3.5;
  bool isAnyWall = a_uvPart.z > 0.5;

  v_color = t7;
  v_pickColor = t9;
  v_attenRadius = t5.w;

  // Step 2: Collapse unused wall parts off-screen (outside clip space [-1, 1])
  // so we can reuse one single template mesh for all sensor shapes.
  bool hasUpperRim = (t3.z + t3.w) < 1.56; // < ~90 deg => open top rim exists
  bool hasClockWalls = t3.y < 6.28;        // < 360 deg => azimuthal wedge walls exist
  bool skipUpper = isUpperSkirt && (!hasUpperRim || (isOctahedral && t3.w >= 3.13));
  bool skipLower = (a_uvPart.z > 0.5 && a_uvPart.z < 1.5) && isOctahedral && t3.w >= 3.13;
  bool skipClock = isClockWall && !hasClockWalls;
  if (!visible || skipUpper || skipLower || skipClock) {
    v_range = 0.0;
    v_maxDist = 1.0;
    v_atlasUv = vec2(0.0);
    v_isSkirt = 0.0;
    v_lobeGain = 1.0;
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }

  float u = isClockWall ? (isMaxClockWall ? 1.0 : 0.0) : a_uvPart.x;
  float v = isClockWall ? a_uvPart.x : (isRimSkirt ? 0.0 : a_uvPart.y);
  float maxDist = t0.w;
  float zMin = t1.w;
  float zMax = t4.w;

  vec2 pad = vec2(0.5 * u_atlasTexelSize);
  vec2 pageMin = t2.xy + pad;
  vec2 pageMax = t2.xy + t2.zw - pad;

  // For angular non-conic patterns (rectangular, elliptical, antennas), locate
  // the actual lower elevation boundary in column u (smoothed across neighbors
  // to avoid 1/256 texel staircasing) so the skirt follows the true pyramid faces.
  bool skipSkirtColumn = false;
  if (isRimSkirt && !isOctahedral) {
    float du = 1.0 / 128.0;
    float vSum = 0.0;
    float vCount = 0.0;
    for (int s = -1; s <= 1; s++) {
      float us = fract(u + float(s) * du);
      float vFound = 0.0;
      bool hit = false;
      for (int k = 0; k <= 32; k++) {
        float vk = float(k) / 32.0;
        vec2 uvK = clamp(t2.xy + vec2(us, vk) * t2.zw, pageMin, pageMax);
        AtlasTexel tk = decode_atlas_rgba8(texture(u_atlasTex, uvK), maxDist);
        if (tk.inPattern) {
          vFound = vk;
          hit = true;
          break;
        }
      }
      if (hit && vFound > 0.0) {
        float lo = max(0.0, vFound - 1.0 / 32.0);
        float hi = vFound;
        for (int r = 0; r < 5; r++) {
          float mid = 0.5 * (lo + hi);
          vec2 uvM = clamp(t2.xy + vec2(us, mid) * t2.zw, pageMin, pageMax);
          AtlasTexel tm = decode_atlas_rgba8(texture(u_atlasTex, uvM), maxDist);
          if (tm.inPattern) {
            hi = mid;
          } else {
            lo = mid;
          }
        }
        vFound = hi;
      }
      if (hit) {
        float w = (s == 0) ? 2.0 : 1.0;
        vSum += w * vFound;
        vCount += w;
      }
    }
    skipSkirtColumn = (vCount <= 0.0);
    float oneTexelV = u_atlasTexelSize / max(t2.w, 1e-6);
    v = !skipSkirtColumn ? min(1.0, (vSum / vCount) + 1.5 * oneTexelV) : 0.0;
  }

  float clkSpan = min(t3.y, 6.2831853);
  float clk = t3.x + u * clkSpan;
  float elev = isUpperSkirt ? (t3.z + t3.w) : (t3.z + v * t3.w);
  float ce = cos(elev);
  vec3 localDir = vec3(ce * cos(clk), ce * sin(clk), sin(elev));
  vec2 sampleUv = isOctahedral ? oct_encode(localDir) : vec2(u, v);

  vec2 atlasUv = clamp(t2.xy + sampleUv * t2.zw, pageMin, pageMax);
  AtlasTexel tex = decode_atlas_rgba8(texture(u_atlasTex, atlasUv), maxDist);
  if (isRimSkirt && isOctahedral && !tex.inPattern) {
    skipSkirtColumn = true;
  }

  // Smooth continuous ground/ellipsoid distances across valid neighbors (and
  // extrapolate from valid in-pattern neighbors at pattern boundaries to avoid
  // spikes to maxDist on triangles straddling the boundary).
  float smoothedDist = tex.distance;
  bool hasValidDist = tex.valid;
  {
    vec2 stepUv = vec2(u_atlasTexelSize);
    vec2 texCoord = atlasUv / u_atlasTexelSize - 0.5;
    vec2 f = fract(texCoord);
    vec2 uv00 = clamp((floor(texCoord) + 0.5) * u_atlasTexelSize, pageMin, pageMax);
    vec2 uv10 = clamp(uv00 + vec2(stepUv.x, 0.0), pageMin, pageMax);
    vec2 uv01 = clamp(uv00 + vec2(0.0, stepUv.y), pageMin, pageMax);
    vec2 uv11 = clamp(uv00 + stepUv, pageMin, pageMax);
    AtlasTexel t00 = decode_atlas_rgba8(texture(u_atlasTex, uv00), maxDist);
    AtlasTexel t10 = decode_atlas_rgba8(texture(u_atlasTex, uv10), maxDist);
    AtlasTexel t01 = decode_atlas_rgba8(texture(u_atlasTex, uv01), maxDist);
    AtlasTexel t11 = decode_atlas_rgba8(texture(u_atlasTex, uv11), maxDist);
    float refDist = tex.valid ? tex.distance : (t00.valid ? t00.distance : (t10.valid ? t10.distance : (t01.valid ? t01.distance : t11.distance)));
    float tol = max(10.0, 0.15 * refDist);
    float w00 = (t00.valid && abs(t00.distance - refDist) < tol) ? (1.0 - f.x) * (1.0 - f.y) : 0.0;
    float w10 = (t10.valid && abs(t10.distance - refDist) < tol) ? f.x * (1.0 - f.y) : 0.0;
    float w01 = (t01.valid && abs(t01.distance - refDist) < tol) ? (1.0 - f.x) * f.y : 0.0;
    float w11 = (t11.valid && abs(t11.distance - refDist) < tol) ? f.x * f.y : 0.0;
    float wSum = w00 + w10 + w01 + w11;
    if (wSum > 0.001) {
      smoothedDist = (w00 * t00.distance + w10 * t10.distance + w01 * t01.distance + w11 * t11.distance) / wSum;
      hasValidDist = true;
    }
  }

  float tBound = (!isOctahedral && localDir.z > 1e-6)
    ? min(maxDist, zMax / max(localDir.z, 1e-6))
    : maxDist;
  float tEnd = hasValidDist ? min(tBound, smoothedDist) : tBound;
  float tStart = (!isOctahedral && localDir.z > 1e-6)
    ? min(tEnd, zMin / max(localDir.z, 1e-6))
    : 0.0;

  float t = skipSkirtColumn
    ? 0.0
    : (isAnyWall ? mix(tStart, tEnd, a_uvPart.y) : tEnd);
  v_range = t;
  v_maxDist = maxDist;
  v_atlasUv = atlasUv;
  v_isSkirt = (isAnyWall && !skipSkirtColumn) ? 1.0 : 0.0;

  vec4 t11 = texelFetch(u_metadataTex, ivec2(11, sIdx), 0); // angularFalloff
  float angFalloff = max(0.0, t11.x);
  if (angFalloff > 0.0) {
    float radialNorm = isOctahedral
      ? clamp(acos(clamp(localDir.z, -1.0, 1.0)) / 3.141592653589793, 0.0, 1.0)
      : clamp(length((vec2(u, v) - vec2(0.5)) * 2.0), 0.0, 1.0);
    float lobeEdge = clamp(1.0 - radialNorm * radialNorm, 0.0, 1.0);
    v_lobeGain = pow(lobeEdge, angFalloff);
  } else {
    v_lobeGain = 1.0;
  }
  if ((flags & 16) != 0) {
    float azRad = atan(localDir.y, localDir.x);
    float elRad = asin(clamp(localDir.z, -1.0, 1.0));
    vec2 hv = sampleGainLutHV(sIdx, azRad, elRad);
    float lutFactor = (flags & 32) != 0
      ? clamp(pow(10.0, (hv.x + hv.y) * 0.1), 0.0, 1.0)
      : clamp(hv.x * hv.y, 0.0, 1.0);
    v_lobeGain *= lutFactor;
  }

  vec3 pLocal = localDir * t;

  // rot = transpose(invRot) (invRot lignes stockées dans t4.xyz, t5.xyz, t6.xyz)
  vec3 pWorldOff =
    t4.xyz * pLocal.x +
    t5.xyz * pLocal.y +
    t6.xyz * pLocal.z;

  vec3 posRelCam = (t0.xyz - u_cameraHi) + (t1.xyz - u_cameraLo) + pWorldOff;
  vec4 posEC = vec4(czm_viewRotation * posRelCam, 1.0);
  gl_Position = czm_projection * posEC;
}
`;

const INSTANCED_VOLUME_FRAG_GLSL = /* glsl */ `
uniform sampler2D u_atlasTex;

in vec4 v_color;
in vec4 v_pickColor;
in float v_range;
in float v_attenRadius;
in float v_maxDist;
in vec2 v_atlasUv;
in float v_isSkirt;
in float v_lobeGain;

${ATLAS_ENCODING_GLSL}

void main() {
  if (v_color.a <= 0.001) {
    discard;
  }
  if (v_isSkirt < 0.5) {
    AtlasTexel tex = decode_atlas_rgba8(texture(u_atlasTex, v_atlasUv), v_maxDist);
    if (!tex.inPattern) {
      discard;
    }
  }
  float atten = v_attenRadius > 0.0
    ? 1.0 / (1.0 + pow(v_range / v_attenRadius, 2.0))
    : 1.0;
  float alpha = clamp(v_color.a * atten * v_lobeGain, 0.0, 1.0);
  if (alpha <= 0.001) {
    discard;
  }
  out_FragColor = vec4(v_color.rgb, alpha);
}
`;

/**
 * Construit les tableaux `(vertices, indices)` du maillage gabarit paramétrique
 * partagé par toutes les instances (`shellPart = 0` calotte + `shellPart = 1`
 * jupe latérale).
 *
 * @param {number} [gridU=32] Subdivisions azimutales.
 * @param {number} [gridV=24] Subdivisions en élévation.
 * @returns {{vertices: Float32Array, indices: Uint16Array, indexCount: number}}
 */
export function buildVolumeTemplateGeometry(gridU = 32, gridV = 24) {
  const cols = Math.max(4, Math.floor(gridU));
  const rows = Math.max(4, Math.floor(gridV));
  const capVerts = (cols + 1) * (rows + 1);
  const skirtVerts = (cols + 1) * 2;
  const vertices = new Float32Array((capVerts + skirtVerts * 4) * 3);

  let vCur = 0;
  // Cap (shellPart = 0)
  for (let j = 0; j <= rows; j++) {
    const v = j / rows;
    for (let i = 0; i <= cols; i++) {
      const u = i / cols;
      vertices[vCur++] = u;
      vertices[vCur++] = v;
      vertices[vCur++] = 0.0;
    }
  }
  // Lower & upper rim skirts (shellPart = 1, 2) + clockMin/clockMax walls (shellPart = 3, 4)
  for (let part = 1; part <= 4; part++) {
    for (let j = 0; j <= 1; j++) {
      const tFrac = j;
      for (let i = 0; i <= cols; i++) {
        const u = i / cols;
        vertices[vCur++] = u;
        vertices[vCur++] = tFrac;
        vertices[vCur++] = part;
      }
    }
  }

  const capTris = cols * rows * 2;
  const skirtTris = cols * 8;
  const indices = new Uint16Array((capTris + skirtTris) * 3);
  let iCur = 0;
  const stride = cols + 1;

  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const a = j * stride + i;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      indices[iCur++] = a;
      indices[iCur++] = b;
      indices[iCur++] = d;
      indices[iCur++] = a;
      indices[iCur++] = d;
      indices[iCur++] = c;
    }
  }

  for (let part = 0; part < 4; part++) {
    const partBase = capVerts + part * skirtVerts;
    for (let i = 0; i < cols; i++) {
      const a = partBase + i;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      indices[iCur++] = a;
      indices[iCur++] = b;
      indices[iCur++] = d;
      indices[iCur++] = a;
      indices[iCur++] = d;
      indices[iCur++] = c;
    }
  }

  return { vertices, indices, indexCount: indices.length };
}

/**
 * Primitive CesiumJS de rendu instancié VTF pour tous les volumes 3D de
 * senseurs (1 `DrawCommand` instancié + picking natif par instance).
 */
export class InstancedSensorVolume {
  /**
   * @param {object} options
   * @param {object} options.atlas Instance `SensorVisibilityAtlas`.
   * @param {object} options.metadata Instance `SensorMetadataTexture`.
   * @param {Function} options.getSensors Retourne les senseurs actifs (ordre = lignes de `metadata`).
   * @param {number} [options.gridU=128]
   * @param {number} [options.gridV=48]
   * @param {boolean} [options.show=true]
   */
  constructor(options = {}) {
    if (!options.atlas || !options.metadata) {
      throw new Error("InstancedSensorVolume requires atlas and metadata.");
    }
    const Cesium = getCesium();
    const { Cartesian3 } = Cesium;

    this._atlas = options.atlas;
    this._metadata = options.metadata;
    this._gainLut = options.gainLut || null;
    this._getSensors =
      typeof options.getSensors === "function" ? options.getSensors : () => [];
    this._gridU = options.gridU || 128;
    this._gridV = options.gridV || 48;
    this.show = options.show !== false;

    this._cameraHi = new Cartesian3();
    this._cameraLo = new Cartesian3();
    this._scratchHi = new Float32Array(3);
    this._scratchLo = new Float32Array(3);

    // sensor -> PickId Cesium (libéré proprement dès retrait ou destroy)
    this._pickIds = new Map();
    this._context = null;
    this._vertexArray = null;
    this._shaderProgram = null;
    this._renderState = null;
    this._drawCommand = null;
    this._depthDrawCommand = null;
    this._depthRenderState = null;
    this._indexCount = 0;
    this._destroyed = false;
  }

  isDestroyed() {
    return this._destroyed;
  }

  /**
   * Synchronise les `PickId` Cesium pour les senseurs actifs (crée les
   * manquants, libère ceux des senseurs retirés) et retourne le `Map`
   * `sensor -> pickColor`.
   *
   * @param {object} context `scene.context` CesiumJS.
   * @param {object[]} sensors Liste courante de senseurs.
   * @returns {Map<object, object>}
   */
  syncPickIds(context, sensors) {
    if (!context || typeof context.createPickId !== "function") {
      return new Map();
    }
    const activeSet = new Set(sensors);
    this._pickIds.forEach((pickId, sensor) => {
      if (!activeSet.has(sensor)) {
        pickId.destroy?.();
        this._pickIds.delete(sensor);
      }
    });

    const colors = new Map();
    for (let i = 0; i < sensors.length; i++) {
      const s = sensors[i];
      let pid = this._pickIds.get(s);
      if (!pid) {
        pid = context.createPickId({
          primitive: this,
          id: s.id,
          sensor: s,
        });
        this._pickIds.set(s, pid);
      }
      colors.set(s, pid.color);
    }
    return colors;
  }

  /**
   * Retourne la couleur de picking attribuée à un senseur (si déjà créée).
   */
  getPickColor(sensor) {
    return this._pickIds.get(sensor)?.color || null;
  }

  _ensureResources(context) {
    if (this._context === context && this._drawCommand) {
      return;
    }
    this._destroyGpuResources();
    this._context = context;

    const Cesium = getCesium();
    const {
      BlendingState,
      BoundingSphere,
      Buffer,
      BufferUsage,
      Cartesian3,
      ComponentDatatype,
      DepthFunction,
      DrawCommand,
      IndexDatatype,
      Matrix4,
      Pass,
      PrimitiveType,
      RenderState,
      ShaderProgram,
      VertexArray,
    } = Cesium;

    const tpl = buildVolumeTemplateGeometry(this._gridU, this._gridV);
    this._indexCount = tpl.indexCount;

    const vbo = Buffer.createVertexBuffer({
      context,
      typedArray: tpl.vertices,
      usage: BufferUsage.STATIC_DRAW,
    });
    const ibo = Buffer.createIndexBuffer({
      context,
      typedArray: tpl.indices,
      usage: BufferUsage.STATIC_DRAW,
      indexDatatype: IndexDatatype.UNSIGNED_SHORT,
    });

    this._vertexArray = new VertexArray({
      context,
      attributes: [
        {
          index: 0,
          vertexBuffer: vbo,
          componentsPerAttribute: 3,
          componentDatatype: ComponentDatatype.FLOAT,
        },
      ],
      indexBuffer: ibo,
    });

    this._shaderProgram = ShaderProgram.fromCache({
      context,
      vertexShaderSource: INSTANCED_VOLUME_VERT_GLSL,
      fragmentShaderSource: INSTANCED_VOLUME_FRAG_GLSL,
      attributeLocations: { a_uvPart: 0 },
    });

    const uniformMap = {
      u_atlasTex: () => this._atlas.getCesiumTexture(),
      u_metadataTex: () => this._metadata.getCesiumTexture(),
      u_gainLutTex: () =>
        this._gainLut?.getCesiumTexture?.() ||
        this._metadata.getCesiumTexture(),
      u_cameraHi: () => this._cameraHi,
      u_cameraLo: () => this._cameraLo,
      u_atlasTexelSize: () => 1.0 / Math.max(1, this._atlas.size),
    };

    // Depth-only pre-pass: writes the closest volume surface to the depth buffer
    // without drawing color, so overlapping transparent faces never double-blend.
    this._depthRenderState = RenderState.fromCache({
      depthTest: { enabled: true },
      depthMask: true,
      colorMask: { red: false, green: false, blue: false, alpha: false },
      cull: { enabled: false },
    });

    this._depthDrawCommand = new DrawCommand({
      owner: this,
      modelMatrix: Matrix4.IDENTITY,
      boundingVolume: new BoundingSphere(Cartesian3.ZERO, 1e8),
      primitiveType: PrimitiveType.TRIANGLES,
      vertexArray: this._vertexArray,
      count: this._indexCount,
      instanceCount: 0,
      shaderProgram: this._shaderProgram,
      renderState: this._depthRenderState,
      pass: Pass.TRANSLUCENT,
      cull: false,
      occlude: false,
      uniformMap,
    });

    // Color pass: draws only pixels matching the frontmost depth (LESS_OR_EQUAL).
    this._renderState = RenderState.fromCache({
      depthTest: {
        enabled: true,
        func: DepthFunction?.LESS_OR_EQUAL ?? 0x0203,
      },
      depthMask: false,
      cull: { enabled: false },
      blending: BlendingState.ALPHA_BLEND,
    });

    this._drawCommand = new DrawCommand({
      owner: this,
      modelMatrix: Matrix4.IDENTITY,
      boundingVolume: new BoundingSphere(Cartesian3.ZERO, 1e8),
      primitiveType: PrimitiveType.TRIANGLES,
      vertexArray: this._vertexArray,
      count: this._indexCount,
      instanceCount: 0,
      shaderProgram: this._shaderProgram,
      renderState: this._renderState,
      pass: Pass.TRANSLUCENT,
      cull: false,
      occlude: false,
      pickId: "v_pickColor",
      uniformMap,
    });
  }

  /**
   * Boucle de rendu appelée par `Cesium.Scene`.
   *
   * @param {object} frameState
   */
  update(frameState) {
    if (this._destroyed || !this.show) {
      return;
    }
    const { SceneMode } = getCesium();
    // Court-circuit propre hors SceneMode.SCENE3D
    if (frameState.mode !== SceneMode.SCENE3D) {
      return;
    }
    const passes = frameState.passes;
    if (!passes || (!passes.render && !passes.pick)) {
      return;
    }

    const sensors = this._getSensors();
    if (!sensors || sensors.length === 0) {
      return;
    }
    const context = frameState.context;
    const atlasTex = this._atlas.getCesiumTexture();
    if (!atlasTex) {
      return;
    }

    // Assure les PickId et synchronise la texture de métadonnées
    const pickColors = this.syncPickIds(context, sensors);
    let metadataTouched = false;
    for (let i = 0; i < sensors.length; i++) {
      const s = sensors[i];
      const pc = pickColors.get(s);
      if (pc) {
        const base = i * 40 + 36;
        const d = this._metadata.getData();
        if (
          d.length >= base + 4 &&
          (d[base] !== pc.red ||
            d[base + 1] !== pc.green ||
            d[base + 2] !== pc.blue ||
            d[base + 3] !== pc.alpha)
        ) {
          d[base] = pc.red;
          d[base + 1] = pc.green;
          d[base + 2] = pc.blue;
          d[base + 3] = pc.alpha;
          metadataTouched = true;
        }
      }
    }
    if (metadataTouched) {
      this._metadata._dirty = true;
    }
    const metaTex = this._metadata.syncToCesiumContext(context);
    if (!metaTex) {
      return;
    }

    this._ensureResources(context);

    splitVec3(frameState.camera.positionWC, this._scratchHi, this._scratchLo);
    this._cameraHi.x = this._scratchHi[0];
    this._cameraHi.y = this._scratchHi[1];
    this._cameraHi.z = this._scratchHi[2];
    this._cameraLo.x = this._scratchLo[0];
    this._cameraLo.y = this._scratchLo[1];
    this._cameraLo.z = this._scratchLo[2];

    if (passes.render) {
      this._depthDrawCommand.instanceCount = sensors.length;
      frameState.commandList.push(this._depthDrawCommand);
    }
    this._drawCommand.instanceCount = sensors.length;
    frameState.commandList.push(this._drawCommand);
  }

  _destroyGpuResources() {
    if (this._vertexArray && !this._vertexArray.isDestroyed?.()) {
      this._vertexArray.destroy();
    }
    if (this._shaderProgram && !this._shaderProgram.isDestroyed?.()) {
      this._shaderProgram.destroy();
    }
    this._vertexArray = null;
    this._shaderProgram = null;
    this._drawCommand = null;
    this._depthDrawCommand = null;
    this._depthRenderState = null;
    this._renderState = null;
  }

  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._pickIds.forEach((pid) => pid.destroy?.());
    this._pickIds.clear();
    this._destroyGpuResources();
    this._context = null;
  }
}
