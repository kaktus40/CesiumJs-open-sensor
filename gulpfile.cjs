const fs = require("node:fs");
const path = require("node:path");
const { series } = require("gulp");
const esbuild = require("esbuild");

function build() {
  return esbuild
    .build({
      entryPoints: ["src/index.js"],
      bundle: true,
      outfile: "dist/open-sensor.js",
      format: "esm",
      platform: "browser",
      external: ["cesium"],
      sourcemap: true,
      minify: false,
    })
    .then(() => {
      fs.copyFileSync(
        path.join(__dirname, "types", "open-sensor.d.ts"),
        path.join(__dirname, "dist", "open-sensor.d.ts"),
      );
      console.log(
        "Built dist/open-sensor.js and dist/open-sensor.d.ts successfully.",
      );
    });
}

exports.default = series(build);
exports.build = series(build);
