//! The capture pipeline: where a clip the watcher observed becomes a history clip, and
//! where operations relayed by connected browsers are applied.
//!
//! Ports the capture composition of `src-electron/runtime/app-runtime.ts`
//! (`createWatcher`'s repository wrapper, `identifyAddedItems`,
//! `prefetchCommittedLinkPreviews`, `applyRemoteOperations`).
//!
//! [`CaptureService`] is the `desktop_platform::clipboard::CaptureSink` of the clipboard
//! watcher. The watcher decides *whether* to capture (pause, ignored apps, fingerprints,
//! suppression); this module decides *how a capture is stored*: named by content (Sync
//! Conflict Rule 3, so the same content gets the same id on every device), committed by
//! the store's `Put` command (which implements recapture: the same id keeps its pin,
//! language, categories, snippet tag, OCR text and Quick Slot), announced, queued for OCR
//! when it is an image and its link preview prefetched when it is a link.
use crate::{
    deps::{RemoteOperationApplier, SettingsView},
    history::{LinkPreviews, quick_slots_changed},
    hub::Hub,
    ocr_queue::{OcrQueue, enqueue_new_images},
};
use async_trait::async_trait;
use desktop_contracts::sync::SyncOperationKind;
use desktop_contracts::{
    ClipboardItem, ClipboardType, Commit, DesktopResult, HistoryCommand, SyncOperation,
    ports::HistoryStore,
};
use desktop_crypto::ProfileCrypto;
use desktop_platform::clipboard::{CaptureSink, WatcherSettings};
use desktop_store::FileHistoryStore;
use serde_json::json;
use std::{collections::HashSet, sync::Arc};

/// Names a clip by its content: `item.id` becomes the keyed content id of its type and
/// content, with the key of the profile (plain or encrypted).
///
/// Fails with `PROFILE_LOCKED` while an encrypted profile is locked.
pub(crate) async fn identify_clip(
    crypto: &ProfileCrypto,
    mut item: ClipboardItem,
) -> DesktopResult<ClipboardItem> {
    item.id = crypto.clip_id(item.clip_type, &item.content).await?;
    Ok(item)
}

/// Collaborators of a [`CaptureService`].
pub struct CaptureDeps {
    /// The profile store (the single writer). Its crypto names captured clips.
    ///
    /// Remote operations are applied to this handle: when the sync composition wraps
    /// the store to route `apply_operations` here, pass the real store, not the wrapper.
    pub store: FileHistoryStore,
    /// Announcements of every commit.
    pub hub: Arc<Hub>,
    /// Surface-local watcher settings and the shared category rules.
    pub settings: Arc<dyn SettingsView>,
    /// Link previews to prefetch for committed link clips.
    pub link_previews: Arc<dyn LinkPreviews>,
    /// OCR queue that receives captured images.
    pub ocr: OcrQueue,
}

/// Stores captured clips and applies remote operations. Implements
/// [`CaptureSink`] for the clipboard watcher and [`RemoteOperationApplier`] for sync.
pub struct CaptureService {
    store: FileHistoryStore,
    hub: Arc<Hub>,
    settings: Arc<dyn SettingsView>,
    link_previews: Arc<dyn LinkPreviews>,
    ocr: OcrQueue,
}

impl CaptureService {
    /// Creates the sink. Opens nothing: the store opens lazily on first use.
    pub fn new(deps: CaptureDeps) -> Self {
        Self {
            store: deps.store,
            hub: deps.hub,
            settings: deps.settings,
            link_previews: deps.link_previews,
            ocr: deps.ocr,
        }
    }

    /// Starts the preview fetch of every link clip a commit added or replaced, once per
    /// clip and never awaited: a slow or failing site must not delay the capture.
    fn prefetch_committed_link_previews(&self, commit: &Commit) {
        let committed: HashSet<&str> = commit.ids.iter().map(String::as_str).collect();
        let mut prefetched: HashSet<&str> = HashSet::new();
        for operation in &commit.operations {
            let adds_clip = matches!(
                operation.kind,
                SyncOperationKind::ClipUpsert | SyncOperationKind::ClipReplace
            );
            let id = operation.target_id.as_str();
            if !adds_clip || !committed.contains(id) || !prefetched.insert(id) {
                continue;
            }
            let previews = Arc::clone(&self.link_previews);
            let id = id.to_owned();
            drop(tokio::spawn(async move { previews.prefetch(&id).await }));
        }
    }
}

#[async_trait]
impl CaptureSink for CaptureService {
    async fn settings(&self) -> DesktopResult<WatcherSettings> {
        let (desktop, shared) = tokio::try_join!(self.settings.desktop(), self.settings.shared())?;
        Ok(WatcherSettings {
            paused: desktop.watcher_paused,
            ignored_apps: desktop.ignored_apps,
            category_rules: shared.category_rules,
        })
    }

    async fn persist_paused(&self, paused: bool) -> DesktopResult<()> {
        self.settings
            .update_desktop(json!({ "watcherPaused": paused }))
            .await
            .map(|_| ())
    }

    async fn capture(&self, item: ClipboardItem) -> DesktopResult<()> {
        let item = identify_clip(self.store.crypto(), item).await?;
        let is_image = item.clip_type == ClipboardType::Image;
        let commit = self.store.transact(vec![HistoryCommand::Put(item)]).await?;
        self.prefetch_committed_link_previews(&commit);
        self.hub.history_changed(&commit, false);
        if is_image {
            enqueue_new_images(&self.store, &self.ocr, &commit.ids).await;
        }
        Ok(())
    }
}

#[async_trait]
impl RemoteOperationApplier for CaptureService {
    /// Applies relayed or mailbox operations and announces what changed. A sync-applied
    /// opt-out of link previews drops the cached previews; a disabled or unreadable
    /// (locked) OCR setting stops the OCR queue.
    async fn apply_remote_operations(&self, operations: Vec<SyncOperation>) -> DesktopResult<()> {
        let before = self.store.get_quick_slots().await?;
        let commit = self.store.apply_operations(operations).await?;
        if self.hub.ranking.enabled()
            && !commit.ids.is_empty()
            && commit.operations.iter().any(|op| {
                matches!(
                    op.kind,
                    SyncOperationKind::ClipDelete | SyncOperationKind::ClipReplace
                )
            })
        {
            // A relayed operation may lose a conflict or replace several clips in its lineage.
            if let Ok(catalog) = self.store.get_catalog().await {
                let live: HashSet<_> = catalog
                    .entries
                    .iter()
                    .map(|entry| entry.id.as_str())
                    .collect();
                let removed: HashSet<_> = commit
                    .ids
                    .iter()
                    .map(String::as_str)
                    .filter(|id| !live.contains(id))
                    .collect();
                if !removed.is_empty() {
                    self.hub.ranking.discard(|id| removed.contains(id));
                }
            } else {
                self.hub.ranking.reset();
            }
        }
        self.prefetch_committed_link_previews(&commit);
        if commit.operations.is_empty() {
            return Ok(());
        }
        // An unreadable (locked) profile has nothing to preview or recognize.
        let shared = self.store.get_shared_settings().await.ok();
        if !shared.as_ref().is_some_and(|shared| shared.link_previews) {
            self.link_previews.clear_cache();
        }
        if !shared.as_ref().is_some_and(|shared| shared.ocr_enabled) {
            self.ocr.stop();
        }
        let after = self.store.get_quick_slots().await?;
        self.hub
            .history_changed(&commit, quick_slots_changed(&before, &after));
        Ok(())
    }
}
