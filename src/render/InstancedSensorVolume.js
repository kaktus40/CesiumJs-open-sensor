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
import { OCTAHEDRAL_GLSL } from "../gpu/OctahedralMapping.js";
import { splitVec3 } from "../gpu/PrecisionRtcDf64.js";

const INSTANCED_VOLUME_VERT_GLSL = /* glsl */ `
in vec3 a_uvPart;

uniform sampler2D u_atlasTex;
uniform sampler2D u_metadataTex;
uniform vec3 u_cameraHi;
uniform vec3 u_cameraLo;
uniform float u_atlasTexelSize;

out vec4 v_color;
out vec4 v_pickColor;
out float v_range;
out float v_attenRadius;
out float v_inPattern;

${OCTAHEDRAL_GLSL}
${ATLAS_ENCODING_GLSL}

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
  bool isOctahedral = (flags & 8) != 0;

  v_color = t7;
  v_pickColor = t9;
  v_attenRadius = t5.w;

  if (!visible || (a_uvPart.z > 0.5 && isOctahedral)) {
    v_range = 0.0;
    v_inPattern = 0.0;
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }

  float u = a_uvPart.x;
  float v = a_uvPart.z > 0.5 ? 0.0 : a_uvPart.y;
  float maxDist = t0.w;
  float zMin = t1.w;
  float zMax = t4.w;

  vec3 localDir;
  if (isOctahedral) {
    localDir = oct_decode(vec2(u, v));
  } else {
    float clk = t3.x + u * t3.y;
    float elev = t3.z + v * t3.w;
    float ce = cos(elev);
    localDir = vec3(ce * cos(clk), ce * sin(clk), sin(elev));
  }

  vec2 pad = vec2(0.5 * u_atlasTexelSize);
  vec2 pageMin = t2.xy + pad;
  vec2 pageMax = t2.xy + t2.zw - pad;
  vec2 atlasUv = clamp(t2.xy + vec2(u, v) * t2.zw, pageMin, pageMax);

  AtlasTexel tex = decode_atlas_rgba8(texture(u_atlasTex, atlasUv), maxDist);
  float tBound = (!isOctahedral && localDir.z > 1e-6)
    ? min(maxDist, zMax / max(localDir.z, 1e-6))
    : maxDist;
  float tEnd = tex.valid ? min(tBound, tex.distance) : tBound;
  float tStart = (!isOctahedral && localDir.z > 1e-6)
    ? min(tEnd, zMin / max(localDir.z, 1e-6))
    : 0.0;

  float t = a_uvPart.z > 0.5 ? mix(tStart, tEnd, a_uvPart.y) : tEnd;
  v_range = t;
  v_inPattern = tex.inPattern ? 1.0 : 0.0;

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
in vec4 v_color;
in vec4 v_pickColor;
in float v_range;
in float v_attenRadius;
in float v_inPattern;

void main() {
  if (v_inPattern < 0.5 || v_color.a <= 0.001) {
    discard;
  }
  float atten = v_attenRadius > 0.0
    ? 1.0 / (1.0 + pow(v_range / v_attenRadius, 2.0))
    : 1.0;
  float alpha = clamp(v_color.a * atten, 0.0, 1.0);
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
  const vertices = new Float32Array((capVerts + skirtVerts) * 3);

  let vCur = 0;
  // Calotte (shellPart = 0)
  for (let j = 0; j <= rows; j++) {
    const v = j / rows;
    for (let i = 0; i <= cols; i++) {
      const u = i / cols;
      vertices[vCur++] = u;
      vertices[vCur++] = v;
      vertices[vCur++] = 0.0;
    }
  }
  // Jupe latérale de zMin à tEnd au bord v = 0 (shellPart = 1)
  for (let j = 0; j <= 1; j++) {
    const tFrac = j;
    for (let i = 0; i <= cols; i++) {
      const u = i / cols;
      vertices[vCur++] = u;
      vertices[vCur++] = tFrac;
      vertices[vCur++] = 1.0;
    }
  }

  const capTris = cols * rows * 2;
  const skirtTris = cols * 2;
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

  for (let i = 0; i < cols; i++) {
    const a = capVerts + i;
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
   * @param {number} [options.gridU=32]
   * @param {number} [options.gridV=24]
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
    this._getSensors =
      typeof options.getSensors === "function" ? options.getSensors : () => [];
    this._gridU = options.gridU || 32;
    this._gridV = options.gridV || 24;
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
      Buffer,
      BufferUsage,
      ComponentDatatype,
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

    this._renderState = RenderState.fromCache({
      depthTest: { enabled: true },
      depthMask: false,
      cull: { enabled: false },
      blending: BlendingState.ALPHA_BLEND,
    });

    this._drawCommand = new DrawCommand({
      owner: this,
      modelMatrix: Matrix4.IDENTITY,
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
      uniformMap: {
        u_atlasTex: () => this._atlas.getCesiumTexture(),
        u_metadataTex: () => this._metadata.getCesiumTexture(),
        u_cameraHi: () => this._cameraHi,
        u_cameraLo: () => this._cameraLo,
        u_atlasTexelSize: () => 1.0 / Math.max(1, this._atlas.size),
      },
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
