import { defineConfig } from "@playwright/test";

/**
 * Desktop (Electron) E2E suite. Runs the built Vite/esbuild Electron app with the
 * E2E harness enabled (`CLIPBOARD_DESKTOP_E2E=1`), an isolated userData
 * directory per test, and a deterministic fake paste target so Windows
 * overlay/paste behavior is exercised from Linux. Electron tests share the
 * X display and system clipboard, so they never run in parallel.
 */
export default defineConfig({
  testDir: "./tests/e2e-electron",
  testMatch: "**/*.spec.ts",
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: "list",
  globalSetup: "./tests/e2e-electron/global-setup.ts",
  projects: [{ name: "electron" }],
});
