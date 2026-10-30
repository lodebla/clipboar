//! Native desktop adapters and policy used by the Tauri composition root.
//!
//! Service boundaries use `desktop-contracts`; implementations link the existing
//! native host/helper libraries, never a helper child process. The crate does
//! not depend on the profile store or the concrete desktop crypto service.
//!
//! Compose [`paste::PasteRuntime`] with application-owned repository and
//! [`paste::OverlayUi`] ports, a [`clipboard::SystemClipboard`], and a native
//! target adapter (or [`paste::CopyOnlyTargetAdapter`] on unsupported desktops).
//! Use [`paste::PasteRuntime::create_watcher`] so paste transactions and
//! background capture share the same keyed, one-shot suppression registry.
//! Stop the watcher and drain the runtime before releasing native resources.
//!
//! [`drag::ImageDragService`] owns private exports; the app supplies the native
//! window-bound [`drag::NativeDragPort`] and must resolve it only after the OS
//! drag loop completes. SafeStorage opens the legacy Electron user-data
//! directory, not the webview directory; only its explicit new-profile
//! constructor may initialize `Local State`.
//!
//! The `e2e` feature exposes an explicit fake target adapter. Production has no
//! renderer-controlled switch to select it. Behavioral source-case coverage and
//! native verification requirements are recorded in `fixtures/parity-cases.json`.

pub mod app_icons;
pub mod clipboard;
pub mod drag;
pub mod images;
pub mod link_preview;
pub mod paste;
pub mod windows;

pub use desktop_contracts::ports::{
    ClipboardPort, KeyStore, LinkPreviewFetcher, PastePort, ThumbnailGenerator,
};
