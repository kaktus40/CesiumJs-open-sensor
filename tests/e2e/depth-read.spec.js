import { expect, test } from "@playwright/test";

/**
 * Prototype (spike P7.5a, voie A) : détermine si CesiumJS 1.147 permet de
 * rendre la scène depuis une caméra secondaire puis de lire la profondeur, ce
 * qui conditionne l'atlas de profondeur par senseur (P7.5b/c).
 *
 * Deux variantes sont mesurées :
 *
 * 1. rendu couleur depuis une caméra secondaire, avec une boîte blanche à
 *    distance connue. Si les pixels blancs manquent, rien ne sert d'aller plus
 *    loin : le problème est la caméra, pas la profondeur (hypothèses H-A1 à
 *    H-A5 de `docs/TODO.md`).
 * 2. sonde de profondeur : création d'un framebuffer à texture de profondeur,
 *    tentative de lecture, et inspection de la cible de rendu publique de
 *    `Scene`.
 *
 * Le verdict est consigné dans `docs/technical/p7-5a-depth-spike.md`.
 */

const BOX_DISTANCE = 2000.0; // mètres, origine de la caméra → centre de la boîte

async function runDepthSpike(page) {
  return await page.evaluate(
    async ({ targetDistance }) => {
      const { Cesium, viewer } = window.openSensorPrototype;
      if (!Cesium || !viewer) {
        return { error: "Cesium/viewer non disponible" };
      }

      const {
        Camera,
        Cartesian2,
        Cartesian3,
        Color,
        ColorGeometryInstanceAttribute,
        Framebuffer,
        GeometryInstance,
        PixelDatatype,
        PixelFormat,
        Texture,
        PerInstanceColorAppearance,
        Primitive,
        Transforms,
      } = Cesium;

      const scene = viewer.scene;
      const context = scene.context;

      // Un point loin du disque du prototype : globe, ciel et atmosphère sont
      // masqués, la boîte blanche est donc le seul objet clair de l'image.
      const origin = Cartesian3.fromDegrees(10.0, 10.0, 5000.0);
      const frame = Transforms.eastNorthUpToFixedFrame(origin);
      const east = Cartesian3.normalize(
        new Cartesian3(frame[0], frame[1], frame[2]),
        new Cartesian3(),
      );
      const up = Cartesian3.normalize(
        new Cartesian3(frame[4], frame[5], frame[6]),
        new Cartesian3(),
      );
      const target = Cartesian3.add(
        origin,
        Cartesian3.multiplyByScalar(east, targetDistance, new Cartesian3()),
        new Cartesian3(),
      );

      // Caméra secondaire : regarde la boîte depuis l'origine, avec une base
      // orthonormée valide (direction ≠ up). Le frustum par défaut de `Camera`
      // est un `PerspectiveFrustum` ; on fixe le cadrage de la fenêtre.
      const secondaryCamera = new Camera(scene);
      secondaryCamera.frustum.aspectRatio =
        scene.drawingBufferWidth / scene.drawingBufferHeight;
      secondaryCamera.frustum.fov = Math.PI / 3.0;
      secondaryCamera.frustum.near = 1.0;
      secondaryCamera.frustum.far = 100000.0;
      secondaryCamera.setView({
        destination: origin,
        orientation: { direction: east, up },
      });

      // État de scène à restaurer après la mesure.
      // `sun`/`moon` ne font pas partie de `Scene` selon les versions : on ne
      // bascule que les objets réellement présents.
      const backgroundObjects = [
        scene.globe,
        scene.skyBox,
        scene.skyAtmosphere,
        scene.sun,
        scene.moon,
      ].filter((object) => object && typeof object.show === "boolean");

      const previous = {
        camera: scene.camera,
        useDefaultRenderLoop: viewer.useDefaultRenderLoop,
        backgroundColor: Color.clone(scene.backgroundColor),
        backgroundShow: backgroundObjects.map((object) => object.show),
      };

      let boxPrimitive;

      try {
        // Fond noir : la boîte blanche opaque est alors sans ambiguïté. Les cônes
        // du prototype, translucides, resteraient sous le seuil de 200.
        for (const object of backgroundObjects) {
          object.show = false;
        }
        scene.backgroundColor = Color.BLACK;

        // Primitive synchrone plutôt qu'une Entity : le spike teste la caméra et
        // la lecture de pixels, pas le délai de création des visualizers.
        boxPrimitive = new Primitive({
          geometryInstances: new GeometryInstance({
            geometry: Cesium.BoxGeometry.fromDimensions({
              vertexFormat: Cesium.VertexFormat.POSITION_AND_NORMAL,
              dimensions: new Cartesian3(100.0, 100.0, 100.0),
            }),
            modelMatrix: Transforms.eastNorthUpToFixedFrame(target),
            attributes: {
              color: ColorGeometryInstanceAttribute.fromColor(Color.WHITE),
            },
          }),
          appearance: new PerInstanceColorAppearance({
            translucent: false,
            flat: true,
          }),
          asynchronous: false,
        });
        scene.primitives.add(boxPrimitive);

        // Le render loop par défaut pourrait redessiner entre `render()` et la
        // lecture ; on le suspend le temps de la mesure. `initializeFrame()` est
        // indispensable après le remplacement de caméra : sans lui, la frame
        // state conserve l'ancien objet `Camera` et la scène n'est pas redessinée.
        viewer.useDefaultRenderLoop = false;
        scene.camera = secondaryCamera;

        const canvas = scene.canvas;
        const copy = document.createElement("canvas");
        copy.width = canvas.width;
        copy.height = canvas.height;
        const context2D = copy.getContext("2d");

        // Sous SwiftShader, la composition du canvas WebGL demande plusieurs
        // frames : `drawImage` peut renvoyer la frame précédente. On re-rend et on
        // relit jusqu'à voir la boîte, comme dans `sensor-rendering.spec.js`.
        let whitePixels = 0;
        let nonBlackPixels = 0;
        let attempts = 0;
        for (; attempts < 40 && whitePixels <= 10; attempts++) {
          scene.camera = secondaryCamera;
          scene.initializeFrame();
          scene.requestRender();
          scene.render();

          context2D.clearRect(0, 0, copy.width, copy.height);
          context2D.drawImage(canvas, 0, 0);
          const pixels = context2D.getImageData(
            0,
            0,
            copy.width,
            copy.height,
          ).data;

          whitePixels = 0;
          nonBlackPixels = 0;
          for (let i = 0; i < pixels.length; i += 4) {
            const r = pixels[i];
            const g = pixels[i + 1];
            const b = pixels[i + 2];
            const a = pixels[i + 3];
            if (a > 128 && r > 200 && g > 200 && b > 200) {
              whitePixels++;
            }
            if (r > 10 || g > 10 || b > 10) {
              nonBlackPixels++;
            }
          }

          if (whitePixels <= 10) {
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }

        const errorPanelMessage =
          document.querySelector(".cesium-widget-errorPanel-message")
            ?.textContent ?? null;
        const boxScreenPosition = scene.cartesianToCanvasCoordinates(
          target,
          new Cartesian2(),
        );

        // --- Sonde de profondeur ---------------------------------------------
        // `Context.readPixels` appelle toujours `gl.readPixels(..., RGBA, ...)`
        // (Context.js) : une pièce jointe de profondeur n'est pas lisible telle
        // quelle. On mesure le comportement réel plutôt que de le supposer.
        const depthProbe = {
          contextDepthTexture: context.depthTexture,
          framebufferExport: typeof Framebuffer,
          textureExport: typeof Texture,
          pixelFormatDepthExport: typeof PixelFormat?.DEPTH_COMPONENT,
        };

        const sceneProto = Object.getPrototypeOf(scene);
        const framebufferDescriptor = Object.getOwnPropertyDescriptor(
          sceneProto,
          "framebuffer",
        );
        depthProbe.sceneFramebufferProperty = framebufferDescriptor
          ? {
              hasGetter: typeof framebufferDescriptor.get === "function",
              hasSetter: typeof framebufferDescriptor.set === "function",
            }
          : null;

        depthProbe.colorAttachments = null;
        depthProbe.readLength = null;
        depthProbe.readValues = null;
        depthProbe.verdict = "unknown";
        depthProbe.errors = [];

        if (
          typeof Framebuffer !== "function" ||
          typeof Texture !== "function"
        ) {
          depthProbe.verdict = "no-public-api";
        } else {
          try {
            const depthTexture = new Texture({
              context,
              width: 64,
              height: 64,
              pixelFormat: PixelFormat.DEPTH_COMPONENT,
              pixelDatatype: PixelDatatype.UNSIGNED_INT,
            });
            const depthFramebuffer = new Framebuffer({
              context,
              depthTexture,
              destroyAttachments: true,
            });

            depthProbe.colorAttachments =
              depthFramebuffer.numberOfColorAttachments;

            const read = context.readPixels({
              framebuffer: depthFramebuffer,
              width: 1,
              height: 1,
            });
            depthProbe.readLength = read.length;
            depthProbe.readValues = Array.from(read.slice(0, 4));
            depthProbe.verdict = read.some((value) => value !== 0)
              ? "readable"
              : "not-readable";
          } catch (caught) {
            depthProbe.verdict = "not-readable";
            depthProbe.errors.push(String(caught));
          }
        }

        return {
          error: null,
          status: "ok",
          targetDistance,
          canvasWidth: canvas.width,
          canvasHeight: canvas.height,
          frameNumber: scene.frameState.frameNumber,
          whitePixels,
          nonBlackPixels,
          attempts,
          activeCameraIsSecondary: scene.camera === secondaryCamera,
          errorPanelMessage,
          boxPrimitiveReady: boxPrimitive ? boxPrimitive.ready : false,
          boxScreenPosition: boxScreenPosition
            ? [boxScreenPosition.x, boxScreenPosition.y]
            : null,
          targetPosition: [target.x, target.y, target.z],
          secondaryCamera: {
            position: [
              secondaryCamera.position.x,
              secondaryCamera.position.y,
              secondaryCamera.position.z,
            ],
            direction: [
              secondaryCamera.direction.x,
              secondaryCamera.direction.y,
              secondaryCamera.direction.z,
            ],
            up: [
              secondaryCamera.up.x,
              secondaryCamera.up.y,
              secondaryCamera.up.z,
            ],
          },
          depthProbe,
        };
      } finally {
        scene.camera = previous.camera;
        viewer.useDefaultRenderLoop = previous.useDefaultRenderLoop;
        scene.backgroundColor = previous.backgroundColor;
        backgroundObjects.forEach((object, index) => {
          object.show = previous.backgroundShow[index];
        });
        if (boxPrimitive) {
          scene.primitives.remove(boxPrimitive);
        }
        scene.requestRender();
      }
    },
    { targetDistance: BOX_DISTANCE },
  );
}

test("P7.5a — caméra secondaire et accès à la profondeur", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.goto("/prototype/pylones.html?tiles3d=0");
  await expect(page.locator("#status")).toContainText("100 pylônes", {
    timeout: 60000,
  });

  const result = await runDepthSpike(page);

  console.log("P7.5a résultat:", JSON.stringify(result, null, 2));
  expect(errors).toHaveLength(0);
  expect(result.error).toBeNull();

  // 1. Le rendu couleur depuis une caméra secondaire doit fonctionner.
  expect(result.canvasWidth).toBeGreaterThan(0);
  expect(result.nonBlackPixels).toBeGreaterThan(0);
  expect(result.whitePixels).toBeGreaterThan(10);

  // 2. La profondeur n'est pas lisible par l'API de lecture de pixels.
  //    `readPixels` est figé sur RGBA : une pièce jointe de profondeur seule
  //    ne peut pas être relue. Si ce verdict change, il faut rouvrir P7.5b.
  expect(result.depthProbe.verdict).toBe("not-readable");
  expect(result.depthProbe.colorAttachments).toBe(0);
  expect(result.depthProbe.sceneFramebufferProperty?.hasSetter ?? false).toBe(
    false,
  );
});
