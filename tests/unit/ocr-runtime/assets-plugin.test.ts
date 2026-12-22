import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { OCR_ASSET_SOURCE, OCR_RUNTIME_ASSETS, ocrRuntimeAssets } from "../../../scripts/vite-ocr-assets";
import { OCR_ASSET_DIR, OCR_LANGUAGES } from "../../../src/ocr-runtime/protocol";
import { createOcrRuntime } from "../../../src/ocr-runtime/runtime";

const root = process.cwd();
const read = (path: string) => readFileSync(join(root, path), "utf8");

interface EmittedAsset {
  type: string;
  fileName: string;
  source: Uint8Array;
}

/** Runs the plugin's `generateBundle` against a recording `emitFile`. */
async function emittedAssets(): Promise<EmittedAsset[]> {
  const emitFile = vi.fn<(file: EmittedAsset) => string>(() => "reference");
  const plugin = ocrRuntimeAssets(root);
  const generateBundle = plugin.generateBundle as unknown as (
    this: { emitFile: typeof emitFile },
    ...args: unknown[]
  ) => Promise<void>;
  await generateBundle.call({ emitFile }, {}, {}, true);
  return emitFile.mock.calls.map(([file]) => file);
}

/** The URLs (relative to the page) the engine will request, as configured by the runtime. */
async function requestedEngineFiles(): Promise<string[]> {
  const requested: string[] = [];
  const runtime = createOcrRuntime({
    createWorker: async (_languages, _oem, options) => {
      const { workerPath = "", corePath = "", langPath = "" } = options;
      requested.push(workerPath, corePath, `${corePath.replace(/\.js$/u, "")}`);
      for (const language of OCR_LANGUAGES.split("+")) requested.push(`${langPath}/${language}.traineddata.gz`);
      throw new Error("recorded");
    },
    lstmOnly: 1,
    invoke: async () => undefined,
  });
  runtime.submit("ocr-probe", "data:image/png;base64,AA==");
  await vi.waitFor(() => expect(requested.length).toBeGreaterThan(0));
  return requested;
}

describe("ocr runtime asset packaging", () => {
  it("serves only the allow-listed runtime assets from the repository during development", async () => {
    type Middleware = (request: { url: string; method: string }, response: DevResponse, next: () => void) => void;
    interface DevResponse {
      statusCode: number;
      body?: Buffer | string;
      setHeader(name: string, value: unknown): void;
      end(body?: Buffer | string): void;
    }
    let middleware: Middleware | undefined;
    const plugin = ocrRuntimeAssets(root);
    const configureServer = plugin.configureServer as unknown as (server: unknown) => void;
    configureServer({ middlewares: { use: (handler: Middleware) => (middleware = handler) } });

    const request = (url: string) =>
      new Promise<{ status: number; body?: Buffer | string; passed: boolean }>((done) => {
        const response: DevResponse = {
          statusCode: 0,
          setHeader: () => undefined,
          end(body) {
            done({ status: this.statusCode, body, passed: false });
          },
        };
        middleware!({ url, method: "GET" }, response, () => done({ status: 0, passed: true }));
      });

    const served = await request(`/${OCR_ASSET_DIR}/worker.min.js?v=1`);
    expect(served.status).toBe(200);
    expect(Buffer.compare(served.body as Buffer, readFileSync(join(root, OCR_ASSET_SOURCE, "worker.min.js")))).toBe(0);
    expect((await request(`/${OCR_ASSET_DIR}/../../package.json`)).status).toBe(404);
    expect((await request(`/${OCR_ASSET_DIR}/unlisted.js`)).status).toBe(404);
    expect(await request("/tooltip.html")).toEqual({ status: 0, passed: true });
  });

  it("emits every runtime asset as ocr/<name> with the exact repository bytes", async () => {
    const emitted = await emittedAssets();
    expect(emitted.map((file) => file.fileName)).toEqual(OCR_RUNTIME_ASSETS.map((name) => `${OCR_ASSET_DIR}/${name}`));
    for (const [index, file] of emitted.entries()) {
      expect(file.type).toBe("asset");
      const original = readFileSync(join(root, OCR_ASSET_SOURCE, OCR_RUNTIME_ASSETS[index]));
      expect(original.length, file.fileName).toBeGreaterThan(0);
      expect(Buffer.from(file.source).equals(original), file.fileName).toBe(true);
    }
  });

  it("ships real binaries: the wasm core and gzip models", async () => {
    const bySuffix = new Map((await emittedAssets()).map((file) => [basename(file.fileName), Buffer.from(file.source)]));
    const magic = (name: string, length: number) => [...(bySuffix.get(name) ?? Buffer.alloc(0)).subarray(0, length)];
    expect(magic("tesseract-core-lstm.wasm", 4)).toEqual([0x00, 0x61, 0x73, 0x6d]);
    for (const model of ["eng.traineddata.gz", "ita.traineddata.gz"]) {
      expect(magic(model, 2), model).toEqual([0x1f, 0x8b]);
    }
  });

  it("covers every file the engine requests, all inside the ocr/ directory", async () => {
    const shipped = OCR_RUNTIME_ASSETS.map((name) => `${OCR_ASSET_DIR}/${name}`);
    const requested = await requestedEngineFiles();
    expect(requested.length).toBe(3 + OCR_LANGUAGES.split("+").length);
    for (const file of requested) expect(shipped, file).toContain(file);
  });

  it("ships the licenses of the engine, worker and models it embeds", () => {
    for (const license of ["worker.min.js.LICENSE.txt", "CORE-LICENSE", "MODELS-LICENSE", "TESSERACT-LICENSE"]) {
      expect(OCR_RUNTIME_ASSETS).toContain(license);
    }
  });

  it("copies from the checked-in extension assets, not the Node-only vendor directory", () => {
    expect(OCR_ASSET_SOURCE).toBe("src-bex/assets/ocr");
    for (const name of OCR_RUNTIME_ASSETS) expect(existsSync(join(root, OCR_ASSET_SOURCE, name)), name).toBe(true);
  });
});

describe("ocr page entry in the desktop UI build", () => {
  it("registers the ocr.html entry and the asset plugin", () => {
    const config = read("vite.desktop.config.ts");
    expect(config).toMatch(/ocr:\s*resolve\(\s*root\s*,\s*"ocr\.html"\s*\)/u);
    expect(config).toMatch(/ocrRuntimeAssets\(\s*root\s*\)/u);
  });

  it("ocr.html loads only the module entry, with no inline script and no remote URL", () => {
    const html = read("ocr.html");
    const scripts = [...html.matchAll(/<script\b[^>]*>/giu)].map((match) => match[0]);
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toMatch(/type="module"/u);
    expect(scripts[0]).toMatch(/src="\/src\/ocr-runtime\/ocr-worker\.ts"/u);
    expect(html.replace(/<script\b[^>]*><\/script>/giu, "")).not.toMatch(/<script|https?:\/\/|\bon[a-z]+\s*=/iu);
    expect(read("src/ocr-runtime/ocr-worker.ts")).toContain("createOcrRuntime");
  });
});
