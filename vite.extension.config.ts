import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin, type UserConfig } from "vite";
import preact from "@preact/preset-vite";

const root = dirname(fileURLToPath(import.meta.url));
const entries = ["tooltip", "armory", "settings", "first-run"];

/** Shared renderer settings also used by the desktop's multipage build. */
export const rendererConfig: UserConfig = {
  root,
  base: "./",
  publicDir: false,
  plugins: [preact()],
  resolve: {
    alias: {
      src: resolve(root, "src"),
      "src-bex": resolve(root, "src-bex"),
      "src-electron": resolve(root, "src-electron"),
      "react/jsx-runtime": "preact/jsx-runtime",
      "react/jsx-dev-runtime": "preact/jsx-dev-runtime",
    },
    dedupe: ["preact"],
  },
  esbuild: {
    jsx: "automatic",
    jsxImportSource: "preact",
  },
};

export const rendererEntries = Object.fromEntries(
  entries.map((entry) => [entry, resolve(root, `${entry}.html`)]),
);

/** The installed extension popup URL is a public contract, unlike its source filename. */
function extensionPopupEntry(): Plugin {
  return {
    name: "extension-popup-entry",
    enforce: "post",
    generateBundle(_options, bundle) {
      const popup = bundle["popup.html"];
      if (!popup || popup.type !== "asset") {
        this.error("The extension build did not emit popup.html");
      }
      delete bundle["popup.html"];
      popup.fileName = "index.html";
      bundle["index.html"] = popup;
    },
  };
}

export default defineConfig(({ mode }) => {
  const target = mode === "firefox" ? "firefox" : "chrome";
  return {
    ...rendererConfig,
    plugins: [...(rendererConfig.plugins ?? []), extensionPopupEntry()],
    build: {
      outDir: resolve(root, "dist", `bex-${target}`, "www"),
      emptyOutDir: true,
      target: target === "firefox" ? "firefox109" : "chrome100",
      rollupOptions: { input: resolve(root, "popup.html") },
    },
  };
});
