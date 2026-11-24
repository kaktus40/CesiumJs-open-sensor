import {
  Cartesian3,
  Color,
  ConstantProperty,
  Event,
  JulianDate,
  Matrix4,
} from "cesium";
import { DetailedSensor } from "../src/core/DetailedSensor.js";
import { DetailedSensorVolume } from "../src/DetailedSensorVolume.js";
import { DetailedSensorGraphics } from "../src/dataSources/DetailedSensorGraphics.js";
import { DetailedSensorVisualizer } from "../src/dataSources/DetailedSensorVisualizer.js";
import { sensorSignature } from "../src/core/SensorFactory.js";
import { createSensorShaderSources } from "../src/core/SensorBoundaryShader.js";

const time = JulianDate.now();

function makeSensor(options = {}) {
  return new DetailedSensor(
    Object.assign(
      {
        conic: { elevationMin: 0.3, elevationMax: Math.PI / 2 - 1e-6 },
        zMin: 0.0,
        zMax: 1000.0,
        modelMatrix: Matrix4.IDENTITY,
        lod: 2,
        color: Color.RED.withAlpha(0.4),
        showIntersection: true,
      },
      options,
    ),
  );
}

function makeScene(context) {
  const added = [];
  return {
    added: added,
    context: context,
    primitives: {
      add: function (primitive) {
        added.push(primitive);
      },
      remove: function (primitive) {
        const index = added.indexOf(primitive);
        if (index >= 0) {
          added.splice(index, 1);
        }
      },
    },
  };
}

function makeCollection() {
  const collection = {
    values: [],
    collectionChanged: new Event(),
    getById: function (id) {
      return collection.values.find(function (entity) {
        return entity.id === id;
      });
    },
  };
  return collection;
}

describe("DetailedSensorVolume", function () {
  it("renders the published CPU mesh without reapplying the model matrix", function () {
    const sensor = makeSensor();
    sensor.update(Infinity);
    const scene = makeScene();
    const volume = new DetailedSensorVolume({ sensor: sensor, scene: scene });
    volume.sync();

    const primitive = volume.primitive;
    expect(primitive !== undefined).toBe(true);
    expect(scene.added.length).toBe(1);
    const instance = primitive.geometryInstances;
    expect(Matrix4.equals(instance.modelMatrix, Matrix4.IDENTITY)).toBe(true);
    expect(instance.geometry.indices).toBe(sensor.getMesh().indices);
    expect(instance.geometry.attributes.position.values.length).toBe(
      sensor.getMesh().positions.length,
    );
    expect(
      instance.geometry.attributes.position.values instanceof Float64Array,
    ).toBe(true);

    const uniforms = primitive.appearance.uniforms;
    expect(uniforms.u_sensorOriginWC.x).toBe(sensor.origin.x);
    expect(uniforms.u_volumeAlpha).toBe(1.0);
    expect(uniforms.u_showIntersection).toBe(true);
    expect(uniforms.u_intersectionWidth).toBe(sensor.intersectionWidth);
    volume.destroy();
    expect(scene.added.length).toBe(0);
  });

  it("only rebuilds when the mesh version changes", function () {
    const sensor = makeSensor();
    sensor.update(Infinity);
    const scene = makeScene();
    const volume = new DetailedSensorVolume({ sensor: sensor, scene: scene });
    volume.sync();
    const primitive = volume.primitive;
    const version = sensor.getMeshVersion();

    sensor.showVolume = false;
    sensor.showIntersection = false;
    sensor.intersectionWidth = 2.0;
    volume.sync();
    expect(volume.primitive).toBe(primitive);
    expect(primitive.appearance.uniforms.u_volumeAlpha).toBe(0.0);
    expect(primitive.appearance.uniforms.u_showIntersection).toBe(false);
    expect(primitive.appearance.uniforms.u_intersectionWidth).toBe(2.0);

    // Une invalidation CPU ne publie pas encore de nouveau maillage.
    sensor.setOcclusionOptions({ ellipsoid: false });
    volume.sync();
    expect(volume.primitive).toBe(primitive);
    expect(sensor.getMeshVersion()).toBe(version);

    // Une invalidation sans changement de contenu ne reconstruit pas non plus.
    sensor.update(Infinity);
    expect(sensor.getMeshVersion()).toBe(version);
    volume.sync();
    expect(volume.primitive).toBe(primitive);

    sensor.setOccluders([
      {
        id: "occ",
        kind: "ellipsoid",
        inverseMatrix: Matrix4.fromTranslation(new Cartesian3(0, 0, -500)),
        radii: new Cartesian3(100, 100, 100),
        boundingSphere: { center: new Cartesian3(0, 0, 500), radius: 100 },
      },
    ]);
    sensor.update(Infinity);
    expect(sensor.getMeshVersion() > version).toBe(true);
    volume.sync();
    expect(volume.primitive).not.toBe(primitive);
    expect(scene.added.length).toBe(1);
    volume.destroy();
  });

  it("packs the manager descriptors into the shader occluder uniforms", function () {
    const center = new Cartesian3(0.0, 0.0, 400.0);
    const sensor = makeSensor();
    sensor.setOccluders([
      {
        id: "wall",
        kind: "ellipsoid",
        inverseMatrix: Matrix4.fromTranslation(
          new Cartesian3(-center.x, -center.y, -center.z),
        ),
        radii: new Cartesian3(100.0, 100.0, 100.0),
        boundingSphere: { center: center, radius: 100.0 },
      },
    ]);
    sensor.update(Infinity);
    const volume = new DetailedSensorVolume({
      sensor: sensor,
      scene: makeScene(),
    });
    volume.sync();

    const uniforms = volume.primitive.appearance.uniforms;
    expect(uniforms.u_shaderOccluders).toBe(true);
    expect(uniforms.u_occluderCount).toBe(1);
    expect(uniforms.u_occluderParams[0].x).toBe(100.0);
    volume.destroy();
  });

  it("utilise exactement le shader de frontière partagé", function () {
    const sensor = makeSensor();
    sensor.update(Infinity);
    const volume = new DetailedSensorVolume({
      sensor: sensor,
      scene: makeScene(),
    });
    volume.sync();

    const sources = createSensorShaderSources(false);
    const appearance = volume.primitive.appearance;
    expect(appearance.fragmentShaderSource).toBe(sources.fragmentShaderSource);
    expect(appearance.vertexShaderSource).toBe(sources.vertexShaderSource);
    // Le shader partagé porte le test de frontière en espace écran et le
    // découpage par le premier occulteur analytique de la scène.
    expect(
      sources.vertexShaderSource.indexOf(
        "czm_modelViewProjectionRelativeToEye",
      ) !== -1,
    ).toBe(true);
    expect(
      sources.fragmentShaderSource.indexOf("firstOccluderHit") !== -1,
    ).toBe(true);
    expect(sources.fragmentShaderSource.indexOf("isOnBoundary") !== -1).toBe(
      true,
    );
    volume.destroy();
  });

  it("remplace le ray-marching terrain par la carte d'horizon GPU", function () {
    const sources = createSensorShaderSources(true);
    expect(sources.fragmentShaderSource.indexOf("firstTerrainHit") !== -1).toBe(
      false,
    );
    expect(
      sources.fragmentShaderSource.indexOf("u_terrainTexture") !== -1,
    ).toBe(false);
    expect(
      sources.fragmentShaderSource.indexOf("firstTerrainHorizonHit") !== -1,
    ).toBe(true);
    expect(sources.fragmentShaderSource.indexOf("u_maskTexture") !== -1).toBe(
      true,
    );
    // Octets 1..255 normalisés par le GPU : sans cette conversion, la distance
    // au dominateur devient négative et le fragment n'est jamais occulté.
    expect(
      sources.fragmentShaderSource.indexOf("texel * 255.0 - 1.0") !== -1,
    ).toBe(true);
  });

  it("encode l'horizon map du senseur sur u_maskTexture", function () {
    const sensor = makeSensor();
    sensor.setOcclusionOptions({ terrain: true });
    const map = {
      azimuthCount: 4,
      binWidth: Math.PI / 2.0,
      elevations: new Float64Array([0.1, NaN, -0.2, 0.3]),
      distances: new Float64Array([100.0, 200.0, 300.0, 400.0]),
      maximumRadius: 1000.0,
      epsilon: 1e-4,
      basis: [Cartesian3.UNIT_X, Cartesian3.UNIT_Y, Cartesian3.UNIT_Z],
    };
    const sampler = function () {
      return null;
    };
    sampler.map = map;
    sensor.setTerrainSampler(sampler);
    sensor.update(Infinity);

    const volume = new DetailedSensorVolume({
      sensor: sensor,
      scene: makeScene({}),
    });
    volume.sync();

    const uniforms = volume.primitive.appearance.uniforms;
    expect(uniforms.u_terrainEnabled).toBe(true);
    expect(uniforms.u_maskTexture.width).toBe(4);
    expect(uniforms.u_maskTexture.height).toBe(1);
    expect(uniforms.u_maskTexture.source.arrayBufferView[3]).toBe(255);
    expect(uniforms.u_maskTexture.source.arrayBufferView[7]).toBe(0);
    expect(uniforms.u_terrainHorizonRadius).toBe(1000.0);
    expect(uniforms.u_maskAxis.z).toBe(1.0);
    volume.destroy();
    expect(uniforms.u_maskTexture.isDestroyed()).toBe(true);
  });
});

describe("DetailedSensorVolume renderQuality", function () {
  function makeSceneWithCamera(distance) {
    const scene = makeScene();
    scene.camera = {
      positionWC: new Cartesian3(0.0, 0.0, distance),
      frustum: { fovy: Math.PI / 3.0 },
    };
    scene.canvas = { clientHeight: 720, height: 720 };
    return scene;
  }

  function makeSensorWithOccluders(count) {
    const sensor = makeSensor();
    const descriptors = [];
    for (let i = 0; i < count; i++) {
      const z = 100.0 * (i + 1);
      descriptors.push({
        id: "occluder-" + i,
        kind: "ellipsoid",
        inverseMatrix: Matrix4.fromTranslation(new Cartesian3(0.0, 0.0, -z)),
        radii: new Cartesian3(10.0, 10.0, 10.0),
        boundingSphere: {
          center: new Cartesian3(0.0, 0.0, z),
          radius: 10.0,
        },
      });
    }
    sensor.setOccluders(descriptors);
    sensor.update(Infinity);
    return sensor;
  }

  it("conserve HIGH par défaut et rejette une valeur inconnue", function () {
    const sensor = makeSensor();
    sensor.update(Infinity);
    const scene = makeSceneWithCamera(1e6);
    const volume = new DetailedSensorVolume({ sensor: sensor, scene: scene });
    expect(volume.renderQuality).toBe("HIGH");
    expect(function () {
      volume.renderQuality = "LOW";
    }).toThrow();
    expect(function () {
      new DetailedSensorVolume({
        sensor: sensor,
        scene: scene,
        renderQuality: "LOW",
      });
    }).toThrow();
    volume.destroy();
  });

  it("accepte PERFORMANCE et PERFORMANCE_MAX sans dégrader le shader", function () {
    const sensor = makeSensorWithOccluders(6);
    const scene = makeSceneWithCamera(1e6);
    for (const quality of ["PERFORMANCE", "PERFORMANCE_MAX"]) {
      const volume = new DetailedSensorVolume({
        sensor: sensor,
        scene: scene,
        renderQuality: quality,
      });
      volume.sync();
      const uniforms = volume.primitive.appearance.uniforms;
      expect(volume.renderQuality).toBe(quality);
      expect(uniforms.u_showIntersection).toBe(true);
      expect(uniforms.u_occluderCount).toBe(6);
      expect(uniforms.u_volumeAlpha).toBe(1.0);
      volume.destroy();
    }
  });

  it("réduit liseré et occulteurs en AUTO sur un volume secondaire", function () {
    const sensor = makeSensorWithOccluders(6);
    const scene = makeSceneWithCamera(1e6);
    const volume = new DetailedSensorVolume({
      sensor: sensor,
      scene: scene,
      renderQuality: "AUTO",
    });
    volume.sync();
    const uniforms = volume.primitive.appearance.uniforms;
    expect(uniforms.u_showIntersection).toBe(false);
    expect(uniforms.u_occluderCount).toBe(4);
    expect(uniforms.u_shaderOccluders).toBe(true);
    // La visibilité du volume n'est jamais une dégradation.
    expect(uniforms.u_volumeAlpha).toBe(1.0);
    volume.destroy();
  });

  it("conserve le rendu exact en AUTO sur un volume proche", function () {
    const sensor = makeSensorWithOccluders(6);
    const scene = makeSceneWithCamera(1000.0);
    const volume = new DetailedSensorVolume({
      sensor: sensor,
      scene: scene,
      renderQuality: "AUTO",
    });
    volume.sync();
    const uniforms = volume.primitive.appearance.uniforms;
    expect(uniforms.u_showIntersection).toBe(true);
    expect(uniforms.u_occluderCount).toBe(6);
    volume.destroy();
  });

  it("reste en HIGH sans caméra exploitable", function () {
    const sensor = makeSensorWithOccluders(6);
    const volume = new DetailedSensorVolume({
      sensor: sensor,
      scene: makeScene(),
      renderQuality: "AUTO",
    });
    volume.sync();
    const uniforms = volume.primitive.appearance.uniforms;
    expect(uniforms.u_showIntersection).toBe(true);
    expect(uniforms.u_occluderCount).toBe(6);
    volume.destroy();
  });

  it("change de qualité sans reconstruire le primitive ni toucher au maillage", function () {
    const sensor = makeSensorWithOccluders(6);
    const scene = makeSceneWithCamera(1e6);
    const volume = new DetailedSensorVolume({ sensor: sensor, scene: scene });
    volume.sync();
    const primitive = volume.primitive;
    const meshVersion = sensor.getMeshVersion();
    const lod = sensor.lod;
    const signature = sensorSignature(
      new DetailedSensorGraphics({
        outerHalfAngle: 0.3,
        zMin: 0.0,
        zMax: 1000.0,
      }),
      time,
    );

    volume.renderQuality = "AUTO";
    expect(volume.primitive).toBe(primitive);
    expect(scene.added.length).toBe(1);
    expect(primitive.appearance.uniforms.u_showIntersection).toBe(false);
    expect(sensor.getMeshVersion()).toBe(meshVersion);
    expect(sensor.lod).toBe(lod);
    expect(
      sensorSignature(
        new DetailedSensorGraphics({
          outerHalfAngle: 0.3,
          zMin: 0.0,
          zMax: 1000.0,
        }),
        time,
      ),
    ).toBe(signature);

    volume.renderQuality = "HIGH";
    expect(primitive.appearance.uniforms.u_showIntersection).toBe(true);
    expect(volume.primitive).toBe(primitive);
    volume.destroy();
  });
});

describe("DetailedSensorVolume cycle de vie", function () {
  function makeTerrainSensor() {
    const sensor = makeSensor();
    sensor.setOcclusionOptions({ terrain: true });
    const map = {
      azimuthCount: 4,
      binWidth: Math.PI / 2.0,
      elevations: new Float64Array([0.1, 0.2, 0.3, 0.4]),
      distances: new Float64Array([100.0, 200.0, 300.0, 400.0]),
      maximumRadius: 1000.0,
      epsilon: 1e-4,
      basis: [Cartesian3.UNIT_X, Cartesian3.UNIT_Y, Cartesian3.UNIT_Z],
    };
    const sampler = function () {
      return null;
    };
    sampler.map = map;
    sensor.setTerrainSampler(sampler);
    sensor.update(Infinity);
    return sensor;
  }

  it("libère textures et primitives puis autorise une recréation", function () {
    const scene = makeScene({});
    const sensor = makeTerrainSensor();
    const textures = [];
    const primitives = [];

    for (let i = 0; i < 4; i++) {
      const volume = new DetailedSensorVolume({
        sensor: sensor,
        scene: scene,
      });
      volume.sync();
      const uniforms = volume.primitive.appearance.uniforms;
      expect(uniforms.u_terrainEnabled).toBe(true);
      textures.push(uniforms.u_maskTexture);
      primitives.push(volume.primitive);
      volume.destroy();
      expect(volume.isDestroyed()).toBe(true);
      expect(scene.added.length).toBe(0);
    }

    textures.forEach(function (texture) {
      expect(texture.isDestroyed()).toBe(true);
    });
    primitives.forEach(function (primitive) {
      expect(primitive.isDestroyed()).toBe(true);
    });

    const again = new DetailedSensorVolume({
      sensor: sensor,
      scene: scene,
    });
    again.sync();
    expect(scene.added.length).toBe(1);
    expect(
      again.primitive.appearance.uniforms.u_maskTexture.isDestroyed(),
    ).toBe(false);
    again.destroy();
    expect(scene.added.length).toBe(0);
  });
});

describe("DetailedSensorVolume optimisations P12.2", function () {
  function makeSensorWithOccluders(count) {
    const sensor = makeSensor();
    const descriptors = [];
    for (let i = 0; i < count; i++) {
      const z = 100.0 * (i + 1);
      descriptors.push({
        id: "occ-p12-2-" + i,
        kind: "ellipsoid",
        inverseMatrix: Matrix4.fromTranslation(new Cartesian3(0.0, 0.0, -z)),
        radii: new Cartesian3(10.0, 10.0, 10.0),
        boundingSphere: {
          center: new Cartesian3(0.0, 0.0, z),
          radius: 10.0,
        },
      });
    }
    sensor.setOccluders(descriptors);
    sensor.update(Infinity);
    return sensor;
  }

  function makeTerrainSensor(elevations, basis) {
    const sensor = makeSensor();
    sensor.setOcclusionOptions({ terrain: true });
    const map = {
      azimuthCount: elevations.length,
      binWidth: Math.PI / elevations.length,
      elevations: new Float64Array(elevations),
      distances: new Float64Array(
        elevations.map(function (unused, i) {
          return 100.0 * (i + 1);
        }),
      ),
      maximumRadius: 1000.0,
      epsilon: 1e-4,
      basis: basis || [Cartesian3.UNIT_X, Cartesian3.UNIT_Y, Cartesian3.UNIT_Z],
    };
    const sampler = function () {
      return null;
    };
    sampler.map = map;
    sensor.setTerrainSampler(sampler);
    sensor.update(Infinity);
    return sensor;
  }

  it("supprime le draw quand ni le volume ni le liseré ne sont visibles", function () {
    const sensor = makeSensor({
      showVolume: false,
      showIntersection: false,
    });
    sensor.update(Infinity);
    const volume = new DetailedSensorVolume({
      sensor: sensor,
      scene: makeScene(),
    });
    volume.sync();
    expect(volume.primitive.show).toBe(false);

    // Le liseré seul suffit à réactiver le draw, sans reconstruire le primitive.
    const primitive = volume.primitive;
    sensor.showIntersection = true;
    volume.sync();
    expect(volume.primitive).toBe(primitive);
    expect(primitive.show).toBe(true);

    sensor.showIntersection = false;
    volume.sync();
    expect(primitive.show).toBe(false);
    volume.destroy();
  });

  it("préserve un masquage manuel et le rétablit à la reconstruction", function () {
    const sensor = makeSensor();
    sensor.update(Infinity);
    const volume = new DetailedSensorVolume({
      sensor: sensor,
      scene: makeScene(),
    });
    volume.sync();
    const primitive = volume.primitive;
    expect(primitive.show).toBe(true);

    primitive.show = false;
    volume.sync();
    expect(volume.primitive.show).toBe(false);

    sensor.lod = 1;
    sensor.update(Infinity);
    volume.sync();
    expect(volume.primitive).not.toBe(primitive);
    expect(volume.primitive.show).toBe(true);
    volume.destroy();
  });

  it("ne réencode les occulteurs que sur changement de version", function () {
    const sensor = makeSensorWithOccluders(2);
    const volume = new DetailedSensorVolume({
      sensor: sensor,
      scene: makeScene(),
    });
    volume.sync();
    const initial = volume.primitive.appearance.uniforms.u_occluderParams[0].z;

    // Mutation en place, sans setOccluders : la version du senseur est stable.
    sensor._descriptors[0].radii.z = 99.0;
    volume.sync();
    expect(volume.primitive.appearance.uniforms.u_occluderParams[0].z).toBe(
      initial,
    );

    // Une bascule de version déclenche bien le réencodage.
    sensor.setOccluders(sensor._descriptors.slice());
    volume.sync();
    expect(volume.primitive.appearance.uniforms.u_occluderParams[0].z).toBe(
      99.0,
    );
    volume.destroy();
  });

  it("remet le compteur d'occulteurs à zéro quand le lot devient vide", function () {
    const sensor = makeSensorWithOccluders(3);
    const volume = new DetailedSensorVolume({
      sensor: sensor,
      scene: makeScene(),
    });
    volume.sync();
    expect(volume.primitive.appearance.uniforms.u_occluderCount).toBe(3);
    expect(volume.primitive.appearance.uniforms.u_shaderOccluders).toBe(true);

    sensor.setOccluders([]);
    volume.sync();
    expect(volume.primitive.appearance.uniforms.u_occluderCount).toBe(0);
    expect(volume.primitive.appearance.uniforms.u_shaderOccluders).toBe(false);
    volume.destroy();
  });

  it("partage la texture uniquement pour un encodage strictement identique", function () {
    const context = {};
    const sensorA = makeTerrainSensor([0.1, 0.2, 0.3, 0.4]);
    const sensorB = makeTerrainSensor(
      [0.1, 0.2, 0.3, 0.4],
      [
        Cartesian3.clone(Cartesian3.UNIT_X),
        Cartesian3.clone(Cartesian3.UNIT_Y),
        Cartesian3.clone(Cartesian3.UNIT_Z),
      ],
    );
    const sensorC = makeTerrainSensor([0.1, 0.2, 0.3, 0.4001]);

    const volumeA = new DetailedSensorVolume({
      sensor: sensorA,
      scene: makeScene(context),
    });
    const volumeB = new DetailedSensorVolume({
      sensor: sensorB,
      scene: makeScene(context),
    });
    const volumeC = new DetailedSensorVolume({
      sensor: sensorC,
      scene: makeScene(context),
    });
    volumeA.sync();
    volumeB.sync();
    volumeC.sync();

    const textureA = volumeA.primitive.appearance.uniforms.u_maskTexture;
    const textureB = volumeB.primitive.appearance.uniforms.u_maskTexture;
    const textureC = volumeC.primitive.appearance.uniforms.u_maskTexture;
    expect(textureB).toBe(textureA);
    expect(textureC).not.toBe(textureA);

    volumeA.destroy();
    expect(textureA.isDestroyed()).toBe(false);
    volumeB.destroy();
    expect(textureA.isDestroyed()).toBe(true);
    volumeC.destroy();
    expect(textureC.isDestroyed()).toBe(true);
  });
});

describe("DetailedSensorVisualizer rendering", function () {
  it("adds and removes the volume primitive with its entity", function () {
    const scene = makeScene();
    const collection = makeCollection();
    const visualizer = new DetailedSensorVisualizer(scene, collection);
    const entity = {
      id: "s1",
      show: true,
      position: new ConstantProperty(Cartesian3.ZERO),
      detailedSensor: new DetailedSensorGraphics({
        outerHalfAngle: 0.3,
        zMin: 0.0,
        zMax: 1000.0,
        showVolume: false,
        showIntersection: true,
        color: Color.BLUE.withAlpha(0.6),
      }),
    };
    collection.values.push(entity);
    visualizer.update(time);

    expect(scene.added.length).toBe(1);
    const uniforms = scene.added[0].appearance.uniforms;
    expect(uniforms.u_volumeAlpha).toBe(0.0);
    expect(uniforms.u_showIntersection).toBe(true);
    expect(uniforms.u_intersectionColor.x).toBe(Color.WHITE.red);

    collection.values.length = 0;
    collection.collectionChanged.raiseEvent(collection, [], [entity]);
    expect(scene.added.length).toBe(0);
    visualizer.destroy();
  });

  it("transmet renderQuality aux volumes sans recréer les senseurs", function () {
    const scene = makeScene();
    scene.camera = {
      positionWC: new Cartesian3(0.0, 0.0, 1e6),
      frustum: { fovy: Math.PI / 3.0 },
    };
    scene.canvas = { clientHeight: 720, height: 720 };
    const collection = makeCollection();
    const visualizer = new DetailedSensorVisualizer(scene, collection, {
      renderQuality: "AUTO",
    });
    const entity = {
      id: "s-quality",
      show: true,
      position: new ConstantProperty(Cartesian3.ZERO),
      detailedSensor: new DetailedSensorGraphics({
        outerHalfAngle: 0.3,
        zMin: 0.0,
        zMax: 1000.0,
        showIntersection: true,
      }),
    };
    collection.values.push(entity);
    visualizer.update(time);

    const volumes = visualizer.getVolumes();
    const sensors = visualizer.getSensors();
    expect(volumes.length).toBe(1);
    expect(volumes[0].renderQuality).toBe("AUTO");
    const primitive = volumes[0].primitive;
    const sensor = sensors[0];
    const meshVersion = sensor.getMeshVersion();
    expect(primitive.appearance.uniforms.u_showIntersection).toBe(false);

    expect(function () {
      visualizer.renderQuality = "LOW";
    }).toThrow();
    expect(visualizer.renderQuality).toBe("AUTO");

    visualizer.renderQuality = "HIGH";
    expect(visualizer.renderQuality).toBe("HIGH");
    expect(volumes[0].renderQuality).toBe("HIGH");
    expect(primitive.appearance.uniforms.u_showIntersection).toBe(true);
    expect(visualizer.getVolumes()[0]).toBe(volumes[0]);
    expect(visualizer.getSensors()[0]).toBe(sensor);
    expect(volumes[0].primitive).toBe(primitive);
    expect(sensor.getMeshVersion()).toBe(meshVersion);

    visualizer.destroy();
  });
});
