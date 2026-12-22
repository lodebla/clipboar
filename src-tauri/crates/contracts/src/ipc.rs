//! Frozen 61-channel trust-boundary validation. `None` response means JS undefined, not null.
use crate::validation::{bounded, normalize_snippet_tag};
use crate::{
    CategoryRule, DesktopError, DesktopRectangle, DesktopResult, DesktopSurfaceSettings, Surface,
    string_len, trim_js,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
macro_rules! channels {
    ($($name:ident => $wire:literal),+ $(,)?) => {
        #[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
        pub enum Channel { $(#[serde(rename = $wire)] $name),+ }
        impl Channel {
            pub const ALL: &'static [Self] = &[$(Self::$name),+];
            pub const fn as_str(self) -> &'static str { match self { $(Self::$name => $wire),+ } }
        }
    }
}
channels! {
    HistoryQuery => "history:query", HistoryGetPayload => "history:get-payload", HistoryGetLinkPreview => "history:get-link-preview",
    HistoryGetThumbnail => "history:get-thumbnail", HistoryStartImageDrag => "history:start-image-drag", HistoryDeleteItems => "history:delete-items",
    HistoryRestoreDelete => "history:restore-delete", HistorySetPinned => "history:set-pinned", HistoryUpdateLanguage => "history:update-language",
    HistorySetOcrText => "history:set-ocr-text", HistoryReplaceContent => "history:replace-content", HistoryAddDerivedImage => "history:add-derived-image",
    HistorySetSnippetTag => "history:set-snippet-tag", HistoryGetBySnippetTag => "history:get-by-snippet-tag", HistoryGetAppIcon => "history:get-app-icon",
    HistoryGetFileAvailability => "history:get-file-availability", HistoryGetQuickSlots => "history:get-quick-slots", HistoryAssignQuickSlot => "history:assign-quick-slot",
    HistoryRemoveQuickSlot => "history:remove-quick-slot", HistoryGetArmorySession => "history:get-armory-session",
    SettingsGetShared => "settings:get-shared", SettingsUpdateShared => "settings:update-shared", SettingsGetDesktop => "settings:get-desktop",
    SettingsUpdateDesktop => "settings:update-desktop", SettingsPickIgnoredAppExecutable => "settings:pick-ignored-app-executable", SettingsGetIgnoredAppIcon => "settings:get-ignored-app-icon",
    PasteExecute => "paste:execute", ClipboardCopyItem => "clipboard:copy-item", ClipboardCopyItems => "clipboard:copy-items", ClipboardPasteItems => "clipboard:paste-items",
    ShellOpenLink => "shell:open-link", OverlayHideTooltip => "overlay:hide-tooltip", TooltipSetPreviewOpen => "tooltip:set-preview-open",
    OverlayHideArmory => "overlay:hide-armory", OverlayGetState => "overlay:get-state", OverlayOpenSettings => "overlay:open-settings",
    CryptoGetStatus => "crypto:get-status", CryptoUnlock => "crypto:unlock", CryptoLock => "crypto:lock", CryptoUnlockRecovery => "crypto:unlock-recovery",
    CryptoRotatePassphrase => "crypto:rotate-passphrase", CryptoPrepareEncryption => "crypto:prepare-encryption", CryptoEnableEncryption => "crypto:enable-encryption",
    CryptoResetPassphrase => "crypto:reset-passphrase", SettingsReset => "settings:reset", HistoryClear => "history:clear", HistoryExport => "history:export",
    HistoryImport => "history:import", DiagnosticsGet => "diagnostics:get", DiagnosticsExport => "diagnostics:export", SyncGetStatus => "sync:get-status",
    PairingGetState => "pairing:get-state", PairingStart => "pairing:start", PairingCancel => "pairing:cancel", PairingApprove => "pairing:approve",
    PairingReject => "pairing:reject", PairingRevoke => "pairing:revoke", OnboardingGetState => "onboarding:get-state", OnboardingComplete => "onboarding:complete",
    SetupGenerateRecoveryKey => "setup:generate-recovery-key", SetupCreateProfile => "setup:create-profile"
}
pub const MAX_IPC_REQUEST_CHARS: usize = 1024 * 1024;
pub const MAX_HISTORY_TRANSFER_CHARS: usize = 64 * 1024 * 1024;
fn invalid() -> DesktopError {
    DesktopError::new("INVALID_IPC_PAYLOAD", "Invalid IPC payload")
}
fn ensure(valid: bool) -> DesktopResult<()> {
    if valid { Ok(()) } else { Err(invalid()) }
}
fn exact(value: &Value, required: &[&str], optional: &[&str]) -> bool {
    value.as_object().is_some_and(|m| {
        required.iter().all(|k| m.contains_key(*k))
            && m.keys()
                .all(|k| required.contains(&k.as_str()) || optional.contains(&k.as_str()))
    })
}
fn number(value: &Value) -> bool {
    value.as_f64().is_some_and(f64::is_finite)
}
fn nonnegative(value: &Value) -> bool {
    value.as_f64().is_some_and(|n| n.is_finite() && n >= 0.0)
}
fn safe_integer(value: &Value) -> bool {
    value.as_f64().is_some_and(|n| {
        n.is_finite() && n >= 0.0 && n.fract() == 0.0 && n <= 9_007_199_254_740_991.0
    })
}
fn nonempty(value: &Value) -> bool {
    value.as_str().is_some_and(|s| !trim_js(s).is_empty())
}
fn opaque(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|s| !trim_js(s).is_empty() && string_len(s) <= 256)
}
fn enumeration(value: &Value, choices: &[&str]) -> bool {
    value.as_str().is_some_and(|s| choices.contains(&s))
}
fn slot(value: &Value) -> bool {
    value
        .as_f64()
        .is_some_and(|v| v.fract() == 0.0 && (1.0..=9.0).contains(&v))
}
fn id_pattern(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        (8..=64).contains(&s.len())
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    })
}
fn strings(value: &Value, predicate: impl Fn(&Value) -> bool) -> bool {
    value.as_array().is_some_and(|v| v.iter().all(predicate))
}
fn rect(value: &Value) -> Option<Value> {
    let r: DesktopRectangle = serde_json::from_value(value.clone()).ok()?;
    r.valid().then(|| json!(r))
}
fn project(value: &Value, keys: &[&str]) -> Value {
    Value::Object(
        keys.iter()
            .filter_map(|k| value.get(*k).map(|v| ((*k).into(), v.clone())))
            .collect(),
    )
}
fn secret(value: &Value, max: usize) -> bool {
    value.as_str().is_some_and(|s| string_len(s) <= max)
}
impl Channel {
    pub fn command_name(self) -> String {
        self.as_str().replace([':', '-'], "_")
    }
    pub fn allowed(self, surface: Surface) -> bool {
        use Channel::*;
        use Surface::*;
        match self {
            SetupGenerateRecoveryKey | SetupCreateProfile => surface == ProfileSetup,
            HistoryGetArmorySession | OverlayHideArmory => surface == Armory,
            SettingsGetShared | SyncGetStatus => matches!(surface, Tooltip | Armory | Settings),
            HistoryGetLinkPreview
            | HistoryGetThumbnail
            | HistoryGetAppIcon
            | HistoryGetFileAvailability
            | PasteExecute
            | OverlayGetState => matches!(surface, Tooltip | Armory),
            HistoryQuery
            | HistoryRestoreDelete
            | HistoryGetQuickSlots
            | HistoryAssignQuickSlot
            | HistoryRemoveQuickSlot
            | SettingsUpdateShared
            | SettingsGetDesktop
            | SettingsUpdateDesktop
            | CryptoGetStatus
            | CryptoUnlock => matches!(surface, Tooltip | Settings),
            SettingsPickIgnoredAppExecutable
            | SettingsGetIgnoredAppIcon
            | CryptoLock
            | CryptoUnlockRecovery
            | CryptoRotatePassphrase
            | CryptoPrepareEncryption
            | CryptoEnableEncryption
            | CryptoResetPassphrase
            | SettingsReset
            | HistoryClear
            | HistoryExport
            | HistoryImport
            | DiagnosticsGet
            | DiagnosticsExport
            | PairingGetState
            | PairingStart
            | PairingCancel
            | PairingApprove
            | PairingReject
            | PairingRevoke
            | OnboardingGetState
            | OnboardingComplete => surface == Settings,
            _ => surface == Tooltip,
        }
    }
    pub fn parse_request(self, payload: &Value) -> DesktopResult<Value> {
        use Channel::*;
        if self != HistoryImport {
            let raw = clipboard_manager_host::json::bytes(payload);
            let request_limit = if self == HistoryAddDerivedImage {
                16 * 1024 * 1024 + 64
            } else {
                MAX_IPC_REQUEST_CHARS
            };
            ensure(string_len(std::str::from_utf8(&raw).map_err(|_| invalid())?) <= request_limit)?;
        }
        let mut output = payload.clone();
        match self {
            HistoryGetPayload
            | HistoryGetThumbnail
            | HistoryGetFileAvailability
            | HistoryStartImageDrag => {
                ensure(
                    exact(payload, &["id"], &[])
                        && opaque(&payload["id"])
                        && (self != HistoryStartImageDrag
                            || !payload["id"].as_str().is_some_and(|s| s.contains('\0'))),
                )?;
                output = payload["id"].clone();
            }
            HistoryGetLinkPreview => ensure(
                exact(payload, &["itemId"], &[])
                    && payload["itemId"]
                        .as_str()
                        .is_some_and(|s| !trim_js(s).is_empty() && string_len(s) <= 512),
            )?,
            HistoryDeleteItems => {
                ensure(exact(payload, &["ids"], &[]) && strings(&payload["ids"], opaque))?;
                output = payload["ids"].clone();
            }
            HistoryRestoreDelete => {
                ensure(exact(payload, &["undoToken"], &[]) && opaque(&payload["undoToken"]))?;
                output = payload["undoToken"].clone();
            }
            HistorySetPinned => ensure(
                exact(payload, &["id", "isPinned"], &[])
                    && opaque(&payload["id"])
                    && payload["isPinned"].is_boolean(),
            )?,
            HistoryUpdateLanguage => ensure(
                exact(payload, &["id", "language"], &[])
                    && opaque(&payload["id"])
                    && payload["language"].is_string(),
            )?,
            HistorySetOcrText => ensure(
                exact(payload, &["id", "text"], &[])
                    && opaque(&payload["id"])
                    && secret(&payload["text"], 20000),
            )?,
            HistoryReplaceContent => ensure(
                exact(payload, &["id", "content"], &[])
                    && opaque(&payload["id"])
                    && nonempty(&payload["content"]),
            )?,
            HistoryAddDerivedImage => {
                ensure(exact(payload, &["dataUrl"], &[]) && derived_image(&payload["dataUrl"]))?
            }
            HistorySetSnippetTag => {
                ensure(exact(payload, &["id", "tag"], &[]) && opaque(&payload["id"]))?;
                if !payload["tag"].is_null() {
                    output["tag"] = json!(
                        payload["tag"]
                            .as_str()
                            .and_then(normalize_snippet_tag)
                            .ok_or_else(invalid)?
                    );
                }
            }
            HistoryGetBySnippetTag => {
                ensure(exact(payload, &["tag"], &[]))?;
                output["tag"] = json!(
                    payload["tag"]
                        .as_str()
                        .and_then(normalize_snippet_tag)
                        .ok_or_else(invalid)?
                );
            }
            HistoryGetAppIcon | SettingsGetIgnoredAppIcon => ensure(
                exact(payload, &["executable"], &[])
                    && payload["executable"]
                        .as_str()
                        .is_some_and(|s| bounded(s, 4096, false)),
            )?,
            HistoryAssignQuickSlot => ensure(
                exact(payload, &["slot", "itemId", "replace"], &[])
                    && slot(&payload["slot"])
                    && opaque(&payload["itemId"])
                    && payload["replace"].is_boolean(),
            )?,
            HistoryRemoveQuickSlot => {
                ensure(exact(payload, &["slot"], &[]) && slot(&payload["slot"]))?
            }
            HistoryQuery => {
                ensure(
                    exact(
                        payload,
                        &[
                            "clientId", "token", "query", "category", "filters", "offset", "limit",
                        ],
                        &["expectedRevision"],
                    ) && nonempty(&payload["clientId"])
                        && number(&payload["token"])
                        && payload["query"].is_string()
                        && payload["category"].is_string()
                        && number(&payload["offset"])
                        && number(&payload["limit"])
                        && payload.get("expectedRevision").is_none_or(number),
                )?;
                let f = &payload["filters"];
                ensure(
                    exact(
                        f,
                        &["date", "pin", "source", "language", "app", "format"],
                        &[],
                    ) && enumeration(&f["date"], &["today", "7d", "30d", "all"])
                        && enumeration(&f["pin"], &["all", "pinned", "unpinned"])
                        && enumeration(&f["source"], &["all", "extension", "desktop"])
                        && f["language"].is_string()
                        && f["app"].as_str().is_some_and(|s| bounded(s, 4096, true))
                        && f["format"].as_str().is_some_and(|s| bounded(s, 32, true)),
                )?;
            }
            SettingsUpdateShared => output = parse_settings(payload, false, false)?,
            SettingsUpdateDesktop => output = parse_settings(payload, true, false)?,
            PasteExecute | ClipboardCopyItem => ensure(
                exact(payload, &["itemId", "source"], &[])
                    && opaque(&payload["itemId"])
                    && enumeration(&payload["source"], &["tooltip", "quick-armory"]),
            )?,
            ClipboardCopyItems | ClipboardPasteItems => ensure(
                exact(payload, &["itemIds", "source"], &["separator"])
                    && payload["itemIds"].as_array().is_some_and(|a| {
                        !a.is_empty()
                            && a.len() <= 500
                            && a.iter()
                                .all(|v| opaque(v) && !v.as_str().is_some_and(|s| s.contains('\0')))
                    })
                    && enumeration(&payload["source"], &["tooltip", "quick-armory"])
                    && payload
                        .get("separator")
                        .is_none_or(|v| enumeration(v, &["newline", "space", "none"])),
            )?,
            ShellOpenLink => {
                ensure(exact(payload, &["itemId"], &[]) && opaque(&payload["itemId"]))?;
                output = payload["itemId"].clone();
            }
            TooltipSetPreviewOpen => {
                ensure(exact(payload, &["open"], &[]) && payload["open"].is_boolean())?
            }
            OverlayGetState => {
                ensure(
                    exact(payload, &["surface"], &[])
                        && enumeration(&payload["surface"], &["tooltip", "quick-armory"]),
                )?;
                output = payload["surface"].clone();
            }
            CryptoUnlock => ensure(
                exact(payload, &["passphrase"], &[]) && secret(&payload["passphrase"], 4096),
            )?,
            CryptoUnlockRecovery => ensure(
                exact(payload, &["recoveryKey"], &[]) && secret(&payload["recoveryKey"], 256),
            )?,
            CryptoRotatePassphrase => ensure(
                exact(payload, &["currentPassphrase", "nextPassphrase"], &[])
                    && secret(&payload["currentPassphrase"], 4096)
                    && secret(&payload["nextPassphrase"], 4096),
            )?,
            CryptoEnableEncryption => ensure(
                exact(payload, &["passphrase", "recoveryConfirmation"], &[])
                    && secret(&payload["passphrase"], 4096)
                    && secret(&payload["recoveryConfirmation"], 256),
            )?,
            CryptoResetPassphrase => ensure(
                exact(payload, &["recoveryKey", "nextPassphrase"], &[])
                    && secret(&payload["recoveryKey"], 256)
                    && secret(&payload["nextPassphrase"], 4096),
            )?,
            HistoryImport => ensure(
                exact(payload, &["json"], &[])
                    && payload["json"].as_str().is_some_and(|s| {
                        !s.is_empty() && string_len(s) <= MAX_HISTORY_TRANSFER_CHARS
                    }),
            )?,
            PairingApprove | PairingReject | PairingRevoke => {
                ensure(exact(payload, &["pairingId"], &[]) && id_pattern(&payload["pairingId"]))?
            }
            OnboardingComplete => ensure(
                exact(payload, &["browserPairing"], &[])
                    && enumeration(&payload["browserPairing"], &["paired", "postponed"]),
            )?,
            SetupCreateProfile => {
                if payload["mode"] == "plain" {
                    ensure(exact(payload, &["mode"], &[]))?;
                } else {
                    ensure(
                        payload["mode"] == "encrypted"
                            && exact(
                                payload,
                                &["mode", "passphrase", "recoveryConfirmation"],
                                &[],
                            )
                            && secret(&payload["passphrase"], 4096)
                            && secret(&payload["recoveryConfirmation"], 256),
                    )?;
                }
            }
            _ => ensure(exact(payload, &[], &[]))?,
        }
        Ok(output)
    }
}
fn derived_image(value: &Value) -> bool {
    let Some(s) = value.as_str().filter(|s| string_len(s) <= 16 * 1024 * 1024) else {
        return false;
    };
    let Some(body) = [
        "data:image/png;base64,",
        "data:image/jpeg;base64,",
        "data:image/webp;base64,",
    ]
    .iter()
    .find_map(|p| s.strip_prefix(p)) else {
        return false;
    };
    base64_body(body) && body.len() % 4 == 0
}
fn base64_body(s: &str) -> bool {
    let body = s.trim_end_matches('=');
    !body.is_empty()
        && s.len() - body.len() <= 2
        && body
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
}
const SHARED: &[&str] = &[
    "historyLimit",
    "retentionDays",
    "tooltipDensity",
    "themeName",
    "categoryRules",
    "armoryMode",
    "armoryHistoryLimit",
    "armorySize",
    "dateFormat",
    "showAbsoluteDateInDetail",
    "linkPreviews",
    "ocrEnabled",
    "colorCategory",
    "multiPasteSeparator",
];
const DESKTOP: &[&str] = &[
    "launchAtLogin",
    "watcherPaused",
    "autoPasteEnabled",
    "pasteDelayMs",
    "armoryRetainConfirmedItemInClipboard",
    "tooltipPlacement",
    "armoryPlacement",
    "tooltipPinned",
    "tooltipBoundsByDisplay",
    "ignoredApps",
    "shortcuts",
];
fn parse_settings(payload: &Value, desktop: bool, full: bool) -> DesktopResult<Value> {
    let fields = if desktop { DESKTOP } else { SHARED };
    let map = payload.as_object().ok_or_else(invalid)?;
    let optional = if desktop {
        &["contextualRanking"][..]
    } else {
        &[]
    };
    ensure(!full || exact(payload, fields, optional))?;
    let mut normalized = Map::new();
    for (key, value) in map {
        ensure(fields.contains(&key.as_str()) || optional.contains(&key.as_str()))?;
        let parsed =
            match key.as_str() {
                "historyLimit" | "retentionDays" | "pasteDelayMs" => {
                    ensure(nonnegative(value))?;
                    json!(value.as_f64().expect("checked").trunc())
                }
                "armoryHistoryLimit" => {
                    ensure(number(value))?;
                    json!(value.as_f64().expect("checked").trunc().clamp(1.0, 20.0))
                }
                "categoryRules" => {
                    let rules = value
                        .as_array()
                        .and_then(|a| {
                            a.iter()
                                .map(CategoryRule::parse)
                                .collect::<Option<Vec<_>>>()
                        })
                        .ok_or_else(invalid)?;
                    json!(rules)
                }
                "tooltipBoundsByDisplay" => {
                    let bounds = value.as_object().ok_or_else(invalid)?;
                    let mut out = Map::new();
                    for (key, value) in bounds {
                        ensure(!trim_js(key).is_empty())?;
                        out.insert(key.clone(), rect(value).ok_or_else(invalid)?);
                    }
                    Value::Object(out)
                }
                "shortcuts" => {
                    let keys = DesktopSurfaceSettings::default().shortcuts;
                    ensure(value.as_object().is_some_and(|m| {
                        m.iter().all(|(k, v)| keys.contains_key(k) && nonempty(v))
                    }))?;
                    value.clone()
                }
                "ignoredApps" => {
                    ensure(value.as_array().is_some_and(|a| {
                        a.len() <= 100
                            && a.iter()
                                .all(|v| v.as_str().is_some_and(|s| bounded(s, 4096, false)))
                    }))?;
                    let mut apps = Vec::new();
                    for v in value.as_array().expect("checked") {
                        let v = crate::settings::normalize_executable(v.as_str().expect("checked"));
                        if !apps.contains(&v) {
                            apps.push(v);
                        }
                    }
                    json!(apps)
                }
                "tooltipDensity" => {
                    ensure(enumeration(value, &["compact", "detailed", "cards"]))?;
                    value.clone()
                }
                "themeName" => {
                    ensure(enumeration(
                        value,
                        &["midnight", "light", "nord", "cyberpunk", "noir", "phosphor"],
                    ))?;
                    value.clone()
                }
                "armoryMode" => {
                    ensure(enumeration(value, &["chronological", "assigned", "mixed"]))?;
                    value.clone()
                }
                "armorySize" => {
                    ensure(enumeration(value, &["standard", "large"]))?;
                    value.clone()
                }
                "dateFormat" => {
                    ensure(enumeration(value, &["relative", "absolute"]))?;
                    value.clone()
                }
                "multiPasteSeparator" => {
                    ensure(enumeration(value, &["newline", "space", "none"]))?;
                    value.clone()
                }
                "tooltipPlacement" => {
                    ensure(enumeration(
                        value,
                        &["active-monitor-center", "near-caret", "last-position"],
                    ))?;
                    value.clone()
                }
                "armoryPlacement" => {
                    ensure(enumeration(
                        value,
                        &["bottom-center", "near-caret", "screen-center"],
                    ))?;
                    value.clone()
                }
                _ => {
                    ensure(value.is_boolean())?;
                    value.clone()
                }
            };
        normalized.insert(key.clone(), parsed);
    }
    if full {
        let ranking = normalized.shift_remove("contextualRanking");
        Ok(Value::Object(
            fields
                .iter()
                .map(|key| {
                    (
                        (*key).into(),
                        normalized.shift_remove(*key).expect("checked full"),
                    )
                })
                .chain(ranking.map(|value| ("contextualRanking".into(), value)))
                .collect(),
        ))
    } else {
        Ok(Value::Object(normalized))
    }
}

const THUMBNAIL_STATES: &[&str] = &["missing", "pending", "ready", "failed"];
const ADAPTERS: &[&str] = &["window-keystroke", "powershell-uia", "dotnet-helper"];
const CRYPTO_ERRORS: &[&str] = &[
    "AUTHENTICATION_FAILED",
    "CORRUPT_WRAPPING_SLOT",
    "CORRUPT_WINDOWS_KEY_BLOB",
    "INVALID_PROFILE",
    "PROFILE_LOCKED",
    "PROFILE_MISMATCH",
    "UNSUPPORTED_CRYPTO_MODE",
    "WINDOWS_KEY_STORE_UNAVAILABLE",
    "WRONG_KEY_VERSION",
    "WRONG_PASSPHRASE",
    "WRONG_RECOVERY_KEY",
];
const ACTION_ERRORS: &[&str] = &[
    "WRONG_PASSPHRASE",
    "WRONG_RECOVERY_KEY",
    "PASSPHRASE_INVALID",
    "RECOVERY_MISMATCH",
    "NO_PENDING_RECOVERY_KEY",
    "ALREADY_ENCRYPTED",
    "UNSUPPORTED_CRYPTO_MODE",
    "BUSY",
    "FAILED",
];
fn optional(value: &Value, field: &str, test: impl Fn(&Value) -> bool) -> bool {
    value.get(field).is_none_or(test)
}
fn clip_type(value: &Value) -> bool {
    enumeration(value, &["text", "image", "link", "code", "file"])
}
fn source_context(value: &Value) -> bool {
    exact(value, &["domain", "pageTitle"], &["faviconUrl"])
        && value["domain"].is_string()
        && value["pageTitle"].is_string()
        && optional(value, "faviconUrl", Value::is_string)
}
fn features(value: &Value, has_content: bool) -> bool {
    crate::validation::valid_clip_features(
        value,
        true,
        if has_content {
            value["content"].as_str()
        } else {
            None
        },
    )
}
fn catalog_entry(value: &Value) -> bool {
    exact(
        value,
        &[
            "id",
            "timestamp",
            "type",
            "isPinned",
            "source",
            "preview",
            "hasPayload",
            "thumbnailState",
        ],
        &[
            "language",
            "customCategory",
            "exclusiveCategory",
            "sourceContext",
            "thumbnailRetryAt",
            "ocrText",
            "files",
            "sourceApp",
            "snippetTag",
            "positionId",
        ],
    ) && nonempty(&value["id"])
        && number(&value["timestamp"])
        && clip_type(&value["type"])
        && value["isPinned"].is_boolean()
        && enumeration(&value["source"], &["extension", "desktop"])
        && value["preview"].is_string()
        && value["hasPayload"].is_boolean()
        && enumeration(&value["thumbnailState"], THUMBNAIL_STATES)
        && ["language", "customCategory", "exclusiveCategory"]
            .iter()
            .all(|key| optional(value, key, Value::is_string))
        && optional(value, "sourceContext", source_context)
        && optional(value, "thumbnailRetryAt", nonnegative)
        && features(value, false)
}
fn payload_record(value: &Value) -> bool {
    exact(value, &["id", "type", "content"], &["files"])
        && nonempty(&value["id"])
        && clip_type(&value["type"])
        && value["content"].is_string()
        && features(value, true)
}
fn thumbnail(value: &Value) -> bool {
    exact(
        value,
        &[
            "id",
            "dataUrl",
            "width",
            "height",
            "format",
            "byteLength",
            "mediaRevision",
        ],
        &[],
    ) && nonempty(&value["id"])
        && nonempty(&value["dataUrl"])
        && ["width", "height", "byteLength", "mediaRevision"]
            .iter()
            .all(|k| nonnegative(&value[k]))
        && enumeration(&value["format"], &["image/webp", "image/png"])
}
fn mutation(value: &Value) -> bool {
    exact(
        value,
        &["revision", "reason", "ids"],
        &[
            "undoToken",
            "expiresAt",
            "retentionDroppedIds",
            "replacement",
        ],
    ) && number(&value["revision"])
        && enumeration(
            &value["reason"],
            &[
                "add",
                "delete",
                "restore",
                "pin",
                "update-language",
                "update-ocr",
                "update-snippet",
                "replace-content",
                "replace",
                "native-sync",
                "startup-prune",
                "settings-change",
            ],
        )
        && strings(&value["ids"], nonempty)
        && optional(value, "undoToken", nonempty)
        && optional(value, "expiresAt", number)
        && optional(value, "retentionDroppedIds", |v| strings(v, nonempty))
        && optional(value, "replacement", |v| {
            exact(v, &["from", "to"], &[]) && nonempty(&v["from"]) && nonempty(&v["to"])
        })
}
fn facets(value: &Value) -> bool {
    exact(value, &["tabCounts", "languages", "apps", "formats"], &[])
        && value["tabCounts"]
            .as_object()
            .is_some_and(|m| m.values().all(number))
        && strings(&value["languages"], Value::is_string)
        && strings(&value["formats"], |v| {
            v.as_str().is_some_and(|s| bounded(s, 32, true))
        })
        && strings(&value["apps"], |v| {
            exact(v, &["name", "executable"], &[])
                && v["name"].as_str().is_some_and(|s| bounded(s, 160, true))
                && v["executable"]
                    .as_str()
                    .is_some_and(|s| bounded(s, 4096, true))
        })
}
fn armory_entry(value: &Value) -> bool {
    if !exact(
        value,
        &["id", "timestamp", "type", "preview", "isPinned"],
        &[
            "slot",
            "customCategory",
            "language",
            "sourceDomain",
            "mediaRevision",
            "files",
            "sourceApp",
        ],
    ) || !nonempty(&value["id"])
        || !number(&value["timestamp"])
        || !clip_type(&value["type"])
        || !value["preview"].is_string()
        || !value["isPinned"].is_boolean()
    {
        return false;
    }
    crate::validation::valid_clip_features(value, false, None)
        && optional(value, "slot", slot)
        && ["customCategory", "language", "sourceDomain"]
            .iter()
            .all(|k| optional(value, k, Value::is_string))
        && optional(value, "mediaRevision", nonnegative)
}
fn slot_view(value: &Value) -> bool {
    exact(value, &["slot", "item"], &[]) && slot(&value["slot"]) && armory_entry(&value["item"])
}
fn suggested_ids(value: &Value) -> bool {
    value.as_array().is_some_and(|ids| {
        (1..=8).contains(&ids.len())
            && ids.iter().enumerate().all(|(index, id)| {
                id.as_str()
                    .is_some_and(|id| !trim_js(id).is_empty() && string_len(id) <= 256)
                    && !ids[..index].contains(id)
            })
    })
}

fn overlay(value: &Value) -> Option<Value> {
    if !exact(value, &["surface", "visible", "target", "pasteWarmup"], &[])
        || !enumeration(&value["surface"], &["tooltip", "quick-armory"])
        || !value["visible"].is_boolean()
        || !(value["pasteWarmup"].is_null()
            || enumeration(&value["pasteWarmup"], &["starting", "ready-next-open"]))
    {
        return None;
    }
    let target = &value["target"];
    if !target.is_null()
        && !(exact(
            target,
            &["label", "adapter", "capturedAt"],
            &["suggestedIds"],
        ) && target["label"]
            .as_str()
            .is_some_and(|s| !trim_js(s).is_empty() && string_len(s) <= 80)
            && enumeration(&target["adapter"], ADAPTERS)
            && nonnegative(&target["capturedAt"])
            && optional(target, "suggestedIds", |ids| {
                value["visible"] == true && suggested_ids(ids)
            }))
    {
        return None;
    }
    Some(project(
        value,
        &["surface", "visible", "target", "pasteWarmup"],
    ))
}
fn fingerprint(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        let groups: Vec<_> = s.split('-').collect();
        groups.len() == 4
            && groups.iter().all(|s| {
                s.len() == 4
                    && s.bytes()
                        .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
            })
    })
}
fn pairing_code(value: &Value) -> bool {
    exact(value, &["code", "expiresAt"], &[])
        && value["code"].as_str().is_some_and(|s| {
            s.len() == 8
                && s.bytes()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        })
        && safe_integer(&value["expiresAt"])
}
fn pairing_state(value: &Value) -> bool {
    exact(
        value,
        &[
            "available",
            "desktopFingerprint",
            "code",
            "pending",
            "paired",
        ],
        &[],
    ) && value["available"].is_boolean()
        && (value["desktopFingerprint"].is_null() || fingerprint(&value["desktopFingerprint"]))
        && (value["code"].is_null() || pairing_code(&value["code"]))
        && [("pending", "expiresAt"), ("paired", "pairedAt")]
            .iter()
            .all(|(list, time)| {
                strings(&value[list], |v| {
                    exact(v, &["pairingId", "label", "fingerprint", time], &[])
                        && id_pattern(&v["pairingId"])
                        && v["label"]
                            .as_str()
                            .is_some_and(|s| !trim_js(s).is_empty() && string_len(s) <= 64)
                        && fingerprint(&v["fingerprint"])
                        && safe_integer(&v[time])
                })
            })
}
fn data_url(value: &Value, max: usize) -> bool {
    let Some(s) = value.as_str().filter(|s| string_len(s) <= max) else {
        return false;
    };
    let lower = s.to_ascii_lowercase();
    let Some(body) = ["png", "jpeg", "webp", "gif", "x-icon", "vnd.microsoft.icon"]
        .iter()
        .find_map(|kind| lower.strip_prefix(&format!("data:image/{kind};base64,")))
    else {
        return false;
    };
    base64_body(body) && body.len() % 4 != 1 && (!body.contains('=') || body.len() % 4 == 0)
}
fn link_preview(value: &Value) -> bool {
    value.is_null()
        || (exact(value, &["url"], &["title", "siteName", "image", "icon"])
            && value["url"].as_str().is_some_and(|s| {
                crate::link_preview::parse_previewable_url(s).is_some_and(|u| u.as_str() == s)
            })
            && optional(value, "title", |v| secret(v, 300))
            && optional(value, "siteName", |v| secret(v, 120))
            && optional(value, "image", |v| data_url(v, 64 * 1024))
            && optional(value, "icon", |v| data_url(v, 8 * 1024)))
}
impl Channel {
    pub fn parse_response(self, payload: Option<&Value>) -> DesktopResult<Option<Value>> {
        use Channel::*;
        let is_void = matches!(
            self,
            HistoryStartImageDrag
                | OverlayHideTooltip
                | TooltipSetPreviewOpen
                | OverlayHideArmory
                | OverlayOpenSettings
                | CryptoLock
                | SettingsReset
                | PairingCancel
                | OnboardingComplete
        );
        if is_void {
            ensure(payload.is_none())?;
            return Ok(None);
        }
        let value = payload.ok_or_else(invalid)?;
        let mut output = value.clone();
        let valid = match self {
            HistoryQuery => {
                exact(
                    value,
                    &[
                        "success", "items", "revision", "token", "hasMore", "reset", "facets",
                    ],
                    &["stale", "error"],
                ) && value["success"].is_boolean()
                    && strings(&value["items"], catalog_entry)
                    && number(&value["revision"])
                    && number(&value["token"])
                    && value["hasMore"].is_boolean()
                    && value["reset"].is_boolean()
                    && facets(&value["facets"])
                    && optional(value, "stale", Value::is_boolean)
                    && optional(value, "error", Value::is_string)
            }
            HistoryGetPayload => {
                exact(value, &["success"], &["payload", "error"])
                    && value["success"].is_boolean()
                    && optional(value, "payload", payload_record)
                    && optional(value, "error", Value::is_string)
            }
            HistoryGetThumbnail => {
                exact(value, &["success", "id", "state"], &["thumbnail", "error"])
                    && value["success"].is_boolean()
                    && nonempty(&value["id"])
                    && enumeration(&value["state"], THUMBNAIL_STATES)
                    && optional(value, "thumbnail", thumbnail)
                    && optional(value, "error", Value::is_string)
            }
            HistoryGetLinkPreview => link_preview(value),
            HistoryGetAppIcon | SettingsGetIgnoredAppIcon => {
                value.is_null()
                    || (value
                        .as_str()
                        .is_some_and(|s| s.starts_with("data:image/png;base64,"))
                        && data_url(value, 64 * 1024))
            }
            SettingsPickIgnoredAppExecutable => {
                value.is_null() || value.as_str().is_some_and(|s| bounded(s, 4096, false))
            }
            HistoryGetFileAvailability => value.is_boolean(),
            HistoryGetBySnippetTag => {
                value.is_null()
                    || (exact(
                        value,
                        &[
                            "id",
                            "timestamp",
                            "type",
                            "content",
                            "isPinned",
                            "source",
                            "snippetTag",
                        ],
                        &[
                            "language",
                            "searchableText",
                            "ocrText",
                            "files",
                            "sourceApp",
                            "customCategory",
                            "exclusiveCategory",
                            "sourceContext",
                            "positionId",
                        ],
                    ) && nonempty(&value["id"])
                        && number(&value["timestamp"])
                        && clip_type(&value["type"])
                        && value["content"].is_string()
                        && value["isPinned"].is_boolean()
                        && enumeration(&value["source"], &["extension", "desktop"])
                        && features(value, true)
                        && [
                            "language",
                            "searchableText",
                            "customCategory",
                            "exclusiveCategory",
                        ]
                        .iter()
                        .all(|key| optional(value, key, Value::is_string))
                        && optional(value, "sourceContext", source_context))
            }
            HistoryDeleteItems
            | HistoryRestoreDelete
            | HistorySetPinned
            | HistoryUpdateLanguage
            | HistorySetOcrText
            | HistoryReplaceContent
            | HistoryAddDerivedImage
            | HistorySetSnippetTag
            | HistoryClear => mutation(value),
            HistoryGetQuickSlots => strings(value, slot_view),
            HistoryAssignQuickSlot | HistoryRemoveQuickSlot => {
                exact(value, &["success", "slots"], &["conflict", "error"])
                    && value["success"].is_boolean()
                    && strings(&value["slots"], slot_view)
                    && optional(value, "conflict", slot_view)
                    && optional(value, "error", Value::is_string)
            }
            HistoryGetArmorySession => {
                exact(
                    value,
                    &["mode", "entries", "lanes", "slots", "selectedId"],
                    &[],
                ) && enumeration(&value["mode"], &["chronological", "assigned", "mixed"])
                    && strings(&value["entries"], armory_entry)
                    && strings(&value["lanes"], |v| {
                        exact(v, &["key", "label", "entries"], &[])
                            && nonempty(&v["key"])
                            && v["label"].is_string()
                            && v["entries"]
                                .as_array()
                                .is_some_and(|a| !a.is_empty() && a.iter().all(armory_entry))
                    })
                    && strings(&value["slots"], slot_view)
                    && (value["selectedId"].is_null() || nonempty(&value["selectedId"]))
            }
            SettingsGetShared | SettingsUpdateShared => {
                output = parse_settings(value, false, true)?;
                true
            }
            SettingsGetDesktop | SettingsUpdateDesktop => {
                output = parse_settings(value, true, true)?;
                true
            }
            PasteExecute | ClipboardCopyItem | ClipboardCopyItems | ClipboardPasteItems => {
                let valid = enumeration(
                    &value["status"],
                    &[
                        "confirmed",
                        "injected-unverified",
                        "copied-only",
                        "target-stale",
                        "permission-denied",
                        "unsupported",
                    ],
                ) && value["copied"].is_boolean()
                    && value["injected"].is_boolean()
                    && enumeration(&value["adapter"], ADAPTERS)
                    && optional(value, "diagnosticCode", nonempty);
                output = project(
                    value,
                    &["status", "copied", "injected", "adapter", "diagnosticCode"],
                );
                valid
            }
            ShellOpenLink | SetupCreateProfile => {
                exact(value, &["success"], &["error"])
                    && value["success"].is_boolean()
                    && optional(value, "error", Value::is_string)
            }
            OverlayGetState => {
                output = overlay(value).ok_or_else(invalid)?;
                true
            }
            CryptoGetStatus => {
                exact(value, &["mode", "locked", "keyVersion"], &[])
                    && enumeration(&value["mode"], &["plain", "encrypted"])
                    && value["locked"].is_boolean()
                    && number(&value["keyVersion"])
            }
            CryptoUnlock | CryptoUnlockRecovery => {
                (value["success"] == true
                    && exact(value, &["success", "mode", "keyVersion"], &[])
                    && enumeration(&value["mode"], &["plain", "encrypted"])
                    && number(&value["keyVersion"]))
                    || (value["success"] == false
                        && exact(value, &["success", "error"], &[])
                        && enumeration(&value["error"], CRYPTO_ERRORS))
            }
            CryptoRotatePassphrase | CryptoEnableEncryption | CryptoResetPassphrase => {
                exact(value, &["success"], &["error"])
                    && value["success"].is_boolean()
                    && optional(value, "error", |v| enumeration(v, ACTION_ERRORS))
            }
            CryptoPrepareEncryption
            | HistoryExport
            | DiagnosticsExport
            | SetupGenerateRecoveryKey => value.is_string(),
            HistoryImport => {
                exact(value, &["imported", "skipped"], &[])
                    && nonnegative(&value["imported"])
                    && nonnegative(&value["skipped"])
            }
            DiagnosticsGet => value.is_object(),
            SyncGetStatus => enumeration(value, &["offline", "connecting", "live", "error"]),
            PairingGetState | PairingApprove | PairingReject | PairingRevoke => {
                pairing_state(value)
            }
            PairingStart => pairing_code(value),
            OnboardingGetState => {
                let shortcuts = &value["shortcuts"];
                let valid = value.is_object()
                    && value["active"].is_boolean()
                    && (value["completedAt"].is_null() || nonnegative(&value["completedAt"]))
                    && enumeration(
                        &value["browserPairing"],
                        &["pending", "paired", "postponed"],
                    )
                    && enumeration(&value["profileMode"], &["plain", "encrypted"])
                    && value["launchAtLogin"].is_boolean()
                    && ["toggleTooltip", "toggleArmory", "pauseWatcher"]
                        .iter()
                        .all(|k| shortcuts[k].is_string())
                    && strings(&value["shortcutConflicts"], Value::is_string)
                    && value["directPaste"].is_boolean();
                output = project(
                    value,
                    &[
                        "active",
                        "completedAt",
                        "browserPairing",
                        "profileMode",
                        "launchAtLogin",
                        "shortcuts",
                        "shortcutConflicts",
                        "directPaste",
                    ],
                );
                output["shortcuts"] = project(
                    shortcuts,
                    &["toggleTooltip", "toggleArmory", "pauseWatcher"],
                );
                valid
            }
            _ => false,
        };
        ensure(valid)?;
        Ok(Some(output))
    }
}

pub fn parse_event(channel: &str, payload: &Value) -> DesktopResult<Value> {
    let (kind, fields) = match channel {
        "history:invalidated" => ("history-invalidated", &["revision"][..]),
        "quick-armory:invalidated" => ("quick-armory-invalidated", &[][..]),
        "settings:invalidated" => ("settings-invalidated", &["namespace"][..]),
        "lock-state:changed" => ("lock-state-changed", &["locked"][..]),
        "sync-status:changed" => ("sync-status-changed", &["status"][..]),
        "overlay-state:changed" => ("overlay-state-changed", &["state"][..]),
        "pairing:changed" => ("pairing-changed", &[][..]),
        _ => return Err(invalid()),
    };
    let keys: Vec<_> = std::iter::once("type")
        .chain(fields.iter().copied())
        .collect();
    ensure(exact(payload, &keys, &[]) && payload["type"] == kind)?;
    match channel {
        "history:invalidated" => ensure(number(&payload["revision"]))?,
        "settings:invalidated" => {
            ensure(enumeration(&payload["namespace"], &["shared", "surface"]))?
        }
        "lock-state:changed" => ensure(payload["locked"].is_boolean())?,
        "sync-status:changed" => ensure(enumeration(
            &payload["status"],
            &["offline", "connecting", "live", "error"],
        ))?,
        "overlay-state:changed" => {
            ensure(overlay(&payload["state"]).is_some())?;
        }
        _ => {}
    }
    Ok(payload.clone())
}
