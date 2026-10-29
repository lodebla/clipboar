import { resolve } from "node:path";
import { defineConfig } from "vite";
import { rendererConfig, rendererEntries } from "./vite.extension.config";

export default defineConfig({
  ...rendererConfig,
  build: {
    outDir: resolve(rendererConfig.root!, "dist", "desktop-ui"),
    emptyOutDir: true,
    target: "chrome142",
    rollupOptions: { input: rendererEntries },
  },
});
