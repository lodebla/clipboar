import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/integration/desktop",
  testMatch: "windows-paste-smoke.test.ts",
  globalSetup: "./tests/e2e-desktop/global-setup.ts",
  outputDir: ".artifacts/windows-paste/playwright",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  retries: 0,
  workers: 1,
  reporter: [["list"]],
});
