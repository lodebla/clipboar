import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/integration/electron",
  testMatch: "windows-paste-smoke.test.ts",
  outputDir: "/tmp/klipboard-task6-windows-paste-results",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  retries: 0,
  workers: 1,
  reporter: [["list"]],
});
