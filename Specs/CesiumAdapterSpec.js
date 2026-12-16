import {
  SUPPORTED_CESIUM_RANGE,
  getCesiumAdapterInfo,
  getCesiumVersion,
  getGlobeDepthTexture,
  getNativeTextureHandle,
  getViewportDimensions,
  getWebGl2Context,
  isSupportedCesiumVersion,
  parseCesiumVersion,
} from "../src/cesiumAdapter.js";

describe("CesiumAdapter (multi-version isolation)", () => {
  it("parses semantic Cesium.VERSION strings and validates supported ranges", () => {
    const v147 = parseCesiumVersion("1.147.0");
    expect(v147.major).toBe(1);
    expect(v147.minor).toBe(147);
    expect(v147.patch).toBe(0);
    expect(isSupportedCesiumVersion(v147)).toBe(true);
    expect(isSupportedCesiumVersion("1.135.2-dev")).toBe(true);
    expect(isSupportedCesiumVersion("1.100.0")).toBe(false);
    expect(isSupportedCesiumVersion("2.0.0")).toBe(false);
    expect(parseCesiumVersion(null)).toBeNull();

    const info = getCesiumAdapterInfo({ VERSION: "1.140.1" });
    expect(info.supported).toBe(true);
    expect(info.range.min).toBe(SUPPORTED_CESIUM_RANGE.min);
    expect(getCesiumVersion({ VERSION: "1.130.0" }).minor).toBe(130);
  });

  it("extracts WebGL2 context, native textures, globe depth, and viewport safely", () => {
    const fakeGl = { fake: true };
    const fakeTex = { id: 42 };
    const fakeDepth = { depth: true };

    expect(getWebGl2Context({ context: { _gl: fakeGl } })).toBe(fakeGl);
    expect(getWebGl2Context({ gl: fakeGl })).toBe(fakeGl);
    expect(getWebGl2Context(null)).toBeNull();

    expect(getNativeTextureHandle({ _texture: fakeTex })).toBe(fakeTex);
    expect(getNativeTextureHandle({ texture: fakeTex })).toBe(fakeTex);
    expect(getNativeTextureHandle(null)).toBeNull();

    expect(
      getGlobeDepthTexture({
        context: { uniformState: { globeDepthTexture: fakeDepth } },
      }),
    ).toBe(fakeDepth);
    expect(
      getGlobeDepthTexture({
        context: { uniformState: { _globeDepthTexture: fakeDepth } },
      }),
    ).toBe(fakeDepth);
    expect(getGlobeDepthTexture(null)).toBeNull();

    const dims = getViewportDimensions({
      context: { drawingBufferWidth: 1920, drawingBufferHeight: 1080 },
    });
    expect(dims.width).toBe(1920);
    expect(dims.height).toBe(1080);

    const fallbackDims = getViewportDimensions({
      canvas: { width: 800, height: 600 },
    });
    expect(fallbackDims.width).toBe(800);
    expect(fallbackDims.height).toBe(600);
  });
});
