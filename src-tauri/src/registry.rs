//! Immutable window identity registry.
//!
//! Every application window is created by the shell with a fixed label and a
//! trusted route. The registry is the single source of truth the IPC layer uses
//! to derive a caller's [`Surface`] from the native window label (never from
//! renderer-supplied data) and the event hub uses to find the live regular
//! windows to broadcast to.
use desktop_contracts::Surface;
use std::collections::HashMap;
use std::sync::RwLock;
use std::sync::atomic::{AtomicU64, Ordering};

pub const LABEL_TOOLTIP: &str = "tooltip";
pub const LABEL_ARMORY: &str = "armory";
pub const LABEL_SETTINGS: &str = "settings";
pub const LABEL_PROFILE_SETUP: &str = "profile-setup";
pub const LABEL_OCR_RUNTIME: &str = "ocr-runtime";

/// The surface a fixed window label belongs to.
pub fn surface_for_label(label: &str) -> Option<Surface> {
    match label {
        LABEL_TOOLTIP => Some(Surface::Tooltip),
        LABEL_ARMORY => Some(Surface::Armory),
        LABEL_SETTINGS => Some(Surface::Settings),
        LABEL_PROFILE_SETUP => Some(Surface::ProfileSetup),
        LABEL_OCR_RUNTIME => Some(Surface::OcrRuntime),
        _ => None,
    }
}

/// A registered window instance. A destroyed-and-recreated window (Settings is
/// re-prepared after close) gets a new generation, so a stale handle never
/// authorizes anything.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WindowIdentity {
    pub surface: Surface,
    pub generation: u64,
    /// Document path (and fragment) the window was created with, e.g. `tooltip.html#/tooltip`.
    pub route: String,
}

#[derive(Default)]
pub struct WindowRegistry {
    windows: RwLock<HashMap<String, WindowIdentity>>,
    next_generation: AtomicU64,
}

impl WindowRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a freshly created window and returns its generation. Panics only if
    /// `label` is not one of the fixed `LABEL_*` constants (a programming error).
    pub fn register(&self, label: &str, route: &str) -> u64 {
        let surface = surface_for_label(label).expect("window labels are the fixed LABEL_* constants");
        let generation = self.next_generation.fetch_add(1, Ordering::Relaxed) + 1;
        self.windows.write().expect("registry lock").insert(
            label.to_owned(),
            WindowIdentity {
                surface,
                generation,
                route: route.to_owned(),
            },
        );
        generation
    }

    /// Removes a window, but only if it is still the registered generation.
    pub fn unregister(&self, label: &str, generation: u64) {
        let mut windows = self.windows.write().expect("registry lock");
        if windows.get(label).is_some_and(|identity| identity.generation == generation) {
            windows.remove(label);
        }
    }

    pub fn identity(&self, label: &str) -> Option<WindowIdentity> {
        self.windows.read().expect("registry lock").get(label).cloned()
    }

    /// Labels of the live regular windows (Tooltip, Armory, Settings) events are broadcast to.
    /// The setup and OCR windows never receive broadcasts.
    pub fn broadcast_labels(&self) -> Vec<String> {
        let windows = self.windows.read().expect("registry lock");
        let mut labels: Vec<String> = windows
            .iter()
            .filter(|(_, identity)| {
                matches!(identity.surface, Surface::Tooltip | Surface::Armory | Surface::Settings)
            })
            .map(|(label, _)| label.clone())
            .collect();
        labels.sort();
        labels
    }
}
