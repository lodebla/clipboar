//! The paste runtime's view of history and settings (the `settings` and `resolvePayload`
//! options of `createPasteRuntimeComposition` in
//! `src-electron/paste/paste-runtime-composition.ts` as wired by the runtime).
use super::quick::QuickPasteCandidate;
use crate::{deps::SettingsView, hub::Hub};
use async_trait::async_trait;
use desktop_contracts::ports::HistoryStore;
use desktop_contracts::{DesktopResult, HistoryPayload, QuickSlot, TargetLease};
use desktop_platform::paste::{PasteRepository, PasteSettings};
use std::sync::Arc;

/// What quick paste needs to pick an item: capture order and Quick Slot assignments.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct QuickPasteSnapshot {
    /// Every history entry, in display order.
    pub candidates: Vec<QuickPasteCandidate>,
    /// Current Quick Slot assignments.
    pub slots: Vec<QuickSlot>,
}

/// The history reads the paste glue needs.
#[async_trait]
pub trait PasteHistory: Send + Sync {
    /// The confirmed item's payload; fails with `PROFILE_LOCKED` while the profile is locked.
    async fn payload(&self, id: &str) -> DesktopResult<Option<HistoryPayload>>;
    /// Catalog order and slot assignments for the numbered quick-paste shortcuts.
    async fn quick_paste_snapshot(&self) -> DesktopResult<QuickPasteSnapshot>;
}

/// [`PasteHistory`] over the history store.
pub struct StoreHistory {
    store: Arc<dyn HistoryStore>,
}

impl StoreHistory {
    /// History reads served by `store`.
    pub fn new(store: Arc<dyn HistoryStore>) -> Self {
        Self { store }
    }
}

#[async_trait]
impl PasteHistory for StoreHistory {
    async fn payload(&self, id: &str) -> DesktopResult<Option<HistoryPayload>> {
        self.store.get_payload(id).await
    }

    async fn quick_paste_snapshot(&self) -> DesktopResult<QuickPasteSnapshot> {
        let (catalog, slots) =
            tokio::try_join!(self.store.get_catalog(), self.store.get_quick_slots())?;
        let candidates = catalog
            .entries
            .into_iter()
            .map(|entry| QuickPasteCandidate {
                id: entry.id,
                timestamp: entry.timestamp,
            })
            .collect();
        Ok(QuickPasteSnapshot { candidates, slots })
    }
}

/// Paste settings from the surface-local settings; payloads from history.
pub struct StorePasteRepository {
    settings: Arc<dyn SettingsView>,
    history: Arc<dyn PasteHistory>,
    hub: Arc<Hub>,
}

impl StorePasteRepository {
    pub fn new(
        settings: Arc<dyn SettingsView>,
        history: Arc<dyn PasteHistory>,
        hub: Arc<Hub>,
    ) -> Self {
        Self { settings, history, hub }
    }
}

#[async_trait]
impl PasteRepository for StorePasteRepository {
    async fn settings(&self) -> DesktopResult<PasteSettings> {
        let desktop = self.settings.desktop().await?;
        Ok(PasteSettings {
            // The setting is a validated non-negative integer; the cast saturates.
            delay_ms: desktop.paste_delay_ms.max(0.0) as u64,
            retain_armory_item: desktop.armory_retain_confirmed_item_in_clipboard,
            auto_paste: desktop.auto_paste_enabled,
        })
    }

    async fn payload(&self, id: &str) -> DesktopResult<Option<HistoryPayload>> {
        self.history.payload(id).await
    }

    fn learning_epoch(&self) -> Option<u64> {
        self.hub.ranking.epoch()
    }

    fn record_injected(&self, epoch: u64, lease: &TargetLease, id: &str) {
        self.hub.ranking.record(epoch, lease, id);
    }
}
