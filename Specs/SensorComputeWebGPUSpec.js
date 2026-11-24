import { Cartesian3, Matrix4 } from "cesium";
import { DetailedSensor } from "../src/core/DetailedSensor.js";
import {
  buildComputeSnapshot,
  snapshotFingerprint,
} from "../src/core/SensorComputeSnapshot.js";
import {
  createComputeBackend,
  detectComputeBackend,
  prepareComputeBackend,
} from "../src/core/SensorComputeBackend.js";
import { createWebGPUComputeBackend } from "../src/core/SensorComputeWebGPU.js";

function fauxDevice(options = {}) {
  const journal = {
    shaders: 0,
    code: "",
    pipelines: 0,
    tampons: 0,
    ecritures: 0,
    groupes: 0,
    dispatches: [],
    copies: 0,
    soumissions: 0,
    cartographies: 0,
    demappings: 0,
    destructions: 0,
    deviceDetruit: 0,
  };
  const device = {
    createShaderModule({ code }) {
      journal.shaders++;
      journal.code = code;
      return {};
    },
    createComputePipeline(description) {
      journal.pipelines++;
      journal.descriptionPipeline = description;
      return { getBindGroupLayout: () => ({}) };
    },
    createBuffer({ size, usage }) {
      journal.tampons++;
      return {
        size,
        usage,
        destroy() {
          journal.destructions++;
        },
        mapAsync() {
          journal.cartographies++;
          if (options.cartographie === "rejette") {
            return Promise.reject(new Error("device perdu"));
          }
          if (options.cartographie === "bloque") {
            return new Promise(() => {});
          }
          return Promise.resolve();
        },
        getMappedRange() {
          const memoire = new ArrayBuffer(size);
          if (options.remplir) {
            options.remplir(new Float32Array(memoire));
          }
          return memoire;
        },
        unmap() {
          journal.demappings++;
        },
      };
    },
    createBindGroup(description) {
      journal.groupes++;
      journal.entrees = description.entries;
      return {};
    },
    createCommandEncoder() {
      return {
        beginComputePass() {
          return {
            setPipeline() {},
            setBindGroup() {},
            dispatchWorkgroups(count) {
              journal.dispatches.push(count);
            },
            end() {},
          };
        },
        copyBufferToBuffer() {
          journal.copies++;
        },
        finish() {
          return {};
        },
      };
    },
    queue: {
      writeBuffer() {
        journal.ecritures++;
      },
      submit() {
        journal.soumissions++;
      },
    },
    destroy() {
      journal.deviceDetruit++;
    },
  };
  return { device, journal };
}

function snapshotSenseur() {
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
  sensor._beginScan();
  const snapshot = buildComputeSnapshot(
    sensor,
    sensor._scan,
    sensor._scan.grid,
  );
  sensor.destroy();
  return snapshot;
}

async function frame() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("SensorComputeWebGPU", function () {
  it("compile le noyau WGSL et lit un snapshot complet", async function () {
    const banc = fauxDevice({
      remplir: (tableau) => {
        for (let index = 0; index < tableau.length; index += 2) {
          tableau[index] = 0.5;
          tableau[index + 1] = 1.0;
        }
      },
    });
    const backend = createWebGPUComputeBackend(banc.device);
    const snapshot = snapshotSenseur();
    const jeton = backend.submit(snapshot);
    await frame();
    const distances = backend.read(jeton);
    expect(banc.journal.shaders).toBe(1);
    expect(banc.journal.pipelines).toBe(1);
    expect(banc.journal.code.includes("@compute")).toBe(true);
    expect(banc.journal.code.includes("descriptorDistance")).toBe(true);
    expect(banc.journal.dispatches[0]).toBe(Math.ceil(snapshot.n / 64));
    expect(banc.journal.copies).toBe(1);
    expect(banc.journal.entrees.length).toBe(4);
    expect(distances.length).toBe(snapshot.n);
    expect(distances[0]).toBeCloseTo(0.5, 5);
    expect(snapshotFingerprint(snapshot)).toBe(snapshot.fingerprint);
    backend.destroy();
    expect(banc.journal.deviceDetruit).toBe(1);
  });

  it("retourne null tant que le readback n'est pas cartographié", async function () {
    const banc = fauxDevice({ cartographie: "bloque" });
    const backend = createWebGPUComputeBackend(banc.device);
    const jeton = backend.submit(snapshotSenseur());
    await frame();
    expect(backend.read(jeton)).toBeNull();
    backend.cancel(jeton);
    expect(banc.journal.destructions).toBeGreaterThan(0);
    backend.destroy();
  });

  it("signale un readback en échec pour déclencher le repli CPU", async function () {
    const banc = fauxDevice({ cartographie: "rejette" });
    const backend = createWebGPUComputeBackend(banc.device);
    const jeton = backend.submit(snapshotSenseur());
    await frame();
    expect(() => backend.read(jeton)).toThrow(/repli CPU/);
    backend.destroy();
  });

  it("prépare le device une seule fois et choisit WebGPU avant WebGL2", async function () {
    const banc = fauxDevice();
    let demandes = 0;
    const descripteur = await detectComputeBackend({
      isSecureContext: true,
      navigator: {
        gpu: {
          requestAdapter: () =>
            Promise.resolve({
              info: { vendor: "nvidia", architecture: "blackwell" },
              requestDevice: () => {
                demandes++;
                return Promise.resolve(banc.device);
              },
            }),
        },
      },
      document: {
        createElement: () => ({ getContext: () => null }),
      },
    });
    expect(descripteur.niveau).toBe("webgpu");
    await prepareComputeBackend(descripteur);
    await prepareComputeBackend(descripteur);
    expect(demandes).toBe(1);
    expect(descripteur.webgpu.device).toBe(banc.device);
    const backend = createComputeBackend(descripteur);
    expect(backend.niveau).toBe("webgpu");
    backend.destroy();
  });

  it("descends vers WebGL2 quand WebGPU n'a pas de device", function () {
    const backend = createComputeBackend({
      webgpu: { disponible: true, device: null },
      webgl2: { disponible: false },
    });
    expect(backend).toBeNull();
  });
});
