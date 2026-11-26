import { expect, test } from "@playwright/test";

test.describe("Lot L1 — Méga-Atlas 2D RGBA8, Projection Octaédrique & Pont WebGPU→WebGL2", () => {
  test("téléverse des pages RGBA8 dans Cesium.Texture et les relit dans un shader WebGL2", async ({
    page,
  }) => {
    await page.goto("/");
    await page.addScriptTag({
      url: "/node_modules/cesium/Build/Cesium/Cesium.js",
    });

    const result = await page.evaluate(async () => {
      const container = document.createElement("div");
      container.id = "cesiumContainer";
      container.style.width = "320px";
      container.style.height = "240px";
      document.body.appendChild(container);
      window.CESIUM_BASE_URL = "/node_modules/cesium/Build/Cesium/";

      const { configureCesium } = await import("/src/cesium.js");
      configureCesium(window.Cesium);

      const { DetailedSensor } = await import("/src/core/DetailedSensor.js");
      const {
        ATLAS_ENCODING_GLSL,
        OCCLUDED_KIND,
        decodeAtlasTexel,
        encodeAtlasTexel,
      } = await import("/src/gpu/AtlasEncoding.js");
      const { OCTAHEDRAL_GLSL, octEncode } =
        await import("/src/gpu/OctahedralMapping.js");
      const { SensorVisibilityAtlas } =
        await import("/src/gpu/SensorVisibilityAtlas.js");
      const { SensorMetadataTexture } =
        await import("/src/gpu/SensorMetadataTexture.js");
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
      viewer.scene.render();

      const context = viewer.scene.context;
      const gl = context._gl;

      const atlas = new SensorVisibilityAtlas({ size: 2048, context });
      const meta = new SensorMetadataTexture({ initialCapacity: 64 });

      const omni = DetailedSensor.omni({
        id: "omni-test",
        verticalHalfAngle: Math.PI / 6,
        zMax: 100000.0,
      });
      const atlasPage = atlas.allocate(omni, 2); // 64x64

      // Remplir la page avec une distance encodée connue à la cellule octaédrique d'une direction test
      const testDir = [0.6, 0.5, 0.6244998];
      const len = Math.hypot(testDir[0], testDir[1], testDir[2]);
      const dir = [testDir[0] / len, testDir[1] / len, testDir[2] / len];
      const uv = octEncode(dir[0], dir[1], dir[2]);
      const tx = Math.min(63, Math.floor(uv[0] * 64));
      const ty = Math.min(63, Math.floor(uv[1] * 64));

      const expectedDist = 42318.75;
      const pageBytes = new Uint8Array(64 * 64 * 4);
      encodeAtlasTexel(
        expectedDist,
        omni.bounds.maxDistance,
        { valid: true, inPattern: true, occludedKind: OCCLUDED_KIND.TILES3D },
        pageBytes,
        (ty * 64 + tx) * 4,
      );
      atlas.uploadPageBytes(omni, pageBytes);

      meta.writeSensor(0, omni, atlasPage);
      const metaTex = meta.syncToCesiumContext(context);
      const atlasTex = atlas.getCesiumTexture();

      // Shader WebGL2 qui lit l'atlas via OCTAHEDRAL_GLSL + SensorMetadataTexture
      const vsSrc = `#version 300 es
        const vec2 P[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
        void main() { gl_Position = vec4(P[gl_VertexID], 0.0, 1.0); }
      `;
      const fsSrc = `#version 300 es
        precision highp float;
        ${OCTAHEDRAL_GLSL}
        ${ATLAS_ENCODING_GLSL}
        uniform sampler2D u_atlas;
        uniform sampler2D u_meta;
        uniform vec3 u_dir;
        out vec4 outColor;
        void main() {
          vec4 rect = texelFetch(u_meta, ivec2(2, 0), 0);
          vec2 localUv = oct_encode(normalize(u_dir));
          vec2 atlasUv = rect.xy + localUv * rect.zw;
          outColor = texture(u_atlas, atlasUv);
        }
      `;

      function compile(type, src) {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
          throw new Error(gl.getShaderInfoLog(s) || "compile error");
        }
        return s;
      }

      const vs = compile(gl.VERTEX_SHADER, vsSrc);
      const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
      const prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);

      const outTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, outTex);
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
        outTex,
        0,
      );

      gl.viewport(0, 0, 1, 1);
      gl.useProgram(prog);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, atlasTex._texture);
      gl.uniform1i(gl.getUniformLocation(prog, "u_atlas"), 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, metaTex._texture);
      gl.uniform1i(gl.getUniformLocation(prog, "u_meta"), 1);
      gl.uniform3f(
        gl.getUniformLocation(prog, "u_dir"),
        dir[0],
        dir[1],
        dir[2],
      );
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      const readback = new AsyncReadbackQueue({ pollIntervalMs: 1 });
      const raw = await readback.readWebGl2Framebuffer(gl, {
        framebuffer: fbo,
        width: 1,
        height: 1,
      });
      const decoded = decodeAtlasTexel(
        raw[0],
        raw[1],
        raw[2],
        raw[3],
        omni.bounds.maxDistance,
      );

      // Micro-benchmark d'upload de 64 pages 64x64 + test uploadPageImageSource (OffscreenCanvas)
      const canvas2d = new OffscreenCanvas(64, 64);
      const ctx2d = canvas2d.getContext("2d");
      ctx2d.fillStyle = "rgba(128, 64, 32, 1)";
      ctx2d.fillRect(0, 0, 64, 64);
      atlas.uploadPageImageSource(omni, canvas2d);

      const tBench0 = performance.now();
      for (let i = 0; i < 64; i++) {
        const k = `bench-${i}`;
        atlas.allocate(k, 2);
        atlas.uploadPageBytes(k, pageBytes);
      }
      const upload64Ms = performance.now() - tBench0;
      const glError = gl.getError();

      readback.destroy();
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(outTex);
      gl.deleteProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      meta.destroy();
      atlas.destroy();
      omni.destroy();
      viewer.destroy();

      return {
        expectedDist,
        decoded,
        upload64Ms,
        glError,
      };
    });

    expect(result.glError).toBe(0);
    expect(result.decoded.valid).toBe(true);
    expect(result.decoded.inPattern).toBe(true);
    expect(result.decoded.occludedKind).toBe(4); // TILES3D
    expect(
      Math.abs(result.decoded.distance - result.expectedDist),
    ).toBeLessThan(0.01);
    expect(result.upload64Ms).toBeGreaterThanOrEqual(0);
  });
});
