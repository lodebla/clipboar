//! Live state behind the diagnostics snapshot, and the diagnostics controller.
//!
//! Ports the `sources` of `createDiagnosticsService` in
//! `src-electron/runtime/app-runtime.ts` and the `diagnostics` controller of the
//! IPC component. Redaction itself lives in [`crate::diagnostics`].
use crate::controllers::{
    ControllerResult, CryptoController, DiagnosticsController, SyncController,
};
use crate::deps::{SettingsView, ShortcutStatus, WatcherStatusSource};
use crate::diagnostics::{DiagnosticsService, DiagnosticsSources};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::Arc;

/// Reads the five snapshot sources from the running components.
pub struct RuntimeDiagnosticsSources {
    /// Capture watcher; `None` (or a watcher without status) reports `{ running: false }`.
    pub watcher: Option<Arc<dyn WatcherStatusSource>>,
    /// Source of `{ mode, locked, keyVersion }`.
    pub crypto: Arc<dyn CryptoController>,
    /// Source of the sync status string.
    pub sync: Arc<dyn SyncController>,
    /// Global shortcut manager; `None` reports no conflicts.
    pub shortcuts: Option<Arc<dyn ShortcutStatus>>,
    /// Source of the surface-local settings subset.
    pub settings: Arc<dyn SettingsView>,
}

#[async_trait]
impl DiagnosticsSources for RuntimeDiagnosticsSources {
    async fn watcher(&self) -> Result<Value, String> {
        Ok(self
            .watcher
            .as_ref()
            .and_then(|watcher| watcher.watcher_status())
            .unwrap_or_else(|| json!({ "running": false })))
    }

    async fn crypto(&self) -> Result<Value, String> {
        let status = self
            .crypto
            .get_status()
            .await
            .map_err(|error| error.to_string())?;
        serde_json::to_value(status).map_err(|error| error.to_string())
    }

    async fn sync(&self) -> Result<String, String> {
        let status = self
            .sync
            .get_status()
            .await
            .map_err(|error| error.to_string())?;
        match serde_json::to_value(status).map_err(|error| error.to_string())? {
            Value::String(status) => Ok(status),
            other => Err(format!("unexpected sync status {other}")),
        }
    }

    async fn shortcuts(&self) -> Result<Value, String> {
        let conflicts: Vec<Value> = self
            .shortcuts
            .as_ref()
            .map(|shortcuts| shortcuts.conflicts())
            .unwrap_or_default()
            .into_iter()
            .map(|conflict| json!({ "action": conflict.action, "accelerator": conflict.accelerator }))
            .collect();
        Ok(json!({ "conflicts": conflicts }))
    }

    async fn settings(&self) -> Result<Value, String> {
        let surface = self
            .settings
            .desktop()
            .await
            .map_err(|error| error.to_string())?;
        Ok(json!({
            "launchAtLogin": surface.launch_at_login,
            "watcherPaused": surface.watcher_paused,
            "autoPasteEnabled": surface.auto_paste_enabled,
            "pasteDelayMs": surface.paste_delay_ms,
            "tooltipPlacement": surface.tooltip_placement,
            "armoryPlacement": surface.armory_placement,
        }))
    }
}

/// Implements [`DiagnosticsController`] over the redacting diagnostics service.
pub struct DiagnosticsControllerService {
    service: Arc<DiagnosticsService>,
}

impl DiagnosticsControllerService {
    /// Serves `diagnostics:get` and `diagnostics:export` from the shared service.
    pub fn new(service: Arc<DiagnosticsService>) -> Arc<Self> {
        Arc::new(Self { service })
    }
}

#[async_trait]
impl DiagnosticsController for DiagnosticsControllerService {
    async fn snapshot(&self) -> ControllerResult<Value> {
        Ok(self.service.snapshot().await)
    }

    async fn export(&self) -> ControllerResult<String> {
        Ok(self.service.export().await)
    }
}
