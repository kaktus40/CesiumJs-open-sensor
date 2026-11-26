import { octDecode, octEncode } from "../src/gpu/OctahedralMapping.js";

describe("OctahedralMapping", function () {
  it("round-trips unit directions across all octants, poles, and equator within 1e-5", function () {
    const directions = [
      [0, 0, 1],
      [0, 0, -1],
      [1, 0, 0],
      [-1, 0, 0],
      [0, 1, 0],
      [0, -1, 0],
      [1, 1, 1],
      [-1, 1, 1],
      [1, -1, 1],
      [-1, -1, 1],
      [1, 1, -1],
      [-1, 1, -1],
      [1, -1, -1],
      [-1, -1, -1],
      [0.37, -0.82, 0.43],
      [-0.61, 0.12, -0.78],
    ];

    const uv = new Float32Array(2);
    const out = new Float32Array(3);

    for (let i = 0; i < directions.length; i++) {
      const [rx, ry, rz] = directions[i];
      const len = Math.hypot(rx, ry, rz);
      const nx = rx / len;
      const ny = ry / len;
      const nz = rz / len;

      octEncode(nx, ny, nz, uv);
      expect(uv[0]).toBeLessThanOrEqual(1.0);
      expect(uv[1]).toBeLessThanOrEqual(1.0);

      octDecode(uv[0], uv[1], out);
      const err = Math.hypot(out[0] - nx, out[1] - ny, out[2] - nz);
      expect(err).toBeLessThan(1e-5);
    }
  });
});
