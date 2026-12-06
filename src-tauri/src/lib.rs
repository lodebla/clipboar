//! ClipBoard Manager desktop shell (Tauri v2).
//!
//! The shell is a thin adapter layer: all behavior lives in `desktop-services`.
pub mod ocr_contract;
pub mod registry;
pub mod ipc;
pub mod effects;
pub mod native_drag;
pub mod ocr;
pub mod runtime;
pub mod shortcuts;
pub mod system;
pub mod tray;
pub mod windows;
pub mod profile_ownership;
pub mod uninstall_cleanup;

use crate::{
    ipc::AppState,
    native_drag::TauriNativeDrag,
    registry::WindowRegistry,
    runtime::{AppLifecycle, launch},
    system::{ShellOptions, ShellParts},
};
use desktop_platform::drag::DragPlatform;
use std::sync::Arc;

pub fn run() {
    let registry = Arc::new(WindowRegistry::new());
    let app_state = Arc::new(AppState::new(registry.clone()));
    let lifecycle = AppLifecycle::new();

    let single_instance_lifecycle = lifecycle.clone();
    let setup_registry = registry.clone();
    let setup_state = app_state.clone();
    let setup_lifecycle = lifecycle.clone();
    let builder = ipc::install(tauri::Builder::default(), app_state.clone())
        .plugin(tauri_plugin_single_instance::init(move |_app, _args, _cwd| {
            single_instance_lifecycle.request_settings();
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            let native_drag = Arc::new(TauriNativeDrag::new(app.handle().clone()));
            let drag_state = Arc::clone(&native_drag);
            let drag_probe: Arc<dyn Fn() -> bool + Send + Sync> =
                Arc::new(move || drag_state.is_active());
            let platform = DragPlatform::current();
            let shell = ShellParts::new(
                app.handle().clone(),
                setup_registry.clone(),
                ShellOptions {
                    image_drag_supported: matches!(platform, DragPlatform::Windows | DragPlatform::Linux),
                    native_drag_active: Some(drag_probe),
                    packaged: runtime::is_packaged(),
                },
            );
            launch(
                app.handle().clone(),
                setup_state.clone(),
                setup_lifecycle.clone(),
                setup_registry.clone(),
                shell,
                native_drag,
            );
            Ok(())
        });

    let app = match builder.build(tauri::generate_context!()) {
        Ok(app) => app,
        Err(_) => {
            eprintln!("DESKTOP_BUILD_FAILED");
            return;
        }
    };
    let exit_lifecycle = lifecycle;
    let exit_state = app_state;
    app.run(move |app_handle, event| {
        if let tauri::RunEvent::ExitRequested { code, api, .. } = event {
            exit_lifecycle.exit_requested(
                app_handle.clone(),
                exit_state.clone(),
                code,
                || api.prevent_exit(),
            );
        }
    });
}
