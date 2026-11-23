import {
  buildDatasets,
  buildReport,
  ORACLE_TOLERANCE,
} from "../scripts/tiles3d-cpu-oracle.mjs";

// Oracle measure-only de l'ADR-0015 : les jeux et les distances CPU doivent
// être reproductibles pour que le futur chemin GPU soit comparable.

describe("Oracle CPU du sampler 3D Tiles", function () {
  it("produit des jeux déterministes et des distances exploitables", function () {
    const first = buildDatasets();
    const second = buildDatasets();

    expect(first.length).toBe(3);
    expect(ORACLE_TOLERANCE.relative).toBe(1e-5);

    for (let i = 0; i < first.length; i++) {
      const dataset = first[i];
      expect(dataset.inputHash).toBe(second[i].inputHash);
      expect(dataset.rayCount).toBe(2048);
      expect(dataset.proxyCount).toBeGreaterThan(0);
      expect(dataset.insertionOrder.length).toBe(dataset.proxyCount);
      expect(dataset.summary.hits).toBeGreaterThan(0);
      expect(dataset.expectedDistances.length).toBe(dataset.rayCount);
      for (const distance of dataset.expectedDistances) {
        expect(distance === null || Number.isFinite(distance)).toBe(true);
      }
    }
  });

  it("archive un rapport complet avec les trois jeux", function () {
    const report = buildReport();
    expect(report.datasets.length).toBe(3);
    expect(report.summary.rayCount).toBe(6144);
    expect(report.summary.hitCount).toBeGreaterThan(0);
    expect(report.summary.nullCount).toBeGreaterThan(0);
    expect(report.methodology.includes("CPU")).toBe(true);
  });
});
