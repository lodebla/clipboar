//! In-memory fakes for the ports (windows, tray, shortcuts, shell), settings, paste and
//! controllers, shared by the unit tests of this slice and by the `e2e` feature.
//!
//! Fakes fire native events synchronously from the thread that triggers them, exactly like
//! the shell adapters will, so controllers must never hold a lock across a port call. Call
//! recording is deterministic: no fake sleeps, reads a clock or spawns a task.
mod controllers;
mod events;
mod harness;
mod paste;
mod settings;
mod shell;
mod shortcuts;
mod tray;
mod windows;

pub use controllers::{FakeCryptoController, FakeSyncController};
pub use events::{RecordingEvents, diagnostic_events, test_hub};
pub use harness::Harness;
pub use paste::{FakePasteClipboard, FakePasteHistory, ScriptedTargetAdapter, scripted_lease};
pub use settings::FakeSettings;
pub use shell::FakeSystemShell;
pub use shortcuts::FakeGlobalShortcutPort;
pub use tray::{FakeTray, FakeTrayFactory};
pub use windows::{
    EventLog, FakeWindow, FakeWindowFactory, WindowCall, WindowKind, display, layout,
    two_display_layout,
};

/// Lets every task spawned by a native callback run to completion.
///
/// Callbacks spawn their work on the runtime; a test calls this after firing one. The yields
/// keep the test task runnable, so paused time never auto-advances underneath it.
pub async fn settle() {
    for _ in 0..64 {
        tokio::task::yield_now().await;
    }
}
