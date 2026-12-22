//! Hidden OCR webview engine: [`desktop_contracts::ports::OcrEngine`] over a hidden `ocr-runtime`
//! window, plus the private completion sink behind the `ocr_complete` command.
//!
//! # Data flow
//!
//! 1. [`OcrBroker::recognize`](desktop_contracts::ports::OcrEngine::recognize) checks the language
//!    (`ita+eng` only) and the image (PNG/JPEG/WebP/GIF/BMP signature, at most 64 MiB), then takes
//!    its turn: one job at a time, callers in arrival order.
//! 2. It creates the hidden window on first use (`ocr.html`, the `ocr` entry of the desktop UI
//!    build, registered under the fixed label `ocr-runtime`) and waits for the page to load.
//! 3. It evaluates the one script it ever sends,
//!    `window.__ocrRuntime.submit("<job>", "data:image/…;base64,…")`.
//! 4. The page runs tesseract.js (web worker, wasm core and the `ita`/`eng` models are embedded in
//!    the binary and served from the app protocol under `ocr/`) and answers only through the
//!    `ocr_complete` command: `heartbeat`, `result` or `failure`. `crate::ipc` verifies the caller
//!    is the registered OCR window and forwards to [`OcrCompletionSink::complete`] with the
//!    window generation.
//!
//! The reply is accepted only from the current window generation for the pending job id.
//!
//! # Lifecycle
//!
//! The recognizer is a port of `src-electron/ocr/recognizer.ts` and the BEX offscreen runtime:
//! a warm window is reused (the page caches its engine) and destroyed after [`OCR_IDLE`]; a job
//! fails with `OCR_TIMEOUT` after [`OCR_JOB_TIMEOUT`] without a heartbeat (and after
//! [`OCR_JOB_CEILING`] regardless); a worker failure or a crashed window starts a
//! [`OCR_BACKOFF`] pause during which jobs fail with `OCR_BACKOFF`; dropping the `recognize`
//! future (the queue's timeout or stop) destroys the window so a stuck engine cannot outlive the
//! job. [`OcrBroker::shutdown`] is permanent.
//!
//! Only [`webview`] touches a native webview; everything else runs against the
//! [`OcrWindowHost`] seam and is unit-tested with in-memory fakes.
mod broker;
mod image;
mod webview;
mod window;

pub use self::broker::Broker;
pub use self::image::{ImageFormat, MAX_IMAGE_BYTES};
pub use self::webview::{OCR_ROUTE, TauriOcrHost};
pub use self::window::{LostCallback, OcrWindow, OcrWindowHost, WindowError};

use crate::registry::WindowRegistry;
use std::sync::Arc;
use std::time::Duration;
use tauri::AppHandle;

/// The language set of the worker page (`ita+eng`, as in `src-bex/ocr-offscreen.ts`) and the only
/// `language` the broker accepts: the engine and its models are fixed at build time.
pub const OCR_LANGUAGES: &str = "ita+eng";

/// A job fails with `OCR_TIMEOUT` after this long without a sign of life: the oracle's
/// `OCR_JOB_TIMEOUT_MS`. Each worker heartbeat (every 20 s) re-arms it.
pub const OCR_JOB_TIMEOUT: Duration = Duration::from_secs(120);

/// Hard bound on one job. Heartbeats prove the page is alive, not that the engine progresses, so
/// a job that keeps heartbeating still ends after this long.
pub const OCR_JOB_CEILING: Duration = Duration::from_secs(600);

/// Pause after a failed or crashed runtime (`recognizer.ts` `BACKOFF_MS`).
pub const OCR_BACKOFF: Duration = Duration::from_secs(1);

/// A warm window without a job for this long is destroyed (`OCR_IDLE_MS` in `ocr-queue.ts`).
pub const OCR_IDLE: Duration = Duration::from_secs(30);

/// How long the window may take to be created and to finish loading its page (the 10 s
/// `OCR_UNAVAILABLE` connect timeout of the BEX offscreen document).
pub const OCR_LOAD_TIMEOUT: Duration = Duration::from_secs(10);

/// Longest accepted recognized text in UTF-16 code units (`CLIP_FIELD_LIMITS.ocrText`).
pub const OCR_RESULT_LIMIT: usize = 20_000;

/// The `DesktopError` codes the engine returns. Messages are static: they never contain image
/// bytes or recognized text.
pub mod code {
    /// The runtime reported a failure, closed, or refused the job.
    pub const FAILED: &str = "OCR_FAILED";
    /// The engine was shut down.
    pub const STOPPED: &str = "OCR_STOPPED";
    /// A recent failure paused the engine; retry after the backoff.
    pub const BACKOFF: &str = "OCR_BACKOFF";
    /// The job produced no sign of life in time, or ran past the ceiling.
    pub const TIMEOUT: &str = "OCR_TIMEOUT";
    /// The hidden window could not be created or did not finish loading.
    pub const UNAVAILABLE: &str = "OCR_UNAVAILABLE";
    /// The image is empty, oversized or not a supported raster format.
    pub const INVALID_IMAGE: &str = "OCR_INVALID_IMAGE";
    /// The language is not the built-in `ita+eng` set.
    pub const UNSUPPORTED_LANGUAGE: &str = "OCR_UNSUPPORTED_LANGUAGE";
}

/// The production broker: jobs run in a hidden Tauri window.
///
/// Build one with [`OcrBroker::new`], share it as `Arc<dyn OcrEngine>` (the services' OCR queue)
/// and as `Arc<dyn OcrCompletionSink>` (the `ocr_complete` command), and call
/// [`OcrBroker::shutdown`] when the app exits.
pub type OcrBroker = Broker<TauriOcrHost>;

impl OcrBroker {
    /// A broker whose hidden window is built on `app` and registered in `registry`.
    pub fn new(app: AppHandle, registry: Arc<WindowRegistry>) -> Self {
        Self::with_host(TauriOcrHost::new(app, registry))
    }
}
