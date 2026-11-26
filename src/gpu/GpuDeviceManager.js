/**
 * Gestionnaire de contexte GPU multi-niveaux (`WebGPU` → `WebGL2` → `CPU`).
 *
 * Détecte une seule fois les capacités matérielles du navigateur, gère les
 * événements de perte de contexte (`device.lost` / `webglcontextlost`) et
 * garantit un cycle de vie sans fuite de ressources ni d'écouteurs.
 *
 * @module gpu/GpuDeviceManager
 */

const SOFTWARE_RENDERER_RE =
  /swiftshader|llvmpipe|softpipe|lavapipe|software|mesa offscreen/i;

export const GPU_BACKEND_LEVEL = Object.freeze({
  WEBGPU: "webgpu",
  WEBGL2: "webgl2",
  CPU: "cpu",
});

/**
 * Indique si une chaîne d'identification désigne un implémenteur logiciel.
 *
 * @param {unknown} value Chaîne d'adaptateur ou de renderer.
 * @returns {boolean}
 */
export function isSoftwareRendererString(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    SOFTWARE_RENDERER_RE.test(value)
  );
}

async function isHardwareWebGpuAdapter(adapter) {
  if (!adapter || adapter.isFallbackAdapter === true) {
    return false;
  }
  const info = adapter.info || {};
  const fields = [
    info.vendor,
    info.architecture,
    info.device,
    info.description,
  ];
  if (fields.some(isSoftwareRendererString)) {
    return false;
  }
  return true;
}

function createCanvasElement(env) {
  if (typeof env.createCanvas === "function") {
    return env.createCanvas();
  }
  if (typeof env.OffscreenCanvas === "function") {
    return new env.OffscreenCanvas(1, 1);
  }
  if (env.document && typeof env.document.createElement === "function") {
    return env.document.createElement("canvas");
  }
  return null;
}

function probeWebGl2Capabilities(gl) {
  let renderer = null;
  try {
    const debugExt = gl.getExtension("WEBGL_debug_renderer_info");
    renderer = debugExt
      ? gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL)
      : gl.getParameter(gl.RENDERER);
  } catch {
    renderer = null;
  }
  const isHardware =
    typeof renderer === "string" &&
    renderer.length > 0 &&
    !isSoftwareRendererString(renderer);

  return {
    renderer: typeof renderer === "string" ? renderer : null,
    isHardware,
    maxTextureSize: Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 0,
    maxColorAttachments: Number(gl.getParameter(gl.MAX_COLOR_ATTACHMENTS)) || 1,
    hasColorBufferFloat: Boolean(gl.getExtension("EXT_color_buffer_float")),
    hasFloatLinear: Boolean(gl.getExtension("OES_texture_float_linear")),
    hasTimerQuery: Boolean(gl.getExtension("EXT_disjoint_timer_query_webgl2")),
  };
}

/**
 * Gestionnaire de device GPGPU possédé par un `SensorManager` ou un banc de
 * test. Choisit automatiquement le meilleur niveau disponible :
 *
 * 1. `webgpu` (adaptateur matériel non logiciel uniquement) ;
 * 2. `webgl2` (contexte WebGL2 dédié ou partagé ; logiciel autorisé par défaut
 *    pour la portabilité CI/SwiftShader sauf si `requireHardwareWebGL2: true`) ;
 * 3. `cpu` (repli garanti en Node ou en cas d'échec GPU).
 */
export class GpuDeviceManager {
  /**
   * @param {object} [options]
   * @param {object} [options.environment] Surcharge d'environnement pour tests
   *   (`navigator`, `document`, `OffscreenCanvas`, `createCanvas`, `isSecureContext`).
   * @param {boolean} [options.requireHardwareWebGL2=false] Rejette un renderer
   *   WebGL2 logiciel (ex. SwiftShader) et bascule alors sur `cpu`.
   * @param {boolean} [options.preferWebGPU=true] Autorise la détection WebGPU.
   * @param {"auto"|"webgpu"|"webgl2"|"webgl"|"cpu"} [options.backend="auto"]
   *   Force un backend cible (`"webgl2"` / `"webgl"` court-circuite WebGPU,
   *   `"cpu"` court-circuite GPU, `"auto"` suit `WebGPU → WebGL2 → CPU`).
   * @param {"auto"|"webgpu"|"webgl2"|"webgl"|"cpu"} [options.forceBackend] Alias de `options.backend`.
   * @param {WebGL2RenderingContext} [options.webgl2Context] Contexte WebGL2
   *   existant à réutiliser (non détruit lors de `destroy()`).
   */
  constructor(options = {}) {
    this._env = options.environment || {};
    this._requireHardwareWebGL2 = options.requireHardwareWebGL2 === true;
    const rawBackend = String(
      options.backend || options.forceBackend || "auto",
    ).toLowerCase();
    this._forcedBackend =
      rawBackend === "webgl" ? GPU_BACKEND_LEVEL.WEBGL2 : rawBackend;
    this._preferWebGPU =
      options.preferWebGPU !== false &&
      this._forcedBackend !== GPU_BACKEND_LEVEL.WEBGL2 &&
      this._forcedBackend !== GPU_BACKEND_LEVEL.CPU;
    this._externalWebGl2 = options.webgl2Context || null;

    this._level = GPU_BACKEND_LEVEL.CPU;
    this._initialized = false;
    this._initPromise = null;
    this._destroyed = false;

    this._webgpuAdapter = null;
    this._webgpuDevice = null;
    this._webgpuInfo = null;

    this._webgl2Canvas = null;
    this._webgl2Context = null;
    this._webgl2Caps = null;
    this._webgl2LostHandler = null;
    this._webgl2RestoredHandler = null;

    this._fallbackListeners = new Set();
    this._failureHistory = [];
  }

  /**
   * Initialise une seule fois le gestionnaire et résout vers son état courant.
   *
   * @returns {Promise<{level: string, capabilities: object}>}
   */
  init() {
    if (this._destroyed) {
      return Promise.resolve({
        level: GPU_BACKEND_LEVEL.CPU,
        capabilities: this.getCapabilities(),
      });
    }
    if (!this._initPromise) {
      this._initPromise = this._detectAndAcquire();
    }
    return this._initPromise;
  }

  async _detectAndAcquire() {
    const nav =
      this._env.navigator !== undefined
        ? this._env.navigator
        : globalThis.navigator;
    const doc =
      this._env.document !== undefined
        ? this._env.document
        : globalThis.document;
    const offscreen =
      this._env.OffscreenCanvas !== undefined
        ? this._env.OffscreenCanvas
        : globalThis.OffscreenCanvas;
    const isSecure =
      this._env.isSecureContext !== undefined
        ? this._env.isSecureContext
        : globalThis.isSecureContext === true;

    const env = {
      navigator: nav,
      document: doc,
      OffscreenCanvas: offscreen,
      createCanvas: this._env.createCanvas,
      isSecureContext: isSecure,
    };

    // 0. Forçage explicite CPU
    if (this._forcedBackend === GPU_BACKEND_LEVEL.CPU) {
      this._level = GPU_BACKEND_LEVEL.CPU;
      this._initialized = true;
      return this._snapshot();
    }

    // 1. Tentative WebGPU (matériel uniquement, sauf si WebGL2 est forcé)
    if (
      this._preferWebGPU &&
      isSecure &&
      nav &&
      nav.gpu &&
      typeof nav.gpu.requestAdapter === "function"
    ) {
      try {
        const adapter = await nav.gpu.requestAdapter({
          powerPreference: "high-performance",
        });
        if (!this._destroyed && (await isHardwareWebGpuAdapter(adapter))) {
          const device = await adapter.requestDevice();
          if (this._destroyed) {
            device?.destroy?.();
            return this._snapshot();
          }
          if (device) {
            this._webgpuAdapter = adapter;
            this._webgpuDevice = device;
            this._webgpuInfo = {
              vendor: adapter.info?.vendor ?? null,
              architecture: adapter.info?.architecture ?? null,
              device: adapter.info?.device ?? null,
              description: adapter.info?.description ?? null,
            };
            this._attachWebGpuLost(device);
          }
        }
      } catch (err) {
        this._failureHistory.push({
          level: GPU_BACKEND_LEVEL.WEBGPU,
          reason: String(err),
        });
      }
    }

    // 2. Préparation WebGL2 (utilisé en repli ou pour la sortie CesiumJS)
    if (!this._destroyed) {
      this._acquireWebGl2(env);
    }

    if (this._destroyed) {
      return this._snapshot();
    }

    if (this._webgpuDevice) {
      this._level = GPU_BACKEND_LEVEL.WEBGPU;
    } else if (this._webgl2Context) {
      this._level = GPU_BACKEND_LEVEL.WEBGL2;
    } else {
      this._level = GPU_BACKEND_LEVEL.CPU;
    }

    this._initialized = true;
    return this._snapshot();
  }

  _attachWebGpuLost(device) {
    if (!device || !device.lost || typeof device.lost.then !== "function") {
      return;
    }
    device.lost.then((info) => {
      if (this._destroyed || this._webgpuDevice !== device) {
        return;
      }
      if (info && info.reason === "destroyed") {
        return;
      }
      this.reportFailure(
        GPU_BACKEND_LEVEL.WEBGPU,
        `WebGPU device lost: ${info?.message || info?.reason || "unknown"}`,
      );
    });
  }

  _acquireWebGl2(env) {
    let gl = this._externalWebGl2;
    let canvas = null;

    if (!gl) {
      canvas = createCanvasElement(env);
      if (!canvas || typeof canvas.getContext !== "function") {
        return false;
      }
      try {
        gl = canvas.getContext("webgl2", {
          alpha: false,
          antialias: false,
          depth: false,
          stencil: false,
          preserveDrawingBuffer: false,
          powerPreference: "high-performance",
        });
      } catch (err) {
        this._failureHistory.push({
          level: GPU_BACKEND_LEVEL.WEBGL2,
          reason: String(err),
        });
        return false;
      }
    }

    if (!gl) {
      return false;
    }

    const caps = probeWebGl2Capabilities(gl);
    if (this._requireHardwareWebGL2 && !caps.isHardware) {
      if (!this._externalWebGl2) {
        gl.getExtension?.("WEBGL_lose_context")?.loseContext?.();
      }
      this._failureHistory.push({
        level: GPU_BACKEND_LEVEL.WEBGL2,
        reason: `Software WebGL2 renderer rejected: ${caps.renderer || "unknown"}`,
      });
      return false;
    }

    this._webgl2Canvas = canvas;
    this._webgl2Context = gl;
    this._webgl2Caps = caps;

    const target = canvas || gl.canvas;
    if (target && typeof target.addEventListener === "function") {
      this._webgl2LostHandler = (event) => {
        if (event && typeof event.preventDefault === "function") {
          event.preventDefault();
        }
        if (this._destroyed) {
          return;
        }
        this.reportFailure(GPU_BACKEND_LEVEL.WEBGL2, "webglcontextlost");
      };
      this._webgl2RestoredHandler = () => {
        // La restauration reste pilotée par l'appelant après réinitialisation.
      };
      target.addEventListener(
        "webglcontextlost",
        this._webgl2LostHandler,
        false,
      );
      target.addEventListener(
        "webglcontextrestored",
        this._webgl2RestoredHandler,
        false,
      );
    }

    return true;
  }

  _detachWebGl2Listeners() {
    const target =
      this._webgl2Canvas || (this._webgl2Context && this._webgl2Context.canvas);
    if (target && typeof target.removeEventListener === "function") {
      if (this._webgl2LostHandler) {
        target.removeEventListener(
          "webglcontextlost",
          this._webgl2LostHandler,
          false,
        );
      }
      if (this._webgl2RestoredHandler) {
        target.removeEventListener(
          "webglcontextrestored",
          this._webgl2RestoredHandler,
          false,
        );
      }
    }
    this._webgl2LostHandler = null;
    this._webgl2RestoredHandler = null;
  }

  _releaseWebGpuDevice() {
    const device = this._webgpuDevice;
    this._webgpuDevice = null;
    this._webgpuAdapter = null;
    if (device && typeof device.destroy === "function") {
      try {
        device.destroy();
      } catch {
        // Idempotent si déjà détruit.
      }
    }
  }

  _releaseWebGl2Context() {
    this._detachWebGl2Listeners();
    const gl = this._webgl2Context;
    this._webgl2Context = null;
    this._webgl2Canvas = null;
    if (gl && !this._externalWebGl2) {
      try {
        gl.getExtension?.("WEBGL_lose_context")?.loseContext?.();
      } catch {
        // Idempotent.
      }
    }
  }

  _snapshot() {
    return {
      level: this._level,
      capabilities: this.getCapabilities(),
    };
  }

  getLevel() {
    return this._level;
  }

  isInitialized() {
    return this._initialized;
  }

  isDestroyed() {
    return this._destroyed;
  }

  getWebGpuDevice() {
    return this._level === GPU_BACKEND_LEVEL.WEBGPU ? this._webgpuDevice : null;
  }

  getWebGl2Context() {
    return this._webgl2Context;
  }

  getCapabilities() {
    return {
      level: this._level,
      webgpu: {
        available: Boolean(this._webgpuDevice),
        info: this._webgpuInfo ? { ...this._webgpuInfo } : null,
      },
      webgl2: this._webgl2Caps
        ? { available: Boolean(this._webgl2Context), ...this._webgl2Caps }
        : {
            available: false,
            renderer: null,
            isHardware: false,
            maxTextureSize: 0,
            maxColorAttachments: 0,
            hasColorBufferFloat: false,
            hasFloatLinear: false,
            hasTimerQuery: false,
          },
      failures: this._failureHistory.slice(),
    };
  }

  /**
   * Abonne un écouteur aux replis de niveau (`webgpu → webgl2 → cpu`).
   *
   * @param {Function} listener Écouteur `(event) => void`.
   * @returns {Function} Fonction de désabonnement.
   */
  onFallback(listener) {
    if (typeof listener !== "function") {
      return () => {};
    }
    this._fallbackListeners.add(listener);
    return () => {
      this._fallbackListeners.delete(listener);
    };
  }

  /**
   * Signale un échec irrécupérable sur le niveau courant et applique un repli
   * déterministe d'un cran (`webgpu → webgl2 → cpu`).
   *
   * @param {string} sourceLevel Niveau ayant échoué.
   * @param {string} [reason="runtime failure"] Motif diagnostique.
   * @returns {string} Nouveau niveau effectif.
   */
  reportFailure(sourceLevel, reason = "runtime failure") {
    if (this._destroyed || sourceLevel !== this._level) {
      return this._level;
    }
    const previous = this._level;
    this._failureHistory.push({ level: sourceLevel, reason: String(reason) });

    if (sourceLevel === GPU_BACKEND_LEVEL.WEBGPU) {
      this._releaseWebGpuDevice();
      this._level = this._webgl2Context
        ? GPU_BACKEND_LEVEL.WEBGL2
        : GPU_BACKEND_LEVEL.CPU;
    } else if (sourceLevel === GPU_BACKEND_LEVEL.WEBGL2) {
      this._releaseWebGl2Context();
      this._level = GPU_BACKEND_LEVEL.CPU;
    }

    if (this._level !== previous) {
      const payload = {
        from: previous,
        to: this._level,
        reason: String(reason),
      };
      this._fallbackListeners.forEach((listener) => {
        try {
          listener(payload);
        } catch {
          // Un écouteur défaillant ne doit pas bloquer le repli.
        }
      });
    }
    return this._level;
  }

  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._releaseWebGpuDevice();
    this._releaseWebGl2Context();
    this._fallbackListeners.clear();
    this._level = GPU_BACKEND_LEVEL.CPU;
  }
}
