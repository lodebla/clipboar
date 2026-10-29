import { defineConfig } from "vite";
import { rendererConfig } from "./vite.extension.config";

export default defineConfig({
  ...rendererConfig,
  server: { host: "127.0.0.1", port: 9000 },
});
