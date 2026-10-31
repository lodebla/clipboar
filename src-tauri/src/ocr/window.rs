//! The seam between the job state machine ([`super::core`]) and the native webview.
//!
//! Everything platform-specific lives behind these two traits, so the broker's logic is
//! unit-tested against in-memory fakes and only the thin Tauri adapter
//! ([`super::webview`]) needs runtime verification.
use async_trait::async_trait;
use std::sync::Arc;

/// A native window operation failed. The reason is a static string: errors from this layer never
/// carry job data (image bytes, recognized text) or paths.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WindowError(pub &'static str);

/// Reports that the native window with the given registry generation is gone, whoever destroyed it
/// (crash, OS, or the broker itself). May run on any thread, including the UI thread.
pub type LostCallback = Arc<dyn Fn(u64) + Send + Sync>;

/// One live hidden `ocr-runtime` page.
///
/// Methods must not call back into the broker synchronously except through the
/// [`LostCallback`] the window was opened with.
#[async_trait]
pub trait OcrWindow: Send + Sync {
    /// The registry generation this window was registered with.
    fn generation(&self) -> u64;

    /// Resolves once the local worker page finished loading (and fails if the window is destroyed
    /// first). Calling it again after the page loaded resolves immediately.
    async fn loaded(&self) -> Result<(), WindowError>;

    /// Evaluates `script` in the page. Exceptions thrown by the script are not reported.
    fn eval(&self, script: String) -> Result<(), WindowError>;

    /// Destroys the native window and unregisters its identity. Idempotent; never blocks.
    fn destroy(&self);
}

/// Creates hidden `ocr-runtime` windows.
#[async_trait]
pub trait OcrWindowHost: Send + Sync {
    /// Creates, registers and starts loading a new window. `lost` is called once with the window's
    /// generation when the native window is destroyed.
    async fn open(&self, lost: LostCallback) -> Result<Arc<dyn OcrWindow>, WindowError>;
}
