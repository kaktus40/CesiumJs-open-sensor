// Backend WebGL2 du producteur de V, possédé par le SensorManager. Le contexte
// est indépendant de `scene.context` : aucun buffer n'est partagé avec le
// renderer WebGL2 de Cesium. Le noyau calcule la distance du premier hit pour
// chaque direction du snapshot, puis publie un tableau CPU complet. La lecture
// est différée par un fence : `submit` ne bloque pas, `read` retourne null tant
// que le GPU n'a pas terminé.

const RENDERER_LOGICIEL = /swiftshader|llvmpipe|softpipe|lavapipe|software/i;

const VERTEX_SHADER = `#version 300 es
precision highp float;
precision highp int;

uniform sampler2D uDirLocal;
uniform sampler2D uDescriptors;
uniform int uN;
uniform int uDescriptorCount;
uniform float uTangencyEpsilon;

out vec2 v_result;

const float EPS = 1e-6;

vec4 dirLocal(int i) { return texelFetch(uDirLocal, ivec2(0, i), 0); }
vec4 descRow(int d, int line) { return texelFetch(uDescriptors, ivec2(line, d), 0); }

bool intersectsSphere(vec3 origin, vec3 target, int d) {
  vec4 head = descRow(d, 0);
  vec3 centre = head.yzw;
  float radius = descRow(d, 1).x;
  vec3 delta = target - origin;
  float lengthSquared = dot(delta, delta);
  float t = 0.0;
  if (lengthSquared > 0.0) {
    t = dot(centre - origin, delta) / lengthSquared;
    t = clamp(t, 0.0, 1.0);
  }
  vec3 ecart = origin + delta * t - centre;
  return dot(ecart, ecart) <= radius * radius;
}

bool containsPoint(vec3 point, int d) {
  vec4 head = descRow(d, 0);
  vec3 local = point - head.yzw;
  if (int(head.x) == 1) {
    vec3 minimum = descRow(d, 1).yzw;
    vec3 maximum = descRow(d, 2).xyz;
    return all(greaterThanEqual(local, minimum - vec3(EPS))) &&
      all(lessThanEqual(local, maximum + vec3(EPS)));
  }
  vec3 radii = descRow(d, 1).yzw;
  vec3 scaled = local / radii;
  return dot(scaled, scaled) < 1.0;
}

float shapeT(vec3 origin, vec3 target, int d) {
  vec4 head = descRow(d, 0);
  vec3 localOrigin = origin - head.yzw;
  vec3 localTarget = target - head.yzw;
  vec3 row0 = descRow(d, 3).xyz;
  vec3 row1 = descRow(d, 4).xyz;
  vec3 row2 = descRow(d, 5).xyz;
  localOrigin = vec3(dot(row0, localOrigin), dot(row1, localOrigin), dot(row2, localOrigin));
  localTarget = vec3(dot(row0, localTarget), dot(row1, localTarget), dot(row2, localTarget));
  float t = -1.0;
  if (int(head.x) == 1) {
    vec3 minimum = descRow(d, 1).yzw;
    vec3 maximum = descRow(d, 2).xyz;
    vec3 delta = localTarget - localOrigin;
    float enter = 0.0;
    float exit = 1.0;
    for (int axis = 0; axis < 3; axis++) {
      if (abs(delta[axis]) < EPS) {
        if (localOrigin[axis] < minimum[axis] || localOrigin[axis] > maximum[axis]) return -1.0;
      } else {
        float first = (minimum[axis] - localOrigin[axis]) / delta[axis];
        float second = (maximum[axis] - localOrigin[axis]) / delta[axis];
        if (first > second) { float echange = first; first = second; second = echange; }
        enter = max(enter, first);
        exit = min(exit, second);
        if (enter > exit) return -1.0;
      }
    }
    t = enter;
  } else {
    vec3 radii = descRow(d, 1).yzw;
    vec3 o = localOrigin / radii;
    vec3 p = localTarget / radii;
    if (dot(o, o) < 1.0 || dot(p, p) < 1.0) return -1.0;
    vec3 delta = p - o;
    float a = dot(delta, delta);
    if (a <= 0.0) return -1.0;
    float b = 2.0 * dot(o, delta);
    float c = dot(o, o) - 1.0;
    float discriminant = b * b - 4.0 * a * c;
    if (discriminant < 0.0) return -1.0;
    float root = sqrt(discriminant);
    float first = (-b - root) / (2.0 * a);
    float second = (-b + root) / (2.0 * a);
    t = first > EPS ? first : second;
  }
  return t > EPS && t < 1.0 - EPS ? t : -1.0;
}

float descriptorDistance(vec3 origin, vec3 target, vec3 direction, int d, float maxT) {
  if (!intersectsSphere(origin, target, d)) return -1.0;
  if (containsPoint(origin, d) || containsPoint(target, d)) return -1.0;
  float t = shapeT(origin, target, d);
  if (t < 0.0) return -1.0;
  float radius = descRow(d, 1).x;
  float epsilon = uTangencyEpsilon * (radius > 0.0 ? radius : 1.0);
  vec3 axis;
  if (abs(direction.x) <= abs(direction.y) && abs(direction.x) <= abs(direction.z)) axis = vec3(1.0, 0.0, 0.0);
  else if (abs(direction.y) <= abs(direction.z)) axis = vec3(0.0, 1.0, 0.0);
  else axis = vec3(0.0, 0.0, 1.0);
  vec3 perpendicular = normalize(cross(direction, axis));
  vec3 shifted = target + perpendicular * epsilon;
  if (!intersectsSphere(origin, shifted, d) || containsPoint(shifted, d) || shapeT(origin, shifted, d) < 0.0) return -1.0;
  shifted = target - perpendicular * epsilon;
  if (!intersectsSphere(origin, shifted, d) || containsPoint(shifted, d) || shapeT(origin, shifted, d) < 0.0) return -1.0;
  float distance = t * maxT;
  return distance > 0.0 && distance <= maxT ? distance : -1.0;
}

void main() {
  int i = gl_VertexID % uN;
  vec4 rayon = dirLocal(i);
  vec3 origin = vec3(0.0);
  vec3 direction = normalize(rayon.xyz);
  float maxT = rayon.w;
  vec3 target = direction * maxT;
  float best = -1.0;
  float code = 0.0;
  for (int d = 0; d < uDescriptorCount; d++) {
    float distance = descriptorDistance(origin, target, direction, d, maxT);
    if (distance > 0.0 && (best < 0.0 || distance < best)) {
      best = distance;
      code = float(d + 1);
    }
  }
  v_result = vec2(best, code);
}
`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
out vec4 couleur;
void main() { couleur = vec4(0.0); }
`;

function compiler(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const journal = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Compilation WebGL2 du producteur de V : ${journal}`);
  }
  return shader;
}

/**
 * Crée le backend WebGL2. Le contexte est créé à la première soumission, pour
 * ne pas ouvrir de ressource GPU dans les scénarios qui restent sur CPU.
 *
 * @param {object} [environment] Injection du document pour les tests.
 * @returns {object} Backend `{niveau, submit, read, cancel, destroy}`.
 */
export function createWebGL2ComputeBackend(environment = {}) {
  let gl = null;
  let programme = null;
  let contextePerdu = false;
  const enAttente = new Set();

  function obtenirContexte() {
    if (contextePerdu) {
      throw new Error("Contexte WebGL2 du producteur de V perdu.");
    }
    if (gl) {
      return gl;
    }
    const document =
      environment.document !== undefined
        ? environment.document
        : globalThis.document;
    if (!document || typeof document.createElement !== "function") {
      throw new Error("Document absent pour le backend WebGL2.");
    }
    const canvas = document.createElement("canvas");
    const contexte = canvas.getContext("webgl2", {
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
    });
    if (!contexte) {
      throw new Error("WebGL2 indisponible pour le producteur de V.");
    }
    const debug = contexte.getExtension("WEBGL_debug_renderer_info");
    const renderer = debug
      ? contexte.getParameter(debug.UNMASKED_RENDERER_WEBGL)
      : contexte.getParameter(contexte.RENDERER);
    if (RENDERER_LOGICIEL.test(String(renderer || ""))) {
      const perte = contexte.getExtension("WEBGL_lose_context");
      if (perte) {
        perte.loseContext();
      }
      throw new Error(`Renderer WebGL2 logiciel exclu : ${renderer}`);
    }
    canvas.addEventListener?.("webglcontextlost", () => {
      contextePerdu = true;
    });

    const sommet = compiler(contexte, contexte.VERTEX_SHADER, VERTEX_SHADER);
    const fragment = compiler(
      contexte,
      contexte.FRAGMENT_SHADER,
      FRAGMENT_SHADER,
    );
    programme = contexte.createProgram();
    contexte.attachShader(programme, sommet);
    contexte.attachShader(programme, fragment);
    contexte.transformFeedbackVaryings(
      programme,
      ["v_result"],
      contexte.SEPARATE_ATTRIBS,
    );
    contexte.linkProgram(programme);
    if (!contexte.getProgramParameter(programme, contexte.LINK_STATUS)) {
      const journal = contexte.getProgramInfoLog(programme);
      contexte.deleteProgram(programme);
      programme = null;
      throw new Error(`Liaison WebGL2 du producteur de V : ${journal}`);
    }
    contexte.deleteShader(sommet);
    contexte.deleteShader(fragment);
    contexte.useProgram(programme);
    contexte.enable(contexte.RASTERIZER_DISCARD);
    contexte.uniform1i(contexte.getUniformLocation(programme, "uDirLocal"), 0);
    contexte.uniform1i(
      contexte.getUniformLocation(programme, "uDescriptors"),
      1,
    );
    gl = contexte;
    return gl;
  }

  function texture(glContexte, unite, largeur, hauteur, valeurs) {
    const objet = glContexte.createTexture();
    glContexte.activeTexture(glContexte.TEXTURE0 + unite);
    glContexte.bindTexture(glContexte.TEXTURE_2D, objet);
    glContexte.texImage2D(
      glContexte.TEXTURE_2D,
      0,
      glContexte.RGBA32F,
      largeur,
      hauteur,
      0,
      glContexte.RGBA,
      glContexte.FLOAT,
      valeurs,
    );
    glContexte.texParameteri(
      glContexte.TEXTURE_2D,
      glContexte.TEXTURE_MIN_FILTER,
      glContexte.NEAREST,
    );
    glContexte.texParameteri(
      glContexte.TEXTURE_2D,
      glContexte.TEXTURE_MAG_FILTER,
      glContexte.NEAREST,
    );
    glContexte.texParameteri(
      glContexte.TEXTURE_2D,
      glContexte.TEXTURE_WRAP_S,
      glContexte.CLAMP_TO_EDGE,
    );
    glContexte.texParameteri(
      glContexte.TEXTURE_2D,
      glContexte.TEXTURE_WRAP_T,
      glContexte.CLAMP_TO_EDGE,
    );
    return objet;
  }

  function liberer(jeton) {
    if (!enAttente.delete(jeton) || !gl) {
      return;
    }
    gl.deleteSync(jeton.fence);
    // Détacher le buffer de notre objet transform feedback *avant* de quitter
    // cet objet : `bindBufferBase` s'applique à l'objet courant. Le pilote
    // Chrome interdit toute lecture mappée d'un buffer encore lié en sortie
    // et redémarre le processus GPU sur cette violation.
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, jeton.transform);
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
    gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, null);
    gl.deleteTransformFeedback(jeton.transform);
    gl.deleteBuffer(jeton.buffer);
    gl.deleteTexture(jeton.textures[0]);
    gl.deleteTexture(jeton.textures[1]);
  }

  return {
    niveau: "webgl2",

    submit(snapshot) {
      const contexte = obtenirContexte();
      const textures = [
        texture(contexte, 0, 1, snapshot.n, snapshot.directions),
        texture(
          contexte,
          1,
          6,
          Math.max(1, snapshot.count),
          snapshot.descriptors,
        ),
      ];
      const sortie = new Float32Array(snapshot.n * 2);
      const buffer = contexte.createBuffer();
      // Allouer via ARRAY_BUFFER pour ne pas laisser le buffer lié au point
      // générique TRANSFORM_FEEDBACK_BUFFER ; seule la liaison indexée est
      // nécessaire à l'écriture par le noyau.
      contexte.bindBuffer(contexte.ARRAY_BUFFER, buffer);
      contexte.bufferData(
        contexte.ARRAY_BUFFER,
        sortie.byteLength,
        contexte.STREAM_READ,
      );
      contexte.bindBuffer(contexte.ARRAY_BUFFER, null);
      const transform = contexte.createTransformFeedback();
      contexte.bindTransformFeedback(contexte.TRANSFORM_FEEDBACK, transform);
      contexte.bindBufferBase(contexte.TRANSFORM_FEEDBACK_BUFFER, 0, buffer);

      contexte.uniform1i(
        contexte.getUniformLocation(programme, "uN"),
        snapshot.n,
      );
      contexte.uniform1i(
        contexte.getUniformLocation(programme, "uDescriptorCount"),
        snapshot.count,
      );
      contexte.uniform1f(
        contexte.getUniformLocation(programme, "uTangencyEpsilon"),
        snapshot.tangencyEpsilon,
      );
      contexte.beginTransformFeedback(contexte.POINTS);
      contexte.drawArrays(contexte.POINTS, 0, snapshot.n);
      contexte.endTransformFeedback();
      const fence = contexte.fenceSync(contexte.SYNC_GPU_COMMANDS_COMPLETE, 0);
      contexte.flush();
      const jeton = { fence, sortie, buffer, transform, textures };
      enAttente.add(jeton);
      return jeton;
    },

    read(jeton) {
      if (!gl || !enAttente.has(jeton)) {
        return null;
      }
      const etat = gl.clientWaitSync(jeton.fence, 0, 0);
      if (etat === gl.TIMEOUT_EXPIRED) {
        return null;
      }
      if (etat === gl.WAIT_FAILED) {
        throw new Error("Fence WebGL2 en échec : repli CPU.");
      }
      // Le buffer doit être totalement détaché du transform feedback avant
      // d'être lu : `getBufferSubData` est implémenté par une carte mémoire
      // que Chrome refuse sur un buffer lié en sortie de transform feedback.
      gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, jeton.transform);
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
      gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
      gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, null);
      gl.bindBuffer(gl.COPY_READ_BUFFER, jeton.buffer);
      gl.getBufferSubData(gl.COPY_READ_BUFFER, 0, jeton.sortie);
      gl.bindBuffer(gl.COPY_READ_BUFFER, null);
      const distances = new Float32Array(snapshotLength(jeton));
      for (let i = 0; i < distances.length; i++) {
        distances[i] = jeton.sortie[i * 2];
      }
      liberer(jeton);
      return distances;
    },

    cancel(jeton) {
      liberer(jeton);
    },

    destroy() {
      for (const jeton of [...enAttente]) {
        liberer(jeton);
      }
      if (gl) {
        if (programme) {
          gl.deleteProgram(programme);
        }
        const perte = gl.getExtension("WEBGL_lose_context");
        if (perte) {
          perte.loseContext();
        }
        gl = null;
        programme = null;
      }
      contextePerdu = false;
    },
  };
}

function snapshotLength(jeton) {
  return jeton.sortie.length / 2;
}
