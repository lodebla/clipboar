import { defineConfig } from "@playwright/test";
import { join } from "node:path";
import { REPO_ROOT } from "./tests/e2e-desktop/paths";

const runId = `${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${process.pid}`;
const artifactRoot = join(REPO_ROOT, ".artifacts", "browser-qa", "desktop-e2e", runId);
process.env.CLIPBOARD_DESKTOP_E2E_ARTIFACT_ROOT = artifactRoot;

export default defineConfig({
  testDir: "./tests/e2e-desktop",
  testMatch: "**/*.spec.ts",
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [
    ["list"],
    ["json", { outputFile: join(artifactRoot, "results.json") }],
  ],
  outputDir: join(artifactRoot, "playwright"),
  globalSetup: "./tests/e2e-desktop/global-setup.ts",
});
