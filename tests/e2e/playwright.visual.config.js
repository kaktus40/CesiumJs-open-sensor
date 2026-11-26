import { defineConfig } from "@playwright/test";

// Configuration dédiée aux captures de validation visuelle humaine. Elle ne
// remplace pas la suite e2e : elle produit des images à examiner, sans
// assertion de pixels ni dépendance à un délai fixe.
export default defineConfig({
  testDir: ".",
  testMatch: "**/visual-validation.capture.js",
  workers: 1,
  reporter: "list",
  projects: [
    {
      name: "chromium",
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
    },
    {
      name: "firefox",
      use: {
        baseURL: "http://127.0.0.1:5173",
        browserName: "firefox",
        headless: true,
        launchOptions: process.env.PLAYWRIGHT_FIREFOX_EXECUTABLE
          ? { executablePath: process.env.PLAYWRIGHT_FIREFOX_EXECUTABLE }
          : {},
      },
    },
  ],
  webServer: {
    command: "npm run start:prototype",
    port: 5173,
    reuseExistingServer: !process.env.CI,
  },
});
