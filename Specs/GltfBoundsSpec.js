import {
  clearModelBoundsCache,
  configureModelBounds,
  getModelBounds,
  onModelBoundsLoaded,
  parseGltfBounds,
  requestModelBounds,
} from "../src/core/GltfBounds.js";

function gltfJson(node) {
  return {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [Object.assign({ mesh: 0 }, node)],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ min: [-1.0, -2.0, -3.0], max: [4.0, 5.0, 6.0] }],
  };
}

function jsonResponse(json) {
  const encoded = new globalThis.TextEncoder().encode(JSON.stringify(json));
  return Promise.resolve({
    ok: true,
    arrayBuffer: function () {
      return Promise.resolve(encoded.buffer);
    },
  });
}

function glbOf(json) {
  const jsonBytes = new globalThis.TextEncoder().encode(JSON.stringify(json));
  const padding = (4 - (jsonBytes.length % 4)) % 4;
  const chunkLength = jsonBytes.length + padding;
  const buffer = new ArrayBuffer(20 + chunkLength);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  view.setUint32(0, 0x46546c67, true); // "glTF"
  view.setUint32(4, 2, true);
  view.setUint32(8, 20 + chunkLength, true);
  view.setUint32(12, chunkLength, true);
  view.setUint32(16, 0x4e4f534a, true); // "JSON"
  bytes.set(jsonBytes, 20);
  for (let i = 0; i < padding; i++) {
    bytes[20 + jsonBytes.length + i] = 0x20;
  }
  return buffer;
}

describe("GltfBounds", function () {
  it("lit les bornes des accesseurs POSITION", function () {
    const bounds = parseGltfBounds(gltfJson());
    expect(bounds.min.x).toBe(-1);
    expect(bounds.min.y).toBe(-2);
    expect(bounds.min.z).toBe(-3);
    expect(bounds.max.x).toBe(4);
    expect(bounds.max.z).toBe(6);
  });

  it("applique la translation et l'échelle des nœuds", function () {
    const translated = parseGltfBounds(
      gltfJson({ translation: [10.0, 0.0, 0.0] }),
    );
    expect(translated.min.x).toBe(9);
    expect(translated.max.x).toBe(14);

    const scaled = parseGltfBounds(gltfJson({ scale: [2.0, 2.0, 2.0] }));
    expect(scaled.min.x).toBe(-2);
    expect(scaled.max.x).toBe(8);
    expect(scaled.max.z).toBe(12);
  });

  it("lit un conteneur GLB", function () {
    const bounds = parseGltfBounds(glbOf(gltfJson()));
    expect(bounds.min.y).toBe(-2);
    expect(bounds.max.y).toBe(5);
  });

  it("ignore un modèle sans géométrie exploitable", function () {
    expect(
      parseGltfBounds({ asset: { version: "2.0" }, nodes: [] }),
    ).toBeNull();
    expect(parseGltfBounds("pas du json")).toBeNull();
    expect(parseGltfBounds(new ArrayBuffer(4))).toBeNull();
  });

  it("charge les bornes une seule fois et prévient les abonnés", async function () {
    clearModelBoundsCache();
    let calls = 0;
    let notified = 0;
    const unsubscribe = onModelBoundsLoaded(function () {
      notified++;
    });
    configureModelBounds({
      baseUrl: "https://example.test/models/",
      fetch: function () {
        calls++;
        return jsonResponse(gltfJson());
      },
    });

    // Premier appel : le chargement démarre, rien n'est encore connu.
    expect(getModelBounds("building.glb")).toBeNull();

    const bounds = await requestModelBounds("building.glb");
    expect(bounds.max.x).toBe(4);
    expect(calls).toBe(1);
    expect(notified).toBe(1);

    // Deuxième appel : cache, aucune requête supplémentaire.
    const cached = getModelBounds("building.glb");
    expect(cached.min.z).toBe(-3);
    expect(calls).toBe(1);

    unsubscribe();
    clearModelBoundsCache();
  });

  it("n'occulte pas quand le chargement échoue", async function () {
    clearModelBoundsCache();
    configureModelBounds({
      baseUrl: "https://example.test/models/",
      fetch: function () {
        return Promise.reject(new Error("404"));
      },
    });

    expect(getModelBounds("missing.glb")).toBeNull();
    const bounds = await requestModelBounds("missing.glb");
    expect(bounds).toBeNull();
    expect(getModelBounds("missing.glb")).toBeNull();

    clearModelBoundsCache();
  });
});
