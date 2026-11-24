/**
 * Prototype (spike P8.4b) : peut-on transmettre une `Cesium.Texture` à une
 * primitive Cesium par `appearance.uniforms`, la lire comme `sampler2D` dans le
 * fragment shader, et la mettre à jour sans reconstruire la primitive ?
 *
 * C'est le prérequis du masque d'occlusion par cône : une texture de distance
 * et une texture d'index par senseur, réécrites quand le registre d'occluders
 * change. Le prototype mesure trois choses :
 *
 * 1. deux textures distinctes (distance 64, index 192) arrivent bien dans le
 *    shader avec leur valeur exacte ;
 * 2. `Texture.copyFrom` réécrit le contenu en place et le rendu suit ;
 * 3. remplacer la valeur de l'uniform par une nouvelle `Texture` de même
 *    format suffit, sans toucher à la primitive ni à l'apparence.
 *
 * Une second primitive, rendue avec `PerInstanceColorAppearance`, sert de
 * témoin : si elle n'apparaît pas non plus, le problème est la scène ou la
 * caméra, pas les textures. Le verdict conditionne P8.4b
 * (`docs/technical/p8-occlusion-shader.md`).
 */
import { expect, test } from "@playwright/test";

const STATUS_TIMEOUT = 60000;
const BOX_DISTANCE = 2000.0; // mètres, caméra → centre de la boîte

test(
  "appearance.uniforms transmet des textures au fragment shader",
  async ({ page }) => {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      // Les ressources absentes (favicon, tuiles non chargées) ne disent rien
      // du shader : seules les erreurs WebGL/Cesium sont retenues.
      if (
        message.type() === "error" &&
        /Cesium|shader|WebGL|Error/.test(message.text())
      ) {
        errors.push(message.text());
      }
    });

    await page.goto("/prototype/pylones.html?tiles3d=0&pylons=10");
    await expect(page.locator("#status")).toContainText("10 pylônes", {
      timeout: STATUS_TIMEOUT,
    });

    const result = await page.evaluate(
      async ({ targetDistance }) => {
        const { Cesium, viewer } = window.openSensorPrototype;
        if (!Cesium || !viewer) {
          return { error: "Cesium/viewer non disponible" };
        }

        const {
          Appearance,
          BoxGeometry,
          Camera,
          Cartesian3,
          Color,
          ColorGeometryInstanceAttribute,
          GeometryInstance,
          PerInstanceColorAppearance,
          PixelDatatype,
          PixelFormat,
          Primitive,
          RenderState,
          Sampler,
          Texture,
          TextureMagnificationFilter,
          TextureMinificationFilter,
          TextureWrap,
          Transforms,
          VertexFormat,
        } = Cesium;

        const scene = viewer.scene;
        const context = scene.context;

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
        const north = Cartesian3.cross(up, east, new Cartesian3());
        const target = Cartesian3.add(
          origin,
          Cartesian3.multiplyByScalar(east, targetDistance, new Cartesian3()),
          new Cartesian3(),
        );

        const solidTexture = (value) =>
          new Texture({
            context: context,
            pixelFormat: PixelFormat.RGBA,
            pixelDatatype: PixelDatatype.UNSIGNED_BYTE,
            source: {
              width: 1,
              height: 1,
              arrayBufferView: new Uint8Array([value, value, value, 255]),
            },
            sampler: new Sampler({
              wrapS: TextureWrap.CLAMP_TO_EDGE,
              wrapT: TextureWrap.CLAMP_TO_EDGE,
              minificationFilter: TextureMinificationFilter.NEAREST,
              magnificationFilter: TextureMagnificationFilter.NEAREST,
            }),
          });

        // Comme dans le spike P7.5a : fond noir net et render loop suspendu,
        // sinon `drawImage` peut renvoyer une frame antérieure.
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
          entitiesShow: viewer.entities.show,
          primitivesShow: [],
        };
        for (let i = 0; i < scene.primitives.length; i++) {
          const primitive = scene.primitives.get(i);
          if (primitive && primitive.show !== false) {
            previous.primitivesShow.push(primitive);
            primitive.show = false;
          }
        }

        const textures = [];
        const primitives = [];
        const cleanup = () => {
          for (const primitive of primitives) {
            scene.primitives.remove(primitive);
          }
          for (const texture of textures) {
            if (!texture.isDestroyed()) {
              texture.destroy();
            }
          }
          scene.camera = previous.camera;
          viewer.useDefaultRenderLoop = previous.useDefaultRenderLoop;
          scene.backgroundColor = previous.backgroundColor;
          backgroundObjects.forEach((object, index) => {
            object.show = previous.backgroundShow[index];
          });
          viewer.entities.show = previous.entitiesShow;
          scene.requestRender();
          for (const hidden of previous.primitivesShow) {
            hidden.show = true;
          }
        };

        try {
          for (const object of backgroundObjects) {
            object.show = false;
          }
          viewer.entities.show = false;
          scene.backgroundColor = Color.BLACK;

          const maskTexture = solidTexture(64);
          const indexTexture = solidTexture(192);
          textures.push(maskTexture, indexTexture);

          // Rouge = index (entier, donc filtrage NEAREST), vert = distance.
          // Le bleu est constant : il distingue « boîte non rendue » de
          // « textures lues à zéro ».
          const appearance = new Appearance({
            vertexShaderSource: `
              in vec3 position3DHigh;
              in vec3 position3DLow;
              in float batchId;
              void main() {
                vec4 position = czm_computePosition();
                gl_Position =
                  czm_modelViewProjectionRelativeToEye * position;
              }
            `,
            fragmentShaderSource: `
              uniform sampler2D u_mask;
              uniform sampler2D u_index;
              void main() {
                float index = texture(u_index, vec2(0.5)).r;
                float distance = texture(u_mask, vec2(0.5)).r;
                out_FragColor = vec4(index, distance, 0.75, 1.0);
              }
            `,
            renderState: RenderState.fromCache({
              depthTest: { enabled: true },
              depthMask: true,
            }),
            translucent: false,
            closed: true,
            vertexFormat: VertexFormat.POSITION_ONLY,
          });
          appearance.uniforms = {
            u_mask: maskTexture,
            u_index: indexTexture,
          };

          const custom = new Primitive({
            geometryInstances: new GeometryInstance({
              geometry: BoxGeometry.fromDimensions({
                vertexFormat: VertexFormat.POSITION_ONLY,
                dimensions: new Cartesian3(200.0, 200.0, 200.0),
              }),
              modelMatrix: Transforms.eastNorthUpToFixedFrame(target),
            }),
            appearance: appearance,
            asynchronous: false,
          });
          scene.primitives.add(custom);
          primitives.push(custom);

          // Témoin : même géométrie, apparence standard, couleur blanche, un
          // peu au nord pour ne pas recouvrir la boîte custom.
          const referenceTarget = Cartesian3.add(
            target,
            Cartesian3.multiplyByScalar(north, 400.0, new Cartesian3()),
            new Cartesian3(),
          );
          const reference = new Primitive({
            geometryInstances: new GeometryInstance({
              geometry: BoxGeometry.fromDimensions({
                vertexFormat: VertexFormat.POSITION_AND_NORMAL,
                dimensions: new Cartesian3(200.0, 200.0, 200.0),
              }),
              modelMatrix: Transforms.eastNorthUpToFixedFrame(referenceTarget),
              attributes: {
                color: ColorGeometryInstanceAttribute.fromColor(Color.WHITE),
              },
            }),
            appearance: new PerInstanceColorAppearance({
              translucent: false,
              closed: true,
            }),
            asynchronous: false,
          });
          scene.primitives.add(reference);
          primitives.push(reference);

          // Caméra secondaire, comme dans le spike P7.5a : `scene.camera`
          // accepte un remplacement, à condition de réinitialiser la frame
          // avant le rendu.
          const secondaryCamera = new Camera(scene);
          secondaryCamera.frustum.aspectRatio =
            scene.drawingBufferWidth / scene.drawingBufferHeight;
          secondaryCamera.frustum.fov = Math.PI / 3.0;
          secondaryCamera.frustum.near = 1.0;
          secondaryCamera.frustum.far = 100000.0;
          secondaryCamera.setView({
            destination: origin,
            orientation: { direction: east, up: up },
          });

          viewer.useDefaultRenderLoop = false;
          scene.camera = secondaryCamera;

          let guard = 0;
          while ((!custom.ready || !reference.ready) && guard < 100) {
            scene.camera = secondaryCamera;
            scene.initializeFrame();
            scene.requestRender();
            scene.render();
            await new Promise((resolve) => setTimeout(resolve, 100));
            guard++;
          }

          const canvas = scene.canvas;
          const copy = document.createElement("canvas");
          copy.width = canvas.width;
          copy.height = canvas.height;
          const context2D = copy.getContext("2d");
          if (!context2D) {
            return { error: "Aucun contexte 2D" };
          }

          // Sous SwiftShader, `drawImage` peut renvoyer la frame précédente :
          // on relit plusieurs fois et on garde la dernière mesure.
          const readCounts = async () => {
            let result = null;
            // Nombre de frames fixe : le programme du shader peut être compilé
            // après la première frame, et une lecture précoce ne verrait pas la
            // primitive personnalisée.
            for (let attempt = 0; attempt < 10; attempt++) {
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
              result = {
                nonBlack: 0,
                white: 0,
                custom: 0,
                other: 0,
                pairs: new Map(),
              };
              for (let i = 0; i < copy.width * copy.height; i++) {
                const r = pixels[i * 4];
                const g = pixels[i * 4 + 1];
                const b = pixels[i * 4 + 2];
                if (r + g + b > 30) {
                  result.nonBlack++;
                }
                if (r > 200 && g > 200 && b > 200) {
                  result.white++;
                }
                // La boîte custom écrit un bleu constant (0,75) en plus des
                // deux canaux de texture : elle se distingue du témoin blanc.
                if (b > 150 && b < 230) {
                  result.custom++;
                  const key = `${r},${g}`;
                  result.pairs.set(key, (result.pairs.get(key) || 0) + 1);
                }
                if (r + g + b > 30 && !(r > 200 && g > 200 && b > 200)) {
                  result.other++;
                }
              }
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
            return result;
          };

          const initial = await readCounts();

          // 2. réécriture en place du contenu.
          maskTexture.copyFrom({
            source: {
              width: 1,
              height: 1,
              arrayBufferView: new Uint8Array([10, 10, 10, 255]),
            },
          });
          indexTexture.copyFrom({
            source: {
              width: 1,
              height: 1,
              arrayBufferView: new Uint8Array([240, 240, 240, 255]),
            },
          });
          const afterCopyFrom = await readCounts();

          // 3. remplacement de la valeur d'uniform par une nouvelle texture.
          const newIndexTexture = solidTexture(32);
          const newMaskTexture = solidTexture(200);
          textures.push(newIndexTexture, newMaskTexture);
          appearance.uniforms.u_index = newIndexTexture;
          appearance.uniforms.u_mask = newMaskTexture;
          const afterReplacement = await readCounts();

          // Mode des pixels de la boîte custom : insensible aux pixels de
          // bord, contrairement à une moyenne.
          const mode = (counts) => {
            let best = null;
            let bestCount = -1;
            for (const [key, count] of counts.pairs) {
              if (count > bestCount) {
                best = key;
                bestCount = count;
              }
            }
            return best ? best.split(",").map(Number) : null;
          };

          return {
            ready: custom.ready && reference.ready,
            width: copy.width,
            height: copy.height,
            initial,
            afterCopyFrom,
            afterReplacement,
            initialMode: mode(initial),
            copyFromMode: mode(afterCopyFrom),
            replacementMode: mode(afterReplacement),
          };
        } finally {
          cleanup();
        }
      },
      { targetDistance: BOX_DISTANCE },
    );

    expect(errors).toEqual([]);
    expect(result.error).toBeUndefined();
    expect(result.ready).toBe(true);
    // Le témoin blanc prouve que la scène, la caméra et le rendu fonctionnent :
    // un échec des textures ne peut pas être attribué au cadrage.
    expect(result.initial.white).toBeGreaterThan(2000);
    expect(result.initial.custom).toBeGreaterThan(2000);

    // 1. Les deux textures arrivent intactes : index 192 en rouge, distance 64
    // en vert, sans conversion de couleur ni perte des 8 bits.
    expect(result.initialMode).toEqual([192, 64]);
    // 2. `copyFrom` réécrit le contenu en place et le rendu suit.
    expect(result.copyFromMode).toEqual([240, 10]);
    // 3. Remplacer la valeur de l'uniform par une autre `Texture` suffit,
    //    sans reconstruire la primitive.
    expect(result.replacementMode).toEqual([32, 200]);
  },
  {
    timeout: 180000,
  },
);
