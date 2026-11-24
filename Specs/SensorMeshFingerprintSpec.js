import { Matrix4 } from "cesium";
import { DetailedSensor } from "../src/core/DetailedSensor.js";
import { meshContentFingerprint } from "../src/core/SensorMeshFingerprint.js";

function senseur(lod) {
  return new DetailedSensor({
    conic: { elevationMin: 0.2, elevationMax: 1.0 },
    zMin: 0.0,
    zMax: 1000.0,
    modelMatrix: Matrix4.IDENTITY,
    lod: lod,
  });
}

describe("SensorMeshFingerprint", function () {
  it("empreinte le contenu CPU publié, pas l'identité du tableau", function () {
    const sensor = senseur(2);
    sensor.update(Infinity);
    const mesh = sensor.getMesh();
    const empreinte = meshContentFingerprint(mesh);
    const copie = {
      positions: mesh.positions.slice(),
      indices: mesh.indices.slice(),
    };
    expect(meshContentFingerprint(copie)).toBe(empreinte);

    const positionModifiee = {
      positions: mesh.positions.slice(),
      indices: mesh.indices.slice(),
    };
    positionModifiee.positions[0] += 1;
    expect(meshContentFingerprint(positionModifiee)).not.toBe(empreinte);

    const indiceModifie = {
      positions: mesh.positions.slice(),
      indices: mesh.indices.slice(),
    };
    indiceModifie.indices[0] = indiceModifie.indices[0] === 0 ? 1 : 0;
    expect(meshContentFingerprint(indiceModifie)).not.toBe(empreinte);
    expect(meshContentFingerprint({})).toBe("");
    sensor.destroy();
  });

  it("pile la version sur l'empreinte et non sur les versions d'entrée", function () {
    const sensor = senseur(2);
    sensor.update(Infinity);
    const versionMaillage = sensor.getMeshVersion();
    const versionEntree = sensor.version;

    sensor.setVersions({ entities: 1, terrain: 0 });
    expect(sensor.version > versionEntree).toBe(true);
    sensor.update(Infinity);
    expect(sensor.getMeshVersion()).toBe(versionMaillage);

    sensor.lod = 0;
    sensor.update(Infinity);
    const versionAutre = sensor.getMeshVersion();
    expect(versionAutre).not.toBe(versionMaillage);

    sensor.lod = 2;
    sensor.update(Infinity);
    expect(sensor.getMeshVersion()).toBe(versionMaillage);
    sensor.destroy();
  });
});
