import { expect, test } from "@playwright/test";

test.describe("Lot L0 — Socle GPGPU (WebGL2 / WebGPU / DF64 / AsyncReadback)", () => {
  test("exécute DF64 + encodage RGBA8 sur WebGL2 réel et lit via AsyncReadback", async ({
    page,
  }) => {
    await page.goto("/");

    const result = await page.evaluate(async () => {
      const { GpuDeviceManager } = await import("/src/gpu/GpuDeviceManager.js");
      const { splitFloat64 } = await import("/src/gpu/PrecisionRtcDf64.js");
      const { DF64_GLSL } = await import("/src/gpu/shaders/df64.glsl.js");
      const { ATLAS_ENCODING_GLSL, OCCLUDED_KIND, decodeAtlasTexel } =
        await import("/src/gpu/AtlasEncoding.js");
      const { AsyncReadbackQueue } = await import("/src/gpu/AsyncReadback.js");

      const manager = new GpuDeviceManager();
      const initInfo = await manager.init();
      const gl = manager.getWebGl2Context();
      if (!gl) {
        throw new Error("Contexte WebGL2 indisponible dans Chromium");
      }

      const vsSource = `#version 300 es
        const vec2 POS[3] = vec2[3](
          vec2(-1.0, -1.0),
          vec2(3.0, -1.0),
          vec2(-1.0, 3.0)
        );
        void main() {
          gl_Position = vec4(POS[gl_VertexID], 0.0, 1.0);
        }
      `;

      const fsSource = `#version 300 es
        precision highp float;
        ${DF64_GLSL}
        ${ATLAS_ENCODING_GLSL}
        uniform vec3 u_aHi;
        uniform vec3 u_aLo;
        uniform vec3 u_bHi;
        uniform vec3 u_bLo;
        uniform float u_maxDistance;
        out vec4 outColor;
        void main() {
          vec3 delta = df64_vec3_sub_rtc(u_aHi, u_aLo, u_bHi, u_bLo);
          float dist = length(delta);
          outColor = encode_atlas_rgba8(
            dist,
            u_maxDistance,
            true,
            true,
            ${OCCLUDED_KIND.TERRAIN}u
          );
        }
      `;

      function compile(type, source) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
          throw new Error(
            gl.getShaderInfoLog(shader) || "Shader compile error",
          );
        }
        return shader;
      }

      const vs = compile(gl.VERTEX_SHADER, vsSource);
      const fs = compile(gl.FRAGMENT_SHADER, fsSource);
      const program = gl.createProgram();
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new Error(gl.getProgramInfoLog(program) || "Program link error");
      }

      const texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA8,
        1,
        1,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        null,
      );
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D,
        texture,
        0,
      );

      // Coordonnées ECEF ~6 378 km où float32 naïf perd > 5 cm
      const ax = 6378137.123456;
      const bx = 6378000.000123;
      const expectedDist = Math.abs(ax - bx);
      const maxDistance = 100000.0;

      const sAx = splitFloat64(ax);
      const sBx = splitFloat64(bx);

      gl.viewport(0, 0, 1, 1);
      gl.useProgram(program);
      gl.uniform3f(gl.getUniformLocation(program, "u_aHi"), sAx.hi, 0, 0);
      gl.uniform3f(gl.getUniformLocation(program, "u_aLo"), sAx.lo, 0, 0);
      gl.uniform3f(gl.getUniformLocation(program, "u_bHi"), sBx.hi, 0, 0);
      gl.uniform3f(gl.getUniformLocation(program, "u_bLo"), sBx.lo, 0, 0);
      gl.uniform1f(
        gl.getUniformLocation(program, "u_maxDistance"),
        maxDistance,
      );
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      let renderRequests = 0;
      const readback = new AsyncReadbackQueue({
        pollIntervalMs: 1,
        requestRender: () => {
          renderRequests++;
        },
      });
      const bytes = await readback.readWebGl2Framebuffer(gl, {
        framebuffer: fbo,
        width: 1,
        height: 1,
      });

      const decoded = decodeAtlasTexel(
        bytes[0],
        bytes[1],
        bytes[2],
        bytes[3],
        maxDistance,
      );

      // Si WebGPU matériel est présent, exécuter aussi le kernel WGSL
      let webgpuDecoded = null;
      const gpuDevice = manager.getWebGpuDevice();
      if (gpuDevice) {
        const { DF64_WGSL } = await import("/src/gpu/shaders/df64.wgsl.js");
        const { ATLAS_ENCODING_WGSL } =
          await import("/src/gpu/AtlasEncoding.js");
        const wgsl = `
          ${DF64_WGSL}
          ${ATLAS_ENCODING_WGSL}
          struct Params {
            a_hi: vec4<f32>,
            a_lo: vec4<f32>,
            b_hi: vec4<f32>,
            b_lo: vec4<f32>,
            max_dist: vec4<f32>,
          };
          @group(0) @binding(0) var<uniform> params: Params;
          @group(0) @binding(1) var<storage, read_write> out_rgba: array<u32>;
          @compute @workgroup_size(1)
          fn main() {
            let delta = df64_vec3_sub_rtc(
              params.a_hi.xyz, params.a_lo.xyz,
              params.b_hi.xyz, params.b_lo.xyz
            );
            let rgba = encode_atlas_rgba8(
              length(delta), params.max_dist.x, true, true, ${OCCLUDED_KIND.TERRAIN}u
            );
            out_rgba[0] = u32(round(rgba.r * 255.0));
            out_rgba[1] = u32(round(rgba.g * 255.0));
            out_rgba[2] = u32(round(rgba.b * 255.0));
            out_rgba[3] = u32(round(rgba.a * 255.0));
          }
        `;
        const module = gpuDevice.createShaderModule({ code: wgsl });
        const pipeline = gpuDevice.createComputePipeline({
          layout: "auto",
          compute: { module, entryPoint: "main" },
        });
        const paramData = new Float32Array([
          sAx.hi,
          0,
          0,
          0,
          sAx.lo,
          0,
          0,
          0,
          sBx.hi,
          0,
          0,
          0,
          sBx.lo,
          0,
          0,
          0,
          maxDistance,
          0,
          0,
          0,
        ]);
        const paramBuf = gpuDevice.createBuffer({
          size: paramData.byteLength,
          usage: 0x40 | 0x08, // UNIFORM | COPY_DST
        });
        gpuDevice.queue.writeBuffer(paramBuf, 0, paramData);
        const outBuf = gpuDevice.createBuffer({
          size: 16,
          usage: 0x80 | 0x04, // STORAGE | COPY_SRC
        });
        const bindGroup = gpuDevice.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: paramBuf } },
            { binding: 1, resource: { buffer: outBuf } },
          ],
        });
        const enc = gpuDevice.createCommandEncoder();
        const pass = enc.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bindGroup);
        pass.dispatchWorkgroups(1);
        pass.end();
        gpuDevice.queue.submit([enc.finish()]);
        const raw = await readback.readWebGpuBuffer(gpuDevice, outBuf, 16);
        const u32 = new Uint32Array(raw.buffer);
        webgpuDecoded = decodeAtlasTexel(
          u32[0],
          u32[1],
          u32[2],
          u32[3],
          maxDistance,
        );
        paramBuf.destroy();
        outBuf.destroy();
      }

      readback.destroy();
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(texture);
      gl.deleteProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      manager.destroy();

      return {
        level: initInfo.level,
        maxTextureSize: initInfo.capabilities.webgl2.maxTextureSize,
        expectedDist,
        decoded,
        webgpuDecoded,
        renderRequests,
      };
    });

    expect(["webgpu", "webgl2"]).toContain(result.level);
    expect(result.maxTextureSize).toBeGreaterThanOrEqual(1024);
    expect(result.renderRequests).toBeGreaterThanOrEqual(1);
    expect(result.decoded.valid).toBe(true);
    expect(result.decoded.inPattern).toBe(true);
    expect(result.decoded.occludedKind).toBe(3); // TERRAIN
    expect(
      Math.abs(result.decoded.distance - result.expectedDist),
    ).toBeLessThan(0.006);

    if (result.webgpuDecoded) {
      expect(
        Math.abs(result.webgpuDecoded.distance - result.expectedDist),
      ).toBeLessThan(0.006);
      expect(result.webgpuDecoded.occludedKind).toBe(3);
    }
  });

  test("résout AsyncReadback avec CesiumJS en requestRenderMode: true et scène immobile", async ({
    page,
  }) => {
    await page.goto("/");
    await page.addScriptTag({
      url: "/node_modules/cesium/Build/Cesium/Cesium.js",
    });

    const outcome = await page.evaluate(async () => {
      const container = document.createElement("div");
      container.id = "cesiumContainer";
      container.style.width = "320px";
      container.style.height = "240px";
      document.body.appendChild(container);

      window.CESIUM_BASE_URL = "/node_modules/cesium/Build/Cesium/";
      const { AsyncReadbackQueue } = await import("/src/gpu/AsyncReadback.js");

      const viewer = new window.Cesium.Viewer("cesiumContainer", {
        animation: false,
        baseLayerPicker: false,
        geocoder: false,
        homeButton: false,
        infoBox: false,
        sceneModePicker: false,
        selectionIndicator: false,
        timeline: false,
        navigationHelpButton: false,
        baseLayer: false,
        requestRenderMode: true,
        maximumRenderTimeChange: Infinity,
        scene3DOnly: true,
      });

      // Rendre une frame puis laisser la scène totalement immobile
      viewer.scene.render();
      const gl = viewer.scene.context._gl;
      let queueRequestRenderCalls = 0;

      const queue = new AsyncReadbackQueue({
        pollIntervalMs: 1,
        requestRender: () => {
          queueRequestRenderCalls++;
          viewer.scene.requestRender();
        },
      });

      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA8,
        1,
        1,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        new Uint8Array([12, 34, 56, 200]),
      );
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D,
        tex,
        0,
      );

      const bytes = await queue.readWebGl2Framebuffer(gl, {
        framebuffer: fbo,
        width: 1,
        height: 1,
      });

      queue.destroy();
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(tex);
      viewer.destroy();

      return {
        bytes: Array.from(bytes),
        queueRequestRenderCalls,
      };
    });

    expect(outcome.bytes).toEqual([12, 34, 56, 200]);
    expect(outcome.queueRequestRenderCalls).toBe(1);
  });
});
