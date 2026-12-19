//! The history controller: `createHistoryController` and its helpers in
//! `src-electron/runtime/app-runtime.ts` (lines 346-845), plus the link shell
//! ([`LinkShell`], `createShellController`).
//!
//! [`HistoryService`] is the single entry for every renderer history command. It turns each
//! command into one store transaction, announces the commit through the [`Hub`] (sync
//! publication, `history-invalidated`, `quick-armory-invalidated`) and shapes the response
//! the renderer expects. A locked encrypted profile surfaces as the store's
//! `PROFILE_LOCKED` error; nothing here special-cases it.
//!
//! The capture pipeline lives in [`crate::capture`], the OCR queue in
//! [`crate::ocr_queue`]; this module only enqueues OCR for derived images.
mod providers;
mod quick_slots;
mod shell;

pub use providers::{AppIcons, ImageDrag, LinkPreviews, StoreAdapter};
pub use shell::LinkShell;

pub(crate) use quick_slots::quick_slots_changed;

use crate::{
    capture::identify_clip,
    controllers::{ControllerResult, HistoryController},
    dto::{
        HistoryMutation, HistoryPayloadResponse, HistoryThumbnailResponse, QuickSlotMutationResult,
    },
    hub::Hub,
    ocr_queue::{OcrQueue, enqueue_new_images},
};
use async_trait::async_trait;
use desktop_contracts::{
    ClipboardItem, ClipboardType, Commit, HistoryCommand, HistoryPage, HistoryQuery, ImportResult,
    QuickArmorySession, QuickSlotView, build_quick_armory_session,
    link_preview::LinkPreview,
    ports::{Clock, HistoryStore},
};
use desktop_platform::clipboard::files::are_files_available;
use desktop_store::FileHistoryStore;
use quick_slots::build_quick_slot_views;
use std::sync::Arc;

/// Message of the rejected lookups whose clip was deleted in the meantime.
const MISSING_ITEM: &str = "Clipboard item no longer exists";

/// Collaborators of a [`HistoryService`].
pub struct HistoryDeps {
    /// The profile store (the single writer). Its crypto names derived clips.
    pub store: FileHistoryStore,
    /// Announcements of every commit.
    pub hub: Arc<Hub>,
    /// Time of derived images.
    pub clock: Arc<dyn Clock>,
    /// OCR queue that receives derived images.
    pub ocr: OcrQueue,
    /// Link previews (`history:get-link-preview`, clear history).
    pub link_previews: Arc<dyn LinkPreviews>,
    /// Source-application icons.
    pub app_icons: Arc<dyn AppIcons>,
    /// Native image drag.
    pub image_drag: Arc<dyn ImageDrag>,
}

/// Implements every `history:*` command over the profile store.
pub struct HistoryService {
    store: FileHistoryStore,
    hub: Arc<Hub>,
    clock: Arc<dyn Clock>,
    ocr: OcrQueue,
    link_previews: Arc<dyn LinkPreviews>,
    app_icons: Arc<dyn AppIcons>,
    image_drag: Arc<dyn ImageDrag>,
}

impl HistoryService {
    /// Creates the controller. Opens nothing: the store opens lazily on first use.
    pub fn new(deps: HistoryDeps) -> Self {
        Self {
            store: deps.store,
            hub: deps.hub,
            clock: deps.clock,
            ocr: deps.ocr,
            link_previews: deps.link_previews,
            app_icons: deps.app_icons,
            image_drag: deps.image_drag,
        }
    }

    /// Drops cached and in-flight link previews (the shared `linkPreviews` setting was
    /// turned off, history was cleared). Saved previews stay in the profile.
    pub fn clear_link_preview_cache(&self) {
        self.link_previews.clear_cache();
    }

    /// Drops every cached source-application icon (profile lock, shutdown).
    pub fn clear_app_icon_cache(&self) {
        self.app_icons.clear();
    }

    /// One command, one commit, one announcement.
    async fn mutate(&self, command: HistoryCommand) -> ControllerResult<HistoryMutation> {
        let commit = self.store.transact(vec![command]).await?;
        self.hub.history_changed(&commit, false);
        Ok(HistoryMutation::from(&commit))
    }

    /// Like [`Self::mutate`] for commands that can move Quick Slots: the assignments
    /// before and after decide whether the Armory is invalidated. `replacement_moves_slots`
    /// also invalidates it when the commit swapped a clip for its edited successor.
    async fn mutate_tracking_slots(
        &self,
        command: HistoryCommand,
        replacement_moves_slots: bool,
    ) -> ControllerResult<HistoryMutation> {
        let before = self.store.get_quick_slots().await?;
        let clears_history = matches!(command, HistoryCommand::Clear);
        let commit = self.store.transact(vec![command]).await?;
        if clears_history {
            self.hub.ranking.reset();
        }
        let after = self.store.get_quick_slots().await?;
        let changed = (replacement_moves_slots && commit.replacement.is_some())
            || quick_slots_changed(&before, &after);
        self.hub.history_changed(&commit, changed);
        Ok(HistoryMutation::from(&commit))
    }
}

#[async_trait]
impl HistoryController for HistoryService {
    async fn query_history(&self, query: HistoryQuery) -> ControllerResult<HistoryPage> {
        self.store.query_history(query).await
    }

    async fn get_payload(&self, id: &str) -> ControllerResult<HistoryPayloadResponse> {
        Ok(match self.store.get_payload(id).await? {
            Some(payload) => HistoryPayloadResponse {
                success: true,
                payload: Some(payload),
                error: None,
            },
            None => HistoryPayloadResponse {
                success: false,
                payload: None,
                error: Some(MISSING_ITEM.to_owned()),
            },
        })
    }

    async fn get_thumbnail(&self, id: &str) -> ControllerResult<HistoryThumbnailResponse> {
        let (thumbnail, catalog) =
            tokio::try_join!(self.store.get_thumbnail(id), self.store.get_catalog())?;
        let entry = catalog.entries.iter().find(|entry| entry.id == id);
        Ok(HistoryThumbnailResponse {
            success: thumbnail.is_some(),
            id: id.to_owned(),
            thumbnail,
            state: entry.map_or_else(
                || "missing".to_owned(),
                |entry| entry.thumbnail_state.clone(),
            ),
            error: entry.is_none().then(|| MISSING_ITEM.to_owned()),
        })
    }

    async fn get_link_preview(&self, item_id: &str) -> ControllerResult<Option<LinkPreview>> {
        Ok(self.link_previews.get_preview(item_id).await)
    }

    async fn delete_items(&self, ids: Vec<String>) -> ControllerResult<HistoryMutation> {
        self.mutate_tracking_slots(HistoryCommand::Delete(ids), false)
            .await
    }

    async fn restore_delete(&self, undo_token: &str) -> ControllerResult<HistoryMutation> {
        // Undoing a content edit moves Quick Slots back to the original id.
        self.mutate_tracking_slots(HistoryCommand::Restore(undo_token.to_owned()), true)
            .await
    }

    async fn set_pinned(&self, id: &str, is_pinned: bool) -> ControllerResult<HistoryMutation> {
        self.mutate(HistoryCommand::SetPinned {
            id: id.to_owned(),
            pinned: is_pinned,
        })
        .await
    }

    async fn update_language(&self, id: &str, language: &str) -> ControllerResult<HistoryMutation> {
        self.mutate(HistoryCommand::UpdateLanguage {
            id: id.to_owned(),
            language: language.to_owned(),
        })
        .await
    }

    async fn set_ocr_text(&self, id: &str, text: &str) -> ControllerResult<HistoryMutation> {
        self.mutate(HistoryCommand::SetOcrText {
            id: id.to_owned(),
            text: text.to_owned(),
        })
        .await
    }

    async fn replace_item_content(
        &self,
        id: &str,
        content: &str,
    ) -> ControllerResult<HistoryMutation> {
        // Quick Slots follow the edited clip to its new id.
        let commit = self
            .store
            .transact(vec![HistoryCommand::ReplaceContent {
                id: id.to_owned(),
                content: content.to_owned(),
            }])
            .await?;
        self.hub
            .history_changed(&commit, commit.replacement.is_some());
        Ok(HistoryMutation::from(&commit))
    }

    async fn add_derived_image(&self, data_url: &str) -> ControllerResult<HistoryMutation> {
        let item = identify_clip(
            self.store.crypto(),
            ClipboardItem {
                id: String::new(),
                position_id: None,
                timestamp: self.clock.now_ms(),
                clip_type: ClipboardType::Image,
                content: data_url.to_owned(),
                language: None,
                is_pinned: false,
                source: "desktop".to_owned(),
                searchable_text: None,
                ocr_text: None,
                files: None,
                source_app: None,
                snippet_tag: None,
                custom_category: None,
                exclusive_category: None,
                source_context: None,
            },
        )
        .await?;
        let commit = self.store.transact(vec![HistoryCommand::Put(item)]).await?;
        self.hub.history_changed(&commit, false);
        enqueue_new_images(&self.store, &self.ocr, &commit.ids).await;
        Ok(HistoryMutation::from(&commit))
    }

    /// A taken tag fails with `SNIPPET_TAG_CONFLICT`.
    async fn set_snippet_tag(
        &self,
        id: &str,
        tag: Option<&str>,
    ) -> ControllerResult<HistoryMutation> {
        self.mutate(HistoryCommand::SetSnippetTag {
            id: id.to_owned(),
            tag: tag.map(str::to_owned),
        })
        .await
    }

    async fn get_item_by_snippet_tag(&self, tag: &str) -> ControllerResult<Option<ClipboardItem>> {
        self.store.get_item_by_snippet_tag(tag).await
    }

    async fn get_app_icon(&self, executable: &str) -> ControllerResult<Option<String>> {
        self.app_icons.icon(executable).await
    }

    async fn get_file_availability(&self, id: &str) -> ControllerResult<bool> {
        let Some(payload) = self.store.get_payload(id).await? else {
            return Ok(false);
        };
        if payload.clip_type != ClipboardType::File {
            return Ok(false);
        }
        let files = payload.files.unwrap_or_default();
        // Stats the referenced paths: blocking filesystem work stays off the executor. A
        // check that panicked or was cancelled reports "unavailable".
        Ok(
            tokio::task::spawn_blocking(move || are_files_available(&files))
                .await
                .unwrap_or(false),
        )
    }

    async fn get_quick_slots(&self) -> ControllerResult<Vec<QuickSlotView>> {
        build_quick_slot_views(&self.store).await
    }

    /// The store transaction is the authority on occupancy: a rejected assignment
    /// reports the occupant read afterwards as the conflict (so the surface can ask
    /// before replacing, even when the slot filled concurrently).
    async fn assign_quick_slot(
        &self,
        slot: u8,
        item_id: &str,
        replace: bool,
    ) -> ControllerResult<QuickSlotMutationResult> {
        let attempt = async {
            let commit = self
                .store
                .transact(vec![HistoryCommand::AssignQuickSlot {
                    slot,
                    item_id: item_id.to_owned(),
                    replace,
                }])
                .await?;
            self.hub.history_changed(&commit, true);
            build_quick_slot_views(&self.store).await
        }
        .await;
        match attempt {
            Ok(slots) => Ok(QuickSlotMutationResult {
                success: true,
                slots,
                conflict: None,
                error: None,
            }),
            Err(error) => {
                let slots = build_quick_slot_views(&self.store).await?;
                let conflict = if replace {
                    None
                } else {
                    slots
                        .iter()
                        .find(|view| view.slot == slot && view.item.id != item_id)
                        .cloned()
                };
                let message = if conflict.is_some() {
                    format!("Quick Slot {slot} is occupied")
                } else {
                    error.message
                };
                Ok(QuickSlotMutationResult {
                    success: false,
                    slots,
                    conflict,
                    error: Some(message),
                })
            }
        }
    }

    async fn remove_quick_slot(&self, slot: u8) -> ControllerResult<QuickSlotMutationResult> {
        let attempt = async {
            let commit = self
                .store
                .transact(vec![HistoryCommand::RemoveQuickSlot(slot)])
                .await?;
            self.hub.history_changed(&commit, true);
            build_quick_slot_views(&self.store).await
        }
        .await;
        match attempt {
            Ok(slots) => Ok(QuickSlotMutationResult {
                success: true,
                slots,
                conflict: None,
                error: None,
            }),
            Err(error) => Ok(QuickSlotMutationResult {
                success: false,
                slots: build_quick_slot_views(&self.store).await?,
                conflict: None,
                error: Some(error.message),
            }),
        }
    }

    async fn get_armory_session(&self) -> ControllerResult<QuickArmorySession> {
        let (catalog, slots, shared) = tokio::try_join!(
            self.store.get_catalog(),
            self.store.get_quick_slots(),
            self.store.get_shared_settings()
        )?;
        Ok(build_quick_armory_session(
            &catalog,
            &slots,
            &shared.armory_mode,
            shared.armory_history_limit,
            shared.color_category,
        ))
    }

    async fn clear_history(&self) -> ControllerResult<HistoryMutation> {
        self.link_previews.clear_cache();
        let catalog = self.store.get_catalog().await?;
        if catalog.entries.is_empty() {
            self.hub.ranking.reset();
            return Ok(HistoryMutation {
                revision: catalog.revision,
                reason: "delete".to_owned(),
                ids: Vec::new(),
                undo_token: None,
                expires_at: None,
                retention_dropped_ids: Vec::new(),
                replacement: None,
            });
        }
        // The store enumerates inside its serialized transaction: a capture committed
        // after the click is cleared too.
        self.mutate_tracking_slots(HistoryCommand::Clear, false)
            .await
    }

    async fn export_history(&self) -> ControllerResult<String> {
        self.store.export_history().await
    }

    /// The store imports clip by clip through the capture path (content ids, one
    /// transaction each, so deduplication and retention apply). Unlike the one
    /// announcement per clip of the original, the whole import is announced once.
    async fn import_history(&self, json: &str) -> ControllerResult<ImportResult> {
        let before = self.store.current_revision_vector().await?;
        let result = self.store.import_history(json).await?;
        if result.imported > 0
            && let (Ok(operations), Ok(catalog)) = (
                self.store.export_operations(before, None).await,
                self.store.get_catalog().await,
            )
        {
            self.hub.history_changed(
                &Commit {
                    revision: catalog.revision,
                    operations,
                    ..Commit::default()
                },
                false,
            );
        }
        Ok(result)
    }

    async fn start_image_drag(&self, id: &str) -> ControllerResult<()> {
        self.image_drag.start_image_drag(id).await
    }
}
