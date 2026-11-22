import { defineConfig } from "vite";
import path from "path";
import fs from "fs";

const projectRoot = path.resolve(__dirname);

export default defineConfig({
  server: {
    port: 5173,
    host: true,
    fs: {
      allow: [
        projectRoot,
        path.join(projectRoot, "node_modules/cesium/Build/Cesium"),
      ],
    },
    configureServer: (server) => {
      // Servir les assets statiques de Cesium (shaders, textures, etc.)
      server.middlewares.use("/Assets/", (req, res, next) => {
        const urlPath = req.url.replace(/^\/Assets\//, "");
        const filePath = path.join(
          projectRoot,
          "node_modules/cesium/Build/Cesium/Assets",
          urlPath,
        );
        if (fs.existsSync(filePath)) {
          res.sendFile(filePath);
        } else {
          res.status(404).end();
        }
      });

      // Rediriger la racine vers le prototype minimal
      server.middlewares.use((req, res, next) => {
        if (req.url === "/") {
          res.writeHead(302, { Location: "/prototype/minimal.html" });
          res.end();
          return;
        }
        next();
      });
    },
  },
  resolve: {
    alias: {
      src: path.resolve(projectRoot, "src"),
    },
  },
  build: {
    outDir: "dist/prototype",
    emptyOutDir: true,
  },
});
