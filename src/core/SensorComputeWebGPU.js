// Backend WebGPU du producteur de V, possédé par le SensorManager. Le device
// est obtenu lors de la détection asynchrone puis conservé par le backend :
// aucune ressource n'est partagée avec le renderer WebGL2 de Cesium. Le noyau
// WGSL reproduit exactement le noyau GLSL du backend WebGL2 : distance du
// premier hit par direction du snapshot, publication d'un tableau CPU complet.
// `submit` ne bloque pas ; `read` retourne null jusqu'à la fin de `mapAsync`.

const WORKGROUP_SIZE = 64;

// Valeurs figées de WebGPU, déclarées localement pour que le backend reste
// testable sans dépendre des constantes globales du navigateur.
const USAGE_MAP_READ = 0x0001;
const USAGE_COPY_SRC = 0x0004;
const USAGE_COPY_DST = 0x0008;
const USAGE_UNIFORM = 0x0040;
const USAGE_STORAGE = 0x0080;
const MAP_MODE_READ = 0x0001;

const KERNEL = /* wgsl */ `
struct Params {
  n: u32,
  count: u32,
  tangencyEpsilon: f32,
  padding: f32,
};

@group(0) @binding(0) var<storage, read> directions: array<vec4<f32>>;
@group(0) @binding(1) var<storage, read> descriptors: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read_write> results: array<vec2<f32>>;
@group(0) @binding(3) var<uniform> params: Params;

const EPS: f32 = 1e-6;

fn dirLocal(index: u32) -> vec4<f32> {
  return directions[index];
}

fn descRow(descriptor: i32, line: i32) -> vec4<f32> {
  return descriptors[u32(descriptor) * 6u + u32(line)];
}

fn composante(v: vec3<f32>, axe: i32) -> f32 {
  if (axe == 0) {
    return v.x;
  }
  if (axe == 1) {
    return v.y;
  }
  return v.z;
}

fn intersectsSphere(origin: vec3<f32>, cible: vec3<f32>, descriptor: i32) -> bool {
  let head = descRow(descriptor, 0);
  let centre = head.yzw;
  let radius = descRow(descriptor, 1).x;
  let delta = cible - origin;
  let lengthSquared = dot(delta, delta);
  var t = 0.0;
  if (lengthSquared > 0.0) {
    t = dot(centre - origin, delta) / lengthSquared;
    t = clamp(t, 0.0, 1.0);
  }
  let ecart = origin + delta * t - centre;
  return dot(ecart, ecart) <= radius * radius;
}

fn containsPoint(point: vec3<f32>, descriptor: i32) -> bool {
  let head = descRow(descriptor, 0);
  let local = point - head.yzw;
  if (u32(head.x) == 1u) {
    let minimum = descRow(descriptor, 1).yzw;
    let maximum = descRow(descriptor, 2).xyz;
    return all(local >= minimum - vec3<f32>(EPS)) &&
      all(local <= maximum + vec3<f32>(EPS));
  }
  let radii = descRow(descriptor, 1).yzw;
  let scaled = local / radii;
  return dot(scaled, scaled) < 1.0;
}

fn shapeT(origin: vec3<f32>, cible: vec3<f32>, descriptor: i32) -> f32 {
  let head = descRow(descriptor, 0);
  var localOrigin = origin - head.yzw;
  var localTarget = cible - head.yzw;
  let row0 = descRow(descriptor, 3).xyz;
  let row1 = descRow(descriptor, 4).xyz;
  let row2 = descRow(descriptor, 5).xyz;
  localOrigin = vec3<f32>(
    dot(row0, localOrigin),
    dot(row1, localOrigin),
    dot(row2, localOrigin)
  );
  localTarget = vec3<f32>(
    dot(row0, localTarget),
    dot(row1, localTarget),
    dot(row2, localTarget)
  );
  var t = -1.0;
  if (u32(head.x) == 1u) {
    let minimum = descRow(descriptor, 1).yzw;
    let maximum = descRow(descriptor, 2).xyz;
    let delta = localTarget - localOrigin;
    var enter = 0.0;
    var exit = 1.0;
    for (var axis = 0; axis < 3; axis = axis + 1) {
      let minimumAxe = composante(minimum, axis);
      let maximumAxe = composante(maximum, axis);
      let originAxe = composante(localOrigin, axis);
      let deltaAxe = composante(delta, axis);
      if (abs(deltaAxe) < EPS) {
        if (originAxe < minimumAxe || originAxe > maximumAxe) {
          return -1.0;
        }
      } else {
        var first = (minimumAxe - originAxe) / deltaAxe;
        var second = (maximumAxe - originAxe) / deltaAxe;
        if (first > second) {
          let echange = first;
          first = second;
          second = echange;
        }
        enter = max(enter, first);
        exit = min(exit, second);
        if (enter > exit) {
          return -1.0;
        }
      }
    }
    t = enter;
  } else {
    let radii = descRow(descriptor, 1).yzw;
    let o = localOrigin / radii;
    let p = localTarget / radii;
    if (dot(o, o) < 1.0 || dot(p, p) < 1.0) {
      return -1.0;
    }
    let delta = p - o;
    let a = dot(delta, delta);
    if (a <= 0.0) {
      return -1.0;
    }
    let b = 2.0 * dot(o, delta);
    let c = dot(o, o) - 1.0;
    let discriminant = b * b - 4.0 * a * c;
    if (discriminant < 0.0) {
      return -1.0;
    }
    let root = sqrt(discriminant);
    var first = (-b - root) / (2.0 * a);
    let second = (-b + root) / (2.0 * a);
    if (!(first > EPS)) {
      first = second;
    }
    t = first;
  }
  if (t > EPS && t < 1.0 - EPS) {
    return t;
  }
  return -1.0;
}

fn descriptorDistance(
  origin: vec3<f32>,
  cible: vec3<f32>,
  direction: vec3<f32>,
  descriptor: i32,
  maxT: f32
) -> f32 {
  if (!intersectsSphere(origin, cible, descriptor)) {
    return -1.0;
  }
  if (containsPoint(origin, descriptor) || containsPoint(cible, descriptor)) {
    return -1.0;
  }
  let t = shapeT(origin, cible, descriptor);
  if (t < 0.0) {
    return -1.0;
  }
  let radius = descRow(descriptor, 1).x;
  let epsilon = params.tangencyEpsilon * select(1.0, radius, radius > 0.0);
  var axe = vec3<f32>(0.0, 0.0, 1.0);
  if (abs(direction.x) <= abs(direction.y) && abs(direction.x) <= abs(direction.z)) {
    axe = vec3<f32>(1.0, 0.0, 0.0);
  } else if (abs(direction.y) <= abs(direction.z)) {
    axe = vec3<f32>(0.0, 1.0, 0.0);
  }
  let perpendicular = normalize(cross(direction, axe));
  var shifted = cible + perpendicular * epsilon;
  if (!intersectsSphere(origin, shifted, descriptor) ||
      containsPoint(shifted, descriptor) ||
      shapeT(origin, shifted, descriptor) < 0.0) {
    return -1.0;
  }
  shifted = cible - perpendicular * epsilon;
  if (!intersectsSphere(origin, shifted, descriptor) ||
      containsPoint(shifted, descriptor) ||
      shapeT(origin, shifted, descriptor) < 0.0) {
    return -1.0;
  }
  let distance = t * maxT;
  if (distance > 0.0 && distance <= maxT) {
    return distance;
  }
  return -1.0;
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) identifiant: vec3<u32>) {
  let index = identifiant.x;
  if (index >= params.n) {
    return;
  }
  let rayon = dirLocal(index);
  let origin = vec3<f32>(0.0);
  let direction = normalize(rayon.xyz);
  let maxT = rayon.w;
  let cible = direction * maxT;
  var best = -1.0;
  var code = 0.0;
  for (var descriptor = 0; descriptor < i32(params.count); descriptor = descriptor + 1) {
    let distance = descriptorDistance(origin, cible, direction, descriptor, maxT);
    if (distance > 0.0 && (best < 0.0 || distance < best)) {
      best = distance;
      code = f32(descriptor + 1);
    }
  }
  results[index] = vec2<f32>(best, code);
}
`;

/**
 * Crée le backend WebGPU à partir du device obtenu pendant la détection. Le
 * pipeline est créé à la première soumission, pour ne pas compiler le noyau
 * dans les scénarios qui restent sur CPU.
 *
 * @param {object} deviceInitial Device WebGPU possédé par le manager.
 * @returns {object} Backend `{niveau, submit, read, cancel, destroy}`.
 */
export function createWebGPUComputeBackend(deviceInitial) {
  let device = deviceInitial || null;
  let pipeline = null;

  const enAttente = new Set();

  function obtenirPipeline() {
    if (!device) {
      throw new Error("Device WebGPU absent pour le producteur de V.");
    }
    if (pipeline) {
      return pipeline;
    }
    const module = device.createShaderModule({ code: KERNEL });
    pipeline = device.createComputePipeline({
      layout: "auto",
      compute: { module, entryPoint: "main" },
    });
    return pipeline;
  }

  function liberer(jeton) {
    if (!jeton || !enAttente.delete(jeton)) {
      return;
    }
    jeton.annule = true;
    if (jeton.lu && jeton.lecture) {
      try {
        jeton.lecture.unmap();
      } catch {
        // Le device peut déjà être détruit : le jeton est de toute façon libéré.
      }
      jeton.lu = false;
    }
    for (const tampon of jeton.tampons) {
      try {
        tampon.destroy?.();
      } catch {
        // La destruction est best-effort ; le backend reste utilisable.
      }
    }
  }

  return {
    niveau: "webgpu",

    submit(snapshot) {
      const pipelineLocal = obtenirPipeline();
      const n = snapshot.n | 0;
      if (!(n > 0)) {
        throw new Error("Snapshot WebGPU vide : repli CPU.");
      }
      const taille = n * 8;
      const directions = device.createBuffer({
        size: Math.max(4, snapshot.directions.byteLength),
        usage: USAGE_STORAGE | USAGE_COPY_DST,
      });
      const descriptors = device.createBuffer({
        size: Math.max(4, snapshot.descriptors.byteLength),
        usage: USAGE_STORAGE | USAGE_COPY_DST,
      });
      const sortie = device.createBuffer({
        size: taille,
        usage: USAGE_STORAGE | USAGE_COPY_SRC,
      });
      const lecture = device.createBuffer({
        size: taille,
        usage: USAGE_MAP_READ | USAGE_COPY_DST,
      });
      const parametres = device.createBuffer({
        size: 16,
        usage: USAGE_UNIFORM | USAGE_COPY_DST,
      });
      const octetsParametres = new ArrayBuffer(16);
      const mots = new Uint32Array(octetsParametres);
      const flottants = new Float32Array(octetsParametres);
      mots[0] = n;
      mots[1] = snapshot.count;
      flottants[2] = snapshot.tangencyEpsilon;

      device.queue.writeBuffer(directions, 0, snapshot.directions);
      device.queue.writeBuffer(descriptors, 0, snapshot.descriptors);
      device.queue.writeBuffer(parametres, 0, octetsParametres);

      const groupe = device.createBindGroup({
        layout: pipelineLocal.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: directions } },
          { binding: 1, resource: { buffer: descriptors } },
          { binding: 2, resource: { buffer: sortie } },
          { binding: 3, resource: { buffer: parametres } },
        ],
      });
      const encodeur = device.createCommandEncoder();
      const passe = encodeur.beginComputePass();
      passe.setPipeline(pipelineLocal);
      passe.setBindGroup(0, groupe);
      passe.dispatchWorkgroups(Math.ceil(n / WORKGROUP_SIZE));
      passe.end();
      encodeur.copyBufferToBuffer(sortie, 0, lecture, 0, taille);
      device.queue.submit([encodeur.finish()]);

      const jeton = {
        n,
        taille,
        lecture,
        tampons: [directions, descriptors, sortie, lecture, parametres],
        pret: null,
        lu: false,
        erreur: false,
        annule: false,
      };
      enAttente.add(jeton);
      try {
        jeton.pret = lecture
          .mapAsync(MAP_MODE_READ)
          .then(() => {
            if (!jeton.annule) {
              jeton.lu = true;
            }
          })
          .catch(() => {
            jeton.erreur = true;
          });
      } catch {
        jeton.erreur = true;
      }
      return jeton;
    },

    read(jeton) {
      if (!jeton || jeton.annule || !enAttente.has(jeton)) {
        return null;
      }
      if (jeton.erreur) {
        throw new Error("Readback WebGPU en échec : repli CPU.");
      }
      if (!jeton.lu) {
        return null;
      }
      let copie;
      try {
        copie = new Float32Array(
          jeton.lecture.getMappedRange(0, jeton.taille),
        ).slice();
      } catch {
        liberer(jeton);
        throw new Error("Readback WebGPU indisponible : repli CPU.");
      }
      const distances = new Float32Array(jeton.n);
      for (let index = 0; index < distances.length; index++) {
        distances[index] = copie[index * 2];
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
      if (device) {
        try {
          device.destroy?.();
        } catch {
          // Le device peut déjà être perdu : la destruction reste idempotente.
        }
        device = null;
      }
      pipeline = null;
    },
  };
}
