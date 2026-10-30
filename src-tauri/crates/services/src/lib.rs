//! Desktop application services: the Tauri-free behavior behind the 61 IPC commands.
//!
//! The crate composes the data core (`desktop-store`, `desktop-crypto`,
//! `desktop-sync`) and the OS adapters (`desktop-platform`) behind the ports in
//! [`ports`], and exposes them through the typed [`controllers`]. The Tauri app
//! crate only supplies windows, tray, shortcuts and dialogs and forwards each
//! command to `DesktopServices::invoke`.
//!
//! Behavioral oracle: `src-electron/**` until it is deleted; each module names
//! the TypeScript file it ports.
//!
//! The `slice-*` features exist only while the slices are developed in
//! parallel; the default feature set builds everything.

pub mod controllers;
pub mod deps;
pub mod diagnostics;
pub mod dto;
pub mod hub;
pub mod invoke;
pub mod ports;

#[cfg(feature = "slice-history")]
pub mod capture;
#[cfg(feature = "slice-history")]
pub mod history;
#[cfg(feature = "slice-history")]
pub mod ocr_queue;

#[cfg(feature = "slice-settings")]
pub mod crypto;
#[cfg(feature = "slice-settings")]
pub mod migration;
#[cfg(feature = "slice-settings")]
pub mod native_host;
#[cfg(feature = "slice-settings")]
pub mod onboarding;
#[cfg(feature = "slice-settings")]
pub mod pairing;
#[cfg(feature = "slice-settings")]
pub mod settings;
#[cfg(feature = "slice-settings")]
pub mod setup;

#[cfg(feature = "slice-windows")]
pub mod overlays;
#[cfg(feature = "slice-windows")]
pub mod paste;
#[cfg(feature = "slice-windows")]
pub mod shortcuts;
#[cfg(feature = "slice-windows")]
pub mod tray;
#[cfg(all(feature = "slice-windows", any(test, feature = "e2e")))]
pub mod testing;

#[cfg(feature = "slice-runtime")]
pub mod runtime;
