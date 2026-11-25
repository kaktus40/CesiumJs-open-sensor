import { getCesium } from "../cesium.js";

const Cesium = getCesium();
const {
  Cartesian4 = Cesium.Cartesian4,
  PixelDatatype = Cesium.PixelDatatype,
  PixelFormat = Cesium.PixelFormat,
  Sampler = Cesium.Sampler,
  Texture = Cesium.Texture,
  TextureMagnificationFilter = Cesium.TextureMagnificationFilter,
  TextureMinificationFilter = Cesium.TextureMinificationFilter,
  TextureWrap = Cesium.TextureWrap,
} = Cesium;

import { SHADER_OCCLUDER_CAPACITY } from "./ShaderOccluderSet.js";

/**
 * Texture 1×1 neutre pour les samplers actifs du shader de contour.
 * @private
 */
export function createMaskPlaceholder(context) {
  return new Texture({
    context: context,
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
      arrayBufferView: new Uint8Array([0, 0, 0, 255]),
    },
  });
}

/**
 * Convertit une couleur Cesium en `Cartesian4` réutilisable comme uniform.
 * @private
 */
export function colorToCartesian4(color, result) {
  const target = result || new Cartesian4();
  target.x = color.red;
  target.y = color.green;
  target.z = color.blue;
  target.w = color.alpha;
  return target;
}

/**
 * Source GLSL du volume détaillé. Le découpage exact et le liseré sont
 * calculés côté GPU à partir du rayon origine → fragment, avec la carte
 * d'horizon du terrain et les occluders analytiques de la scène.
 *
 * @param {boolean} useContext Ajoute les uniforms de l'horizon et des
 *   occluders.
 * @returns {{vertexShaderSource: string, fragmentShaderSource: string}}
 */
export function createSensorShaderSources(useContext) {
  const horizonUniforms = useContext
    ? `
    // Horizon map P11.11c : la texture 1×N est écrite par encodeTerrainHorizonTexture.
    // Les trois vecteurs sont la base locale du senseur (X, Y, Z) utilisée par
    // buildTerrainHorizonMap, pas la base du masque P8.
    uniform bool u_terrainEnabled;
    uniform sampler2D u_maskTexture;
    uniform vec3 u_maskAxis;
    uniform vec3 u_maskEast;
    uniform vec3 u_maskNorth;
    uniform vec2 u_terrainHorizonRange; // x élévation min, y amplitude
    uniform float u_terrainHorizonRadius;
    uniform float u_terrainHorizonEpsilon;

    // Décision CPU de premier hit publiée sur la grille de V. Elle couvre
    // toutes les familles d'occulteurs (entités, terrain, 3D Tiles) et évite
    // que le shader puisse voir un mur triangulé ou un proxy ignoré du lot
    // analytique. Aucun ray-marching par fragment.
    uniform bool u_sceneHitEnabled;
    uniform sampler2D u_sceneHitTexture;
    uniform vec4 u_sceneHitClockRange; // min clock, span, min élévation, span
    uniform vec3 u_sceneHitAxis;
    uniform vec3 u_sceneHitEast;
    uniform vec3 u_sceneHitNorth;
    uniform float u_sceneHitMaxDistance;
    uniform float u_sceneHitWorldScale;
`
    : "";
  const horizonFunctions = useContext
    ? `
    // Horizon map : même azimut et même élévation que buildTerrainHorizonMap,
    // dans la base locale du senseur. Aucun échantillonnage du relief le long
    // du rayon n'est effectué ici.
    // Les octets encodés par encodeTerrainHorizonTexture sont 1..255 (0 = vide)
    // et arrivent normalisés dans [0,1] : on les ramène d'abord à l'entier,
    // puis à la fraction 0..1 attendue par le décodage CPU.
    float decodeHorizonByte(float texel) {
      return clamp(texel * 255.0 - 1.0, 0.0, 254.0) / 254.0;
    }

    float terrainHorizonDelta(vec3 directionWC, out float dominantDistance) {
      vec3 direction = normalize(directionWC);
      float elevation = asin(clamp(dot(direction, u_maskAxis), -1.0, 1.0));
      float azimuth = atan(
        dot(direction, u_maskNorth),
        dot(direction, u_maskEast)
      );
      if (azimuth < 0.0) {
        azimuth += 6.283185307179586;
      }
      vec4 cell = texture(u_maskTexture, vec2(azimuth / 6.283185307179586, 0.5));
      dominantDistance = 0.0;
      if (cell.a < 0.5) {
        return 1000.0;
      }
      float horizon = u_terrainHorizonRange.x +
        decodeHorizonByte(cell.r) * u_terrainHorizonRange.y;
      dominantDistance =
        decodeHorizonByte(cell.g) * u_terrainHorizonRadius;
      return elevation - horizon;
    }

    // Paramètre du point dominateur sur le rayon apex -> fragment. Un secteur
    // inconnu, une direction au-dessus de l'horizon ou une distance nulle ne
    // bloque rien.
    float firstTerrainHorizonHit(vec3 directionWC, float distance) {
      float dominant = 0.0;
      float delta = terrainHorizonDelta(directionWC, dominant);
      if (
        delta >= -u_terrainHorizonEpsilon ||
        distance < 1e-6 ||
        dominant <= 0.0
      ) {
        return 2.0;
      }
      return dominant / distance;
    }

    // Compare la distance du fragment à la décision CPU stockée dans la
    // texture. RG encode une distance locale sur 16 bits, B la famille du
    // bloqueur (0 = aucun, 1 = entité, 2 = terrain, 3 = 3D Tiles).
    float firstSceneHit(vec3 directionWC, float worldDistance) {
      vec3 direction = normalize(directionWC);
      float elevation = asin(clamp(dot(direction, u_sceneHitAxis), -1.0, 1.0));
      float azimuth = atan(
        dot(direction, u_sceneHitNorth),
        dot(direction, u_sceneHitEast)
      );
      // Les motifs wrap peuvent placer clockMin hors de [0, 2pi] : ramener
      // l'azimut dans la plage couverte par la texture. Hors grille, aucun hit
      // n'est publié (le texture clamping pourrait en inventer un).
      float clockSpan = u_sceneHitClockRange.y;
      float elevationSpan = u_sceneHitClockRange.w;
      float offset = mod(
        azimuth - u_sceneHitClockRange.x,
        6.283185307179586
      );
      if (offset < 0.0) {
        offset += 6.283185307179586;
      }
      if (offset > clockSpan) {
        return 2.0;
      }
      float elevationOffset =
        (elevation - u_sceneHitClockRange.z) / max(elevationSpan, 1e-6);
      if (elevationOffset < 0.0 || elevationOffset > 1.0) {
        return 2.0;
      }
      vec4 cell = texture(
        u_sceneHitTexture,
        vec2(offset / max(clockSpan, 1e-6), elevationOffset)
      );
      // Le canal B porte un code sur 1 octet : le comparer après quantification
      // sur 8 bits, pas à une valeur normalisée arbitraire.
      float famille = floor(cell.b * 255.0 + 0.5);
      if (famille < 0.5) {
        return 2.0;
      }
      float encoded =
        floor(cell.r * 255.0 + 0.5) * 256.0 +
        floor(cell.g * 255.0 + 0.5);
      float localHit = encoded / 65535.0 * u_sceneHitMaxDistance;
      float localDistance = worldDistance / u_sceneHitWorldScale;
      if (localDistance <= localHit || localDistance <= 1e-6) {
        return 2.0;
      }
      return localHit / localDistance;
    }
`
    : "";
  const horizonBlock = useContext
    ? `
      if (u_terrainEnabled) {
        vec3 rayWC = pointWC - u_sensorOriginWC;
        tTerrain = min(tTerrain, firstTerrainHorizonHit(rayWC, length(rayWC)));
      }
      if (u_sceneHitEnabled) {
        vec3 rayWC = pointWC - u_sensorOriginWC;
        tScene = min(tScene, firstSceneHit(rayWC, length(rayWC)));
      }
`
    : "";
  const horizonOutline = useContext
    ? `
        // Liseré de l'horizon : le relief est le premier bloqueur et le
        // fragment rasent l'horizon de son azimut. Aucune hauteur locale n'est
        // relue ici, donc aucun ray-marching par fragment.
        if (u_terrainEnabled) {
          float horizonDominant = 0.0;
          float horizonDelta = terrainHorizonDelta(
            pointWC - u_sensorOriginWC,
            horizonDominant
          );
          if (
            isOnBoundary(horizonDelta) &&
            tTerrain <= tOccluder &&
            tTerrain <= tScene
          ) {
            out_FragColor = u_intersectionColor;
            return;
          }
        }
    `
    : "";
  const sceneHitOutline = useContext
    ? `
        // Liseré de la décision CPU publiée : prioritaire sur les liserés
        // analytiques dès qu'un mur, un bâtiment ou la crête arrive avant.
        // isOnBoundary() suppose un champ analytique lisse ; le champ CPU est
        // quantifié par texel. On utilise donc directement la dérivée écran de
        // tScene pour garder un liseré de u_intersectionWidth pixels.
        float sceneDelta = max(abs(dFdx(tScene)), abs(dFdy(tScene)));
        float sceneBand = u_intersectionWidth * sceneDelta;
        if (
          u_sceneHitEnabled &&
          tScene <= tOccluder &&
          tScene <= tTerrain &&
          abs(tScene - 1.0) <= max(sceneBand, 1e-5)
        ) {
          out_FragColor = u_intersectionColor;
          return;
        }
`
    : "";
  const vertexShaderSource = `
    in vec3 position3DHigh;
    in vec3 position3DLow;
    in vec3 normal;
    in vec4 color;
    in float batchId;
    out vec3 v_positionEC;
    out vec4 v_color;
    void main() {
      vec4 position = czm_computePosition();
      v_positionEC = (czm_modelViewRelativeToEye * position).xyz;
      v_color = color;
      // czm_computePosition() already returns an eye-relative position, so
      // the view translation must not be applied a second time.
      gl_Position = czm_modelViewProjectionRelativeToEye * position;
    }
  `;
  const fragmentShaderSource = `
    in vec3 v_positionEC;
    in vec4 v_color;
    uniform vec3 u_sensorOriginWC;
    uniform bool u_ellipsoidOcclusion;
    uniform bool u_showIntersection;
    uniform vec4 u_intersectionColor;
    uniform float u_intersectionWidth;
    uniform float u_volumeAlpha;
    uniform bool u_shaderOccluders;

    // Occluders analytiques de la scène. La capacité est figée à la
    // compilation : elle doit rester égale à SHADER_OCCLUDER_CAPACITY.
    #define OCCLUDER_CAPACITY ${SHADER_OCCLUDER_CAPACITY}
    uniform int u_occluderCount;
    uniform mat4 u_occluderWorldToLocal[OCCLUDER_CAPACITY];
    uniform vec3 u_occluderOriginLocal[OCCLUDER_CAPACITY];
    uniform vec3 u_occluderMinimum[OCCLUDER_CAPACITY];
    uniform vec3 u_occluderMaximum[OCCLUDER_CAPACITY];
    uniform vec4 u_occluderParams[OCCLUDER_CAPACITY];
${horizonUniforms}

    // Port of the Cesium Sensors boundary test: a screen-space band of
    // u_intersectionWidth pixels around the ellipsoid surface. It is what
    // highlights the occlusion outline, without any CPU-side geometry.
    bool isOnBoundary(float value) {
      float tolerance = u_intersectionWidth * czm_epsilon3;
      float delta = max(abs(dFdx(value)), abs(dFdy(value)));
      float pixels = u_intersectionWidth * delta;
      float magnitude = abs(value);
      return
        (magnitude < tolerance && magnitude < pixels) ||
        (delta < 10.0 * tolerance &&
          magnitude - delta < tolerance &&
          magnitude < pixels);
    }

    // Le rayon est paramétré par l'apex (0) et le fragment (1) : un
    // occluder rencontré avec t < 1 masque le fragment.
    vec2 slab(float o, float d, float mn, float mx) {
      if (abs(d) < 1e-9) {
        return (o < mn || o > mx) ? vec2(2.0, -2.0) : vec2(-2.0, 2.0);
      }
      float t0 = (mn - o) / d;
      float t1 = (mx - o) / d;
      return vec2(min(t0, t1), max(t0, t1));
    }

    float firstHitBox(vec3 o, vec3 d, vec3 mn, vec3 mx) {
      // Apex dans l'occluder : pas d'auto-occlusion, comme segmentOccluder
      // côté CPU.
      if (
        o.x > mn.x && o.x < mx.x &&
        o.y > mn.y && o.y < mx.y &&
        o.z > mn.z && o.z < mx.z
      ) {
        return 2.0;
      }
      vec2 sx = slab(o.x, d.x, mn.x, mx.x);
      vec2 sy = slab(o.y, d.y, mn.y, mx.y);
      vec2 sz = slab(o.z, d.z, mn.z, mx.z);
      float tEnter = max(max(sx.x, sy.x), sz.x);
      float tExit = min(min(sx.y, sy.y), sz.y);
      if (tEnter > tExit || tExit < 0.0 || tEnter > 0.99999) {
        return 2.0;
      }
      return max(tEnter, 1e-5);
    }

    float firstHitCylinder(vec3 o, vec3 d, vec4 params) {
      float length = params.z;
      float halfLength = length * 0.5;
      float bottomRadius = params.y;
      float topRadius = params.x;
      float slope = (topRadius - bottomRadius) / length;
      float startRadius = bottomRadius + slope * (o.z + halfLength);
      if (
        o.z > -halfLength &&
        o.z < halfLength &&
        o.x * o.x + o.y * o.y < startRadius * startRadius
      ) {
        return 2.0;
      }

      float radiusSlope = slope * d.z;
      float a = d.x * d.x + d.y * d.y - radiusSlope * radiusSlope;
      float b = 2.0 * (o.x * d.x + o.y * d.y - startRadius * radiusSlope);
      float c = o.x * o.x + o.y * o.y - startRadius * startRadius;
      float best = 2.0;

      if (abs(a) > 1e-9) {
        float discriminant = b * b - 4.0 * a * c;
        if (discriminant >= 0.0) {
          float root = sqrt(discriminant);
          float t0 = (-b - root) / (2.0 * a);
          float t1 = (-b + root) / (2.0 * a);
          if (t0 > 1e-5 && t0 < 0.99999) {
            float z = o.z + d.z * t0;
            if (z >= -halfLength - 1e-4 && z <= halfLength + 1e-4) {
              best = t0;
            }
          }
          if (best > 1.0 && t1 > 1e-5 && t1 < 0.99999) {
            float z = o.z + d.z * t1;
            if (z >= -halfLength - 1e-4 && z <= halfLength + 1e-4) {
              best = t1;
            }
          }
        }
      }

      if (abs(d.z) > 1e-9) {
        float tBottom = (-halfLength - o.z) / d.z;
        if (tBottom > 1e-5 && tBottom < 0.99999) {
          float x = o.x + d.x * tBottom;
          float y = o.y + d.y * tBottom;
          if (x * x + y * y <= bottomRadius * bottomRadius + 1e-4) {
            best = min(best, tBottom);
          }
        }
        float tTop = (halfLength - o.z) / d.z;
        if (tTop > 1e-5 && tTop < 0.99999) {
          float x = o.x + d.x * tTop;
          float y = o.y + d.y * tTop;
          if (x * x + y * y <= topRadius * topRadius + 1e-4) {
            best = min(best, tTop);
          }
        }
      }

      return best;
    }

    float firstHitEllipsoid(vec3 o, vec3 d, vec3 radii) {
      if (radii.x <= 0.0 || radii.y <= 0.0 || radii.z <= 0.0) {
        return 2.0;
      }
      vec3 scaledOrigin = o / radii;
      vec3 scaledDirection = d / radii;
      float c = dot(scaledOrigin, scaledOrigin) - 1.0;
      if (c < 0.0) {
        return 2.0;
      }
      float a = dot(scaledDirection, scaledDirection);
      if (a < 1e-12) {
        return 2.0;
      }
      float b = 2.0 * dot(scaledOrigin, scaledDirection);
      float discriminant = b * b - 4.0 * a * c;
      if (discriminant < 0.0) {
        return 2.0;
      }
      float t = (-b - sqrt(discriminant)) / (2.0 * a);
      if (t <= 1e-5 || t >= 0.99999) {
        return 2.0;
      }
      return t;
    }

    float firstHitPlane(vec3 o, vec3 d) {
      // Demi-espace orienté : seule la traversée +Z vers -Z occulte.
      if (o.z <= 0.0 || d.z >= 0.0) {
        return 2.0;
      }
      float t = -o.z / d.z;
      if (t <= 1e-5 || t >= 0.99999) {
        return 2.0;
      }
      return t;
    }

    // Test d'un seul emplacement du lot : c'est ce que le masque utilise
    // pour le candidat désigné par son index, donc le même code que le test
    // de tous les occluders.
    float occluderHitAt(int slot, vec3 directionWC) {
      if (slot < 0 || slot >= u_occluderCount) {
        return 2.0;
      }
      vec3 localOrigin = u_occluderOriginLocal[slot];
      vec3 localDirection =
        mat3(u_occluderWorldToLocal[slot]) * directionWC;
      float kind = u_occluderParams[slot].w;
      if (kind < 0.5) {
        return firstHitBox(
          localOrigin,
          localDirection,
          u_occluderMinimum[slot],
          u_occluderMaximum[slot]
        );
      }
      if (kind < 1.5) {
        return firstHitCylinder(
          localOrigin,
          localDirection,
          u_occluderParams[slot]
        );
      }
      if (kind < 2.5) {
        return firstHitEllipsoid(
          localOrigin,
          localDirection,
          u_occluderParams[slot].xyz
        );
      }
      if (kind < 3.5) {
        return firstHitPlane(localOrigin, localDirection);
      }
      return 2.0;
    }

    float firstOccluderHit(vec3 directionWC) {
      float best = 2.0;
      for (int i = 0; i < OCCLUDER_CAPACITY; i++) {
        if (i >= u_occluderCount) {
          break;
        }
        best = min(best, occluderHitAt(i, directionWC));
      }
      return best;
    }

${horizonFunctions}
    void main() {
      vec3 pointWC = (czm_inverseView * vec4(v_positionEC, 1.0)).xyz;
      vec3 inverseRadii = czm_ellipsoidInverseRadii;
      vec3 originScaled = inverseRadii * u_sensorOriginWC;
      vec3 pointScaled = inverseRadii * pointWC;
      vec3 ray = pointScaled - originScaled;
      float a = dot(ray, ray);
      float b = 2.0 * dot(originScaled, ray);
      float c = dot(originScaled, originScaled) - 1.0;
      float discriminant = b * b - 4.0 * a * c;

      // Occlusion de scène : le rayon apex -> fragment est coupé par les
      // occluders analytiques, comme la requête viewOf().
      float tOccluder = 2.0;
      float tTerrain = 2.0;
      float tScene = 2.0;
      if (u_shaderOccluders) {
        tOccluder = firstOccluderHit(pointWC - u_sensorOriginWC);
      }
${horizonBlock}

      if (u_ellipsoidOcclusion && discriminant >= 0.0 && a > 0.0) {
        float t = (-b - sqrt(discriminant)) / (2.0 * a);
        if (t > 0.00001 && t < 0.99999) discard;
      }
      float ellipsoidValue = dot(pointScaled, pointScaled) - 1.0;
      if (u_ellipsoidOcclusion && ellipsoidValue < 0.0) discard;
      // Premier bloqueur commun (objet ou relief) : tout fragment situé
      // au-delà est dans l'ombre et ne doit pas être rendu.
      float tFirst = min(tOccluder, min(tTerrain, tScene));
      if (tFirst < 0.99999) {
        discard;
      }

      if (u_showIntersection) {
${horizonOutline}
        if (u_ellipsoidOcclusion && isOnBoundary(ellipsoidValue)) {
          out_FragColor = u_intersectionColor;
          return;
        }
${sceneHitOutline}
        // Liseré à la frontière du volume bloqué par le premier occulteur
        // analytique, pourvu que le relief ou le champ CPU ne passe pas avant.
        if (
          u_shaderOccluders &&
          tOccluder <= tTerrain &&
          tOccluder <= tScene &&
          isOnBoundary(tOccluder - 1.0)
        ) {
          out_FragColor = u_intersectionColor;
          return;
        }
      }
      out_FragColor = vec4(v_color.rgb, v_color.a * u_volumeAlpha);
    }
  `;

  return {
    vertexShaderSource: vertexShaderSource,
    fragmentShaderSource: fragmentShaderSource,
  };
}
