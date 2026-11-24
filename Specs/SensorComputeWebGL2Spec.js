import { Cartesian3, Matrix4 } from "cesium";
import { DetailedSensor } from "../src/core/DetailedSensor.js";
import {
  buildComputeSnapshot,
  snapshotFingerprint,
} from "../src/core/SensorComputeSnapshot.js";
import { createComputeBackend } from "../src/core/SensorComputeBackend.js";
import { createComputeSnapshotCache } from "../src/core/SensorComputeCache.js";

function contexteFaux(options = {}) {
  const constantes = {
    VERTEX_SHADER: 1,
    FRAGMENT_SHADER: 2,
    COMPILE_STATUS: 3,
    LINK_STATUS: 4,
    SEPARATE_ATTRIBS: 5,
    RASTERIZER_DISCARD: 6,
    TEXTURE0: 7,
    TEXTURE_2D: 8,
    RGBA32F: 9,
    RGBA: 10,
    FLOAT: 11,
    TEXTURE_MIN_FILTER: 12,
    TEXTURE_MAG_FILTER: 13,
    TEXTURE_WRAP_S: 14,
    TEXTURE_WRAP_T: 15,
    NEAREST: 16,
    CLAMP_TO_EDGE: 17,
    TRANSFORM_FEEDBACK_BUFFER: 18,
    ARRAY_BUFFER: 27,
    COPY_READ_BUFFER: 28,
    STREAM_READ: 19,
    TRANSFORM_FEEDBACK: 20,
    POINTS: 21,
    SYNC_GPU_COMMANDS_COMPLETE: 22,
    TIMEOUT_EXPIRED: 23,
    WAIT_FAILED: 24,
    ALREADY_SIGNALED: 25,
    RENDERER: 26,
  };
  const journal = { contextes: 0, suppressionSync: 0, perteContexte: 0 };
  const gl = {
    ...constantes,
    createShader: () => ({}),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => "",
    deleteShader: () => {},
    createProgram: () => ({}),
    attachShader: () => {},
    transformFeedbackVaryings: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => "",
    deleteProgram: () => {},
    useProgram: () => {},
    enable: () => {},
    uniform1i: () => {},
    uniform1f: () => {},
    getUniformLocation: () => ({}),
    createTexture: () => ({}),
    activeTexture: () => {},
    bindTexture: () => {},
    texImage2D: () => {},
    texParameteri: () => {},
    deleteTexture: () => {},
    createBuffer: () => ({}),
    bindBuffer: () => {},
    bufferData: () => {},
    deleteBuffer: () => {},
    createTransformFeedback: () => ({}),
    bindTransformFeedback: () => {},
    bindBufferBase: () => {},
    deleteTransformFeedback: () => {},
    beginTransformFeedback: () => {},
    drawArrays: () => {},
    endTransformFeedback: () => {},
    fenceSync: () => ({}),
    flush: () => {},
    clientWaitSync: () =>
      options.signale === false
        ? constantes.TIMEOUT_EXPIRED
        : constantes.ALREADY_SIGNALED,
    getBufferSubData: (_cible, _decalage, tableau) => {
      if (options.remplir) {
        options.remplir(tableau);
      }
    },
    deleteSync: () => {
      journal.suppressionSync++;
    },
    getExtension: (nom) => {
      if (nom === "WEBGL_debug_renderer_info") {
        return { UNMASKED_RENDERER_WEBGL: 100 };
      }
      if (nom === "WEBGL_lose_context") {
        return {
          loseContext: () => {
            journal.perteContexte++;
          },
        };
      }
      return null;
    },
    getParameter: (parametre) =>
      parametre === 100
        ? options.renderer || "ANGLE (Intel, Mesa Intel(R) Graphics)"
        : null,
  };
  const document = {
    createElement(type) {
      if (type !== "canvas") {
        throw new Error(`Élément inattendu : ${type}`);
      }
      journal.contextes++;
      return {
        getContext: (nom) => (nom === "webgl2" ? gl : null),
        addEventListener: () => {},
      };
    },
  };
  return { gl, document, journal };
}

function senseurAvecEllipsoide() {
  const sensor = new DetailedSensor({
    conic: { elevationMin: 0.2, elevationMax: 1.0 },
    zMin: 0.0,
    zMax: 1000.0,
    modelMatrix: Matrix4.IDENTITY,
    lod: 2,
  });
  sensor.setOccluders([
    {
      id: "occ",
      kind: "ellipsoid",
      inverseMatrix: Matrix4.fromTranslation(new Cartesian3(0, 0, -500)),
      radii: new Cartesian3(100, 100, 100),
      boundingSphere: { center: new Cartesian3(0, 0, 500), radius: 100 },
    },
  ]);
  return sensor;
}

describe("SensorComputeSnapshot", function () {
  it("produit un snapshot éligible avec les directions et descripteurs locaux", function () {
    const sensor = senseurAvecEllipsoide();
    sensor._beginScan();
    const snapshot = buildComputeSnapshot(
      sensor,
      sensor._scan,
      sensor._scan.grid,
    );
    expect(snapshot.eligible).toBe(true);
    expect(snapshot.n).toBe(
      sensor._scan.grid.clocks.length * sensor._scan.grid.elevations.length,
    );
    expect(snapshot.count).toBe(1);
    expect(snapshot.directions.length).toBe(snapshot.n * 4);
    expect(snapshot.descriptors.length).toBe(24);
    expect(snapshot.descriptors[0]).toBe(2);
    expect(snapshot.descriptors[1]).toBe(0);
    expect(snapshot.descriptors[3]).toBeCloseTo(500, 4);
    expect(snapshot.descriptors[5]).toBeCloseTo(100, 4);
    expect(snapshot.descriptors[23]).toBeCloseTo(-500, 4);
  });

  it("décline l'éligibilité pour un sampler terrain et pour un type non couvert", function () {
    const sensor = senseurAvecEllipsoide();
    sensor._beginScan();
    sensor._occlusionOptions.terrain = true;
    sensor._terrainSampler = () => null;
    expect(
      buildComputeSnapshot(sensor, sensor._scan, sensor._scan.grid).eligible,
    ).toBe(false);

    sensor._occlusionOptions.terrain = false;
    sensor.setOccluders([
      {
        id: "mur",
        kind: "triangles",
        triangles: [],
        boundingSphere: { center: Cartesian3.ZERO, radius: 100 },
      },
    ]);
    sensor._beginScan();
    expect(
      buildComputeSnapshot(sensor, sensor._scan, sensor._scan.grid).eligible,
    ).toBe(false);
  });

  it("donne une empreinte stable et sensible aux entrées", function () {
    const sensor = senseurAvecEllipsoide();
    sensor._beginScan();
    const premier = buildComputeSnapshot(
      sensor,
      sensor._scan,
      sensor._scan.grid,
    );
    const second = buildComputeSnapshot(
      sensor,
      sensor._scan,
      sensor._scan.grid,
    );
    expect(snapshotFingerprint(premier)).toBe(second.fingerprint);
    sensor.tangencyEpsilon = 0.002;
    const modifie = buildComputeSnapshot(
      sensor,
      sensor._scan,
      sensor._scan.grid,
    );
    expect(snapshotFingerprint(modifie)).not.toBe(second.fingerprint);
  });
});

describe("SensorComputeWebGL2", function () {
  it("crée un contexte indépendant et lit un snapshot complet", function () {
    const banc = contexteFaux({
      remplir: (tableau) => tableau.fill(0.5),
    });
    const backend = createComputeBackend(
      { webgl2: { disponible: true } },
      { document: banc.document },
    );
    const sensor = senseurAvecEllipsoide();
    sensor._beginScan();
    const snapshot = buildComputeSnapshot(
      sensor,
      sensor._scan,
      sensor._scan.grid,
    );
    const jeton = backend.submit(snapshot);
    const distances = backend.read(jeton);
    expect(banc.journal.contextes).toBe(1);
    expect(distances.length).toBe(snapshot.n);
    expect(distances[0]).toBeCloseTo(0.5, 5);
    backend.destroy();
    expect(banc.journal.perteContexte).toBe(1);
  });

  it("retourne null tant que le fence n'est pas signalé", function () {
    const banc = contexteFaux({ signale: false });
    const backend = createComputeBackend(
      { webgl2: { disponible: true } },
      { document: banc.document },
    );
    const sensor = senseurAvecEllipsoide();
    sensor._beginScan();
    const snapshot = buildComputeSnapshot(
      sensor,
      sensor._scan,
      sensor._scan.grid,
    );
    const jeton = backend.submit(snapshot);
    expect(backend.read(jeton)).toBeNull();
    backend.cancel(jeton);
    expect(banc.journal.suppressionSync).toBe(1);
    backend.destroy();
  });

  it("rejette un renderer logiciel sans ouvrir de pipeline", function () {
    const banc = contexteFaux({ renderer: "Google SwiftShader" });
    const backend = createComputeBackend(
      { webgl2: { disponible: true } },
      { document: banc.document },
    );
    let erreur = false;
    try {
      backend.submit({
        n: 1,
        count: 0,
        directions: new Float32Array(4),
        descriptors: new Float32Array(24),
        tangencyEpsilon: 0,
      });
    } catch {
      erreur = true;
    }
    expect(erreur).toBe(true);
    expect(banc.journal.perteContexte).toBe(1);
  });

  it("reste sur WebGL2 quand WebGPU est détecté sans device", function () {
    const banc = contexteFaux();
    const backend = createComputeBackend(
      {
        webgpu: { disponible: true, device: null },
        webgl2: { disponible: true },
      },
      { document: banc.document },
    );
    expect(backend.niveau).toBe("webgl2");
    backend.destroy();
  });

  it("reste sur CPU quand aucun backend n'est instancié", function () {
    const backend = createComputeBackend({ webgl2: { disponible: false } });
    expect(backend).toBeNull();
  });
});

describe("DetailedSensor — publication GPU", function () {
  function backendOracle(sensor, options = {}) {
    return {
      niveau: "webgl2",
      soumissions: 0,
      annulations: 0,
      submit(snapshot) {
        this.soumissions++;
        const distances = new Float32Array(snapshot.n);
        const directions = snapshot.directions;
        for (let index = 0; index < snapshot.n; index++) {
          const base = index * 4;
          const direction = new Cartesian3(
            directions[base],
            directions[base + 1],
            directions[base + 2],
          );
          const hit = sensor._firstHit(direction, directions[base + 3]);
          distances[index] = hit === null ? -1 : hit;
        }
        if (options.divergent && snapshot.n > 0) {
          distances[Math.floor(snapshot.n / 2)] += 10;
        }
        return { distances };
      },
      read(jeton) {
        return jeton.distances;
      },
      cancel() {
        this.annulations++;
      },
      destroy() {},
    };
  }

  it("soumet puis publie le snapshot sans modifier viewOf", function () {
    const sensor = senseurAvecEllipsoide();
    const backend = backendOracle(sensor);
    const cache = createComputeSnapshotCache();
    sensor._setComputeBackend(backend);
    sensor._setComputeCache(cache);
    expect(sensor.update(Infinity)).toBe(false);
    expect(cache.get(sensor, sensor._lod).inFlight).toBe(true);
    expect(backend.soumissions).toBe(1);
    expect(sensor.getMesh().indices.length).toBe(0);
    const elevation = 0.5;
    const cible = new Cartesian3(
      700 * Math.cos(elevation),
      0,
      700 * Math.sin(elevation),
    );
    sensor.viewOf(cible);
    expect(sensor.getMesh().indices.length).toBe(0);
    expect(sensor.update(Infinity)).toBe(true);
    expect(backend.soumissions).toBe(1);
    expect(sensor.getMesh().indices.length > 0).toBe(true);
    const versionMaillage = sensor.getMeshVersion();
    expect(versionMaillage >= 0).toBe(true);
    expect(cache.get(sensor, sensor._lod).distances.length > 0).toBe(true);
    expect(cache.get(sensor, sensor._lod).inFlight).toBe(false);
    expect(sensor._gpuFallbacks).toBe(0);

    // Un second lot au contenu identique garde la même version de maillage,
    // même si les versions d'entrée ont changé entre les deux publications.
    sensor.setVersions({ entities: 1, terrain: 0, tiles3D: 0, ellipsoid: 0 });
    expect(sensor.update(Infinity)).toBe(false);
    expect(sensor.update(Infinity)).toBe(true);
    expect(sensor.getMeshVersion()).toBe(versionMaillage);
    expect(cache.get(sensor, sensor._lod).empreinteResultat !== undefined).toBe(
      true,
    );
    sensor._setComputeCache(undefined);
    expect(cache.clear(sensor, sensor._lod)).toBe(1);
    sensor.destroy();
    expect(cache.size()).toBe(0);
  });

  it("replie sur CPU si le GPU ne signale jamais son fence", function () {
    const sensor = senseurAvecEllipsoide();
    let signaux = 0;
    sensor._setComputeFailure(() => {
      signaux++;
    });
    const backend = {
      niveau: "webgl2",
      annulations: 0,
      submit: () => ({}),
      read: () => null,
      cancel() {
        this.annulations++;
      },
      destroy() {},
    };
    sensor._setComputeBackend(backend);
    for (let frame = 0; frame < 26; frame++) {
      sensor.update(Infinity);
    }
    expect(sensor._gpuFallbacks).toBe(1);
    expect(signaux).toBe(1);
    expect(backend.annulations).toBe(1);
    expect(sensor.getMesh().indices.length > 0).toBe(true);
    sensor.destroy();
  });

  it("signale au manager une soumission en échec avant le repli CPU", function () {
    const sensor = senseurAvecEllipsoide();
    const signalements = [];
    sensor._setComputeFailure((instance) => {
      signalements.push(instance);
    });
    const backend = {
      niveau: "webgl2",
      submit() {
        throw new Error("Pipeline indisponible");
      },
      read: () => null,
      destroy() {},
    };
    sensor._setComputeBackend(backend);
    expect(sensor.update(Infinity)).toBe(true);
    expect(signalements.length).toBe(1);
    expect(signalements[0]).toBe(backend);
    expect(sensor._gpuFallbacks).toBe(1);
    sensor.destroy();
  });

  it("replie sur CPU quand l'oracle diverge", function () {
    const sensor = senseurAvecEllipsoide();
    const backend = backendOracle(sensor, { divergent: true });
    sensor._setComputeBackend(backend);
    sensor.update(Infinity);
    expect(sensor.update(Infinity)).toBe(true);
    expect(sensor._gpuFallbacks).toBe(1);
    expect(sensor.getMesh().indices.length > 0).toBe(true);
    sensor.destroy();
  });

  it("annule le calcul en vol quand une version change", function () {
    const sensor = senseurAvecEllipsoide();
    const backend = backendOracle(sensor);
    sensor._setComputeBackend(backend);
    sensor.update(Infinity);
    sensor.setVersions({ entities: 1 });
    expect(backend.annulations).toBe(1);
    expect(sensor._gpuPending === undefined).toBe(true);
    expect(sensor.update(Infinity)).toBe(false);
    expect(sensor.update(Infinity)).toBe(true);
    expect(sensor.getMesh().indices.length > 0).toBe(true);
    sensor.destroy();
  });

  it("ne soumet rien pour un senseur inéligible", function () {
    const sensor = new DetailedSensor({
      conic: { elevationMin: 0.2, elevationMax: 1.0 },
      zMin: 0.0,
      zMax: 1000.0,
      modelMatrix: Matrix4.IDENTITY,
      lod: 2,
    });
    sensor.setOcclusionOptions({ terrain: true });
    sensor.setTerrainSampler(() => null);
    const backend = backendOracle(sensor);
    sensor._setComputeBackend(backend);
    expect(sensor.update(Infinity)).toBe(true);
    expect(backend.soumissions).toBe(0);
    sensor.destroy();
  });
});
