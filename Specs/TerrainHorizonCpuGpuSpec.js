import { encodeTerrainHorizonTexture } from "../src/core/TerrainOcclusion.js";
import { createTerrainFirstHitSampler } from "../src/core/TerrainOcclusion.js";
import {
  FIVE_CAUSES,
  compareCpuToCandidate,
  compareHorizonSamplers,
  cpuHorizonAt,
  createGpuLikeSampler,
  decodeHorizonByte,
  directionFromLocal,
  gpuCellAt,
  realisticMaps,
  syntheticMap,
  syntheticScenarios,
} from "../scripts/horizon-cpu-gpu-oracle.mjs";

// Qualification de la divergence CPU/GPU de l'horizon (audit global, P0).
// Le test n'impose pas une convergence qui n'existe pas encore : il constate
// les métriques et verrouille les mécanismes déjà identifiés, sans modifier le
// sampler CPU, le shader ni les contrats viewOf()/V/HIGH.

describe("Qualification CPU/GPU de l'horizon", function () {
  it("décode les octets d'horizon exactement comme le fragment shader", function () {
    expect(decodeHorizonByte(0)).toBe(0);
    expect(decodeHorizonByte(1)).toBe(0);
    expect(decodeHorizonByte(128)).toBeCloseTo(127 / 254, 6);
    expect(decodeHorizonByte(255)).toBe(1);
  });

  it("reproduit le NEAREST et le rejet d'un secteur invalide", function () {
    const elevations = Array.from({ length: 64 }, () => 0.1);
    const distances = Array.from({ length: 64 }, () => 1000.0);
    elevations[20] = -Infinity;
    distances[20] = Infinity;
    const map = syntheticMap("invalide", elevations, distances);
    const encoded = encodeTerrainHorizonTexture(map);
    const gpuSampler = createGpuLikeSampler(map, encoded);

    const cell = gpuCellAt(encoded, (20.5 / 64) * 2.0 * Math.PI);
    expect(cell.index).toBe(20);
    expect(cell.valid).toBe(false);

    const direction = directionFromLocal(
      map.basis,
      (20.5 / 64) * 2.0 * Math.PI,
      0.0,
    );
    expect(gpuSampler(map.origin, direction, map.maximumRadius)).toBeNull();
  });

  it("qualifie les mécanismes de divergence sur les cas synthétiques", function () {
    const results = syntheticScenarios().map((map) =>
      compareHorizonSamplers(map, { name: map.name }),
    );
    const byName = new Map(results.map((entry) => [entry.scenario, entry]));

    for (const entry of results) {
      expect(entry.comparedDirections).toBeGreaterThan(0);
      expect(Number.isFinite(entry.disagreementRate)).toBe(true);
      expect(Number.isFinite(entry.horizonErrorDeg.max)).toBe(true);
      expect(Number.isFinite(entry.distanceErrorMeters.max)).toBe(true);
    }

    const constant = byName.get("constante");
    const ramp = byName.get("rampe");
    const crest = byName.get("crete-isolee");
    const invalid = byName.get("secteur-invalide");
    const seam = byName.get("couture-0-2pi");

    // Sur une carte uniforme, horizons et distances coïncident exactement.
    // Le désaccord résiduel vient du seuil : le CPU teste `e + eps < horizon`
    // alors que le shader teste `e - horizon >= -eps`. Les deux formes sont
    // algébriquement équivalentes mais pas bit-à-bit à la frontière.
    expect(constant.horizonErrorDeg.max).toBe(0);
    expect(constant.distanceErrorMeters.max).toBe(0);
    expect(constant.disagreements).toBeGreaterThan(0);

    // Interpolation, crête, repli et couture produisent des classifications
    // différentes ; c'est l'objet même de la qualification.
    expect(ramp.disagreements).toBeGreaterThan(0);
    expect(crest.disagreements).toBeGreaterThan(0);
    expect(invalid.disagreements).toBeGreaterThan(0);
    expect(invalid.disagreementsInInvalidSectors).toBeGreaterThan(0);
    expect(seam.disagreementsAtSeam).toBeGreaterThan(0);
  });

  it("produit des métriques finies sur un champ réaliste sans GPU", function () {
    const { maps } = realisticMaps(6);
    const results = maps.map((map, index) =>
      compareHorizonSamplers(map, { name: "champ-" + index }),
    );

    let total = 0;
    for (const entry of results) {
      total += entry.disagreements;
      expect(entry.comparedDirections).toBeGreaterThan(0);
      expect(Number.isFinite(entry.horizonErrorDeg.p95)).toBe(true);
      expect(Number.isFinite(entry.distanceErrorMeters.p95)).toBe(true);
    }
    expect(total).toBeGreaterThan(0);
  });

  it("conserve la règle de l'échantillonnage CPU (centres de secteurs)", function () {
    const count = 64;
    const elevations = Array.from({ length: count }, (_, i) => i * 0.001);
    const map = syntheticMap(
      "centres",
      elevations,
      Array.from({ length: count }, () => 1000.0),
    );

    const center = cpuHorizonAt(map, (10.5 / count) * 2.0 * Math.PI);
    expect(center.horizon).toBeCloseTo(elevations[10], 9);

    const boundary = cpuHorizonAt(map, (11.0 / count) * 2.0 * Math.PI);
    expect(boundary.horizon).toBeCloseTo(
      (elevations[10] + elevations[11]) / 2.0,
      9,
    );
  });

  it("expose la matrice des 5 causes pour l'alignement ADR-0014", function () {
    const scenarios = syntheticScenarios();
    const causes = new Set(scenarios.flatMap((map) => map.causes || []));
    for (const cause of FIVE_CAUSES) {
      expect(causes.has(cause)).toBe(true);
    }

    for (const map of scenarios) {
      const cpuSampler = createTerrainFirstHitSampler(map);
      const report = compareCpuToCandidate(map, cpuSampler, {
        name: map.name,
        causes: map.causes,
      });
      expect(report.comparedDirections).toBeGreaterThan(0);
      expect(report.disagreements).toBe(0);
      expect(report.distanceErrorMeters.max).toBe(0);
    }
  });
});
