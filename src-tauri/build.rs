//! Declares the application's fixed IPC commands to Tauri's access control.
//!
//! With an app manifest every command needs an `allow-<command>` permission in a
//! capability, and Tauri rejects calls that no capability grants before any of our
//! code runs. The command names come from `src/ipc/table.rs`, the same table the
//! command layer is generated from.
include!("src/ipc/table.rs");

macro_rules! command_names {
    ($($command:ident => $channel:ident),+ $(,)?) => {
        &[$(stringify!($command)),+]
    };
}

fn main() {
    println!("cargo:rerun-if-changed=src/ipc/table.rs");

    let channel_commands: &[&str] = command_table!(command_names);
    let commands: Vec<&'static str> = channel_commands
        .iter()
        .chain(PRIVATE_COMMANDS)
        .copied()
        .collect();
    // The manifest wants a `'static` slice; the build script exits right after.
    let commands: &'static [&'static str] = commands.leak();

    let manifest = tauri_build::AppManifest::new().commands(commands);
    let attributes = tauri_build::Attributes::new().app_manifest(manifest);
    if let Err(error) = tauri_build::try_build(attributes) {
        eprintln!("error found during tauri-build: {error:#}");
        std::process::exit(1);
    }
}
