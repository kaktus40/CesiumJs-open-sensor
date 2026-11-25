/**
 * R1 — cohérence visuelle de la décision CPU de premier hit.
 *
 * Le maillage V est tronqué par l'oracle CPU (`_firstHitInfo`), mais le
 * fragment shader doit appliquer la même décision : sans elle, un mur
 * triangulé, un proxy 3D Tiles ou une crête interpolée peuvent laisser
 * traverser le volume et le liseré. Le test compare deux rendus du même
 * maillage non tronqué, avec et sans publication CPU, pour une vue fixe et
 * trois familles d'occulteurs.
 *
 * Aucune image de référence n'est stockée : le masque est calculé par
 * projection d'une cible géométrique connue, et la synchronisation est
 * explicite (update, sync, render et lecture groupés dans le navigateur).
 */
import { expect, test } from "@playwright/test";

const STATUS_TIMEOUT = 60000;
const STATE_KEY = "__r1VisualState";
const Z_MAX = 9000.0;
const FAMILLES = [
  { nom: "entity", code: 1 },
  { nom: "terrain", code: 2 },
  { nom: "tiles3D", code: 3 },
];

async function ouvrirScene(page) {
  await page.goto("/prototype/pylones.html?tiles3d=0&pylons=10");
  await expect(page.locator("#status")).toContainText("10 pylônes", {
    timeout: STATUS_TIMEOUT,
  });
  await page.waitForFunction(
    () => Boolean(window.openSensorPrototype?.viewer),
    null,
    { timeout: STATUS_TIMEOUT },
  );
  await page.evaluate((key) => {
    const { Cesium, viewer } = window.openSensorPrototype;
    window[key] = {};
    viewer.scene.globe.show = false;
    viewer.scene.backgroundColor = Cesium.Color.BLACK;
    viewer.entities.show = false;
    const caches = [];
    for (let i = 0; i < viewer.scene.primitives.length; i++) {
      const primitive = viewer.scene.primitives.get(i);
      if (primitive && primitive.show !== false) {
        caches.push(primitive);
        primitive.show = false;
      }
    }
    window[key].primitivesMasquees = caches;
  }, STATE_KEY);
}

async function preparerFamille(page, famille) {
  return page.evaluate(
    async ({ key, famille: nom, zMax }) => {
      const state = window[key];
      const { Cesium, viewer } = window.openSensorPrototype;
      const { ConicDetailedSensor } = await import("/src/core/SensorTypes.js");
      const { DetailedSensorVolume } =
        await import("/src/DetailedSensorVolume.js");
      const { SensorManager } = await import("/src/core/SensorManager.js");
      const {
        Cartesian3,
        Color,
        Entity,
        Math: CesiumMath,
        Matrix4,
        SceneTransforms,
        Transforms,
      } = Cesium;

      if (state.volume) {
        state.volume.destroy();
      }
      if (state.sensorRendu) {
        state.sensorRendu.destroy();
      }
      if (state.sensorSource) {
        state.sensorSource.destroy();
      }
      if (state.manager) {
        state.manager.destroy();
      }

      const pos = Cartesian3.fromDegrees(-75.0, 40.0, 400.0);
      const modelMatrix = Transforms.eastNorthUpToFixedFrame(pos);
      const est = Cartesian3.normalize(
        Matrix4.getColumn(modelMatrix, 0, new Cartesian3()),
        new Cartesian3(),
      );
      const nord = Cartesian3.normalize(
        Matrix4.getColumn(modelMatrix, 1, new Cartesian3()),
        new Cartesian3(),
      );
      const haut = Cartesian3.normalize(
        Matrix4.getColumn(modelMatrix, 2, new Cartesian3()),
        new Cartesian3(),
      );
      const creerSenseur = (id) =>
        new ConicDetailedSensor({
          id: id,
          modelMatrix: modelMatrix,
          zMax: zMax,
          outerHalfAngle: CesiumMath.toRadians(25.0),
          lod: 2,
          showVolume: true,
          showIntersection: true,
          intersectionColor: Color.WHITE,
          intersectionWidth: 3.0,
          color: Color.fromCssColorString("rgba(0,255,0,0.95)"),
        });

      const manager = new SensorManager({
        ellipsoid: false,
        terrain: false,
        tiles3D: false,
      });
      const source = creerSenseur("r1-source");
      manager.addSensor(source);
      if (nom === "entity") {
        const base = (offsetNord) =>
          Cartesian3.add(
            pos,
            Cartesian3.add(
              Cartesian3.multiplyByScalar(est, 1000.0, new Cartesian3()),
              Cartesian3.multiplyByScalar(nord, offsetNord, new Cartesian3()),
              new Cartesian3(),
            ),
            new Cartesian3(),
          );
        // `position`/`orientation` sont nécessaires à `computeModelMatrix()` :
        // sans eux, le registre produit un descripteur nul et le senseur ne
        // reçoit jamais le mur, malgré `addOccluder()`.
        const centre = base(0.0);
        const mur = new Entity({
          id: "r1-mur-triangles",
          position: centre,
          orientation: Cesium.Transforms.headingPitchRollQuaternion(
            centre,
            new Cesium.HeadingPitchRoll(0.0, 0.0, 0.0),
          ),
          wall: {
            positions: [base(-3000.0), base(3000.0)],
            minimumHeights: [0.0, 0.0],
            maximumHeights: [5000.0, 5000.0],
            material: Color.ORANGE,
          },
        });
        manager.addOccluder(mur);
      } else if (nom === "terrain") {
        source.setTerrainSampler((_apex, direction) => {
          const elevation = Math.asin(
            Math.max(-1.0, Math.min(1.0, Cartesian3.dot(direction, haut))),
          );
          const azimut = Math.atan2(
            Cartesian3.dot(direction, nord),
            Cartesian3.dot(direction, est),
          );
          return Math.abs(azimut) < 0.35 && elevation < 1.3 ? 4000.0 : null;
        });
        source.setOcclusionOptions({
          ellipsoid: false,
          terrain: true,
          tiles3D: false,
        });
      } else {
        source.setTiles3DSampler((_apex, direction) => {
          const elevation = Math.asin(
            Math.max(-1.0, Math.min(1.0, Cartesian3.dot(direction, haut))),
          );
          const azimut = Math.atan2(
            Cartesian3.dot(direction, nord),
            Cartesian3.dot(direction, est),
          );
          return Math.abs(azimut) < 0.35 && elevation < 1.3 ? 4500.0 : null;
        });
        source.setOcclusionOptions({
          ellipsoid: false,
          terrain: false,
          tiles3D: true,
        });
      }
      source.update(Number.POSITIVE_INFINITY);
      const publication = source.getSceneHitPublication();

      // Le cône pointe selon l'axe Z local : la cible suit une direction à
      // 70° d'élévation, dans la bande [65°, 90°] du motif conique.
      const elevationCible = CesiumMath.toRadians(70.0);
      const cible = Cartesian3.add(
        pos,
        Cartesian3.add(
          Cartesian3.multiplyByScalar(
            est,
            Math.cos(elevationCible) * 5500.0,
            new Cartesian3(),
          ),
          Cartesian3.multiplyByScalar(
            haut,
            Math.sin(elevationCible) * 5500.0,
            new Cartesian3(),
          ),
          new Cartesian3(),
        ),
        new Cartesian3(),
      );
      const vue = source.viewOf(cible, {
        targetId: "r1-cible",
        includeOccludedVolume: true,
      });

      // Second senseur de même géométrie, sans occulteur : son maillage reste
      // complet. Il reçoit la publication issue de l'oracle CPU du premier,
      // ce qui rend l'effet du shader mesurable sur une A/B à maillage figé.
      const rendu = creerSenseur("r1-rendu");
      rendu.setOcclusionOptions({
        ellipsoid: false,
        terrain: false,
        tiles3D: false,
      });
      rendu.update(Number.POSITIVE_INFINITY);
      rendu._sceneHits = publication;
      const volume = new DetailedSensorVolume({
        sensor: rendu,
        scene: viewer.scene,
      });
      volume.sync();

      // Assez haut pour que la coque externe (à zMax) et le point de frappe
      // soient tous deux dans le champ, sans dépendre d'une frame initiale.
      viewer.camera.setView({
        destination: Cartesian3.add(
          pos,
          Cartesian3.multiplyByScalar(haut, 30000.0, new Cartesian3()),
          new Cartesian3(),
        ),
        orientation: {
          heading: 0.0,
          pitch: -CesiumMath.PI_OVER_TWO,
          roll: 0.0,
        },
      });
      const directionMonde = Cartesian3.normalize(
        Cartesian3.subtract(cible, pos, new Cartesian3()),
        new Cartesian3(),
      );
      const tMaxMonde = zMax / Math.sin(elevationCible);
      const pointExterne = Cartesian3.add(
        pos,
        Cartesian3.multiplyByScalar(
          directionMonde,
          tMaxMonde,
          new Cartesian3(),
        ),
        new Cartesian3(),
      );
      const projeter = (point) => {
        const ecran = SceneTransforms.worldToWindowCoordinates(
          viewer.scene,
          point,
        );
        return ecran ? { x: ecran.x, y: ecran.y } : null;
      };
      const ecran = projeter(cible);
      const ecranExterne = projeter(pointExterne);
      const familles = Array.from(
        new Set(
          Array.from(
            { length: publication.width * publication.height },
            (_, i) => publication.data[i * 4 + 2],
          ).filter((code) => code > 0),
        ),
      );
      Object.assign(state, {
        source,
        rendu,
        manager,
        volume,
        publication,
        ecran,
        ecranExterne,
      });
      return {
        famille: nom,
        publication: {
          width: publication.width,
          height: publication.height,
          familles: familles,
        },
        vue: {
          occluse: Boolean(vue && vue.occluded),
          kind: vue && vue.occludedBy ? vue.occludedBy.kind : null,
          id: vue && vue.occludedBy ? vue.occludedBy.id : null,
        },
        uniformActive: volume.primitive.appearance.uniforms.u_sceneHitEnabled,
        ecran: state.ecran,
        ecranExterne: state.ecranExterne,
      };
    },
    { key: STATE_KEY, famille: famille.nom, zMax: Z_MAX },
  );
}

async function compterPixels(page, actif, point) {
  return page.evaluate(
    ({ key, actif: enabled, point: nom }) => {
      const { viewer } = window.openSensorPrototype;
      const state = window[key];
      const ecran = state[nom];
      if (!ecran) {
        return null;
      }
      const uniforms = state.volume.primitive.appearance.uniforms;
      uniforms.u_sceneHitEnabled = enabled;
      const canvas = viewer.scene.canvas;
      const copie = document.createElement("canvas");
      copie.width = canvas.width;
      copie.height = canvas.height;
      const contexte = copie.getContext("2d");
      if (!contexte) {
        return null;
      }
      const rayon = 12;
      const x = Math.max(0, Math.round(ecran.x) - rayon);
      const y = Math.max(0, Math.round(ecran.y) - rayon);
      const largeur = Math.min(copie.width - x, rayon * 2);
      const hauteur = Math.min(copie.height - y, rayon * 2);
      let meilleur = { vert: 0, clair: 0 };
      for (let tentative = 0; tentative < 4; tentative++) {
        viewer.scene.requestRender();
        viewer.scene.render();
        contexte.clearRect(0, 0, copie.width, copie.height);
        contexte.drawImage(canvas, 0, 0);
        const pixels = contexte.getImageData(x, y, largeur, hauteur).data;
        const tout = contexte.getImageData(
          0,
          0,
          copie.width,
          copie.height,
        ).data;
        let vert = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          const r = pixels[i];
          const g = pixels[i + 1];
          const b = pixels[i + 2];
          if (pixels[i + 3] > 60 && g > 120 && r < 90 && b < 90) {
            vert++;
          }
        }
        // Le liseré dessine une courbe : le compter sur tout le canvas évite
        // de dépendre du pixel exact où la courbe traverse un texel.
        let clair = 0;
        for (let i = 0; i < tout.length; i += 4) {
          if (
            tout[i + 3] > 60 &&
            tout[i] > 200 &&
            tout[i + 1] > 200 &&
            tout[i + 2] > 200
          ) {
            clair++;
          }
        }
        if (vert > meilleur.vert || clair > meilleur.clair) {
          meilleur = { vert, clair };
        }
      }
      return meilleur;
    },
    { key: STATE_KEY, actif, point },
  );
}

test("le rendu découpe le volume derrière le mur, le relief et les tuiles 3D", async ({
  page,
}) => {
  test.setTimeout(180000);
  const erreurs = [];
  page.on("pageerror", (error) => erreurs.push(error.message));
  await ouvrirScene(page);
  for (const famille of FAMILLES) {
    const etat = await preparerFamille(page, famille);
    expect(etat.ecran, "cible hors écran").toBeTruthy();
    expect(etat.uniformActive).toBe(true);
    expect(etat.publication.familles).toContain(famille.code);
    expect(etat.vue.occluse).toBe(true);
    if (famille.nom === "entity") {
      expect(etat.vue.kind).toBe("entity");
      expect(etat.vue.id).toBe("r1-mur-triangles");
    } else {
      expect(etat.vue.kind).toBe(famille.nom);
    }

    const avec = await compterPixels(page, true, "ecranExterne");
    const sans = await compterPixels(page, false, "ecranExterne");
    expect(
      sans.vert,
      `${famille.nom} : la coque externe doit être visible sans publication`,
    ).toBeGreaterThan(0);
    expect(
      avec.vert,
      `${famille.nom} : aucun pixel de volume derrière l'occulteur`,
    ).toBe(0);
    expect(
      avec.clair,
      `${famille.nom} : le liseré CPU reste rendu`,
    ).toBeGreaterThan(0);
    expect(sans.clair, `${famille.nom} : aucun liseré sans publication`).toBe(
      0,
    );
  }
  expect(erreurs, "aucune erreur de page").toEqual([]);
});
