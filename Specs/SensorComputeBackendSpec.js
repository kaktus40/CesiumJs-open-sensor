import {
  createComputeBackendForNiveau,
  createCpuComputeBackend,
  detectComputeBackend,
  restreindreDescripteur,
} from "../src/core/SensorComputeBackend.js";
import { SensorManager } from "../src/core/SensorManager.js";

function documentWebgl2(renderer, timer) {
  const contexte = {
    RENDERER: 0x1f01,
    getExtension(nom) {
      if (nom === "WEBGL_debug_renderer_info") {
        return { UNMASKED_RENDERER_WEBGL: 0x9246 };
      }
      if (nom === "EXT_disjoint_timer_query_webgl2") {
        return timer ? {} : null;
      }
      if (nom === "WEBGL_lose_context") {
        return { loseContext() {} };
      }
      return null;
    },
    getParameter(parametre) {
      return parametre === 0x9246 ? renderer : null;
    },
  };
  return {
    createElement() {
      return {
        getContext(type) {
          return type === "webgl2" ? contexte : null;
        },
      };
    },
  };
}

function navigateurWebgpu(adaptateur) {
  return {
    gpu: {
      requestAdapter() {
        return Promise.resolve(adaptateur);
      },
    },
  };
}

describe("SensorComputeBackend", function () {
  it("choisit WebGPU en premier avec un adaptateur matériel", async function () {
    const descripteur = await detectComputeBackend({
      isSecureContext: true,
      navigator: navigateurWebgpu({
        info: {
          vendor: "nvidia",
          architecture: "blackwell",
          device: "",
          description: "",
        },
      }),
      document: documentWebgl2("ANGLE (Intel, Mesa Intel(R) Graphics)", true),
    });
    expect(descripteur.niveau).toBe("webgpu");
    expect(descripteur.webgpu.info.vendor).toBe("nvidia");
    expect(descripteur.webgl2.timer).toBe(true);
  });

  it("accepte un adaptateur Firefox sans info mais avec un device fonctionnel", async function () {
    const descripteur = await detectComputeBackend({
      isSecureContext: true,
      navigator: navigateurWebgpu({
        info: { vendor: "", architecture: "", device: "", description: "" },
        requestDevice: () => Promise.resolve({ destroy() {} }),
      }),
      document: documentWebgl2("Intel(R) HD Graphics, or similar", false),
    });
    expect(descripteur.niveau).toBe("webgpu");
    expect(descripteur.webgpu.disponible).toBe(true);
  });

  it("rejette un adaptateur sans info dont le device échoue", async function () {
    const descripteur = await detectComputeBackend({
      isSecureContext: true,
      navigator: navigateurWebgpu({
        info: {},
        requestDevice: () => Promise.reject(new Error("device indisponible")),
      }),
      document: documentWebgl2("Intel(R) HD Graphics, or similar", false),
    });
    expect(descripteur.niveau).toBe("webgl2");
    expect(descripteur.webgpu.raison).toBe("adaptateur logiciel");
  });

  it("rejette un adaptateur de repli même sans marqueur logiciel", async function () {
    const descripteur = await detectComputeBackend({
      isSecureContext: true,
      navigator: navigateurWebgpu({
        isFallbackAdapter: true,
        info: { vendor: "nvidia" },
      }),
      document: documentWebgl2("ANGLE (Intel)", false),
    });
    expect(descripteur.niveau).toBe("webgl2");
  });

  it("rejette un adaptateur logiciel et choisit WebGL2", async function () {
    const descripteur = await detectComputeBackend({
      isSecureContext: true,
      navigator: navigateurWebgpu({
        info: { vendor: "google", architecture: "swiftshader" },
      }),
      document: documentWebgl2("ANGLE (Intel, Mesa Intel(R) Graphics)", true),
    });
    expect(descripteur.niveau).toBe("webgl2");
    expect(descripteur.webgpu.raison).toBe("adaptateur logiciel");
  });

  it("rejette un renderer logiciel et replie sur CPU", async function () {
    const descripteur = await detectComputeBackend({
      isSecureContext: true,
      navigator: {},
      document: documentWebgl2("Google SwiftShader", false),
    });
    expect(descripteur.niveau).toBe("cpu");
    expect(descripteur.webgl2.raison).toBe("renderer logiciel");
  });

  it("exige un contexte sécurisé pour WebGPU", async function () {
    const descripteur = await detectComputeBackend({
      isSecureContext: false,
      navigator: navigateurWebgpu({ info: { vendor: "nvidia" } }),
      document: documentWebgl2("ANGLE (Intel)", false),
    });
    expect(descripteur.webgpu.raison).toBe("contexte non sécurisé");
    expect(descripteur.niveau).toBe("webgl2");
  });

  it("replie sur WebGL2 si la requête d'adaptateur échoue", async function () {
    const descripteur = await detectComputeBackend({
      isSecureContext: true,
      navigator: {
        gpu: {
          requestAdapter() {
            return Promise.reject(new Error("device perdu"));
          },
        },
      },
      document: documentWebgl2("ANGLE (Intel)", false),
    });
    expect(descripteur.niveau).toBe("webgl2");
  });

  it("expose l'ordre de repli et un descripteur CPU stable", function () {
    const cpu = createCpuComputeBackend();
    expect(cpu.niveau).toBe("cpu");
    expect(cpu.ordre.join(">")).toBe("webgpu>webgl2>cpu");
  });

  it("instancit strictement le niveau demandé", function () {
    const descripteur = {
      niveau: "webgpu",
      webgpu: { disponible: true, device: { destroy() {} } },
      webgl2: { disponible: true },
    };
    expect(createComputeBackendForNiveau(descripteur, "webgl2").niveau).toBe(
      "webgl2",
    );
    expect(createComputeBackendForNiveau(descripteur, "cpu")).toBeNull();
    const sansWebgl2 = {
      ...descripteur,
      webgl2: { disponible: false },
    };
    expect(createComputeBackendForNiveau(sansWebgl2, "webgl2")).toBeNull();
  });

  it("restreint le descripteur au niveau replié sans muter l'original", function () {
    const device = { destroy() {} };
    const descripteur = {
      niveau: "webgpu",
      webgpu: { disponible: true, device, adaptateur: {} },
      webgl2: { disponible: true, renderer: "ANGLE (Intel)" },
    };
    const restreint = restreindreDescripteur(descripteur, "webgl2");
    expect(restreint.niveau).toBe("webgl2");
    expect(restreint.webgpu.device).toBeNull();
    expect(restreint.webgpu.adaptateur).toBeNull();
    expect(descripteur.webgpu.device).toBe(device);
    expect(restreindreDescripteur(descripteur, "cpu").niveau).toBe("cpu");
  });
});

describe("SensorManager — backend de calcul", function () {
  it("ignore toute option publique de backend", async function () {
    const manager = new SensorManager({ backend: "webgpu" });
    await manager._computeBackendReady;
    expect(manager._computeBackend.niveau).toBe("cpu");
    manager.destroy();
  });

  it("détruit l'instance de calcul avec le manager", function () {
    let detruit = false;
    const manager = new SensorManager();
    manager._computeInstance = {
      destroy() {
        detruit = true;
      },
    };
    manager.destroy();
    expect(detruit).toBe(true);
    expect(manager._computeInstance).toBeNull();
  });
});
