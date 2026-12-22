import type { Worker as TesseractWorker, WorkerOptions } from "tesseract.js";
import {
  OCR_ASSET_DIR,
  OCR_BACKOFF_MS,
  OCR_COMPLETE_COMMAND,
  OCR_HEARTBEAT_MS,
  OCR_LANGUAGES,
  OCR_TEXT_LIMIT,
  type OcrReply,
} from "./protocol";

/** Everything the runtime needs from tesseract.js and the Tauri bridge, injected so tests need no webview. */
export interface OcrRuntimeDeps {
  createWorker(langs: string, oem: number, options: Partial<WorkerOptions>): Promise<TesseractWorker>;
  /** `OEM.LSTM_ONLY`. */
  lstmOnly: number;
  invoke(command: string, args: { jobId: string; replyJson: string }): Promise<unknown>;
}

export interface OcrRuntime {
  /**
   * Recognizes `image` (a `data:image/…` URL) for `jobId`. Returns nothing: the verdict
   * (heartbeats, then a result or a failure) is reported through `ocr_complete`.
   */
  submit(jobId: unknown, image: unknown): void;
  /** Terminates the engine; called when the page unloads. */
  dispose(): void;
}

const FAILURE: OcrReply = { kind: "failure" };
const HEARTBEAT: OcrReply = { kind: "heartbeat" };

/** Local engine, worker and models only: no remote URL, no Blob worker, no persistent model cache. */
function engineOptions(): Partial<WorkerOptions> {
  return {
    workerPath: `${OCR_ASSET_DIR}/worker.min.js`,
    corePath: `${OCR_ASSET_DIR}/tesseract-core-lstm.wasm.js`,
    langPath: OCR_ASSET_DIR,
    workerBlobURL: false,
    cacheMethod: "none",
    gzip: true,
    errorHandler: () => {},
  };
}

/**
 * Rust accepts at most `OCR_TEXT_LIMIT` UTF-16 units. Longer text is cut exactly like the history
 * queue normalizes OCR text (collapse whitespace, trim, cap, never split a surrogate pair), so a
 * text-dense image still yields its leading text instead of being refused.
 */
function fitToWireLimit(text: string): string {
  if (text.length <= OCR_TEXT_LIMIT) return text;
  let fitted = text.replace(/\s+/gu, " ").trim().slice(0, OCR_TEXT_LIMIT);
  const last = fitted.charCodeAt(fitted.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) fitted = fitted.slice(0, -1);
  return fitted;
}

export function createOcrRuntime(deps: OcrRuntimeDeps): OcrRuntime {
  let engine: Promise<TesseractWorker> | null = null;
  let retryAfter = 0;
  let active: string | null = null;

  /** The only way out of the page. Rejections mean the broker refused a stale reply; nobody to tell. */
  const report = async (jobId: string, reply: OcrReply): Promise<void> => {
    try {
      await deps.invoke(OCR_COMPLETE_COMMAND, { jobId, replyJson: JSON.stringify(reply) });
    } catch {
      // Intentionally silent: reports carry no content worth logging on failure.
    }
  };

  const acquireEngine = (): Promise<TesseractWorker> => {
    if (Date.now() < retryAfter) return Promise.reject(new Error("OCR_BACKOFF"));
    engine ??= deps.createWorker(OCR_LANGUAGES, deps.lstmOnly, engineOptions()).catch(() => {
      // A failed initialization is never cached: drop it, back off, then start fresh.
      engine = null;
      retryAfter = Date.now() + OCR_BACKOFF_MS;
      throw new Error("OCR_FAILED");
    });
    return engine;
  };

  const recognize = async (image: string): Promise<OcrReply> => {
    const worker = await acquireEngine();
    const result = await worker.recognize(image, {}, { text: true });
    const text: unknown = result.data.text;
    return typeof text === "string" ? { kind: "result", text: fitToWireLimit(text) } : FAILURE;
  };

  const run = async (jobId: string, image: string): Promise<void> => {
    const heartbeat = setInterval(() => void report(jobId, HEARTBEAT), OCR_HEARTBEAT_MS);
    let reply: OcrReply;
    try {
      reply = await recognize(image);
    } catch {
      reply = FAILURE;
    } finally {
      clearInterval(heartbeat);
      active = null;
    }
    await report(jobId, reply);
  };

  return {
    submit(jobId, image) {
      // Without a job id there is nothing to report against; Rust only sends non-empty ids.
      if (typeof jobId !== "string" || jobId === "") return;
      // Rust serializes jobs. A second job while one runs is refused without disturbing the first.
      if (active !== null || typeof image !== "string" || !image.startsWith("data:image/")) {
        void report(jobId, FAILURE);
        return;
      }
      active = jobId;
      void run(jobId, image);
    },
    dispose() {
      const current = engine;
      engine = null;
      void current?.then((worker) => worker.terminate()).catch(() => undefined);
    },
  };
}
