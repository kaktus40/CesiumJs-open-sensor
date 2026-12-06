import assert from "node:assert/strict";
import { getCesium } from "../src/cesium.js";
import { DetailedSensor } from "../src/core/DetailedSensor.js";
import { SensorMetadataTexture } from "../src/gpu/SensorMetadataTexture.js";
import { SensorVisibilityAtlas } from "../src/gpu/SensorVisibilityAtlas.js";
import {
  InstancedSensorVolume,
  buildVolumeTemplateGeometry,
} from "../src/render/InstancedSensorVolume.js";
import {
  ScreenTileClusterer,
  projectSphereToTileRange,
} from "../src/render/ScreenTileClusterer.js";
import {
  RENDER_MODE,
  SensorDeferredStage,
} from "../src/render/SensorDeferredStage.js";

function makePerspectiveMatrix(fovYRad, aspect, near, far) {
  const f = 1.0 / Math.tan(0.5 * fovYRad);
  const nf = 1.0 / (near - far);
  return new Float64Array([
    f / aspect,
    0,
    0,
    0,
    0,
    f,
    0,
    0,
    0,
    0,
    (far + near) * nf,
    -1,
    0,
    0,
    2 * far * near * nf,
    0,
  ]);
}

describe("Lot L5 — ScreenTileClusterer, SensorDeferredStage & InstancedSensorVolume", () => {
  it("clusters 500 sensors into 16x16 screen tiles, culls off-screen sensors, and reuses buffers", () => {
    const { Cartesian3, Matrix4 } = getCesium();
    const clusterer = new ScreenTileClusterer({ tileSize: 16 });
    const identityView = new Float64Array([
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
    ]);
    const proj = makePerspectiveMatrix(Math.PI / 3, 1920 / 1080, 1.0, 50000.0);

    // 250 senseurs devant la caméra (-Z), 250 derrière (+Z, doivent être écartés)
    const sensors = [];
    for (let i = 0; i < 500; i++) {
      const inFront = i < 250;
      const x = ((i % 25) - 12) * 400.0;
      const y = (Math.floor((i % 250) / 25) - 5) * 400.0;
      const z = inFront ? -8000.0 : 5000.0;
      const mat = Matrix4.fromTranslation(
        new Cartesian3(x, y, z),
        new Matrix4(),
      );
      sensors.push(
        DetailedSensor.conic({
          id: `s-${i}`,
          modelMatrix: mat,
          outerHalfAngle: 0.3,
          zMax: 300.0,
          lod: 2,
        }),
      );
    }

    const stats = clusterer.cluster(sensors, {
      viewMatrix: identityView,
      projectionMatrix: proj,
      viewportWidth: 1920,
      viewportHeight: 1080,
      near: 1.0,
    });

    assert.equal(stats.tilesX, 120);
    assert.equal(stats.tilesY, 68);
    assert.ok(
      stats.activeSensors > 50 && stats.activeSensors <= 250,
      `Expected only front frustum sensors active, got ${stats.activeSensors}`,
    );
    assert.ok(stats.totalEntries > 0);

    // Vérifier qu'une sphère englobant la caméra couvre toute la grille
    const fullRange = projectSphereToTileRange(
      { x: 0, y: 0, z: 0 },
      500.0,
      identityView,
      proj,
      1920,
      1080,
      16,
      1.0,
    );
    assert.deepEqual(fullRange, { tx0: 0, ty0: 0, tx1: 119, ty1: 67 });

    // Vérifier que les tampons CPU sont réutilisés sur la frame suivante (0 réallocation)
    const metaBefore = clusterer.getTileMetaData();
    const idxBefore = clusterer.getTileIndicesData();
    clusterer.cluster(sensors, {
      viewMatrix: identityView,
      projectionMatrix: proj,
      viewportWidth: 1920,
      viewportHeight: 1080,
      near: 1.0,
    });
    assert.equal(clusterer.getTileMetaData(), metaBefore);
    assert.equal(clusterer.getTileIndicesData(), idxBefore);

    sensors.forEach((s) => s.destroy());
    clusterer.destroy();
    assert.equal(clusterer.isDestroyed(), true);
  });

  it("builds valid parametric volume template geometry with cap and lateral skirt", () => {
    const tpl = buildVolumeTemplateGeometry(16, 12);
    const expectedVerts = 17 * 13 + 17 * 8;
    assert.equal(tpl.vertices.length, expectedVerts * 3);
    assert.equal(tpl.indexCount, (16 * 12 * 2 + 16 * 8) * 3);
    let maxIdx = 0;
    for (let i = 0; i < tpl.indices.length; i++) {
      if (tpl.indices[i] > maxIdx) maxIdx = tpl.indices[i];
    }
    assert.ok(maxIdx < expectedVerts);
  });

  it("short-circuits cleanly outside SceneMode.SCENE3D and manages PickIds without leaks", () => {
    const Cesium = getCesium();
    const { Cartesian3, Event, Matrix4, SceneMode } = Cesium;

    const atlas = new SensorVisibilityAtlas({ size: 256 });
    const metadata = new SensorMetadataTexture({ initialCapacity: 4 });
    const sensorA = DetailedSensor.conic({
      id: "pick-a",
      modelMatrix: Matrix4.fromTranslation(
        new Cartesian3(0, 0, -500),
        new Matrix4(),
      ),
      outerHalfAngle: 0.4,
      zMax: 100.0,
    });
    const sensorB = DetailedSensor.conic({
      id: "pick-b",
      modelMatrix: Matrix4.fromTranslation(
        new Cartesian3(200, 0, -500),
        new Matrix4(),
      ),
      outerHalfAngle: 0.4,
      zMax: 100.0,
    });
    const activeSensors = [sensorA, sensorB];

    // Mock PickId tracking
    let destroyedPicks = 0;
    let nextPickKey = 1;
    const fakeContext = {
      createPickId(obj) {
        const key = nextPickKey++;
        return {
          key,
          object: obj,
          color: { red: key / 255, green: 0, blue: 0, alpha: 1 },
          destroy() {
            destroyedPicks++;
          },
        };
      },
    };

    const volume = new InstancedSensorVolume({
      atlas,
      metadata,
      getSensors: () => activeSensors,
    });

    // Hors 3D (2D, Columbus, Morphing) -> 0 DrawCommand émise
    for (const mode of [
      SceneMode.SCENE2D,
      SceneMode.COLUMBUS_VIEW,
      SceneMode.MORPHING,
    ]) {
      const cmdList = [];
      volume.update({
        mode,
        passes: { render: true, pick: false },
        context: fakeContext,
        commandList: cmdList,
      });
      assert.equal(cmdList.length, 0);
    }

    // Cycle PickIds : création de 2, puis retrait de 1, puis destroy
    const colors1 = volume.syncPickIds(fakeContext, [sensorA, sensorB]);
    assert.equal(colors1.size, 2);
    assert.equal(destroyedPicks, 0);

    const colors2 = volume.syncPickIds(fakeContext, [sensorA]);
    assert.equal(colors2.size, 1);
    assert.equal(destroyedPicks, 1);

    // Vérification court-circuit 3D-only sur SensorDeferredStage avec scène double
    const preRender = new Event();
    const addedStages = [];
    const fakeScene = {
      mode: SceneMode.SCENE2D,
      context: null,
      canvas: { width: 320, height: 240 },
      camera: {
        positionWC: new Cartesian3(0, 0, 0),
        viewMatrix: Matrix4.IDENTITY,
        frustum: {
          projectionMatrix: makePerspectiveMatrix(1.0, 1.33, 1.0, 50000.0),
          near: 1.0,
        },
      },
      preRender,
      postProcessStages: {
        add(st) {
          addedStages.push(st);
          return st;
        },
        remove(st) {
          const i = addedStages.indexOf(st);
          if (i >= 0) addedStages.splice(i, 1);
        },
      },
    };

    // Double minimal pour PostProcessStage dans le test-double Node
    const origPps = Cesium.PostProcessStage;
    Cesium.PostProcessStage = class FakePps {
      constructor(opts) {
        this.name = opts.name;
        this.enabled = true;
      }
    };
    try {
      const deferred = new SensorDeferredStage({
        scene: fakeScene,
        atlas,
        metadata,
        getSensors: () => activeSensors,
        renderMode: RENDER_MODE.HEATMAP,
      });
      assert.equal(deferred.renderMode, RENDER_MODE.HEATMAP);

      // En 2D / Columbus / Morphing : stage.enabled === false
      for (const mode of [
        SceneMode.SCENE2D,
        SceneMode.COLUMBUS_VIEW,
        SceneMode.MORPHING,
      ]) {
        fakeScene.mode = mode;
        preRender.raiseEvent();
        assert.equal(deferred.stage.enabled, false);
      }

      // En 3D avec senseurs devant caméra : stage.enabled === true
      fakeScene.mode = SceneMode.SCENE3D;
      preRender.raiseEvent();
      assert.equal(deferred.stage.enabled, true);

      deferred.destroy();
      assert.equal(addedStages.length, 0);
    } finally {
      Cesium.PostProcessStage = origPps;
    }

    volume.destroy();
    assert.equal(destroyedPicks, 2);
    sensorA.destroy();
    sensorB.destroy();
    metadata.destroy();
    atlas.destroy();
  });
});
