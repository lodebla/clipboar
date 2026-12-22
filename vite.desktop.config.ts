import { resolve } from "node:path";
import { defineConfig } from "vite";
import { ocrRuntimeAssets } from "./scripts/vite-ocr-assets";
import { rendererConfig, rendererEntries } from "./vite.extension.config";

const root = rendererConfig.root!;

export default defineConfig({
  ...rendererConfig,
  plugins: [...(rendererConfig.plugins ?? []), ocrRuntimeAssets(root)],
  build: {
    outDir: resolve(root, "dist", "desktop-ui"),
    emptyOutDir: true,
    // WebView2 (Chromium) on Windows and WebKitGTK on Linux run these pages.
    target: ["chrome120", "safari17"],
    sourcemap: false,
    // `ocr.html` is the hidden OCR runtime page, not a user surface; its assets ship under `ocr/`.
    rollupOptions: { input: { ...rendererEntries, ocr: resolve(root, "ocr.html") } },
  },
});
