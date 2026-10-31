//! Shared fixtures of the dispatcher tests: recording controllers, the
//! TypeScript-derived reply vectors and the request table of every channel.
//!
//! Each `invoke_*.rs` test binary uses a subset of this module.
#![allow(dead_code)]

use async_trait::async_trait;
use clipboard_manager_host::json;
use desktop_contracts::link_preview::LinkPreview;
use desktop_contracts::{
    Channel, ClipboardItem, CopyItemsRequest, DesktopError, DesktopPairingState, DesktopResult,
    DesktopSurfaceSettings, HistoryPage, HistoryQuery, ImportResult, OverlayState, PairingCode,
    PasteExecuteRequest, PasteResult, QuickArmorySession, QuickSlotView, SharedSettings, Surface,
    SurfaceSyncStatus,
};
use desktop_services::controllers::{
    ControllerResult, Controllers, CryptoController, DiagnosticsController, HistoryController,
    OnboardingController, OverlayController, PairingController, PasteController,
    SettingsController, SetupController, ShellController, SyncController,
};
use desktop_services::dto::{
    BrowserPairingStatus, CryptoActionResult, CryptoStatus, HistoryMutation,
    HistoryPayloadResponse, HistoryThumbnailResponse, OnboardingStateResponse, OpenLinkResult,
    OverlaySurface, ProfileChoice, QuickSlotMutationResult, UnlockResponse,
};
use desktop_services::invoke::{Dispatcher, SetupDispatcher};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock, Mutex};

/// Every surface of the desktop, in a fixed order.
pub const SURFACES: [Surface; 5] = [
    Surface::Tooltip,
    Surface::Armory,
    Surface::Settings,
    Surface::ProfileSetup,
    Surface::OcrRuntime,
];

/// `true` for the two channels only the first-run setup window may call.
pub fn is_setup(channel: Channel) -> bool {
    matches!(
        channel,
        Channel::SetupGenerateRecoveryKey | Channel::SetupCreateProfile
    )
}

/// Channels whose reply is `undefined` in the oracle.
pub const VOID_CHANNELS: [Channel; 9] = [
    Channel::HistoryStartImageDrag,
    Channel::OverlayHideTooltip,
    Channel::TooltipSetPreviewOpen,
    Channel::OverlayHideArmory,
    Channel::OverlayOpenSettings,
    Channel::CryptoLock,
    Channel::SettingsReset,
    Channel::PairingCancel,
    Channel::OnboardingComplete,
];

/// Channels whose reply may legitimately be `null`.
pub const NULLABLE_CHANNELS: [Channel; 5] = [
    Channel::HistoryGetLinkPreview,
    Channel::HistoryGetBySnippetTag,
    Channel::HistoryGetAppIcon,
    Channel::SettingsPickIgnoredAppExecutable,
    Channel::SettingsGetIgnoredAppIcon,
];

/// The compact JSON text of a value, as a renderer bridge would send it.
pub fn text(value: &Value) -> String {
    String::from_utf8(json::bytes(value)).expect("the codec writes UTF-8")
}

/// A value with numbers and key order normalized, for comparisons that must not
/// depend on `1` versus `1.0` or on member order.
pub fn canon(value: &Value) -> Value {
    json::parse(&json::bytes(value)).expect("the codec reads what it wrote")
}

/// Parses reply text the way the renderer bridge does.
pub fn parse_reply(reply: &str) -> Value {
    json::parse(reply.as_bytes()).expect("a reply is JSON text")
}

/// Lone-surrogate-aware decode of a JSON string literal into a model string.
pub fn model_string(literal: &str) -> String {
    match json::parse(literal.as_bytes()).expect("a JSON string literal") {
        Value::String(model) => model,
        other => panic!("not a string: {other}"),
    }
}

fn fixture_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/ipc-settings-category/ipc.json")
}

/// The TypeScript-generated IPC vectors (`fixtures/ipc-settings-category/ipc.json`).
pub fn fixture() -> Value {
    let bytes = std::fs::read(fixture_path()).expect("the IPC fixture exists");
    json::parse(&bytes).expect("the IPC fixture is JSON")
}

/// For every channel, the first reply vector the TypeScript contract accepts
/// (parsed once per test binary).
pub static ACCEPTED_REPLIES: LazyLock<HashMap<&'static str, Value>> = LazyLock::new(|| {
    let fixture = fixture();
    let mut replies = HashMap::new();
    for case in fixture["cases"].as_array().expect("cases") {
        let name = case["channel"].as_str().expect("channel");
        let channel = Channel::ALL
            .iter()
            .find(|c| c.as_str() == name)
            .expect("a known channel");
        let accepted = case["responses"]
            .as_array()
            .expect("responses")
            .iter()
            .find(|r| r["accept"] == true && r["inputUndefined"] == false)
            .map(|r| r["input"].clone());
        if let Some(reply) = accepted {
            replies.insert(channel.as_str(), reply);
        }
    }
    replies
});

/// One recorded controller call.
#[derive(Clone, Debug, PartialEq)]
pub struct Call {
    /// `"group.method"`.
    pub method: &'static str,
    /// The arguments in call order, as a JSON array.
    pub args: Value,
}

/// A controller double that records every call and answers with canned,
/// contract-valid replies (or a configured failure).
pub struct Mock {
    calls: Mutex<Vec<Call>>,
    replies: Mutex<HashMap<&'static str, Value>>,
    defaults: &'static HashMap<&'static str, Value>,
    failure: Mutex<Option<(&'static str, String)>>,
}

impl Mock {
    fn new() -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            replies: Mutex::new(HashMap::new()),
            defaults: &ACCEPTED_REPLIES,
            failure: Mutex::new(None),
        }
    }

    /// The calls recorded so far.
    pub fn calls(&self) -> Vec<Call> {
        self.calls.lock().expect("calls").clone()
    }

    /// Forgets the recorded calls.
    pub fn clear(&self) {
        self.calls.lock().expect("calls").clear();
    }

    /// Makes `channel`'s controller answer with `reply` instead of its default.
    pub fn reply_with(&self, channel: Channel, reply: Value) {
        self.replies
            .lock()
            .expect("replies")
            .insert(channel.as_str(), reply);
    }

    /// Makes every controller call fail with a domain error.
    pub fn fail_with(&self, code: &'static str, message: &str) {
        *self.failure.lock().expect("failure") = Some((code, message.to_owned()));
    }

    fn record(&self, method: &'static str, args: Value) -> ControllerResult<()> {
        self.calls
            .lock()
            .expect("calls")
            .push(Call { method, args });
        match self.failure.lock().expect("failure").clone() {
            Some((code, message)) => Err(DesktopError::new(code, message)),
            None => Ok(()),
        }
    }

    /// Records the call and answers with the channel's canned reply.
    fn answer<T: DeserializeOwned>(
        &self,
        method: &'static str,
        args: Value,
        channel: Channel,
    ) -> ControllerResult<T> {
        self.record(method, args)?;
        let reply = self
            .replies
            .lock()
            .expect("replies")
            .get(channel.as_str())
            .cloned()
            .or_else(|| self.defaults.get(channel.as_str()).cloned())
            .unwrap_or_else(|| panic!("no reply vector for {}", channel.as_str()));
        serde_json::from_value(reply).map_err(|error| {
            DesktopError::new(
                "MOCK_UNREPRESENTABLE",
                format!("{} reply does not fit the controller type: {error}", channel.as_str()),
            )
        })
    }

    /// Records the call of a void controller.
    fn finish(&self, method: &'static str, args: Value) -> ControllerResult<()> {
        self.record(method, args)
    }
}

#[async_trait]
impl HistoryController for Mock {
    async fn query_history(&self, query: HistoryQuery) -> ControllerResult<HistoryPage> {
        self.answer("history.query_history", json!([query]), Channel::HistoryQuery)
    }
    async fn get_payload(&self, id: &str) -> ControllerResult<HistoryPayloadResponse> {
        self.answer("history.get_payload", json!([id]), Channel::HistoryGetPayload)
    }
    async fn get_thumbnail(&self, id: &str) -> ControllerResult<HistoryThumbnailResponse> {
        self.answer("history.get_thumbnail", json!([id]), Channel::HistoryGetThumbnail)
    }
    async fn get_link_preview(&self, item_id: &str) -> ControllerResult<Option<LinkPreview>> {
        self.answer(
            "history.get_link_preview",
            json!([item_id]),
            Channel::HistoryGetLinkPreview,
        )
    }
    async fn delete_items(&self, ids: Vec<String>) -> ControllerResult<HistoryMutation> {
        self.answer("history.delete_items", json!([ids]), Channel::HistoryDeleteItems)
    }
    async fn restore_delete(&self, undo_token: &str) -> ControllerResult<HistoryMutation> {
        self.answer(
            "history.restore_delete",
            json!([undo_token]),
            Channel::HistoryRestoreDelete,
        )
    }
    async fn set_pinned(&self, id: &str, is_pinned: bool) -> ControllerResult<HistoryMutation> {
        self.answer(
            "history.set_pinned",
            json!([id, is_pinned]),
            Channel::HistorySetPinned,
        )
    }
    async fn update_language(&self, id: &str, language: &str) -> ControllerResult<HistoryMutation> {
        self.answer(
            "history.update_language",
            json!([id, language]),
            Channel::HistoryUpdateLanguage,
        )
    }
    async fn set_ocr_text(&self, id: &str, text: &str) -> ControllerResult<HistoryMutation> {
        self.answer(
            "history.set_ocr_text",
            json!([id, text]),
            Channel::HistorySetOcrText,
        )
    }
    async fn replace_item_content(
        &self,
        id: &str,
        content: &str,
    ) -> ControllerResult<HistoryMutation> {
        self.answer(
            "history.replace_item_content",
            json!([id, content]),
            Channel::HistoryReplaceContent,
        )
    }
    async fn add_derived_image(&self, data_url: &str) -> ControllerResult<HistoryMutation> {
        self.answer(
            "history.add_derived_image",
            json!([data_url]),
            Channel::HistoryAddDerivedImage,
        )
    }
    async fn set_snippet_tag(
        &self,
        id: &str,
        tag: Option<&str>,
    ) -> ControllerResult<HistoryMutation> {
        self.answer(
            "history.set_snippet_tag",
            json!([id, tag]),
            Channel::HistorySetSnippetTag,
        )
    }
    async fn get_item_by_snippet_tag(&self, tag: &str) -> ControllerResult<Option<ClipboardItem>> {
        self.answer(
            "history.get_item_by_snippet_tag",
            json!([tag]),
            Channel::HistoryGetBySnippetTag,
        )
    }
    async fn get_app_icon(&self, executable: &str) -> ControllerResult<Option<String>> {
        self.answer(
            "history.get_app_icon",
            json!([executable]),
            Channel::HistoryGetAppIcon,
        )
    }
    async fn get_file_availability(&self, id: &str) -> ControllerResult<bool> {
        self.answer(
            "history.get_file_availability",
            json!([id]),
            Channel::HistoryGetFileAvailability,
        )
    }
    async fn get_quick_slots(&self) -> ControllerResult<Vec<QuickSlotView>> {
        self.answer(
            "history.get_quick_slots",
            json!([]),
            Channel::HistoryGetQuickSlots,
        )
    }
    async fn assign_quick_slot(
        &self,
        slot: u8,
        item_id: &str,
        replace: bool,
    ) -> ControllerResult<QuickSlotMutationResult> {
        self.answer(
            "history.assign_quick_slot",
            json!([slot, item_id, replace]),
            Channel::HistoryAssignQuickSlot,
        )
    }
    async fn remove_quick_slot(&self, slot: u8) -> ControllerResult<QuickSlotMutationResult> {
        self.answer(
            "history.remove_quick_slot",
            json!([slot]),
            Channel::HistoryRemoveQuickSlot,
        )
    }
    async fn get_armory_session(&self) -> ControllerResult<QuickArmorySession> {
        self.answer(
            "history.get_armory_session",
            json!([]),
            Channel::HistoryGetArmorySession,
        )
    }
    async fn clear_history(&self) -> ControllerResult<HistoryMutation> {
        self.answer("history.clear_history", json!([]), Channel::HistoryClear)
    }
    async fn export_history(&self) -> ControllerResult<String> {
        self.answer("history.export_history", json!([]), Channel::HistoryExport)
    }
    async fn import_history(&self, json: &str) -> ControllerResult<ImportResult> {
        self.answer("history.import_history", json!([json]), Channel::HistoryImport)
    }
    async fn start_image_drag(&self, id: &str) -> ControllerResult<()> {
        self.finish("history.start_image_drag", json!([id]))
    }
}

#[async_trait]
impl SettingsController for Mock {
    async fn get_shared_settings(&self) -> ControllerResult<SharedSettings> {
        self.answer(
            "settings.get_shared_settings",
            json!([]),
            Channel::SettingsGetShared,
        )
    }
    async fn update_shared_settings(&self, patch: Value) -> ControllerResult<SharedSettings> {
        self.answer(
            "settings.update_shared_settings",
            json!([patch]),
            Channel::SettingsUpdateShared,
        )
    }
    async fn get_desktop_settings(&self) -> ControllerResult<DesktopSurfaceSettings> {
        self.answer(
            "settings.get_desktop_settings",
            json!([]),
            Channel::SettingsGetDesktop,
        )
    }
    async fn update_desktop_settings(
        &self,
        patch: Value,
    ) -> ControllerResult<DesktopSurfaceSettings> {
        self.answer(
            "settings.update_desktop_settings",
            json!([patch]),
            Channel::SettingsUpdateDesktop,
        )
    }
    async fn pick_ignored_app_executable(&self) -> ControllerResult<Option<String>> {
        self.answer(
            "settings.pick_ignored_app_executable",
            json!([]),
            Channel::SettingsPickIgnoredAppExecutable,
        )
    }
    async fn get_ignored_app_icon(&self, executable: &str) -> ControllerResult<Option<String>> {
        self.answer(
            "settings.get_ignored_app_icon",
            json!([executable]),
            Channel::SettingsGetIgnoredAppIcon,
        )
    }
    async fn reset_settings(&self) -> ControllerResult<()> {
        self.finish("settings.reset_settings", json!([]))
    }
}

#[async_trait]
impl PasteController for Mock {
    async fn paste(&self, request: PasteExecuteRequest) -> ControllerResult<PasteResult> {
        self.answer("paste.paste", json!([request]), Channel::PasteExecute)
    }
    async fn copy(&self, request: PasteExecuteRequest) -> ControllerResult<PasteResult> {
        self.answer("paste.copy", json!([request]), Channel::ClipboardCopyItem)
    }
    async fn copy_items(&self, request: CopyItemsRequest) -> ControllerResult<PasteResult> {
        self.answer("paste.copy_items", json!([request]), Channel::ClipboardCopyItems)
    }
    async fn paste_items(&self, request: CopyItemsRequest) -> ControllerResult<PasteResult> {
        self.answer("paste.paste_items", json!([request]), Channel::ClipboardPasteItems)
    }
}

#[async_trait]
impl OverlayController for Mock {
    async fn hide_tooltip(&self) -> ControllerResult<()> {
        self.finish("overlays.hide_tooltip", json!([]))
    }
    async fn set_preview_open(&self, open: bool) -> ControllerResult<()> {
        self.finish("overlays.set_preview_open", json!([open]))
    }
    async fn hide_armory(&self) -> ControllerResult<()> {
        self.finish("overlays.hide_armory", json!([]))
    }
    async fn get_state(&self, surface: OverlaySurface) -> ControllerResult<OverlayState> {
        self.answer("overlays.get_state", json!([surface]), Channel::OverlayGetState)
    }
    async fn open_settings(&self) -> ControllerResult<()> {
        self.finish("overlays.open_settings", json!([]))
    }
}

#[async_trait]
impl ShellController for Mock {
    async fn open_link(&self, item_id: &str) -> ControllerResult<OpenLinkResult> {
        self.answer("shell.open_link", json!([item_id]), Channel::ShellOpenLink)
    }
}

#[async_trait]
impl CryptoController for Mock {
    async fn get_status(&self) -> ControllerResult<CryptoStatus> {
        self.answer("crypto.get_status", json!([]), Channel::CryptoGetStatus)
    }
    async fn unlock_with_passphrase(&self, passphrase: &str) -> ControllerResult<UnlockResponse> {
        self.answer(
            "crypto.unlock_with_passphrase",
            json!([passphrase]),
            Channel::CryptoUnlock,
        )
    }
    async fn unlock_with_recovery_key(
        &self,
        recovery_key: &str,
    ) -> ControllerResult<UnlockResponse> {
        self.answer(
            "crypto.unlock_with_recovery_key",
            json!([recovery_key]),
            Channel::CryptoUnlockRecovery,
        )
    }
    async fn rotate_passphrase(
        &self,
        current: &str,
        next: &str,
    ) -> ControllerResult<CryptoActionResult> {
        self.answer(
            "crypto.rotate_passphrase",
            json!([current, next]),
            Channel::CryptoRotatePassphrase,
        )
    }
    async fn prepare_encryption(&self) -> ControllerResult<String> {
        self.answer(
            "crypto.prepare_encryption",
            json!([]),
            Channel::CryptoPrepareEncryption,
        )
    }
    async fn enable_encryption(
        &self,
        passphrase: &str,
        recovery_confirmation: &str,
    ) -> ControllerResult<CryptoActionResult> {
        self.answer(
            "crypto.enable_encryption",
            json!([passphrase, recovery_confirmation]),
            Channel::CryptoEnableEncryption,
        )
    }
    async fn reset_passphrase(
        &self,
        recovery_key: &str,
        next: &str,
    ) -> ControllerResult<CryptoActionResult> {
        self.answer(
            "crypto.reset_passphrase",
            json!([recovery_key, next]),
            Channel::CryptoResetPassphrase,
        )
    }
    async fn lock(&self) -> ControllerResult<()> {
        self.finish("crypto.lock", json!([]))
    }
}

#[async_trait]
impl DiagnosticsController for Mock {
    async fn snapshot(&self) -> ControllerResult<Value> {
        self.answer("diagnostics.snapshot", json!([]), Channel::DiagnosticsGet)
    }
    async fn export(&self) -> ControllerResult<String> {
        self.answer("diagnostics.export", json!([]), Channel::DiagnosticsExport)
    }
}

#[async_trait]
impl SyncController for Mock {
    async fn get_status(&self) -> ControllerResult<SurfaceSyncStatus> {
        self.answer("sync.get_status", json!([]), Channel::SyncGetStatus)
    }
}

#[async_trait]
impl PairingController for Mock {
    async fn get_state(&self) -> ControllerResult<DesktopPairingState> {
        self.answer("pairing.get_state", json!([]), Channel::PairingGetState)
    }
    async fn start(&self) -> ControllerResult<PairingCode> {
        self.answer("pairing.start", json!([]), Channel::PairingStart)
    }
    async fn cancel(&self) -> ControllerResult<()> {
        self.finish("pairing.cancel", json!([]))
    }
    async fn approve(&self, pairing_id: &str) -> ControllerResult<DesktopPairingState> {
        self.answer("pairing.approve", json!([pairing_id]), Channel::PairingApprove)
    }
    async fn reject(&self, pairing_id: &str) -> ControllerResult<DesktopPairingState> {
        self.answer("pairing.reject", json!([pairing_id]), Channel::PairingReject)
    }
    async fn revoke(&self, pairing_id: &str) -> ControllerResult<DesktopPairingState> {
        self.answer("pairing.revoke", json!([pairing_id]), Channel::PairingRevoke)
    }
}

#[async_trait]
impl OnboardingController for Mock {
    async fn get_state(&self) -> ControllerResult<OnboardingStateResponse> {
        self.answer("onboarding.get_state", json!([]), Channel::OnboardingGetState)
    }
    async fn complete(&self, browser_pairing: BrowserPairingStatus) -> ControllerResult<()> {
        self.finish("onboarding.complete", json!([browser_pairing]))
    }
}

#[async_trait]
impl SetupController for Mock {
    async fn generate_recovery_key(&self) -> ControllerResult<String> {
        self.answer(
            "setup.generate_recovery_key",
            json!([]),
            Channel::SetupGenerateRecoveryKey,
        )
    }
    async fn create_profile(&self, choice: ProfileChoice) -> ControllerResult<CryptoActionResult> {
        self.answer(
            "setup.create_profile",
            json!([choice]),
            Channel::SetupCreateProfile,
        )
    }
}

/// Both dispatchers over one recording mock.
pub struct Harness {
    /// The controller double behind both dispatchers.
    pub mock: Arc<Mock>,
    /// The regular dispatcher.
    pub dispatcher: Dispatcher,
    /// The first-run setup dispatcher.
    pub setup: SetupDispatcher,
}

impl Harness {
    /// A fresh mock and dispatchers over it.
    pub fn new() -> Self {
        let mock = Arc::new(Mock::new());
        let controllers = Controllers {
            history: mock.clone(),
            settings: mock.clone(),
            paste: mock.clone(),
            overlays: mock.clone(),
            shell: mock.clone(),
            crypto: mock.clone(),
            diagnostics: mock.clone(),
            sync: mock.clone(),
            pairing: mock.clone(),
            onboarding: mock.clone(),
        };
        Self {
            dispatcher: Dispatcher::new(controllers),
            setup: SetupDispatcher::new(mock.clone()),
            mock,
        }
    }

    /// Invokes through the dispatcher that serves `channel` in production.
    pub async fn invoke(
        &self,
        surface: Surface,
        channel: Channel,
        request_json: &str,
    ) -> DesktopResult<String> {
        if is_setup(channel) {
            self.setup.invoke(surface, channel, request_json).await
        } else {
            self.dispatcher.invoke(surface, channel, request_json).await
        }
    }

    /// Like [`Harness::invoke`] with a JSON value as the request.
    pub async fn call(
        &self,
        surface: Surface,
        channel: Channel,
        request: &Value,
    ) -> DesktopResult<String> {
        self.invoke(surface, channel, &text(request)).await
    }
}

/// The first surface of the three overlays that may invoke `channel`
/// (`ProfileSetup` for the setup channels).
pub fn home_surface(channel: Channel) -> Surface {
    [
        Surface::Tooltip,
        Surface::Armory,
        Surface::Settings,
        Surface::ProfileSetup,
    ]
    .into_iter()
    .find(|surface| channel.allowed(*surface))
    .expect("every channel has a surface that may call it")
}

/// A surface that may not invoke `channel`.
pub fn foreign_surface(channel: Channel) -> Surface {
    SURFACES
        .into_iter()
        .find(|surface| !channel.allowed(*surface))
        .expect("every channel is forbidden to some surface")
}

/// A valid, minimal request of `channel`, as the oracle's own tests build them.
pub fn valid_request(channel: Channel) -> Value {
    routes()
        .into_iter()
        .find(|route| route.channel == channel)
        .map(|route| route.request)
        .expect("every channel has a route")
}

/// One accepted request and the controller call it must produce.
pub struct Route {
    /// The channel invoked.
    pub channel: Channel,
    /// The request payload.
    pub request: Value,
    /// `"group.method"` of the controller that must be called exactly once.
    pub method: &'static str,
    /// The arguments that controller must receive (after normalization).
    pub args: Value,
}

fn route(channel: Channel, request: Value, method: &'static str, args: Value) -> Route {
    Route {
        channel,
        request,
        method,
        args,
    }
}

/// The valid query of the oracle's tests.
pub fn valid_query() -> Value {
    json!({
        "clientId": "tooltip", "token": 1, "query": "", "category": "all",
        "filters": { "date": "all", "pin": "all", "source": "all", "language": "", "app": "", "format": "" },
        "offset": 0, "limit": 30
    })
}

/// Port of `FORWARDING` (`tests/unit/electron/ipc-validation.test.ts`), widened to
/// the channels that test predates, plus the normalization cases of the contract
/// vectors. Every channel appears at least once.
pub fn routes() -> Vec<Route> {
    use Channel::*;
    vec![
        route(HistoryQuery, valid_query(), "history.query_history", json!([valid_query()])),
        route(
            HistoryQuery,
            json!({ "clientId": "armory", "token": 2.5, "query": "x", "category": "text",
                "filters": { "date": "7d", "pin": "pinned", "source": "desktop", "language": "en", "app": "/apps/editor", "format": "png" },
                "offset": 3, "limit": 10, "expectedRevision": 4 }),
            "history.query_history",
            json!([{ "clientId": "armory", "token": 2.5, "query": "x", "category": "text",
                "filters": { "date": "7d", "pin": "pinned", "source": "desktop", "language": "en", "app": "/apps/editor", "format": "png" },
                "offset": 3, "limit": 10, "expectedRevision": 4 }]),
        ),
        route(HistoryGetPayload, json!({ "id": "clip-1" }), "history.get_payload", json!(["clip-1"])),
        route(HistoryGetLinkPreview, json!({ "itemId": "clip-1" }), "history.get_link_preview", json!(["clip-1"])),
        route(HistoryGetThumbnail, json!({ "id": "clip-1" }), "history.get_thumbnail", json!(["clip-1"])),
        route(HistoryStartImageDrag, json!({ "id": "clip-1" }), "history.start_image_drag", json!(["clip-1"])),
        route(
            HistoryDeleteItems,
            json!({ "ids": ["clip-1", "clip-2"] }),
            "history.delete_items",
            json!([["clip-1", "clip-2"]]),
        ),
        route(HistoryRestoreDelete, json!({ "undoToken": "undo-1" }), "history.restore_delete", json!(["undo-1"])),
        route(
            HistorySetPinned,
            json!({ "id": "clip-1", "isPinned": true }),
            "history.set_pinned",
            json!(["clip-1", true]),
        ),
        route(
            HistoryUpdateLanguage,
            json!({ "id": "clip-1", "language": "en" }),
            "history.update_language",
            json!(["clip-1", "en"]),
        ),
        route(
            HistorySetOcrText,
            json!({ "id": "clip-1", "text": "Fattura 42" }),
            "history.set_ocr_text",
            json!(["clip-1", "Fattura 42"]),
        ),
        route(
            HistoryReplaceContent,
            json!({ "id": "clip-1", "content": "nuovo testo" }),
            "history.replace_item_content",
            json!(["clip-1", "nuovo testo"]),
        ),
        route(
            HistoryAddDerivedImage,
            json!({ "dataUrl": "data:image/png;base64,YQ==" }),
            "history.add_derived_image",
            json!(["data:image/png;base64,YQ=="]),
        ),
        // The contract lowercases the tag before the controller sees it.
        route(
            HistorySetSnippetTag,
            json!({ "id": "clip-1", "tag": "Hello-1" }),
            "history.set_snippet_tag",
            json!(["clip-1", "hello-1"]),
        ),
        route(
            HistorySetSnippetTag,
            json!({ "id": "clip-1", "tag": null }),
            "history.set_snippet_tag",
            json!(["clip-1", null]),
        ),
        route(
            HistoryGetBySnippetTag,
            json!({ "tag": "Hello-1" }),
            "history.get_item_by_snippet_tag",
            json!(["hello-1"]),
        ),
        route(
            HistoryGetAppIcon,
            json!({ "executable": "C:/Windows/notepad.exe" }),
            "history.get_app_icon",
            json!(["C:/Windows/notepad.exe"]),
        ),
        route(HistoryGetFileAvailability, json!({ "id": "clip-1" }), "history.get_file_availability", json!(["clip-1"])),
        route(HistoryGetQuickSlots, json!({}), "history.get_quick_slots", json!([])),
        route(
            HistoryAssignQuickSlot,
            json!({ "slot": 3, "itemId": "clip-1", "replace": false }),
            "history.assign_quick_slot",
            json!([3, "clip-1", false]),
        ),
        route(HistoryRemoveQuickSlot, json!({ "slot": 3 }), "history.remove_quick_slot", json!([3])),
        route(HistoryGetArmorySession, json!({}), "history.get_armory_session", json!([])),
        route(SettingsGetShared, json!({}), "settings.get_shared_settings", json!([])),
        // The contract clamps and truncates the patch before the controller sees it.
        route(
            SettingsUpdateShared,
            json!({ "historyLimit": 3.9, "armoryHistoryLimit": 200 }),
            "settings.update_shared_settings",
            json!([{ "historyLimit": 3, "armoryHistoryLimit": 20 }]),
        ),
        route(SettingsGetDesktop, json!({}), "settings.get_desktop_settings", json!([])),
        route(
            SettingsUpdateDesktop,
            json!({ "pasteDelayMs": 3.9, "ignoredApps": [" C:\\APP.EXE ", "c:/app.exe"], "shortcuts": { "pasteItem1": "Alt+1" } }),
            "settings.update_desktop_settings",
            json!([{ "pasteDelayMs": 3, "ignoredApps": ["c:/app.exe"], "shortcuts": { "pasteItem1": "Alt+1" } }]),
        ),
        route(
            SettingsPickIgnoredAppExecutable,
            json!({}),
            "settings.pick_ignored_app_executable",
            json!([]),
        ),
        route(
            SettingsGetIgnoredAppIcon,
            json!({ "executable": "C:/Windows/notepad.exe" }),
            "settings.get_ignored_app_icon",
            json!(["C:/Windows/notepad.exe"]),
        ),
        route(
            PasteExecute,
            json!({ "itemId": "clip-1", "source": "quick-armory" }),
            "paste.paste",
            json!([{ "itemId": "clip-1", "source": "quick-armory" }]),
        ),
        route(
            ClipboardCopyItem,
            json!({ "itemId": "clip-1", "source": "tooltip" }),
            "paste.copy",
            json!([{ "itemId": "clip-1", "source": "tooltip" }]),
        ),
        route(
            ClipboardCopyItems,
            json!({ "itemIds": ["clip-1", "clip-2"], "source": "tooltip", "separator": "space" }),
            "paste.copy_items",
            json!([{ "itemIds": ["clip-1", "clip-2"], "source": "tooltip", "separator": "space" }]),
        ),
        route(
            ClipboardPasteItems,
            json!({ "itemIds": ["clip-1"], "source": "tooltip" }),
            "paste.paste_items",
            json!([{ "itemIds": ["clip-1"], "source": "tooltip" }]),
        ),
        route(ShellOpenLink, json!({ "itemId": "clip-1" }), "shell.open_link", json!(["clip-1"])),
        route(OverlayHideTooltip, json!({}), "overlays.hide_tooltip", json!([])),
        route(TooltipSetPreviewOpen, json!({ "open": true }), "overlays.set_preview_open", json!([true])),
        route(TooltipSetPreviewOpen, json!({ "open": false }), "overlays.set_preview_open", json!([false])),
        route(OverlayHideArmory, json!({}), "overlays.hide_armory", json!([])),
        route(OverlayGetState, json!({ "surface": "tooltip" }), "overlays.get_state", json!(["tooltip"])),
        route(OverlayOpenSettings, json!({}), "overlays.open_settings", json!([])),
        route(CryptoGetStatus, json!({}), "crypto.get_status", json!([])),
        route(
            CryptoUnlock,
            json!({ "passphrase": "correct horse battery staple" }),
            "crypto.unlock_with_passphrase",
            json!(["correct horse battery staple"]),
        ),
        route(CryptoLock, json!({}), "crypto.lock", json!([])),
        route(
            CryptoUnlockRecovery,
            json!({ "recoveryKey": "raw recovery" }),
            "crypto.unlock_with_recovery_key",
            json!(["raw recovery"]),
        ),
        route(
            CryptoRotatePassphrase,
            json!({ "currentPassphrase": "old", "nextPassphrase": "" }),
            "crypto.rotate_passphrase",
            json!(["old", ""]),
        ),
        route(CryptoPrepareEncryption, json!({}), "crypto.prepare_encryption", json!([])),
        // New secrets are preserved verbatim, including surrounding spaces.
        route(
            CryptoEnableEncryption,
            json!({ "passphrase": " new secret ", "recoveryConfirmation": "abcde fghjk" }),
            "crypto.enable_encryption",
            json!([" new secret ", "abcde fghjk"]),
        ),
        route(
            CryptoResetPassphrase,
            json!({ "recoveryKey": "raw recovery", "nextPassphrase": "next secret" }),
            "crypto.reset_passphrase",
            json!(["raw recovery", "next secret"]),
        ),
        route(SettingsReset, json!({}), "settings.reset_settings", json!([])),
        route(HistoryClear, json!({}), "history.clear_history", json!([])),
        route(HistoryExport, json!({}), "history.export_history", json!([])),
        route(HistoryImport, json!({ "json": "[]" }), "history.import_history", json!(["[]"])),
        route(DiagnosticsGet, json!({}), "diagnostics.snapshot", json!([])),
        route(DiagnosticsExport, json!({}), "diagnostics.export", json!([])),
        route(SyncGetStatus, json!({}), "sync.get_status", json!([])),
        route(PairingGetState, json!({}), "pairing.get_state", json!([])),
        route(PairingStart, json!({}), "pairing.start", json!([])),
        route(PairingCancel, json!({}), "pairing.cancel", json!([])),
        route(PairingApprove, json!({ "pairingId": "browser_123" }), "pairing.approve", json!(["browser_123"])),
        route(PairingReject, json!({ "pairingId": "browser_123" }), "pairing.reject", json!(["browser_123"])),
        route(PairingRevoke, json!({ "pairingId": "browser_456" }), "pairing.revoke", json!(["browser_456"])),
        route(OnboardingGetState, json!({}), "onboarding.get_state", json!([])),
        route(
            OnboardingComplete,
            json!({ "browserPairing": "postponed" }),
            "onboarding.complete",
            json!(["postponed"]),
        ),
        route(
            SetupGenerateRecoveryKey,
            json!({}),
            "setup.generate_recovery_key",
            json!([]),
        ),
        route(
            SetupCreateProfile,
            json!({ "mode": "plain" }),
            "setup.create_profile",
            json!([{ "mode": "plain" }]),
        ),
        route(
            SetupCreateProfile,
            json!({ "mode": "encrypted", "passphrase": "synthetic-secret", "recoveryConfirmation": "SYNTHETIC" }),
            "setup.create_profile",
            json!([{ "mode": "encrypted", "passphrase": "synthetic-secret", "recoveryConfirmation": "SYNTHETIC" }]),
        ),
    ]
}
