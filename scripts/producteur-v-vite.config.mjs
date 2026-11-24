import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "vite";
import configurationProjet from "../vite.config.js";

// Configuration Vite dédiée aux bancs measure-only du producteur de V.
// Vite 7 réécrit le build UMD de Cesium en lui ajoutant un `import` HMR ; la
// balise `<script>` historique du prototype est classique, d'où une erreur
// « Cannot use import statement outside a module » et l'absence de
// `window.Cesium`. Le plugin ci-dessous sert ce fichier exactement tel qu'il
// est sur disque. Le reste de la configuration du projet est conservé.
// Sous Vite 7, `configureServer` est un hook de plugin : la clé historique
// `server.configureServer` du projet n'est plus appelée.

const racine = process.cwd();
const scriptCesium = path.join(
  racine,
  "node_modules/cesium/Build/Cesium/Cesium.js",
);
const base =
  typeof configurationProjet === "function"
    ? configurationProjet({ command: "serve", mode: "development" })
    : configurationProjet;

export default defineConfig({
  ...base,
  plugins: [
    ...(base.plugins || []),
    {
      name: "producteur-v-cesium-umd-brut",
      configureServer: (serveur) => {
        serveur.middlewares.use(
          "/node_modules/cesium/Build/Cesium/Cesium.js",
          (_requete, reponse) => {
            reponse.setHeader("Content-Type", "text/javascript; charset=utf-8");
            fs.createReadStream(scriptCesium).pipe(reponse);
          },
        );
      },
    },
  ],
});
