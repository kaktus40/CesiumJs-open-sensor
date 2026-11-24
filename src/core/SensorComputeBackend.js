// Détection interne du backend de calcul du producteur de V. Aucune option
// publique n'est exposée : le SensorManager décide une seule fois, à sa
// construction, selon l'ordre WebGPU → WebGL2 → CPU. Les deux niveaux GPU
// publient des snapshots complets au CPU avant tout upload dans le renderer
// WebGL2 de Cesium ; aucun buffer n'est partagé entre les API.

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
 * @param {object} adaptateur Adaptateur WebGPU candidat.
 * @returns {boolean} true si l'adaptateur est matériel.
 */
function adaptateurEstMateriel(adaptateur) {
  if (!adaptateur) {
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
  return typeof info.vendor === "string" && info.vendor.length > 0;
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
      } else if (!adaptateurEstMateriel(adaptateur)) {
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
    webgpu: { disponible: false, raison: "repli CPU", info: null },
    webgl2: {
      disponible: false,
      raison: "repli CPU",
      renderer: null,
      timer: false,
    },
    ordre: ["webgpu", "webgl2", "cpu"],
  };
}
