import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: "**/*.spec.js",
  // Les tests de rendu partagent le contexte SwiftShader. Les exécuter en
  // série évite qu'une lecture de pixels concurrente retourne un framebuffer
  // noir alors que le cône est correctement rendu.
  workers: 1,
  use: {
    baseURL: "http://127.0.0.1:5173",
    browserName: "chromium",
    headless: true,
    launchOptions: {
      executablePath:
        process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || "/usr/bin/chromium",
      args: ["--use-gl=angle", "--use-angle=swiftshader"],
    },
  },
  webServer: {
    command: "npm run start:prototype",
    port: 5173,
    reuseExistingServer: !process.env.CI,
  },
});
