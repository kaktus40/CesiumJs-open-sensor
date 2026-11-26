import {
  GPU_BACKEND_LEVEL,
  GpuDeviceManager,
  isSoftwareRendererString,
} from "../src/gpu/GpuDeviceManager.js";

function createMockWebGl2({ renderer = "ANGLE (NVIDIA RTX 5060)" } = {}) {
  const listeners = new Map();
  let lost = false;
  const canvas = {
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    removeEventListener(type, fn) {
      if (listeners.get(type) === fn) {
        listeners.delete(type);
      }
    },
    dispatch(type, event = {}) {
      const fn = listeners.get(type);
      if (fn) {
        fn(event);
      }
    },
    getContext(kind) {
      return kind === "webgl2" ? gl : null;
    },
  };
  const gl = {
    RENDERER: 0x1f01,
    MAX_TEXTURE_SIZE: 0x0d33,
    MAX_COLOR_ATTACHMENTS: 0x8cdf,
    canvas,
    getExtension(name) {
      if (name === "WEBGL_debug_renderer_info") {
        return { UNMASKED_RENDERER_WEBGL: 0x9246 };
      }
      if (name === "WEBGL_lose_context") {
        return {
          loseContext() {
            lost = true;
          },
        };
      }
      if (name === "EXT_color_buffer_float") {
        return {};
      }
      return null;
    },
    getParameter(param) {
      if (param === 0x9246 || param === 0x1f01) {
        return renderer;
      }
      if (param === 0x0d33) {
        return 8192;
      }
      if (param === 0x8cdf) {
        return 8;
      }
      return 0;
    },
  };
  return {
    canvas,
    gl,
    listeners,
    isContextLost: () => lost,
  };
}

function createMockWebGpu({
  vendor = "nvidia",
  isFallbackAdapter = false,
} = {}) {
  let resolveLost;
  let destroyed = false;
  const lost = new Promise((resolve) => {
    resolveLost = resolve;
  });
  const device = {
    lost,
    destroy() {
      destroyed = true;
    },
  };
  const adapter = {
    isFallbackAdapter,
    info: { vendor, architecture: "blackwell", device: "rtx", description: "" },
    async requestDevice() {
      return device;
    },
  };
  const navigator = {
    gpu: {
      async requestAdapter() {
        return adapter;
      },
    },
  };
  return {
    navigator,
    device,
    triggerLost: (reason = "unknown") =>
      resolveLost({ reason, message: "lost" }),
    isDestroyed: () => destroyed,
  };
}

describe("GpuDeviceManager", function () {
  it("identifies software renderer strings accurately", function () {
    expect(isSoftwareRendererString("ANGLE (Google, SwiftShader)")).toBe(true);
    expect(isSoftwareRendererString("llvmpipe (LLVM 18)")).toBe(true);
    expect(isSoftwareRendererString("NVIDIA GeForce RTX 5060")).toBe(false);
    expect(isSoftwareRendererString(null)).toBe(false);
  });

  it("selects WebGPU on hardware adapter and falls back to WebGL2 then CPU", async function () {
    const webgpu = createMockWebGpu();
    const webgl2 = createMockWebGl2();
    const manager = new GpuDeviceManager({
      environment: {
        isSecureContext: true,
        navigator: webgpu.navigator,
        createCanvas: () => webgl2.canvas,
      },
    });

    const events = [];
    const unsubscribe = manager.onFallback((e) => events.push(e));

    const result = await manager.init();
    expect(result.level).toBe(GPU_BACKEND_LEVEL.WEBGPU);
    expect(manager.getWebGpuDevice()).toBe(webgpu.device);
    expect(manager.getWebGl2Context()).toBe(webgl2.gl);
    expect(result.capabilities.webgl2.maxTextureSize).toBe(8192);

    // Perte du device WebGPU -> bascule automatique vers WebGL2
    webgpu.triggerLost("unknown");
    await Promise.resolve();
    expect(manager.getLevel()).toBe(GPU_BACKEND_LEVEL.WEBGL2);
    expect(webgpu.isDestroyed()).toBe(true);
    expect(events.length).toBe(1);
    expect(events[0].from).toBe("webgpu");
    expect(events[0].to).toBe("webgl2");

    // Perte du contexte WebGL2 -> bascule automatique vers CPU
    webgl2.canvas.dispatch("webglcontextlost", { preventDefault() {} });
    expect(manager.getLevel()).toBe(GPU_BACKEND_LEVEL.CPU);
    expect(webgl2.isContextLost()).toBe(true);
    expect(webgl2.listeners.size).toBe(0);
    expect(events.length).toBe(2);
    expect(events[1].to).toBe("cpu");

    unsubscribe();
    manager.destroy();
    expect(manager.isDestroyed()).toBe(true);
  });

  it("rejects software WebGPU adapters and software WebGL2 when hardware is required", async function () {
    const webgpu = createMockWebGpu({
      vendor: "Google SwiftShader",
      isFallbackAdapter: false,
    });
    const webgl2 = createMockWebGl2({
      renderer: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))",
    });

    const managerStrict = new GpuDeviceManager({
      requireHardwareWebGL2: true,
      environment: {
        isSecureContext: true,
        navigator: webgpu.navigator,
        createCanvas: () => webgl2.canvas,
      },
    });
    await managerStrict.init();
    expect(managerStrict.getLevel()).toBe(GPU_BACKEND_LEVEL.CPU);
    managerStrict.destroy();

    const webgl2Ci = createMockWebGl2({
      renderer: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))",
    });
    const managerCi = new GpuDeviceManager({
      requireHardwareWebGL2: false,
      environment: {
        isSecureContext: true,
        navigator: webgpu.navigator,
        createCanvas: () => webgl2Ci.canvas,
      },
    });
    await managerCi.init();
    expect(managerCi.getLevel()).toBe(GPU_BACKEND_LEVEL.WEBGL2);
    expect(managerCi.getCapabilities().webgl2.isHardware).toBe(false);
    managerCi.destroy();
    expect(webgl2Ci.listeners.size).toBe(0);
  });

  it("falls back cleanly to CPU in Node without browser globals", async function () {
    const manager = new GpuDeviceManager({
      environment: {
        isSecureContext: false,
        navigator: null,
        document: null,
        OffscreenCanvas: null,
      },
    });
    const info = await manager.init();
    expect(info.level).toBe(GPU_BACKEND_LEVEL.CPU);
    expect(manager.getWebGpuDevice()).toBeNull();
    expect(manager.getWebGl2Context()).toBeNull();
    manager.destroy();
  });

  it("forces WebGL2 (skipping hardware WebGPU) or CPU when backend option is set", async function () {
    const webgpu = createMockWebGpu();
    const webgl2 = createMockWebGl2();
    let requestAdapterCalled = false;
    const trackedNav = {
      gpu: {
        async requestAdapter() {
          requestAdapterCalled = true;
          return webgpu.navigator.gpu.requestAdapter();
        },
      },
    };

    const glForced = new GpuDeviceManager({
      backend: "webgl2",
      environment: {
        isSecureContext: true,
        navigator: trackedNav,
        createCanvas: () => webgl2.canvas,
      },
    });
    const resGl = await glForced.init();
    expect(resGl.level).toBe(GPU_BACKEND_LEVEL.WEBGL2);
    expect(requestAdapterCalled).toBe(false);
    expect(glForced.getWebGpuDevice()).toBeNull();
    expect(glForced.getWebGl2Context()).toBe(webgl2.gl);
    glForced.destroy();

    const glAlias = new GpuDeviceManager({
      backend: "webgl",
      environment: {
        isSecureContext: true,
        navigator: trackedNav,
        createCanvas: () => webgl2.canvas,
      },
    });
    expect((await glAlias.init()).level).toBe(GPU_BACKEND_LEVEL.WEBGL2);
    glAlias.destroy();

    const cpuForced = new GpuDeviceManager({
      backend: "cpu",
      environment: {
        isSecureContext: true,
        navigator: trackedNav,
        createCanvas: () => webgl2.canvas,
      },
    });
    const resCpu = await cpuForced.init();
    expect(resCpu.level).toBe(GPU_BACKEND_LEVEL.CPU);
    expect(cpuForced.getWebGpuDevice()).toBeNull();
    expect(cpuForced.getWebGl2Context()).toBeNull();
    cpuForced.destroy();
  });
});
