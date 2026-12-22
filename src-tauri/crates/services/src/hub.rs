//! Cross-cutting announcements shared by every component: the seven renderer
//! events, live sync publication, tray refresh and diagnostics. This is the Rust
//! counterpart of `broadcast`/`announceHistoryMutation`/`announceLockState` in
//! `src-electron/runtime/app-runtime.ts`.
use crate::diagnostics::DiagnosticsService;
use crate::{paste::ranking::ContextualRanking, ports::Callback};
use desktop_contracts::{
    Commit, DesktopEvent, OverlayState, SurfaceSyncStatus, ports::EventSink,
};
use desktop_contracts::sync::SyncOperationKind;
use desktop_sync::DesktopSync;
use std::collections::HashSet;
use serde_json::json;
use std::sync::{Arc, RwLock};

pub struct Hub {
    pub(crate) ranking: ContextualRanking,
    events: Arc<dyn EventSink>,
    diagnostics: Arc<DiagnosticsService>,
    sync: RwLock<Option<Arc<DesktopSync>>>,
    tray_refresh: RwLock<Option<Callback>>,
}

impl Hub {
    pub fn new(events: Arc<dyn EventSink>, diagnostics: Arc<DiagnosticsService>) -> Arc<Self> {
        Arc::new(Self {
            ranking: ContextualRanking::default(),
            events,
            diagnostics,
            sync: RwLock::new(None),
            tray_refresh: RwLock::new(None),
        })
    }

    pub fn diagnostics(&self) -> &Arc<DiagnosticsService> {
        &self.diagnostics
    }

    /// Installs (or clears) the live sync service that receives committed operations.
    pub fn set_sync(&self, sync: Option<Arc<DesktopSync>>) {
        *self.sync.write().expect("hub sync lock") = sync;
    }

    pub fn sync(&self) -> Option<Arc<DesktopSync>> {
        self.sync.read().expect("hub sync lock").clone()
    }

    /// Installs (or clears) the tray refresh hook run on watcher/lock/sync changes.
    pub fn set_tray_refresh(&self, refresh: Option<Callback>) {
        *self.tray_refresh.write().expect("hub tray lock") = refresh;
    }

    pub fn refresh_tray(&self) {
        let refresh = self.tray_refresh.read().expect("hub tray lock").clone();
        if let Some(refresh) = refresh {
            refresh();
        }
    }

    /// Records one redacted diagnostics event.
    pub fn record(&self, event: serde_json::Value) {
        self.diagnostics.record(event);
    }

    /// Sends one event to every live regular window. A failed delivery is a
    /// diagnostic, never an error for the mutation that caused it.
    pub fn emit(&self, event: DesktopEvent) {
        if self.events.emit(event).is_err() {
            self.record(json!({ "code": "EVENT_DELIVERY_FAILED" }));
        }
    }

    /// Publishes a committed mutation to connected browsers and invalidates renderers.
    pub fn history_changed(&self, commit: &Commit, quick_slots_changed: bool) {
        if self.ranking.enabled() {
            let mut removed: HashSet<_> = commit.retention_dropped_ids.iter().map(String::as_str).collect();
            if let Some(replacement) = &commit.replacement {
                removed.insert(replacement.from.as_str());
            }
            if commit.reason != "native-sync" {
                removed.extend(commit.operations.iter()
                    .filter(|op| op.kind == SyncOperationKind::ClipDelete)
                    .map(|op| op.target_id.as_str()));
            }
            if !removed.is_empty() {
                self.ranking.discard(|id| removed.contains(id));
            }
        }
        if let Some(sync) = self.sync() {
            sync.publish_operations(&commit.operations);
        }
        self.emit(DesktopEvent::HistoryInvalidated {
            revision: commit.revision,
        });
        if quick_slots_changed {
            self.emit(DesktopEvent::QuickArmoryInvalidated);
        }
    }

    pub fn settings_changed(&self, namespace: &str) {
        self.emit(DesktopEvent::SettingsInvalidated {
            namespace: namespace.to_owned(),
        });
    }

    /// Lock state changed: renderers, connected browsers and the tray all learn about it.
    pub fn lock_state_changed(&self, locked: bool) {
        self.ranking.set_locked(locked);
        self.emit(DesktopEvent::LockStateChanged { locked });
        if let Some(sync) = self.sync() {
            sync.notify_lock_changed(locked);
        }
        self.refresh_tray();
    }

    pub fn sync_status_changed(&self, status: SurfaceSyncStatus) {
        self.emit(DesktopEvent::SyncStatusChanged { status });
        self.refresh_tray();
    }

    pub fn pairing_changed(&self) {
        self.emit(DesktopEvent::PairingChanged);
    }

    pub fn overlay_state_changed(&self, state: OverlayState) {
        self.emit(DesktopEvent::OverlayStateChanged { state });
    }
}
