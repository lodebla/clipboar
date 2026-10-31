import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Plugin } from "vite";
import { OCR_ASSET_DIR } from "../src/ocr-runtime/protocol";

/** Checked-in engine, worker and `tessdata_fast` models shared with the extension (`scripts/prepare-ocr-assets.mjs`). */
export const OCR_ASSET_SOURCE = "src-bex/assets/ocr";

/**
 * Exactly what the hidden OCR page loads (worker, external-WASM core, `ita`/`eng` models) plus the
 * license files that must ship with the engine and models. The browser worker needs the core's
 * `.wasm` sidecar next to `tesseract-core-lstm.wasm.js`; the Node-only `vendor/ocr-desktop` copies
 * are not used.
 */
export const OCR_RUNTIME_ASSETS = [
  "worker.min.js",
  "worker.min.js.LICENSE.txt",
  "tesseract-core-lstm.wasm.js",
  "tesseract-core-lstm.wasm",
  "eng.traineddata.gz",
  "ita.traineddata.gz",
  "CORE-LICENSE",
  "MODELS-LICENSE",
  "TESSERACT-LICENSE",
] as const;

/**
 * Emits the OCR runtime assets as `ocr/<name>` into the desktop UI build, so Tauri embeds them in
 * the binary and serves them from the app origin. Deterministic and offline: the files are copied
 * from the repository, never fetched, and keep their names (no content hash in the URL).
 */
export function ocrRuntimeAssets(root: string): Plugin {
  return {
    name: "ocr-runtime-assets",
    apply: "build",
    async generateBundle() {
      for (const name of OCR_RUNTIME_ASSETS) {
        this.emitFile({
          type: "asset",
          fileName: `${OCR_ASSET_DIR}/${name}`,
          source: await readFile(join(root, OCR_ASSET_SOURCE, name)),
        });
      }
    },
  };
}
