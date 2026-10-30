//! ClipBoard Manager desktop shell (Tauri v2).
//!
//! The shell is a thin adapter layer: all behavior lives in `desktop-services`.
//! `dev-*` features exist only while the shell modules are developed in
//! parallel; the default feature set builds everything.
pub mod ocr_contract;
pub mod registry;

#[cfg(feature = "dev-ipc")]
pub mod ipc;
#[cfg(feature = "dev-shell")]
pub mod effects;
#[cfg(feature = "dev-shell")]
pub mod shortcuts;
#[cfg(feature = "dev-shell")]
pub mod system;
#[cfg(feature = "dev-shell")]
pub mod tray;
#[cfg(feature = "dev-shell")]
pub mod windows;
#[cfg(feature = "dev-ocr")]
pub mod ocr;

pub fn run() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running ClipBoard Manager");
}
