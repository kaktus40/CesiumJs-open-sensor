import { defineConfig } from "@playwright/test";

const E2E_PORT = Number(process.env.PLAYWRIGHT_PORT || 5179);

export default defineConfig({
  testDir: ".",
  testMatch: "**/*.spec.js",
  // Render tests share the SwiftShader/Vulkan context. Running in series avoids
  // concurrent pixel readbacks returning a black framebuffer.
  workers: 1,
  use: {
    baseURL: `http://127.0.0.1:${E2E_PORT}`,
    browserName: "chromium",
    headless: true,
    launchOptions: {
      executablePath:
        process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || "/usr/bin/chromium",
      env: {
        ...process.env,
        XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME || "/tmp/pw-xdg-cfg",
        XDG_CACHE_HOME: process.env.XDG_CACHE_HOME || "/tmp/pw-xdg-cache",
      },
      args: [
        "--use-gl=angle",
        "--use-angle=swiftshader",
        "--enable-unsafe-webgpu",
        "--enable-features=Vulkan",
        "--use-vulkan=swiftshader",
        "--enable-unsafe-swiftshader",
        "--ignore-gpu-blocklist",
      ],
    },
  },
  webServer: {
    command: `PORT=${E2E_PORT} npm run start:prototype`,
    port: E2E_PORT,
    reuseExistingServer: !process.env.CI,
  },
});
