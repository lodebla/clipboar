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

pub mod controllers;
pub mod deps;
pub mod diagnostics;
pub mod dto;
pub mod hub;
pub mod invoke;
pub mod ports;

pub mod capture;
pub mod history;
pub mod ocr_queue;
pub mod crypto;
pub mod migration;
pub mod native_host;
pub mod onboarding;
pub mod pairing;
pub mod settings;
pub mod setup;
pub mod overlays;
pub mod paste;
pub mod shortcuts;
pub mod tray;

#[cfg(any(test, feature = "e2e"))]
pub mod testing;

pub mod runtime;

