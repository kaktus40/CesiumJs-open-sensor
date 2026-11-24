import { expect, test } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Taille de canvas attendue après un `resolutionScale`, relative au canvas
 * initial. Le banc automatique et le banc matériel n'ont pas le même viewport :
 * les assertions doivent suivre la configuration au lieu de figer 1920x1080.
 */
function scaledCanvas(canvas, scale) {
  const [width, height] = canvas.split("x").map(Number);
  return `${Math.round(width * scale)}x${Math.round(height * scale)}`;
}

/**
 * Mesure le coût GPU du liseré calculé par le shader P9 raccordé au maillage
 * CPU. Quand l'extension de timer WebGL2 n'est pas disponible, le temps de
 * soumission CPU est relevé comme indicateur de substitution.
 *
 * P11.11d ajoute un scénario « occlus » : une horizon map terrain synthétique
 * et un proxy 3D Tiles par senseur sont injectés avant `update`, donc le maillage
 * publishé est déjà tronqué. Les chiffres de ce scénario couvrent la chaîne
 * complète (samplers CPU + shader horizon), pas seulement le liseré nu.
 *
 * Une passe diagnostique compare, à 500 volumes, le rendu complet, les
 * primitives masquées, un fragment minimal, une demi-résolution et un quart de
 * résolution : elle sépare le coût de la soumission, du shader et du
 * remplissage, sans modifier le moteur ni l'API publique.
 */
test(
  "coût GPU du liseré sur le maillage CPU (P11.6b / P11.11d)",
  { timeout: 600000 },
  async ({ page }) => {
    test.setTimeout(600000);
    await page.goto("/prototype/pylones.html?tiles3d=0");
    await expect(page.locator("#status")).toContainText("pylônes", {
      timeout: 60000,
    });

    const results = await page.evaluate(async () => {
      const { Cartesian3, Color, Math: CesiumMath, Matrix4 } = window.Cesium;
      const { DetailedSensor } = await import("/src/core/DetailedSensor.js");
      const { DetailedSensorVolume, RENDER_QUALITY } =
        await import("/src/DetailedSensorVolume.js");
      const { createTerrainFirstHitSampler } =
        await import("/src/core/TerrainOcclusion.js");
      const { createTiles3DFirstHitSampler, createTiles3DProxyIndex } =
        await import("/src/core/Tiles3DOcclusion.js");

      // Fragment minimal pour le diagnostic draw vs remplissage : même sommet,
      // même blending, mais aucune occlusion, texture ni dérivée. Un écart avec
      // le shader complet mesure le coût du fragment shader lui-même.
      const trivialFragmentShader = `
        in vec3 v_positionEC;
        in vec4 v_color;
        void main() {
          out_FragColor = vec4(v_color.rgb, v_color.a);
        }
      `;

      const viewer = window.openSensorPrototype.viewer;
      viewer.useDefaultRenderLoop = false;
      // Chaque mesure appelle explicitement `viewer.render()` : le mode
      // « render on request » du prototype peut sinon ignorer certains appels
      // et le timer ne capture alors aucune primitive.
      viewer.scene.requestRenderMode = false;
      while (viewer.scene.primitives.length > 0) {
        viewer.scene.primitives.remove(viewer.scene.primitives.get(0));
      }

      // Le banc place tous les senseurs (1 200 km d'altitude, ~10 km d'écart)
      // dans le frustum : sans ce cadrage, le culling de Cesium élimine les
      // 500 primitives et le timer ne mesure que le fond de scène.
      const clusterCenter = Cartesian3.fromDegrees(-74.955, 40.045, 1200000.0);
      const up = Cartesian3.normalize(clusterCenter, new Cartesian3());
      const eye = Cartesian3.add(
        clusterCenter,
        Cartesian3.multiplyByScalar(up, 300000.0, new Cartesian3()),
        new Cartesian3(),
      );
      viewer.camera.setView({
        destination: eye,
        orientation: {
          heading: 0.0,
          pitch: -CesiumMath.PI_OVER_TWO,
          roll: 0.0,
        },
      });

      const canvas = viewer.scene.canvas;
      const gl = canvas.getContext("webgl2");
      const timer = gl && gl.getExtension("EXT_disjoint_timer_query_webgl2");
      const debugInfo = gl && gl.getExtension("WEBGL_debug_renderer_info");
      const environment = {
        userAgent: navigator.userAgent,
        devicePixelRatio: window.devicePixelRatio,
        canvas: canvas.width + "x" + canvas.height,
        webglVersion: gl ? gl.getParameter(gl.VERSION) : null,
        renderer: gl
          ? gl.getParameter(
              debugInfo ? debugInfo.UNMASKED_RENDERER_WEBGL : gl.RENDERER,
            )
          : null,
        vendor: gl
          ? gl.getParameter(
              debugInfo ? debugInfo.UNMASKED_VENDOR_WEBGL : gl.VENDOR,
            )
          : null,
        cesiumVersion: window.Cesium.VERSION || null,
      };

      // Sous SwiftShader, un rendu à 500 volumes visible coûte ~20 s : une
      // seule itération suffit pour la tendance relative, tandis que le banc
      // matériel conserve 3 à 5 itérations pour médiane et pire valeur.
      const software = /swiftshader|llvmpipe|software/i.test(
        environment.renderer || "",
      );
      const iterations = function (hardwareCount) {
        return software ? 1 : hardwareCount;
      };

      // P12.3 : le mode AUTO ne dégrade que les volumes de faible priorité
      // écran. Pour mesurer ce chemin, les volumes reçoivent une caméra de
      // référence éloignée destinée à la seule heuristique de priorité :
      // primitives, contexte et canvas restent ceux de la scène réelle.
      const farDirection = Cartesian3.normalize(
        Cartesian3.clone(viewer.camera.positionWC),
        new Cartesian3(),
      );
      const autoScene = {
        primitives: viewer.scene.primitives,
        context: viewer.scene.context,
        canvas: viewer.scene.canvas,
        camera: {
          positionWC: Cartesian3.multiplyByScalar(
            farDirection,
            1.0e8,
            new Cartesian3(),
          ),
          frustum: viewer.camera.frustum,
        },
      };

      const azimuthCount = 16;
      const horizon = 0.45;
      const dominantDistance = 4000.0;

      function makeHorizonSampler(sensor) {
        const basis = [0, 1, 2].map(function (index) {
          return Cartesian3.normalize(
            Matrix4.getColumn(sensor.modelMatrix, index, new Cartesian3()),
            new Cartesian3(),
          );
        });
        const map = {
          origin: Cartesian3.clone(sensor.origin),
          basis: basis,
          azimuthCount: azimuthCount,
          binWidth: (2.0 * Math.PI) / azimuthCount,
          elevations: new Float64Array(azimuthCount).fill(horizon),
          distances: new Float64Array(azimuthCount).fill(dominantDistance),
          maximumRadius: 320000.0,
          epsilon: 1e-4,
          visitedCells: azimuthCount,
          skippedCells: 0,
        };
        const sampler = createTerrainFirstHitSampler(map);
        sampler.map = map;
        return sampler;
      }

      const tileDirection = new Cartesian3(Math.cos(0.5), 0.0, Math.sin(0.5));

      function makeSensor(index, occluded, tilesIndex, tilesSampler) {
        const origin = Cartesian3.fromDegrees(
          -75.0 + (index % 10) * 0.01,
          40.0 + Math.floor(index / 10) * 0.01,
          1200000.0,
        );
        const sensor = new DetailedSensor({
          conic: {
            elevationMin: 0.3,
            elevationMax: CesiumMath.PI_OVER_TWO - 1e-6,
          },
          zMin: 0.0,
          zMax: 80000.0,
          modelMatrix: Matrix4.fromTranslation(origin),
          lod: 2,
          showIntersection: true,
          color: Color.WHITE.withAlpha(0.12),
        });
        if (occluded) {
          sensor.setOcclusionOptions({
            ellipsoid: false,
            terrain: true,
            tiles3D: true,
          });
          sensor.setTerrainSampler(makeHorizonSampler(sensor));
          const center = Cartesian3.add(
            origin,
            Cartesian3.multiplyByScalar(
              tileDirection,
              40000.0,
              new Cartesian3(),
            ),
            new Cartesian3(),
          );
          tilesIndex.add({
            boundingSphere: { center: center, radius: 15000.0 },
          });
          sensor.setTiles3DSampler(tilesSampler);
        }
        sensor.update(Infinity);
        return sensor;
      }

      async function measure(count, iterations, occluded, options = {}) {
        const renderQuality = options.renderQuality || RENDER_QUALITY.HIGH;
        const scene = options.scene || viewer.scene;
        const fragmentShader = options.fragmentShader;
        const hideVolumes = Boolean(options.hideVolumes);
        const resolutionScale = options.resolutionScale;
        // Scénario de bout en bout : passer par le visualiseur exerce le vrai
        // chemin `RENDER_QUALITY.PERFORMANCE` (réduction du canvas du Viewer).
        const visualizerQuality = options.visualizerQuality;
        const visualizer = window.openSensorPrototype.detailedVisualizer;
        const previousQuality = visualizer
          ? visualizer.renderQuality
          : undefined;
        if (visualizer && visualizerQuality) {
          visualizer.renderQuality = visualizerQuality;
        }
        const previousScale = viewer.resolutionScale;
        if (resolutionScale !== undefined) {
          viewer.resolutionScale = resolutionScale;
          if (typeof viewer.resize === "function") {
            viewer.resize();
          }
        }
        const sensors = [];
        const volumes = [];
        const tilesIndex = occluded ? createTiles3DProxyIndex() : undefined;
        const tilesSampler = occluded
          ? createTiles3DFirstHitSampler(tilesIndex)
          : undefined;
        for (let i = 0; i < count; i++) {
          const sensor = makeSensor(i, occluded, tilesIndex, tilesSampler);
          const volume = new DetailedSensorVolume({
            sensor: sensor,
            scene: scene,
            renderQuality: renderQuality,
          });
          // Diagnostic uniquement : le banc remplace la source du fragment
          // avant la construction du Primitive. Le moteur et son API restent
          // inchangés ; le shader complet reste le scénario de référence.
          if (fragmentShader) {
            volume._sources.fragmentShaderSource = fragmentShader;
          }
          volume.sync();
          if (hideVolumes && volume.primitive) {
            volume.primitive.show = false;
          }
          sensors.push(sensor);
          volumes.push(volume);
        }

        // Échauffement : laisse Cesium publier les primitives asynchrones
        // avant la première requête de timer.
        viewer.render();

        const gpu = [];
        const cpu = [];
        for (let i = 0; i < iterations; i++) {
          if (!timer) {
            const started = performance.now();
            viewer.render();
            cpu.push(performance.now() - started);
            continue;
          }
          const query = gl.createQuery();
          gl.beginQuery(timer.TIME_ELAPSED_EXT, query);
          viewer.render();
          gl.endQuery(timer.TIME_ELAPSED_EXT);
          let done = false;
          for (let attempt = 0; attempt < 60 && !done; attempt++) {
            await new Promise((resolve) =>
              window.requestAnimationFrame(resolve),
            );
            const available = gl.getQueryParameter(
              query,
              gl.QUERY_RESULT_AVAILABLE,
            );
            if (available && !gl.getParameter(timer.GPU_DISJOINT_EXT)) {
              gpu.push(gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6);
              done = true;
            }
          }
          gl.deleteQuery(query);
          if (!done) {
            gpu.push(0.0);
          }
        }

        const degraded = volumes.filter(function (volume) {
          const uniforms =
            volume.primitive && volume.primitive.appearance
              ? volume.primitive.appearance.uniforms
              : undefined;
          return uniforms && uniforms.u_showIntersection === false;
        }).length;
        const measuredCanvas = canvas.width + "x" + canvas.height;
        if (resolutionScale !== undefined) {
          viewer.resolutionScale = previousScale;
          if (typeof viewer.resize === "function") {
            viewer.resize();
          }
        }
        if (visualizer && visualizerQuality) {
          visualizer.renderQuality = previousQuality;
        }
        volumes.forEach((volume) => volume.destroy());
        while (viewer.scene.primitives.length > 0) {
          viewer.scene.primitives.remove(viewer.scene.primitives.get(0));
        }

        const samples = timer ? gpu : cpu;
        samples.sort((a, b) => a - b);
        return {
          count: count,
          occluded: Boolean(occluded),
          tiles: tilesIndex ? tilesIndex.count : 0,
          mode: timer ? "gpu" : "cpu-submit",
          renderQuality: renderQuality,
          degradedCount: degraded,
          hidden: hideVolumes,
          trivialFragment: Boolean(fragmentShader),
          resolutionScale:
            resolutionScale === undefined ? previousScale : resolutionScale,
          canvas: measuredCanvas,
          median: samples[Math.floor(samples.length / 2)],
          max: samples[samples.length - 1],
        };
      }

      const baseline = await measure(0, iterations(5), false);
      const small = await measure(100, iterations(5), false);
      const large = await measure(500, iterations(3), false);
      const occludedSmall = await measure(100, iterations(5), true);
      const occludedLarge = await measure(500, iterations(3), true);
      // P12.3 : mêmes scénarios 500 senseurs, avec le chemin dégradé activé.
      const largeAuto = await measure(500, iterations(3), false, {
        renderQuality: RENDER_QUALITY.AUTO,
        scene: autoScene,
      });
      const occludedLargeAuto = await measure(500, iterations(3), true, {
        renderQuality: RENDER_QUALITY.AUTO,
        scene: autoScene,
      });

      // Diagnostic draw vs remplissage : mêmes 500 volumes, une seule variable
      // par scénario. Aucune assertion de timing n'est introduite.
      const hiddenLarge = await measure(500, iterations(3), false, {
        hideVolumes: true,
      });
      const trivialLarge = await measure(500, iterations(3), false, {
        fragmentShader: trivialFragmentShader,
      });
      const halfResLarge = await measure(500, iterations(3), false, {
        resolutionScale: 0.5,
      });
      const quarterResLarge = await measure(500, iterations(3), false, {
        resolutionScale: 0.25,
      });
      const performanceLarge = await measure(500, iterations(3), false, {
        renderQuality: RENDER_QUALITY.PERFORMANCE,
        visualizerQuality: RENDER_QUALITY.PERFORMANCE,
      });
      const performanceMaxLarge = await measure(500, iterations(3), false, {
        renderQuality: RENDER_QUALITY.PERFORMANCE_MAX,
        visualizerQuality: RENDER_QUALITY.PERFORMANCE_MAX,
      });

      return {
        timer: Boolean(timer),
        environment: environment,
        baseline: baseline,
        small: small,
        large: large,
        occludedSmall: occludedSmall,
        occludedLarge: occludedLarge,
        largeAuto: largeAuto,
        occludedLargeAuto: occludedLargeAuto,
        hiddenLarge: hiddenLarge,
        trivialLarge: trivialLarge,
        halfResLarge: halfResLarge,
        quarterResLarge: quarterResLarge,
        performanceLarge: performanceLarge,
        performanceMaxLarge: performanceMaxLarge,
      };
    });

    const label = results.small.mode;
    console.log(
      "P11.6b/P11.11d coût du liseré (" +
        label +
        ") — base: " +
        results.baseline.median.toFixed(2) +
        " ms, 100: " +
        results.small.median.toFixed(2) +
        " ms, 500: " +
        results.large.median.toFixed(2) +
        " ms | terrain+tuiles 100: " +
        results.occludedSmall.median.toFixed(2) +
        " ms, 500: " +
        results.occludedLarge.median.toFixed(2) +
        " ms (" +
        results.occludedLarge.tiles +
        " proxies)",
    );
    const renderer = results.environment.renderer || "inconnu";
    const software = /swiftshader|llvmpipe|software/i.test(renderer);
    console.log(
      "Banc : " +
        renderer +
        " · " +
        results.environment.canvas +
        " · Cesium " +
        results.environment.cesiumVersion,
    );
    console.log(
      "P12.3 AUTO 500 volumes (" +
        results.largeAuto.degradedCount +
        " dégradés) — HIGH " +
        results.large.median.toFixed(2) +
        " ms / AUTO " +
        results.largeAuto.median.toFixed(2) +
        " ms | samplers HIGH " +
        results.occludedLarge.median.toFixed(2) +
        " ms / AUTO " +
        results.occludedLargeAuto.median.toFixed(2) +
        " ms",
    );
    console.log(
      "Diagnostic 500 volumes — cachés: " +
        results.hiddenLarge.median.toFixed(2) +
        " ms, shader minimal: " +
        results.trivialLarge.median.toFixed(2) +
        " ms, demi-résolution (" +
        results.halfResLarge.canvas +
        "): " +
        results.halfResLarge.median.toFixed(2) +
        " ms, quart de résolution (" +
        results.quarterResLarge.canvas +
        "): " +
        results.quarterResLarge.median.toFixed(2) +
        " ms",
    );
    console.log(
      "Budgets dégradés 500 volumes — PERFORMANCE: " +
        results.performanceLarge.median.toFixed(2) +
        " ms (" +
        results.performanceLarge.canvas +
        "), PERFORMANCE_MAX: " +
        results.performanceMaxLarge.median.toFixed(2) +
        " ms (" +
        results.performanceMaxLarge.canvas +
        ")",
    );

    const reportPath = process.env.OPEN_SENSOR_BENCHMARK_REPORT;
    if (reportPath) {
      mkdirSync(dirname(reportPath), { recursive: true });
      writeFileSync(
        reportPath,
        JSON.stringify(
          {
            recordedAt: new Date().toISOString(),
            environment: results.environment,
            mode: results.small.mode,
            results: {
              baseline: results.baseline,
              volumes100: results.small,
              volumes500: results.large,
              volumesWithSamplers100: results.occludedSmall,
              volumesWithSamplers500: results.occludedLarge,
              volumes500Auto: results.largeAuto,
              volumesWithSamplers500Auto: results.occludedLargeAuto,
              diagnosticHidden500: results.hiddenLarge,
              diagnosticTrivialShader500: results.trivialLarge,
              diagnosticHalfResolution500: results.halfResLarge,
              diagnosticQuarterResolution500: results.quarterResLarge,
              budgetPerformance500: results.performanceLarge,
              budgetPerformanceMax500: results.performanceMaxLarge,
            },
            qualification: software
              ? "Banc logiciel : tendance relative, pas une mesure GPU matérielle."
              : "Banc matériel : à enregistrer selon le protocole P12.0.",
          },
          null,
          2,
        ) + "\n",
      );
    }

    expect(Number.isFinite(results.small.median)).toBe(true);
    expect(Number.isFinite(results.large.median)).toBe(true);
    expect(Number.isFinite(results.occludedSmall.median)).toBe(true);
    expect(Number.isFinite(results.occludedLarge.median)).toBe(true);
    expect(Number.isFinite(results.hiddenLarge.median)).toBe(true);
    expect(Number.isFinite(results.trivialLarge.median)).toBe(true);
    expect(Number.isFinite(results.halfResLarge.median)).toBe(true);
    expect(Number.isFinite(results.quarterResLarge.median)).toBe(true);
    expect(Number.isFinite(results.performanceLarge.median)).toBe(true);
    expect(Number.isFinite(results.performanceMaxLarge.median)).toBe(true);
    expect(results.hiddenLarge.hidden).toBe(true);
    expect(results.trivialLarge.trivialFragment).toBe(true);
    expect(results.halfResLarge.resolutionScale).toBe(0.5);
    expect(results.quarterResLarge.resolutionScale).toBe(0.25);
    expect(results.small.median).toBeGreaterThanOrEqual(0.0);
    expect(results.occludedLarge.tiles).toBe(500);
    expect(results.large.renderQuality).toBe("HIGH");
    expect(results.largeAuto.renderQuality).toBe("AUTO");
    expect(results.performanceLarge.renderQuality).toBe("PERFORMANCE");
    expect(results.performanceLarge.canvas).toBe(
      scaledCanvas(results.environment.canvas, 0.5),
    );
    expect(results.performanceMaxLarge.renderQuality).toBe("PERFORMANCE_MAX");
    expect(results.performanceMaxLarge.canvas).toBe(
      scaledCanvas(results.environment.canvas, 0.25),
    );
    expect(results.largeAuto.degradedCount).toBe(500);
    expect(results.occludedLargeAuto.degradedCount).toBe(500);
  },
);
