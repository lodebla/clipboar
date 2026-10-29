import { defineConfig } from "vitest/config";
import { resolve } from "path";

export default defineConfig({
  esbuild: { jsx: "automatic", jsxImportSource: "preact" },
  resolve: {
    alias: {
      src: resolve(__dirname, "src"),
      "react/jsx-runtime": "preact/jsx-runtime",
      "react/jsx-dev-runtime": "preact/jsx-dev-runtime",
    },
  },
  test: {
    globals: true,
    environment: "happy-dom",
    // Repository suites fsync every commit: under a loaded disk the 5 s default
    // times out on I/O, not on logic.
    testTimeout: 20_000,
    // Bound the fsync/KDF-heavy suites and real host processes on 4-core / 8 GiB dev boxes.
    // More forks exhaust RAM and can starve worker startup, not just individual tests.
    maxWorkers: 2,
    globalSetup: ["tests/setup/build-native-host.ts"],
    setupFiles: ["tests/setup/isolate-native-host.ts"],
    include: [
      "tests/unit/**/*.test.{ts,tsx}",
      "tests/integration/native-host/**/*.test.ts",
      "tests/integration/electron/**/*.test.ts",
      "tests/windows/**/*.test.ts",
      "tests/security/**/*.test.ts",
    ],
    // Real Windows paste smoke runs under Playwright (playwright.windows-paste.config.ts).
    exclude: ["**/node_modules/**", "tests/integration/electron/windows-paste-smoke.test.ts"],
    coverage: {
      provider: "v8",
      include: ["src/shared/**", "src/composables/**", "src/stores/**"],
    },
  },
});
