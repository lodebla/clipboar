use crate::ocr_contract::OcrCompletionSink;
use crate::registry::WindowRegistry;
use desktop_contracts::DesktopError;
use desktop_services::invoke::{Dispatcher, SetupDispatcher};
use std::sync::{Arc, PoisonError, RwLock};

/// Code of the error a command returns while the runtime it needs is not
/// installed (before first-run finished, or after shutdown began).
pub const RUNTIME_UNAVAILABLE: &str = "RUNTIME_UNAVAILABLE";

pub(super) fn runtime_unavailable() -> DesktopError {
    DesktopError::new(RUNTIME_UNAVAILABLE, "The desktop runtime is not available")
}

/// What the command layer serves requests with, managed by Tauri as `Arc<AppState>`.
///
/// The slots follow the application lifecycle and are filled and cleared by the
/// shell that owns the lifecycle; the command layer only reads them, per call, so
/// a slot swapped at any time takes effect on the next command:
///
/// * [`AppState::set_setup`]: the first-run Phase A dispatcher. Present only while
///   the profile choice is pending; the profile-setup window can reach nothing
///   but this.
/// * [`AppState::set_dispatcher`]: the runtime dispatcher of the running desktop
///   (Phase B). The overlays and the settings window are served by it only.
/// * [`AppState::set_ocr_sink`]: where the OCR window's `ocr_complete` replies go.
///
/// The registry is the same one the window factory registers windows in: a window
/// that is not registered (or was replaced by a newer generation) is no caller.
pub struct AppState {
    registry: Arc<WindowRegistry>,
    dispatcher: RwLock<Option<Arc<Dispatcher>>>,
    setup: RwLock<Option<Arc<SetupDispatcher>>>,
    ocr_sink: RwLock<Option<Arc<dyn OcrCompletionSink>>>,
}

fn read<T: Clone>(slot: &RwLock<Option<T>>) -> Option<T> {
    // A slot only holds an `Option<Arc<..>>`: a panic elsewhere cannot leave it
    // half-written, so a poisoned lock is safe to keep using.
    slot.read().unwrap_or_else(PoisonError::into_inner).clone()
}

fn write<T>(slot: &RwLock<Option<T>>, value: Option<T>) {
    *slot.write().unwrap_or_else(PoisonError::into_inner) = value;
}

impl AppState {
    /// Empty state over the registry the window factory registers windows in.
    pub fn new(registry: Arc<WindowRegistry>) -> Self {
        Self {
            registry,
            dispatcher: RwLock::new(None),
            setup: RwLock::new(None),
            ocr_sink: RwLock::new(None),
        }
    }

    /// The registry that identifies callers.
    pub fn registry(&self) -> &Arc<WindowRegistry> {
        &self.registry
    }

    /// Installs (or, with `None`, removes) the runtime dispatcher.
    pub fn set_dispatcher(&self, dispatcher: Option<Arc<Dispatcher>>) {
        write(&self.dispatcher, dispatcher);
    }

    /// The runtime dispatcher, if installed.
    pub fn dispatcher(&self) -> Option<Arc<Dispatcher>> {
        read(&self.dispatcher)
    }

    /// Installs (or, with `None`, removes) the first-run setup dispatcher.
    pub fn set_setup(&self, setup: Option<Arc<SetupDispatcher>>) {
        write(&self.setup, setup);
    }

    /// The first-run setup dispatcher, present only during Phase A.
    pub fn setup(&self) -> Option<Arc<SetupDispatcher>> {
        read(&self.setup)
    }

    /// Installs (or, with `None`, removes) the receiver of OCR window replies.
    pub fn set_ocr_sink(&self, sink: Option<Arc<dyn OcrCompletionSink>>) {
        write(&self.ocr_sink, sink);
    }

    /// The receiver of OCR window replies, if installed.
    pub fn ocr_sink(&self) -> Option<Arc<dyn OcrCompletionSink>> {
        read(&self.ocr_sink)
    }
}
