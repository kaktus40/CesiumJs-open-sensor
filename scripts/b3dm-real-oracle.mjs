import process from "node:process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import * as Cesium from "cesium";
import { configureCesium } from "../src/cesium.js";
import { buildDataset } from "./tiles3d-cpu-oracle.mjs";

// Extraction measure-only des OBB réels du b3dm de la fixture. Le fichier
// buildings.b3dm est parsé directement : batch table, accesseurs POSITION et
// _BATCHID du GLB intégré. Aucun tileset n'est rendu, aucun fichier de src/
// n'est modifié et aucun seuil n'est changé.

configureCesium(Cesium);

const { Cartesian3, Matrix3, Matrix4, Transforms } = Cesium;

const B3DM_PATH = new URL("../terrain/3dtiles/buildings.b3dm", import.meta.url);
const MANIFEST_PATH = new URL(
  "../terrain/3dtiles/manifest.json",
  import.meta.url,
);

function parseB3dm(buffer) {
  if (buffer.toString("ascii", 0, 4) !== "b3dm") {
    throw new Error("Le fichier buildings.b3dm n'a pas d'en-tête b3dm.");
  }
  let offset = 12;
  const featureTableJsonLength = buffer.readUInt32LE(offset);
  const featureTableBinaryLength = buffer.readUInt32LE(offset + 4);
  const batchTableJsonLength = buffer.readUInt32LE(offset + 8);
  const batchTableBinaryLength = buffer.readUInt32LE(offset + 12);
  offset += 16;
  const featureTable = JSON.parse(
    buffer.toString("utf8", offset, offset + featureTableJsonLength),
  );
  offset += featureTableJsonLength + featureTableBinaryLength;
  const batchTable = JSON.parse(
    buffer.toString("utf8", offset, offset + batchTableJsonLength),
  );
  offset += batchTableJsonLength + batchTableBinaryLength;
  const glb = buffer.subarray(offset);
  if (glb.toString("ascii", 0, 4) !== "glTF") {
    throw new Error("Chunk GLB introuvable dans le b3dm.");
  }
  return { featureTable, batchTable, glb };
}

function parseGlb(glb) {
  const jsonLength = glb.readUInt32LE(12);
  const json = JSON.parse(glb.toString("utf8", 20, 20 + jsonLength));
  const binaryOffset = 20 + jsonLength;
  const binaryLength = glb.readUInt32LE(binaryOffset);
  if (glb.readUInt32LE(binaryOffset + 4) !== 0x004e4942) {
    throw new Error("Chunk BIN introuvable dans le GLB.");
  }
  return {
    json,
    binary: glb.subarray(binaryOffset + 8, binaryOffset + 8 + binaryLength),
  };
}

function accessorReader(gltf, binary, index) {
  const accessor = gltf.accessors[index];
  const view = gltf.bufferViews[accessor.bufferView];
  const base = (view.byteOffset || 0) + (accessor.byteOffset || 0);
  const components = accessor.type === "VEC3" ? 3 : 1;
  const scalarBytes = accessor.componentType === 5126 ? 4 : 2;
  const stride = components * scalarBytes;
  const viewBuffer = binary.subarray(base, base + view.byteLength);
  const data = new DataView(
    viewBuffer.buffer,
    viewBuffer.byteOffset,
    viewBuffer.byteLength,
  );
  return (vertex) => {
    const at = vertex * stride;
    if (accessor.componentType === 5126) {
      const values = [];
      for (let component = 0; component < components; component++) {
        values.push(data.getFloat32(at + component * 4, true));
      }
      return values;
    }
    if (accessor.componentType === 5123) {
      return data.getUint16(at, true);
    }
    throw new Error(
      `Type d'accesseur non pris en charge : ${accessor.componentType}.`,
    );
  };
}

function scaledVector(axis, magnitude) {
  return new Cartesian3(
    axis.x * magnitude,
    axis.y * magnitude,
    axis.z * magnitude,
  );
}

/**
 * Construit un jeu d'oracle à partir des dix tours réellement stockées dans
 * buildings.b3dm. Chaque OBB est exprimé dans le repère ENU du centre du
 * tileset, puis converti en axes ECEF ; il n'est donc pas axis-aligné en ECEF.
 *
 * La sérialisation de l'oracle (Matrix3.getColumn) puis sa reconstruction dans
 * `poc-oracle.mjs` et `qualify-tiles3d-gpu-obb.mjs` transposent halfAxes. Les
 * proxies sérialisés sont donc réencodés après `buildDataset()` avec les lignes
 * de la matrice voulue : la reconstruction redonne exactement cette matrice. Le
 * sampler CPU embarqué dans `buildDataset()` et la référence exhaustive voient
 * ainsi le même OBB réel.
 */
export function buildRealB3dmDataset() {
  const buffer = readFileSync(B3DM_PATH);
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  const { featureTable, batchTable, glb } = parseB3dm(buffer);
  const { json: gltf, binary } = parseGlb(glb);
  const primitive = gltf.meshes[0].primitives[0];
  const readPosition = accessorReader(
    gltf,
    binary,
    primitive.attributes.POSITION,
  );
  const readBatchId = accessorReader(
    gltf,
    binary,
    primitive.attributes._BATCHID,
  );
  const vertexCount = gltf.accessors[primitive.attributes.POSITION].count;

  const origin = Cartesian3.fromDegrees(
    manifest.center.longitude,
    manifest.center.latitude,
    8000.0,
  );
  const surfaceOrigin = Cartesian3.fromDegrees(
    manifest.center.longitude,
    manifest.center.latitude,
    0.0,
  );
  const enu = Transforms.eastNorthUpToFixedFrame(surfaceOrigin);
  const rotation = Matrix4.getMatrix3(enu, new Matrix3());
  const inverseRotation = Matrix3.transpose(rotation, new Matrix3());
  const east = Matrix4.getColumn(enu, 0, new Cartesian3());
  const north = Matrix4.getColumn(enu, 1, new Cartesian3());
  const up = Matrix4.getColumn(enu, 2, new Cartesian3());

  const bounds = new Map();
  const ids = batchTable.id || [];
  for (let vertex = 0; vertex < vertexCount; vertex++) {
    const [gx, gy, gz] = readPosition(vertex);
    const batchId = readBatchId(vertex);
    // Le glTF stocke (x, z, -y) des offsets ECEF (convention du générateur).
    const ecefOffset = new Cartesian3(gx, -gz, gy);
    const local = Matrix3.multiplyByVector(
      inverseRotation,
      ecefOffset,
      new Cartesian3(),
    );
    const id = ids[batchId] || `BATIMENT_${batchId}`;
    let entry = bounds.get(id);
    if (!entry) {
      entry = {
        min: [Infinity, Infinity, Infinity],
        max: [-Infinity, -Infinity, -Infinity],
      };
      bounds.set(id, entry);
    }
    const coordinates = [local.x, local.y, local.z];
    for (let axis = 0; axis < 3; axis++) {
      entry.min[axis] = Math.min(entry.min[axis], coordinates[axis]);
      entry.max[axis] = Math.max(entry.max[axis], coordinates[axis]);
    }
  }

  const dimensions = {};
  const tiles = Array.from(bounds.entries()).map(([id, entry]) => {
    const half = entry.max.map((value, axis) => (value - entry.min[axis]) / 2);
    const middle = entry.max.map(
      (value, axis) => (value + entry.min[axis]) / 2,
    );
    const centerLocal = new Cartesian3(middle[0], middle[1], middle[2]);
    const center = Matrix4.multiplyByPoint(enu, centerLocal, new Cartesian3());
    const scaledEast = scaledVector(east, half[0]);
    const scaledNorth = scaledVector(north, half[1]);
    const scaledUp = scaledVector(up, half[2]);
    // Colonnes = axes est/nord/haut. Le constructeur Matrix3 reçoit les
    // coefficients par ligne : la première ligne porte les x des trois axes.
    const halfAxes = new Matrix3(
      scaledEast.x,
      scaledNorth.x,
      scaledUp.x,
      scaledEast.y,
      scaledNorth.y,
      scaledUp.y,
      scaledEast.z,
      scaledNorth.z,
      scaledUp.z,
    );
    dimensions[id] = { centerEnu: middle, halfExtents: half };
    return {
      id,
      boundingSphere: {
        center,
        radius: Math.hypot(half[0], half[1], half[2]) * 1.000001,
      },
      orientedBoundingBox: { center, halfAxes },
    };
  });

  const manifestCenters = manifest.geometry.centers || [];
  const geometryCheck = {
    expectedBatches: featureTable.BATCH_LENGTH,
    extractedBatches: tiles.length,
    vertices: vertexCount,
    maxCenterErrorMeters: tiles.reduce((maximum, tile, index) => {
      const expected = manifestCenters[index];
      if (!expected) {
        return maximum;
      }
      const actual = dimensions[tile.id].centerEnu;
      return Math.max(
        maximum,
        Math.hypot(actual[0] - expected[0], actual[1] - expected[1]),
      );
    }, 0),
    halfExtents: manifest.geometry.width / 2,
    halfDepth: manifest.geometry.depth / 2,
    halfHeight: manifest.geometry.height / 2,
  };

  const dataset = buildDataset({
    name: "b3dm-reel-10",
    description:
      "Dix tours batched extraites de terrain/3dtiles/buildings.b3dm, OBB reconstruits dans le repère ENU du tileset.",
    origin,
    tiles,
    seed: 137,
  });

  // `serializeIndex()` extrait les colonnes de halfAxes, puis
  // `matrix3FromColumns()` en reconstruit une matrice dont ce sont les lignes :
  // la matrice effective est transposée. On réencode donc les proxies avec les
  // lignes de la matrice voulue pour que CPU exhaustif et GPU reçoivent le même
  // OBB que celui vu par le sampler de `buildDataset()`.
  const proxyById = new Map(dataset.proxies.map((proxy) => [proxy.id, proxy]));
  for (const tile of tiles) {
    const proxy = proxyById.get(tile.id);
    if (!proxy) {
      throw new Error(`Proxy sérialisé absent pour ${tile.id}.`);
    }
    const columns = [0, 1, 2].map((index) => {
      const column = Matrix3.getColumn(
        tile.orientedBoundingBox.halfAxes,
        index,
        new Cartesian3(),
      );
      return [column.x, column.y, column.z];
    });
    proxy.obb.columns = [0, 1, 2].map((row) =>
      columns.map((column) => column[row]),
    );
  }
  dataset.inputHash = createHash("sha256")
    .update(
      JSON.stringify({
        name: dataset.name,
        proxies: dataset.proxies,
        rays: dataset.rays,
      }),
    )
    .digest("hex");

  return {
    ...dataset,
    source: "terrain/3dtiles/buildings.b3dm",
    batchCount: featureTable.BATCH_LENGTH,
    extractedObbCount: tiles.length,
    dimensions,
    geometryCheck,
    consistency: {
      firstHitSamplerHits: dataset.summary.hits,
      serializedProxies: dataset.proxies.length,
      obbColumnsReencoded: true,
    },
  };
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const dataset = buildRealB3dmDataset();
  const check = dataset.geometryCheck;
  console.log(
    `b3dm réel : ${check.extractedBatches}/${check.expectedBatches} batches, ` +
      `${check.vertices} sommets, ` +
      `erreur centre max ${check.maxCenterErrorMeters} m, ` +
      `${dataset.proxyCount} proxies, ${dataset.rayCount} rayons, ` +
      `${dataset.summary.hits} hits.`,
  );
  for (const [id, value] of Object.entries(dataset.dimensions)) {
    console.log(
      `  ${id}: centre ENU ${value.centerEnu.map((v) => v.toFixed(1)).join(", ")} | ` +
        `demi-axes ${value.halfExtents.map((v) => v.toFixed(1)).join(", ")}`,
    );
  }
}
