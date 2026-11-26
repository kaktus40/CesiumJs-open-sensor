import {
  Cartesian2,
  Cartesian3,
  Cartesian4,
  Cartographic,
  Math as CesiumMath,
  Matrix3,
  Matrix4,
  Quaternion,
  Color,
  defined,
  DeveloperError,
  Event,
  Property,
  destroyObject,
  createPropertyDescriptor,
  CzmlDataSource,
  DataSourceDisplay,
  Ray,
  TimeInterval,
  JulianDate,
  Rectangle,
  Transforms,
  HeadingPitchRoll,
  ScreenSpaceEventHandler,
  ScreenSpaceEventType,
  OpenStreetMapImageryProvider,
  EllipsoidTerrainProvider,
  HeightReference,
  Viewer,
  Ellipsoid,
  ConstantPositionProperty,
  ConstantProperty,
  SceneMode,
} from "cesium";

// WebGL-dependent Cesium primitives cannot be instantiated in Node.js without a
// renderer. Provide lightweight stand-ins so sensor lifecycle logic remains
// unit-testable. Real primitives are covered by the Playwright e2e suite.
class FakePrimitive {
  constructor(options = {}) {
    this.geometryInstances = options.geometryInstances;
    this.appearance = options.appearance;
    this.asynchronous = options.asynchronous;
    this.show = true;
    this._destroyed = false;
  }
  isDestroyed() {
    return this._destroyed;
  }
  destroy() {
    this._destroyed = true;
  }
}

class FakeAppearance {
  constructor(options = {}) {
    Object.assign(this, options);
  }
}

const FakeRenderState = {
  fromCache: function (renderState) {
    return renderState;
  },
};

class FakeGeometryInstance {
  constructor(options = {}) {
    Object.assign(this, options);
  }
}

class FakeCylinderGeometry {
  constructor(options = {}) {
    Object.assign(this, options);
  }
}

class FakeGeometry {
  constructor(options = {}) {
    Object.assign(this, options);
  }
}

class FakeGeometryAttribute {
  constructor(options = {}) {
    Object.assign(this, options);
  }
}

const FakeBoundingSphere = {
  fromVertices: function () {
    return { radius: 1.0 };
  },
};

const FakeComponentDatatype = { DOUBLE: "DOUBLE", FLOAT: "FLOAT" };
const FakePrimitiveType = { TRIANGLES: "TRIANGLES" };

class FakeTexture {
  constructor(options = {}) {
    Object.assign(this, options);
    this._destroyed = false;
  }
  copyFrom(options) {
    if (options && options.source) {
      this.source = options.source;
    }
  }
  isDestroyed() {
    return this._destroyed;
  }
  destroy() {
    this._destroyed = true;
  }
}

class FakeSampler {
  constructor(options = {}) {
    Object.assign(this, options);
  }
}

const FakePixelFormat = { RGBA: "RGBA" };
const FakePixelDatatype = { UNSIGNED_BYTE: "UNSIGNED_BYTE", FLOAT: "FLOAT" };
const FakeTextureWrap = { CLAMP_TO_EDGE: "CLAMP_TO_EDGE" };
const FakeTextureMinificationFilter = { NEAREST: "NEAREST" };
const FakeTextureMagnificationFilter = { NEAREST: "NEAREST" };

const FakeColorGeometryInstanceAttribute = {
  fromColor: function (color) {
    return { color: color };
  },
};

export function createTestCesium() {
  if (typeof globalThis.Image === "undefined") {
    globalThis.Image = class Image {};
  }
  return {
    Cartesian2,
    Cartesian3,
    Cartesian4,
    BoundingSphere: FakeBoundingSphere,
    Cartographic,
    Math: CesiumMath,
    Matrix3,
    Matrix4,
    Quaternion,
    Color,
    defined,
    DeveloperError,
    Event,
    Property,
    destroyObject,
    createPropertyDescriptor,
    CzmlDataSource,
    DataSourceDisplay,
    Ray,
    TimeInterval,
    JulianDate,
    Rectangle,
    Transforms,
    HeadingPitchRoll,
    ScreenSpaceEventHandler,
    ScreenSpaceEventType,
    OpenStreetMapImageryProvider,
    EllipsoidTerrainProvider,
    HeightReference,
    Viewer,
    Ellipsoid,
    ConstantPositionProperty,
    ConstantProperty,
    SceneMode,
    ColorGeometryInstanceAttribute: FakeColorGeometryInstanceAttribute,
    ComponentDatatype: FakeComponentDatatype,
    CylinderGeometry: FakeCylinderGeometry,
    PixelDatatype: FakePixelDatatype,
    PixelFormat: FakePixelFormat,
    Sampler: FakeSampler,
    Texture: FakeTexture,
    TextureMagnificationFilter: FakeTextureMagnificationFilter,
    TextureMinificationFilter: FakeTextureMinificationFilter,
    TextureWrap: FakeTextureWrap,
    Geometry: FakeGeometry,
    GeometryAttribute: FakeGeometryAttribute,
    GeometryInstance: FakeGeometryInstance,
    PrimitiveType: FakePrimitiveType,
    Appearance: FakeAppearance,
    Primitive: FakePrimitive,
    RenderState: FakeRenderState,
  };
}
