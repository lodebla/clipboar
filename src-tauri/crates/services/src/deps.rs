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
