import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 30000,
  retries: 0,
  use: {
    headless: process.env.PLAYWRIGHT_HEADLESS === "1",
    viewport: { width: 1280, height: 720 },
    actionTimeout: 10000,
  },
  workers: 1,
  reporter: [["list"], ["html", { open: "never" }]],
});
