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
 * Emits the fixed OCR runtime assets into the desktop UI build and serves those same paths from
 * the checked-in repository files during Vite development. No engine or model is downloaded.
 */
const OCR_ASSET_PREFIX = `/${OCR_ASSET_DIR}/`;
const OCR_RUNTIME_ASSET_NAMES = new Set<string>(OCR_RUNTIME_ASSETS);

function contentType(name: string): string {
  if (name.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (name.endsWith(".wasm")) return "application/wasm";
  if (name.endsWith(".gz")) return "application/gzip";
  return "text/plain; charset=utf-8";
}

export function ocrRuntimeAssets(root: string): Plugin {
  return {
    name: "ocr-runtime-assets",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const pathname = request.url?.split("?", 1)[0];
        if (!pathname?.startsWith(OCR_ASSET_PREFIX)) {
          next();
          return;
        }

        const name = pathname.slice(OCR_ASSET_PREFIX.length);
        if (!OCR_RUNTIME_ASSET_NAMES.has(name)) {
          response.statusCode = 404;
          response.end("Not found");
          return;
        }
        if (request.method !== "GET" && request.method !== "HEAD") {
          response.statusCode = 405;
          response.setHeader("Allow", "GET, HEAD");
          response.end();
          return;
        }

        void readFile(join(root, OCR_ASSET_SOURCE, name)).then(
          (content) => {
            response.statusCode = 200;
            response.setHeader("Content-Type", contentType(name));
            response.setHeader("Content-Length", content.byteLength);
            if (request.method === "HEAD") {
              response.end();
            } else {
              response.end(content);
            }
          },
          (error: Error) => next(error),
        );
      });
    },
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
