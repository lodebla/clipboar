//! Narrow cross-slice interfaces. A slice depends on another slice only through
//! these traits (or the ports/controllers/hub), so slices compile independently.
use async_trait::async_trait;
use desktop_contracts::{DesktopResult, DesktopSurfaceSettings, SharedSettings, SyncOperation};
use serde_json::Value;

/// Read/update access to the two settings documents, implemented by the settings slice.
#[async_trait]
pub trait SettingsView: Send + Sync {
    /// Shared (synced) settings; fails with `PROFILE_LOCKED` while the profile is locked.
    async fn shared(&self) -> DesktopResult<SharedSettings>;
    /// Surface-local settings (`settings/desktop.json`).
    async fn desktop(&self) -> DesktopResult<DesktopSurfaceSettings>;
    /// Applies a validated surface-local patch (shortcut gate and rollback included).
    async fn update_desktop(&self, patch: Value) -> DesktopResult<DesktopSurfaceSettings>;
}

/// Applies operations relayed by connected browsers or drained from the mailbox,
/// then announces what changed. Implemented by the history slice, called by sync.
#[async_trait]
pub trait RemoteOperationApplier: Send + Sync {
    async fn apply_remote_operations(&self, operations: Vec<SyncOperation>) -> DesktopResult<()>;
}

/// Keeps a registration alive; dropping it unsubscribes.
#[must_use = "dropping a Subscription unsubscribes immediately"]
pub struct Subscription(Option<Box<dyn FnOnce() + Send>>);

impl Subscription {
    /// Wraps the closure that removes the registration.
    pub fn new(cancel: impl FnOnce() + Send + 'static) -> Self {
        Self(Some(Box::new(cancel)))
    }
}

impl Drop for Subscription {
    fn drop(&mut self) {
        if let Some(cancel) = self.0.take() {
            cancel();
        }
    }
}

/// Observer of the durable `watcherPaused` value (the capture watcher).
#[async_trait]
pub trait WatcherPauseListener: Send + Sync {
    /// Runs after the new value is durable. The settings file stays authoritative,
    /// so the listener handles its own failures and never blocks persistence.
    async fn watcher_pause_changed(&self, paused: bool);
}

/// Observer of every durable surface-settings change: `(next, previous)`.
pub type SettingsChangeListener =
    std::sync::Arc<dyn Fn(&DesktopSurfaceSettings, &DesktopSurfaceSettings) + Send + Sync>;

/// Registration points of the settings service for components that react to
/// settings changes. Implemented by the settings slice next to [`SettingsView`].
pub trait SettingsHooks: Send + Sync {
    /// Notified, in registration order, after a changed `watcherPaused` is durable.
    fn subscribe_watcher_paused(
        &self,
        listener: std::sync::Arc<dyn WatcherPauseListener>,
    ) -> Subscription;
    /// Notified synchronously after any durable surface-settings change (tray refresh).
    /// Listeners never block persistence and must not panic.
    fn subscribe_changes(&self, listener: SettingsChangeListener) -> Subscription;
    /// Installs (or clears) the gate that registers new shortcuts before they are
    /// persisted. A refused set must fail with [`shortcut_conflict_error`].
    fn set_shortcut_gate(&self, gate: Option<std::sync::Arc<dyn desktop_store::settings::ShortcutGate>>);
}

/// The canonical refusal of a conflicting shortcut set; the renderer matches `SHORTCUT_CONFLICT`.
pub fn shortcut_conflict_error(actions: &[String]) -> desktop_contracts::DesktopError {
    desktop_contracts::DesktopError::new(
        "SHORTCUT_CONFLICT",
        format!("SHORTCUT_CONFLICT:{}", actions.join(",")),
    )
}

/// One global shortcut the OS refused to register.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ShortcutConflict {
    /// Shortcut action name (`toggleTooltip`, `pasteItem3`, ...).
    pub action: String,
    /// Accelerator that could not be registered.
    pub accelerator: String,
}

/// Registration state of the global shortcuts, implemented by the shortcuts component.
pub trait ShortcutStatus: Send + Sync {
    /// Refused registrations; empty when every binding is live.
    fn conflicts(&self) -> Vec<ShortcutConflict>;
}

/// Live capture-watcher status for diagnostics, implemented by the watcher component.
pub trait WatcherStatusSource: Send + Sync {
    /// Camel-case status record, or `None` while no watcher exists.
    fn watcher_status(&self) -> Option<Value>;
}

/// Whether this build can paste into the previous application (onboarding capability).
#[async_trait]
pub trait DirectPasteProbe: Send + Sync {
    /// `true` when a native target adapter, not copy-only, is installed.
    async fn direct_paste_available(&self) -> bool;
}
