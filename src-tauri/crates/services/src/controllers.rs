//! Typed controller contracts served behind the desktop IPC bridge.
//!
//! `DesktopServices::invoke` is the only caller: request payloads arrive already
//! validated by `Channel::parse_request`, and every controller response is
//! validated by `Channel::parse_response` before it reaches a renderer. A
//! controller therefore never sees unvalidated renderer data. The traits mirror
//! `src-electron/ipc/register-handlers.ts` one to one.
use crate::dto::*;
use async_trait::async_trait;
use desktop_contracts::link_preview::LinkPreview;
use desktop_contracts::{
    ClipboardItem, CopyItemsRequest, DesktopError, DesktopPairingState, DesktopSurfaceSettings,
    HistoryPage, HistoryQuery, ImportResult, OverlayState, PairingCode, PasteExecuteRequest,
    PasteResult, QuickArmorySession, QuickSlotView, SharedSettings, SurfaceSyncStatus,
};
use serde_json::Value;

pub type ControllerResult<T> = Result<T, DesktopError>;

#[async_trait]
pub trait HistoryController: Send + Sync {
    async fn query_history(&self, query: HistoryQuery) -> ControllerResult<HistoryPage>;
    async fn get_payload(&self, id: &str) -> ControllerResult<HistoryPayloadResponse>;
    async fn get_thumbnail(&self, id: &str) -> ControllerResult<HistoryThumbnailResponse>;
    async fn get_link_preview(&self, item_id: &str) -> ControllerResult<Option<LinkPreview>>;
    async fn delete_items(&self, ids: Vec<String>) -> ControllerResult<HistoryMutation>;
    async fn restore_delete(&self, undo_token: &str) -> ControllerResult<HistoryMutation>;
    async fn set_pinned(&self, id: &str, is_pinned: bool) -> ControllerResult<HistoryMutation>;
    async fn update_language(&self, id: &str, language: &str) -> ControllerResult<HistoryMutation>;
    async fn set_ocr_text(&self, id: &str, text: &str) -> ControllerResult<HistoryMutation>;
    async fn replace_item_content(&self, id: &str, content: &str) -> ControllerResult<HistoryMutation>;
    async fn add_derived_image(&self, data_url: &str) -> ControllerResult<HistoryMutation>;
    async fn set_snippet_tag(&self, id: &str, tag: Option<&str>) -> ControllerResult<HistoryMutation>;
    async fn get_item_by_snippet_tag(&self, tag: &str) -> ControllerResult<Option<ClipboardItem>>;
    /// PNG data URL of a history-referenced source app's icon, or `None`.
    async fn get_app_icon(&self, executable: &str) -> ControllerResult<Option<String>>;
    async fn get_file_availability(&self, id: &str) -> ControllerResult<bool>;
    async fn get_quick_slots(&self) -> ControllerResult<Vec<QuickSlotView>>;
    async fn assign_quick_slot(&self, slot: u8, item_id: &str, replace: bool) -> ControllerResult<QuickSlotMutationResult>;
    async fn remove_quick_slot(&self, slot: u8) -> ControllerResult<QuickSlotMutationResult>;
    /// Summary-only Quick Armory session (mode, entries, slots, selection).
    async fn get_armory_session(&self) -> ControllerResult<QuickArmorySession>;
    /// Deletes every clip (an Undo token is returned like any delete).
    async fn clear_history(&self) -> ControllerResult<HistoryMutation>;
    /// User-initiated plaintext export of the history as JSON text.
    async fn export_history(&self) -> ControllerResult<String>;
    /// Imports clips from an exported JSON document.
    async fn import_history(&self, json: &str) -> ControllerResult<ImportResult>;
    /// Starts a native image drag for a history image (`history:start-image-drag`).
    async fn start_image_drag(&self, id: &str) -> ControllerResult<()>;
}

#[async_trait]
pub trait SettingsController: Send + Sync {
    async fn get_shared_settings(&self) -> ControllerResult<SharedSettings>;
    async fn update_shared_settings(&self, patch: Value) -> ControllerResult<SharedSettings>;
    async fn get_desktop_settings(&self) -> ControllerResult<DesktopSurfaceSettings>;
    async fn update_desktop_settings(&self, patch: Value) -> ControllerResult<DesktopSurfaceSettings>;
    async fn pick_ignored_app_executable(&self) -> ControllerResult<Option<String>>;
    async fn get_ignored_app_icon(&self, executable: &str) -> ControllerResult<Option<String>>;
    /// Restores shared and surface-local settings to their defaults.
    async fn reset_settings(&self) -> ControllerResult<()>;
}

#[async_trait]
pub trait PasteController: Send + Sync {
    async fn paste(&self, request: PasteExecuteRequest) -> ControllerResult<PasteResult>;
    async fn copy(&self, request: PasteExecuteRequest) -> ControllerResult<PasteResult>;
    async fn copy_items(&self, request: CopyItemsRequest) -> ControllerResult<PasteResult>;
    async fn paste_items(&self, request: CopyItemsRequest) -> ControllerResult<PasteResult>;
}

#[async_trait]
pub trait OverlayController: Send + Sync {
    async fn hide_tooltip(&self) -> ControllerResult<()>;
    async fn set_preview_open(&self, open: bool) -> ControllerResult<()>;
    async fn hide_armory(&self) -> ControllerResult<()>;
    async fn get_state(&self, surface: OverlaySurface) -> ControllerResult<OverlayState>;
    async fn open_settings(&self) -> ControllerResult<()>;
}

#[async_trait]
pub trait ShellController: Send + Sync {
    /// Opens an http(s) link item in the default browser; the item id is resolved here.
    async fn open_link(&self, item_id: &str) -> ControllerResult<OpenLinkResult>;
}

#[async_trait]
pub trait CryptoController: Send + Sync {
    async fn get_status(&self) -> ControllerResult<CryptoStatus>;
    async fn unlock_with_passphrase(&self, passphrase: &str) -> ControllerResult<UnlockResponse>;
    async fn unlock_with_recovery_key(&self, recovery_key: &str) -> ControllerResult<UnlockResponse>;
    async fn rotate_passphrase(&self, current: &str, next: &str) -> ControllerResult<CryptoActionResult>;
    /// Generates the recovery key shown once while enabling encryption.
    async fn prepare_encryption(&self) -> ControllerResult<String>;
    async fn enable_encryption(&self, passphrase: &str, recovery_confirmation: &str) -> ControllerResult<CryptoActionResult>;
    async fn reset_passphrase(&self, recovery_key: &str, next: &str) -> ControllerResult<CryptoActionResult>;
    async fn lock(&self) -> ControllerResult<()>;
}

#[async_trait]
pub trait DiagnosticsController: Send + Sync {
    async fn snapshot(&self) -> ControllerResult<Value>;
    async fn export(&self) -> ControllerResult<String>;
}

#[async_trait]
pub trait SyncController: Send + Sync {
    async fn get_status(&self) -> ControllerResult<SurfaceSyncStatus>;
}

#[async_trait]
pub trait PairingController: Send + Sync {
    async fn get_state(&self) -> ControllerResult<DesktopPairingState>;
    async fn start(&self) -> ControllerResult<PairingCode>;
    async fn cancel(&self) -> ControllerResult<()>;
    async fn approve(&self, pairing_id: &str) -> ControllerResult<DesktopPairingState>;
    async fn reject(&self, pairing_id: &str) -> ControllerResult<DesktopPairingState>;
    async fn revoke(&self, pairing_id: &str) -> ControllerResult<DesktopPairingState>;
}

#[async_trait]
pub trait OnboardingController: Send + Sync {
    async fn get_state(&self) -> ControllerResult<OnboardingStateResponse>;
    async fn complete(&self, browser_pairing: BrowserPairingStatus) -> ControllerResult<()>;
}

/// The controller set `DesktopServices::invoke` dispatches to.
#[derive(Clone)]
pub struct Controllers {
    pub history: std::sync::Arc<dyn HistoryController>,
    pub settings: std::sync::Arc<dyn SettingsController>,
    pub paste: std::sync::Arc<dyn PasteController>,
    pub overlays: std::sync::Arc<dyn OverlayController>,
    pub shell: std::sync::Arc<dyn ShellController>,
    pub crypto: std::sync::Arc<dyn CryptoController>,
    pub diagnostics: std::sync::Arc<dyn DiagnosticsController>,
    pub sync: std::sync::Arc<dyn SyncController>,
    pub pairing: std::sync::Arc<dyn PairingController>,
    pub onboarding: std::sync::Arc<dyn OnboardingController>,
}

/// First-run Phase A (before the runtime exists): only the two `setup:*` commands.
#[async_trait]
pub trait SetupController: Send + Sync {
    /// Generates and remembers the recovery key shown once on the first-run screen.
    async fn generate_recovery_key(&self) -> ControllerResult<String>;
    /// Creates the profile; `{ success: false, error }` for a refused choice.
    async fn create_profile(&self, choice: ProfileChoice) -> ControllerResult<CryptoActionResult>;
}
