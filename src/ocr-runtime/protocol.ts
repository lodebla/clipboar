/**
 * Wire contract between the hidden `ocr-runtime` page and the Rust broker
 * (`src-tauri/src/ocr`). Every constant here has a Rust twin; `tests/unit/ocr-runtime/contract.test.ts`
 * fails when the two sides drift apart.
 */

/** The only Tauri command the page may call (private; never part of the public facade). */
export const OCR_COMPLETE_COMMAND = "ocr_complete";

/** Frozen global that Rust calls through `WebviewWindow::eval` once the page has loaded. */
export const OCR_RUNTIME_GLOBAL = "__ocrRuntime";

/** Tesseract language set; Rust refuses any other language (`OCR_LANGUAGES`). */
export const OCR_LANGUAGES = "ita+eng";

/** Same-origin directory the engine, worker and models are served from (`ocr/` in the desktop UI build). */
export const OCR_ASSET_DIR = "ocr";

/** Heartbeat period while a job is running (`src-bex/ocr-offscreen.ts`). */
export const OCR_HEARTBEAT_MS = 20_000;

/** Pause after a failed engine initialization (`src-bex/ocr-offscreen.ts`, `src-electron/ocr/recognition-worker.cjs`). */
export const OCR_BACKOFF_MS = 1_000;

/** Longest result Rust accepts, in UTF-16 units (`CLIP_FIELD_LIMITS.ocrText`). */
export const OCR_TEXT_LIMIT = 20_000;

/** What the page reports for a job, serialized as the `replyJson` argument of `ocr_complete`. */
export type OcrReply =
  | { kind: "heartbeat" }
  | { kind: "result"; text: string }
  | { kind: "failure" };
