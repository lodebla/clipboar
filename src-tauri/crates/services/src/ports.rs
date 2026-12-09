//! Outward ports: everything the services need from the Tauri shell or the OS.
//!
//! The services crate is Tauri-free. The app crate implements these traits over
//! `WebviewWindow`, the tray, global shortcuts, dialogs and the shell; tests use
//! in-memory fakes. Each trait mirrors the slice of the Electron object the
//! oracle (`src-electron/**`) drove, so ported behavioral tests keep their shape.
//!
//! Threading: every method may be called from any thread. Callbacks passed in
//! (`Callback`) are invoked from native threads and MUST NOT block; they spawn
//! onto the Tokio runtime handle captured by their owner.
use async_trait::async_trait;
use desktop_contracts::{DesktopRectangle, DesktopResult, TargetLease};
use std::sync::Arc;

/// A listener or action invoked from a native thread.
pub type Callback = Arc<dyn Fn() + Send + Sync>;

/// Native window notifications a controller can subscribe to (the subset of
/// Electron `BrowserWindow` events the oracle used).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum WindowEvent {
    Blur,
    Moved,
    Resized,
    /// First time the hidden renderer has finished loading its page (one-shot).
    ReadyToShow,
    /// The window was closed by the user or destroyed (one-shot).
    Closed,
}

/// One native top-level window. Geometry is in **physical pixels** of the virtual
/// desktop (the same space as [`OverlayDisplay::work_area`] and the capture lease's
/// `caretBounds`/`displayBounds`); default window sizes are logical and the
/// controllers multiply them by the scale factor of the display they are placed on.
pub trait WindowHandle: Send + Sync {
    fn set_bounds(&self, bounds: DesktopRectangle);
    fn bounds(&self) -> DesktopRectangle;
    /// Whole-window alpha in `0.0..=1.0` (Win32 layered alpha / GTK opacity).
    fn set_opacity(&self, opacity: f64);
    fn show(&self);
    fn focus(&self);
    fn hide(&self);
    fn minimize(&self);
    fn restore(&self);
    fn is_minimized(&self) -> bool;
    fn is_visible(&self) -> bool;
    fn is_focused(&self) -> bool;
    fn is_destroyed(&self) -> bool;
    fn destroy(&self);
    /// Registers a listener for the lifetime of the window.
    fn on(&self, event: WindowEvent, listener: Callback);
}

/// One display, keyed like [`TargetLease::display_id`] when it is the lease's display.
#[derive(Clone, Debug, PartialEq)]
pub struct OverlayDisplay {
    pub id: String,
    /// Usable area (excluding taskbar/docks) in physical pixels.
    pub work_area: DesktopRectangle,
    /// Physical pixels per logical pixel on this display (1.0 = 100 %).
    pub scale_factor: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct DisplayLayout {
    pub displays: Vec<OverlayDisplay>,
    /// The display under the cursor (placement fallback).
    pub fallback_display_id: Option<String>,
}

/// Creates the application's own windows. Every window is created hidden; the
/// factory registers its label/route with the IPC authorizer before returning.
#[async_trait]
pub trait WindowFactory: Send + Sync {
    /// Tooltip: frameless, resizable, skip-taskbar, always-on-top, hidden.
    fn create_tooltip(&self) -> DesktopResult<Arc<dyn WindowHandle>>;
    /// Quick Armory HUD: frameless, transparent, non-resizable, always-on-top, hidden.
    fn create_armory(&self) -> DesktopResult<Arc<dyn WindowHandle>>;
    /// Full Settings/Diagnostics window (also hosts onboarding), hidden.
    fn create_settings(&self) -> DesktopResult<Arc<dyn WindowHandle>>;
    /// Displays for placement. The display the capture lease sits on (matched by the lease's
    /// physical `displayBounds`) keeps `lease.displayId` as its id; every other display uses
    /// the stable key `display:<n>`. `fallback_display_id` is the display under the cursor.
    fn displays(&self, lease: Option<&TargetLease>) -> DisplayLayout;
    /// Gesture state only: true while an item drag started in the Tooltip is active.
    async fn tooltip_drag_active(&self) -> bool;
}

/// One entry of the tray context menu.
#[derive(Clone)]
pub struct TrayMenuItem {
    pub id: Option<String>,
    pub label: Option<String>,
    pub separator: bool,
    pub enabled: bool,
    pub click: Option<Callback>,
}

pub trait TrayHandle: Send + Sync {
    fn set_menu(&self, items: Vec<TrayMenuItem>);
    fn set_tooltip(&self, text: &str);
    fn destroy(&self);
}

pub trait TrayFactory: Send + Sync {
    fn create_tray(&self) -> DesktopResult<Arc<dyn TrayHandle>>;
}

/// System-wide shortcut registration. `register` returns false when the OS or
/// another application refuses the accelerator (or it is malformed).
pub trait GlobalShortcutPort: Send + Sync {
    fn register(&self, accelerator: &str, handler: Callback) -> bool;
    fn unregister(&self, accelerator: &str);
}

/// Everything else the shell provides.
#[async_trait]
pub trait SystemShell: Send + Sync {
    /// Native file picker restricted to executables (`.exe` on Windows); `None` when cancelled.
    async fn pick_executable(&self) -> DesktopResult<Option<String>>;
    /// Opens an `http`/`https` URL in the default browser. The caller validated the scheme.
    fn open_external(&self, url: &str) -> DesktopResult<()>;
    /// Applies the run-at-login registration. No-op unless this is a packaged Windows build.
    fn set_launch_at_login(&self, enabled: bool) -> DesktopResult<()>;
    /// True when the registration above is meaningful (packaged Windows build).
    fn launch_at_login_supported(&self) -> bool;
    /// Registers a listener for "an application window of ours gained focus" (watcher activation).
    fn on_app_focus(&self, listener: Callback);
    /// Shows `message` as a system notification, outside the app's windows. An error means
    /// the user did not get it (no notification service, or the system refused it).
    fn notify(&self, message: &str) -> DesktopResult<()>;
    /// Requests an orderly application exit (the shell then calls `DesktopServices::stop`).
    fn quit(&self);
}

/// Static facts about the running build and environment.
#[derive(Clone, Debug)]
pub struct BuildInfo {
    pub version: String,
    /// `std::env::consts::OS`-style platform name (`windows`, `linux`, `macos`).
    pub platform: String,
    pub arch: String,
    /// True for an installed/bundled build (first run is enabled, run-at-login is real).
    pub packaged: bool,
}
