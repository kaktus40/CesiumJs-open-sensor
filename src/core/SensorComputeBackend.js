// Détection interne du backend de calcul du producteur de V. Aucune option
// publique n'est exposée : le SensorManager décide une seule fois, à sa
// construction, selon l'ordre WebGPU → WebGL2 → CPU. Les deux niveaux GPU
// publient des snapshots complets au CPU avant tout upload dans le renderer
// WebGL2 de Cesium ; aucun buffer n'est partagé entre les API.

import { createWebGL2ComputeBackend } from "./SensorComputeWebGL2.js";
import { createWebGPUComputeBackend } from "./SensorComputeWebGPU.js";

const RENDERER_LOGICIEL = /swiftshader|llvmpipe|softpipe|lavapipe|software/i;

/**
 * @param {unknown} valeur Champ d'information d'un adaptateur ou d'un renderer.
 * @returns {boolean} true si la chaîne désigne un implémenteur logiciel.
 */
function estLogiciel(valeur) {
  return (
    typeof valeur === "string" && RENDERER_LOGICIEL.test(valeur.toLowerCase())
  );
}

/**
 * Firefox expose un adaptateur WebGPU fonctionnel avec des champs `info`
 * vides. Le critère reste « matériel non logiciel » : on exclut explicitement
 * les implémenteurs logiciels et les adaptateurs de repli, puis on vérifie
 * l'obtention effective d'un device quand l'adaptateur ne fournit aucune
 * information d'identification.
 *
 * @param {object} adaptateur Adaptateur WebGPU candidat.
 * @returns {Promise<boolean>} true si l'adaptateur est matériel.
 */
async function adaptateurEstMateriel(adaptateur) {
  if (!adaptateur || adaptateur.isFallbackAdapter === true) {
    return false;
  }
  const info = adaptateur.info || {};
  const champs = [
    info.vendor,
    info.architecture,
    info.device,
    info.description,
  ];
  if (champs.some(estLogiciel)) {
    return false;
  }
  if (
    champs.some((valeur) => typeof valeur === "string" && valeur.length > 0)
  ) {
    return true;
  }
  if (typeof adaptateur.requestDevice !== "function") {
    return false;
  }
  try {
    const device = await adaptateur.requestDevice();
    if (!device) {
      return false;
    }
    device.destroy?.();
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string|null} renderer Chaîne du renderer WebGL2.
 * @returns {boolean} true si le renderer est matériel, même intégré.
 */
function rendererEstMateriel(renderer) {
  return (
    typeof renderer === "string" &&
    renderer.length > 0 &&
    !estLogiciel(renderer)
  );
}

/**
 * Détecte les capacités de calcul une seule fois. L'environnement peut être
 * injecté pour les tests ; en production ce sont les globals du navigateur qui
 * sont utilisés.
 *
 * @param {object} [environment]
 * @param {object} [environment.navigator] objet `navigator` à interroger.
 * @param {object} [environment.document] document pour la sonde WebGL2.
 * @param {boolean} [environment.isSecureContext] contexte sécurisé.
 * @returns {Promise<object>} descripteur `{niveau, webgpu, webgl2, ordre}`.
 */
export async function detectComputeBackend(environment = {}) {
  const navigateur =
    environment.navigator !== undefined
      ? environment.navigator
      : globalThis.navigator;
  const document =
    environment.document !== undefined
      ? environment.document
      : globalThis.document;
  const contexteSur =
    environment.isSecureContext !== undefined
      ? environment.isSecureContext
      : globalThis.isSecureContext === true;

  const webgpu = {
    disponible: false,
    raison: "contexte non sécurisé",
    info: null,
    adaptateur: null,
  };
  if (
    contexteSur &&
    navigateur &&
    navigateur.gpu &&
    typeof navigateur.gpu.requestAdapter === "function"
  ) {
    try {
      const adaptateur = await navigateur.gpu.requestAdapter({
        powerPreference: "high-performance",
      });
      if (!adaptateur) {
        webgpu.raison = "aucun adaptateur";
      } else if (!(await adaptateurEstMateriel(adaptateur))) {
        webgpu.raison = "adaptateur logiciel";
      } else {
        webgpu.disponible = true;
        webgpu.raison = null;
        webgpu.adaptateur = adaptateur;
        webgpu.info = {
          vendor: adaptateur.info?.vendor ?? null,
          architecture: adaptateur.info?.architecture ?? null,
          device: adaptateur.info?.device ?? null,
          description: adaptateur.info?.description ?? null,
        };
      }
    } catch (erreur) {
      webgpu.raison = `erreur de détection : ${String(erreur)}`;
    }
  } else if (contexteSur && !navigateur?.gpu) {
    webgpu.raison = "navigator.gpu absent";
  }

  const webgl2 = {
    disponible: false,
    raison: "document absent",
    renderer: null,
    timer: false,
  };
  if (document && typeof document.createElement === "function") {
    let contexte = null;
    try {
      const canvas = document.createElement("canvas");
      contexte = canvas.getContext("webgl2");
      if (!contexte) {
        webgl2.raison = "WebGL2 absent";
      } else {
        const extension = contexte.getExtension("WEBGL_debug_renderer_info");
        const renderer = extension
          ? contexte.getParameter(extension.UNMASKED_RENDERER_WEBGL)
          : contexte.getParameter(contexte.RENDERER);
        if (!rendererEstMateriel(renderer)) {
          webgl2.raison = "renderer logiciel";
        } else {
          webgl2.disponible = true;
          webgl2.raison = null;
          webgl2.renderer = renderer;
          webgl2.timer = Boolean(
            contexte.getExtension("EXT_disjoint_timer_query_webgl2"),
          );
        }
      }
    } catch (erreur) {
      webgl2.raison = `erreur de détection : ${String(erreur)}`;
    } finally {
      const perte = contexte?.getExtension?.("WEBGL_lose_context");
      if (perte) {
        perte.loseContext();
      }
    }
  }

  const niveau = webgpu.disponible
    ? "webgpu"
    : webgl2.disponible
      ? "webgl2"
      : "cpu";
  return {
    niveau,
    webgpu: {
      disponible: webgpu.disponible,
      raison: webgpu.raison,
      info: webgpu.info,
      // Champs internes : l'adaptateur sert à obtenir le device une seule fois
      // avant l'instanciation du backend. Aucune option publique n'est exposée.
      adaptateur: webgpu.adaptateur,
      device: null,
    },
    webgl2: {
      disponible: webgl2.disponible,
      raison: webgl2.raison,
      renderer: webgl2.renderer,
      timer: webgl2.timer,
    },
    ordre: ["webgpu", "webgl2", "cpu"],
  };
}

/**
 * Descripteur CPU utilisé avant la fin de la détection asynchrone et en repli
 * final. Le producteur reste alors intégralement dans `DetailedSensor`.
 *
 * @returns {object} Descripteur CPU.
 */
export function createCpuComputeBackend() {
  return {
    niveau: "cpu",
    webgpu: {
      disponible: false,
      raison: "repli CPU",
      info: null,
      adaptateur: null,
      device: null,
    },
    webgl2: {
      disponible: false,
      raison: "repli CPU",
      renderer: null,
      timer: false,
    },
    ordre: ["webgpu", "webgl2", "cpu"],
  };
}

/**
 * Obtient le device WebGPU une seule fois, après la détection, avant
 * l'instanciation synchrone du backend par le manager. Un échec ici ne rend
 * pas le descripteur inutilisable : la chaîne descend alors vers WebGL2.
 *
 * @param {object} descripteur Résultat de {@link detectComputeBackend}.
 * @returns {Promise<object>} Le descripteur, enrichi de son device WebGPU.
 */
export async function prepareComputeBackend(descripteur) {
  const webgpu = descripteur?.webgpu;
  if (
    !webgpu?.disponible ||
    webgpu.device ||
    !webgpu.adaptateur ||
    typeof webgpu.adaptateur.requestDevice !== "function"
  ) {
    return descripteur;
  }
  try {
    webgpu.device = (await webgpu.adaptateur.requestDevice()) || null;
  } catch {
    webgpu.device = null;
  }
  return descripteur;
}

/**
 * Instancie strictement un niveau de calcul. Contrairement à
 * {@link createComputeBackend}, cette fonction ne descend pas d'un niveau : elle
 * sert au manager à appliquer un repli décidé une seule fois. Le pipeline
 * WebGPU restant paresseux, un shader en échec est signalé plus tard par la
 * soumission, puis ramené au niveau inférieur par le manager.
 *
 * @param {object} descripteur Résultat de {@link detectComputeBackend}.
 * @param {string} niveau Niveau voulu : `webgpu`, `webgl2` ou `cpu`.
 * @param {object} [environment] Injection du document pour les tests.
 * @returns {object|null} Backend du niveau demandé, ou null s'il est indisponible.
 */
export function createComputeBackendForNiveau(
  descripteur,
  niveau,
  environment = {},
) {
  if (!descripteur) {
    return null;
  }
  if (
    niveau === "webgpu" &&
    descripteur.webgpu?.disponible &&
    descripteur.webgpu.device
  ) {
    try {
      return createWebGPUComputeBackend(descripteur.webgpu.device);
    } catch {
      return null;
    }
  }
  if (niveau === "webgl2" && descripteur.webgl2?.disponible) {
    return createWebGL2ComputeBackend(environment);
  }
  return null;
}

/**
 * Restreint le descripteur au niveau effectivement retenu après un repli. Le
 * device WebGPU est retiré du descripteur : sa destruction est faite par le
 * manager, propriétaire de l'instance, avant l'appel à cette fonction.
 *
 * @param {object} descripteur Descripteur courant.
 * @param {string} niveau Niveau effectif.
 * @returns {object} Descripteur cohérent avec le niveau effectif.
 */
export function restreindreDescripteur(descripteur, niveau) {
  if (!descripteur) {
    return createCpuComputeBackend();
  }
  if (niveau === "webgpu") {
    return descripteur;
  }
  if (niveau === "webgl2") {
    return {
      ...descripteur,
      niveau: "webgl2",
      webgpu: {
        ...descripteur.webgpu,
        disponible: false,
        raison: "repli WebGL2",
        adaptateur: null,
        device: null,
      },
    };
  }
  return {
    ...createCpuComputeBackend(),
    webgl2: {
      disponible: false,
      raison: "repli CPU",
      renderer: descripteur.webgl2?.renderer ?? null,
      timer: false,
    },
  };
}

/**
 * Instancie le backend de calcul à partir de la détection interne. L'ordre est
 * figé : WebGPU avec device, puis WebGL2, puis le producteur CPU. Un backend
 * WebGPU détecté mais dont le pipeline ne peut pas être créé descend vers
 * WebGL2 ; ce repli est interne et n'ajoute aucune option publique.
 *
 * @param {object} descripteur Résultat de {@link detectComputeBackend}.
 * @param {object} [environment] Injection du document pour les tests.
 * @returns {object|null} Backend instancié, ou null pour le producteur CPU.
 */
export function createComputeBackend(descripteur, environment = {}) {
  const webgpu = createComputeBackendForNiveau(
    descripteur,
    "webgpu",
    environment,
  );
  if (webgpu) {
    return webgpu;
  }
  const webgl2 = createComputeBackendForNiveau(
    descripteur,
    "webgl2",
    environment,
  );
  return webgl2 || null;
}
