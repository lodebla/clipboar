//! The IPC dispatcher: the one path from a renderer request to a controller and
//! back. Port of `registerDesktopIpcHandlers` (`src-electron/ipc/register-handlers.ts`)
//! and of the sender gate `surfaceMayInvoke` (`src-electron/runtime/app-runtime.ts`).
//!
//! The app crate decides *who is calling* (which fixed window, showing which
//! document) and passes the resulting [`Surface`]; everything else is decided
//! here, in the oracle's order:
//!
//! 1. **Authorize** with `Channel::allowed(surface)` (the oracle's `SURFACE_IPC`),
//!    plus the overlay rule: `overlay:get-state` may only ask about the caller's
//!    own overlay.
//! 2. **Bound** the raw request text, then decode it with the lossless JSON codec.
//! 3. **Validate** with `Channel::parse_request` (exact shape, size, normalization).
//! 4. **Call** exactly one controller method with typed, already validated arguments.
//! 5. **Validate the reply** with `Channel::parse_response`; an invalid controller
//!    value is replaced by `INVALID_IPC_PAYLOAD` and never reaches the renderer.
//! 6. **Encode** the reply as compact, JS-compatible JSON text.
//!
//! A request rejected in steps 1-3 never reaches a controller. The `match` that
//! picks the controller method names every [`Channel`] without a wildcard, so a
//! channel added to the contracts without a route here does not compile.
//!
//! Strings handed to controllers use the lossless model convention documented in
//! `desktop_contracts` (lone UTF-16 surrogates survive as markers); replies are
//! written back with the same codec.
use crate::controllers::{ControllerResult, Controllers, SetupController};
use crate::dto::OverlaySurface;
use clipboard_manager_host::json;
use desktop_contracts::ipc::{MAX_HISTORY_TRANSFER_CHARS, MAX_IPC_REQUEST_CHARS};
use desktop_contracts::{Channel, DesktopError, DesktopResult, Surface};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::sync::Arc;

/// Code of every rejected request: a surface that may not invoke the channel,
/// malformed or oversized JSON, a payload that fails validation, or a controller
/// reply that fails validation. The oracle distinguishes nothing finer
/// (`IpcPayloadError`), so neither does the renderer.
pub const INVALID_IPC_PAYLOAD: &str = "INVALID_IPC_PAYLOAD";

/// Reply text of a void channel, and of a nullable channel whose value is absent.
pub const VOID_REPLY: &str = "null";

/// Request bound of `history:add-derived-image` in UTF-16 units (a 16 MiB data
/// URL plus its envelope); must not be smaller than the bound
/// `Channel::parse_request` applies, which stays the exact check.
const DERIVED_IMAGE_REQUEST_CHARS: usize = 16 * 1024 * 1024 + 64;

/// `{"json":""}`: what `history:import` adds around its separately bounded string.
const IMPORT_ENVELOPE_CHARS: usize = 11;

/// A JSON text unit takes at most six bytes (`\uXXXX`) in a compact request.
const MAX_BYTES_PER_UNIT: usize = 6;

/// The error every rejected request is answered with.
pub fn invalid_ipc_payload() -> DesktopError {
    DesktopError::new(INVALID_IPC_PAYLOAD, "Invalid IPC payload")
}

/// The wire text of a failed invocation: `"<CODE>: <message>"`.
///
/// `<CODE>` is a stable `UPPER_SNAKE` code (`INVALID_IPC_PAYLOAD`,
/// `SNIPPET_TAG_CONFLICT`, ...) and the whole text keeps the code, so a renderer
/// that tests `message.includes("SNIPPET_TAG_CONFLICT")` (as the desktop UI does)
/// works on the unparsed text and one that wants the code reads the prefix up to
/// the first `": "`.
pub fn error_text(error: &DesktopError) -> String {
    error.to_string()
}

/// Routes validated requests to the controllers of a running desktop.
///
/// Cheap to share: wrap in an `Arc`; the controllers are `Arc<dyn ..>` already.
pub struct Dispatcher {
    controllers: Controllers,
}

impl Dispatcher {
    /// A dispatcher over the finished controller set.
    pub fn new(controllers: Controllers) -> Self {
        Self { controllers }
    }

    /// Runs one renderer request and returns the reply text.
    ///
    /// `surface` is the already authenticated caller (the fixed window that
    /// sent the request); `request_json` is the compact JSON text of the
    /// request payload exactly as the renderer produced it.
    ///
    /// # Reply convention
    ///
    /// * `Ok(text)`: the compact, JS-compatible JSON text of the reply. Void
    ///   channels (and nullable channels without a value) reply `"null"`; the
    ///   renderer bridge turns that into `undefined` (void) or `null` (nullable)
    ///   from its per-channel table.
    /// * `Err(error)`: the wire text is [`error_text`], `"<CODE>: <message>"`.
    ///   Authorization, JSON, size and validation failures (request or reply)
    ///   are all `INVALID_IPC_PAYLOAD: Invalid IPC payload`; anything else is a
    ///   domain error returned by the controller, unchanged.
    ///
    /// A controller is called only after every request check passed, and a
    /// controller value is returned only after it passed `Channel::parse_response`.
    pub async fn invoke(
        &self,
        surface: Surface,
        channel: Channel,
        request_json: &str,
    ) -> DesktopResult<String> {
        let args = admit(surface, channel, request_json)?;
        let reply = self.call(channel, args).await?;
        seal(channel, reply)
    }

    /// The controller method behind each channel. `args` is the output of
    /// `Channel::parse_request`: a bare string for the channels the contracts
    /// reduce to their identifier, an object otherwise.
    async fn call(&self, channel: Channel, args: Value) -> DesktopResult<Option<Value>> {
        let Controllers {
            history,
            settings,
            paste,
            overlays,
            shell,
            crypto,
            diagnostics,
            sync,
            pairing,
            onboarding,
        } = &self.controllers;
        match channel {
            Channel::HistoryQuery => reply(history.query_history(typed(args)?).await),
            Channel::HistoryGetPayload => reply(history.get_payload(text(&args)?).await),
            Channel::HistoryGetLinkPreview => {
                reply(history.get_link_preview(member_text(&args, "itemId")?).await)
            }
            Channel::HistoryGetThumbnail => reply(history.get_thumbnail(text(&args)?).await),
            Channel::HistoryStartImageDrag => done(history.start_image_drag(text(&args)?).await),
            Channel::HistoryDeleteItems => reply(history.delete_items(typed(args)?).await),
            Channel::HistoryRestoreDelete => reply(history.restore_delete(text(&args)?).await),
            Channel::HistorySetPinned => reply(
                history
                    .set_pinned(member_text(&args, "id")?, member_flag(&args, "isPinned")?)
                    .await,
            ),
            Channel::HistoryUpdateLanguage => reply(
                history
                    .update_language(member_text(&args, "id")?, member_text(&args, "language")?)
                    .await,
            ),
            Channel::HistorySetOcrText => reply(
                history
                    .set_ocr_text(member_text(&args, "id")?, member_text(&args, "text")?)
                    .await,
            ),
            Channel::HistoryReplaceContent => reply(
                history
                    .replace_item_content(member_text(&args, "id")?, member_text(&args, "content")?)
                    .await,
            ),
            Channel::HistoryAddDerivedImage => {
                reply(history.add_derived_image(member_text(&args, "dataUrl")?).await)
            }
            Channel::HistorySetSnippetTag => {
                let tag = match member(&args, "tag")? {
                    Value::Null => None,
                    other => Some(text(other)?),
                };
                reply(history.set_snippet_tag(member_text(&args, "id")?, tag).await)
            }
            Channel::HistoryGetBySnippetTag => {
                reply(history.get_item_by_snippet_tag(member_text(&args, "tag")?).await)
            }
            Channel::HistoryGetAppIcon => {
                reply(history.get_app_icon(member_text(&args, "executable")?).await)
            }
            Channel::HistoryGetFileAvailability => {
                reply(history.get_file_availability(text(&args)?).await)
            }
            Channel::HistoryGetQuickSlots => reply(history.get_quick_slots().await),
            Channel::HistoryAssignQuickSlot => reply(
                history
                    .assign_quick_slot(
                        member_slot(&args)?,
                        member_text(&args, "itemId")?,
                        member_flag(&args, "replace")?,
                    )
                    .await,
            ),
            Channel::HistoryRemoveQuickSlot => {
                reply(history.remove_quick_slot(member_slot(&args)?).await)
            }
            Channel::HistoryGetArmorySession => reply(history.get_armory_session().await),
            Channel::SettingsGetShared => reply(settings.get_shared_settings().await),
            Channel::SettingsUpdateShared => reply(settings.update_shared_settings(args).await),
            Channel::SettingsGetDesktop => reply(settings.get_desktop_settings().await),
            Channel::SettingsUpdateDesktop => reply(settings.update_desktop_settings(args).await),
            Channel::SettingsPickIgnoredAppExecutable => {
                reply(settings.pick_ignored_app_executable().await)
            }
            Channel::SettingsGetIgnoredAppIcon => reply(
                settings
                    .get_ignored_app_icon(member_text(&args, "executable")?)
                    .await,
            ),
            Channel::PasteExecute => reply(paste.paste(typed(args)?).await),
            Channel::ClipboardCopyItem => reply(paste.copy(typed(args)?).await),
            Channel::ClipboardCopyItems => reply(paste.copy_items(typed(args)?).await),
            Channel::ClipboardPasteItems => reply(paste.paste_items(typed(args)?).await),
            Channel::ShellOpenLink => reply(shell.open_link(text(&args)?).await),
            Channel::OverlayHideTooltip => done(overlays.hide_tooltip().await),
            Channel::TooltipSetPreviewOpen => {
                done(overlays.set_preview_open(member_flag(&args, "open")?).await)
            }
            Channel::OverlayHideArmory => done(overlays.hide_armory().await),
            Channel::OverlayGetState => reply(overlays.get_state(typed(args)?).await),
            Channel::OverlayOpenSettings => done(overlays.open_settings().await),
            Channel::CryptoGetStatus => reply(crypto.get_status().await),
            Channel::CryptoUnlock => reply(
                crypto
                    .unlock_with_passphrase(member_text(&args, "passphrase")?)
                    .await,
            ),
            Channel::CryptoLock => done(crypto.lock().await),
            Channel::CryptoUnlockRecovery => reply(
                crypto
                    .unlock_with_recovery_key(member_text(&args, "recoveryKey")?)
                    .await,
            ),
            Channel::CryptoRotatePassphrase => reply(
                crypto
                    .rotate_passphrase(
                        member_text(&args, "currentPassphrase")?,
                        member_text(&args, "nextPassphrase")?,
                    )
                    .await,
            ),
            Channel::CryptoPrepareEncryption => reply(crypto.prepare_encryption().await),
            Channel::CryptoEnableEncryption => reply(
                crypto
                    .enable_encryption(
                        member_text(&args, "passphrase")?,
                        member_text(&args, "recoveryConfirmation")?,
                    )
                    .await,
            ),
            Channel::CryptoResetPassphrase => reply(
                crypto
                    .reset_passphrase(
                        member_text(&args, "recoveryKey")?,
                        member_text(&args, "nextPassphrase")?,
                    )
                    .await,
            ),
            Channel::SettingsReset => done(settings.reset_settings().await),
            Channel::HistoryClear => reply(history.clear_history().await),
            Channel::HistoryExport => reply(history.export_history().await),
            Channel::HistoryImport => reply(history.import_history(member_text(&args, "json")?).await),
            Channel::DiagnosticsGet => reply(diagnostics.snapshot().await),
            Channel::DiagnosticsExport => reply(diagnostics.export().await),
            Channel::SyncGetStatus => reply(sync.get_status().await),
            Channel::PairingGetState => reply(pairing.get_state().await),
            Channel::PairingStart => reply(pairing.start().await),
            Channel::PairingCancel => done(pairing.cancel().await),
            Channel::PairingApprove => {
                reply(pairing.approve(member_text(&args, "pairingId")?).await)
            }
            Channel::PairingReject => reply(pairing.reject(member_text(&args, "pairingId")?).await),
            Channel::PairingRevoke => reply(pairing.revoke(member_text(&args, "pairingId")?).await),
            Channel::OnboardingGetState => reply(onboarding.get_state().await),
            Channel::OnboardingComplete => done(
                onboarding
                    .complete(typed(member(&args, "browserPairing")?.clone())?)
                    .await,
            ),
            // The profile-setup channels belong to `SetupDispatcher`; a regular
            // dispatcher has no controller for them, whoever asks.
            Channel::SetupGenerateRecoveryKey | Channel::SetupCreateProfile => {
                Err(invalid_ipc_payload())
            }
        }
    }
}

/// Routes the two `setup:*` channels of the first-run profile window.
///
/// It exists only while the profile choice is pending (first-run Phase A), when
/// no [`Dispatcher`] exists yet: the setup window can therefore reach exactly
/// these two channels and nothing else, and no other window can reach them.
pub struct SetupDispatcher {
    controller: Arc<dyn SetupController>,
}

impl SetupDispatcher {
    /// A dispatcher over the profile-setup controller.
    pub fn new(controller: Arc<dyn SetupController>) -> Self {
        Self { controller }
    }

    /// Runs one `setup:*` request; same contract as [`Dispatcher::invoke`].
    /// Every other channel is rejected with `INVALID_IPC_PAYLOAD`.
    pub async fn invoke(
        &self,
        surface: Surface,
        channel: Channel,
        request_json: &str,
    ) -> DesktopResult<String> {
        let args = admit(surface, channel, request_json)?;
        let value = match channel {
            Channel::SetupGenerateRecoveryKey => {
                reply(self.controller.generate_recovery_key().await)?
            }
            Channel::SetupCreateProfile => {
                reply(self.controller.create_profile(typed(args)?).await)?
            }
            _ => return Err(invalid_ipc_payload()),
        };
        seal(channel, value)
    }
}

/// Steps 1-3: authorize, bound, decode and validate. Returns the validated,
/// normalized arguments of the call.
fn admit(surface: Surface, channel: Channel, request_json: &str) -> DesktopResult<Value> {
    if !channel.allowed(surface) {
        return Err(invalid_ipc_payload());
    }
    if request_json.len() > request_byte_limit(channel) {
        return Err(invalid_ipc_payload());
    }
    let payload = json::parse(request_json.as_bytes()).map_err(|_| invalid_ipc_payload())?;
    let args = channel.parse_request(&payload)?;
    if channel == Channel::OverlayGetState && !asks_about_own_overlay(surface, &args) {
        return Err(invalid_ipc_payload());
    }
    Ok(args)
}

/// Steps 5-6: validate the controller's reply and encode it.
fn seal(channel: Channel, reply: Option<Value>) -> DesktopResult<String> {
    match channel.parse_response(reply.as_ref())? {
        None => Ok(VOID_REPLY.to_owned()),
        Some(value) => String::from_utf8(json::bytes(&value)).map_err(|_| invalid_ipc_payload()),
    }
}

/// The overlay surface a window is allowed to query: its own.
fn asks_about_own_overlay(surface: Surface, requested: &Value) -> bool {
    let own = match surface {
        Surface::Tooltip => OverlaySurface::Tooltip,
        Surface::Armory => OverlaySurface::QuickArmory,
        Surface::Settings | Surface::ProfileSetup | Surface::OcrRuntime => return false,
    };
    requested.as_str() == Some(own.as_str())
}

/// Most bytes a request for `channel` may occupy as text before decoding: the
/// channel's bound in UTF-16 units at the widest encoding. It only keeps a
/// hostile text from being decoded at all; `Channel::parse_request` stays the
/// exact check and no compact request that passes it is larger.
fn request_byte_limit(channel: Channel) -> usize {
    let units = match channel {
        Channel::HistoryImport => MAX_HISTORY_TRANSFER_CHARS + IMPORT_ENVELOPE_CHARS,
        Channel::HistoryAddDerivedImage => DERIVED_IMAGE_REQUEST_CHARS,
        _ => MAX_IPC_REQUEST_CHARS,
    };
    units.saturating_mul(MAX_BYTES_PER_UNIT)
}

/// A controller value as the reply candidate of its channel.
fn reply<T: Serialize>(result: ControllerResult<T>) -> DesktopResult<Option<Value>> {
    let value = serde_json::to_value(result?).map_err(|_| invalid_ipc_payload())?;
    Ok(Some(value))
}

/// The reply of a controller that returns nothing (a void channel).
fn done(result: ControllerResult<()>) -> DesktopResult<Option<Value>> {
    result.map(|()| None)
}

/// Typed arguments from validated JSON.
fn typed<T: DeserializeOwned>(value: Value) -> DesktopResult<T> {
    serde_json::from_value(value).map_err(|_| invalid_ipc_payload())
}

/// A validated string argument.
fn text(value: &Value) -> DesktopResult<&str> {
    value.as_str().ok_or_else(invalid_ipc_payload)
}

/// A member of a validated object argument.
fn member<'a>(args: &'a Value, key: &str) -> DesktopResult<&'a Value> {
    args.get(key).ok_or_else(invalid_ipc_payload)
}

/// A string member of a validated object argument.
fn member_text<'a>(args: &'a Value, key: &str) -> DesktopResult<&'a str> {
    text(member(args, key)?)
}

/// A boolean member of a validated object argument.
fn member_flag(args: &Value, key: &str) -> DesktopResult<bool> {
    member(args, key)?.as_bool().ok_or_else(invalid_ipc_payload)
}

/// The quick slot (1..=9) of a validated object argument.
fn member_slot(args: &Value) -> DesktopResult<u8> {
    let slot = member(args, "slot")?
        .as_u64()
        .ok_or_else(invalid_ipc_payload)?;
    u8::try_from(slot).map_err(|_| invalid_ipc_payload())
}
