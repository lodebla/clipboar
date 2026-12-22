#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if std::env::args_os().nth(1).is_some_and(|arg| arg == "--cleanup-owned-registration") {
        let success = clipboard_desktop::uninstall_cleanup::cleanup_owned_registration().is_ok();
        std::process::exit(if success { 0 } else { 1 });
    }
    clipboard_desktop::run();
}
