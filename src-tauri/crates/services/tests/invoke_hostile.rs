//! Hostile requests: malformed, oversized, unknown-field and unauthorized calls
//! fail closed with `INVALID_IPC_PAYLOAD` before any controller is touched.
//!
//! Ported from `tests/unit/electron/ipc-validation.test.ts` ("hostile renderer
//! requests", `REJECTED_REQUESTS`) and `tests/security/ipc-boundary.test.ts`
//! (per-surface hostile payloads and authorization, native drag boundary,
//! derived-image and request-size bounds, bounded crypto secrets).
mod invoke_common;

use clipboard_manager_host::json;
use desktop_contracts::ipc::{MAX_HISTORY_TRANSFER_CHARS, MAX_IPC_REQUEST_CHARS};
use desktop_contracts::{Channel, DesktopResult, Surface};
use invoke_common::*;
use serde_json::{Map, Value, json};

/// The oracle's `MAX_DERIVED_IMAGE_CHARS`.
const MAX_DERIVED_IMAGE_CHARS: usize = 16 * 1024 * 1024;

fn assert_rejected(result: &DesktopResult<String>, what: &str) {
    match result {
        Err(error) => {
            assert_eq!(error.code, "INVALID_IPC_PAYLOAD", "{what}");
            assert_eq!(error.message, "Invalid IPC payload", "{what}");
        }
        Ok(reply) => panic!("{what}: accepted with reply {reply}"),
    }
}

/// Invokes a hostile request from one specific surface and checks the clean rejection.
async fn assert_fails_closed_at(
    harness: &Harness,
    surface: Surface,
    channel: Channel,
    request_json: &str,
    what: &str,
) {
    harness.mock.clear();
    let result = harness.invoke(surface, channel, request_json).await;
    assert_rejected(&result, what);
    assert!(harness.mock.calls().is_empty(), "{what}: reached a controller");
}

/// Invokes `channel` from its home surface and checks the clean rejection.
async fn assert_fails_closed(harness: &Harness, channel: Channel, request_json: &str, what: &str) {
    assert_fails_closed_at(harness, home_surface(channel), channel, request_json, what).await;
}

fn x(units: usize) -> String {
    "x".repeat(units)
}

// ipc-validation: "fails closed for %j without reaching a service".
#[tokio::test]
async fn invoke_fails_closed_for_every_ported_hostile_request() {
    let query = valid_query();
    let with = |extra: (&str, Value)| {
        let mut request = query.as_object().cloned().expect("object");
        request.insert(extra.0.to_owned(), extra.1);
        Value::Object(request)
    };
    let requests: Vec<(Channel, Value)> = vec![
        // Unknown fields must not ride along on valid commands.
        (Channel::HistorySetPinned, json!({ "id": "clip-1", "isPinned": true, "command": "arbitrary-shell" })),
        (Channel::HistoryQuery, with(("command", json!("arbitrary-shell")))),
        (Channel::SettingsUpdateShared, json!({ "themeName": "nord", "command": "arbitrary-shell" })),
        (Channel::OverlayHideTooltip, json!({ "command": "arbitrary-shell" })),
        (Channel::TooltipSetPreviewOpen, json!({ "open": true, "command": "arbitrary-shell" })),
        (Channel::TooltipSetPreviewOpen, json!({ "open": "yes" })),
        (Channel::TooltipSetPreviewOpen, json!({})),
        // Malformed identifiers.
        (Channel::HistorySetPinned, json!({ "id": "", "isPinned": true })),
        (Channel::HistorySetPinned, json!({ "id": 42, "isPinned": true })),
        (Channel::HistoryGetPayload, json!({ "id": "" })),
        (Channel::HistoryRestoreDelete, json!({ "undoToken": "" })),
        (Channel::HistoryGetLinkPreview, json!({ "itemId": x(513) })),
        (Channel::HistoryGetLinkPreview, json!({ "itemId": "clip-1", "url": "https://example.com/" })),
        (Channel::HistoryAssignQuickSlot, json!({ "slot": 99, "itemId": "clip-1", "replace": false })),
        (Channel::HistoryAssignQuickSlot, json!({ "slot": 3, "itemId": "", "replace": false })),
        // Malformed argument shapes.
        (Channel::HistoryDeleteItems, json!({ "ids": "clip-1" })),
        (Channel::HistoryUpdateLanguage, json!({ "id": "clip-1", "language": 42 })),
        (Channel::SettingsUpdateDesktop, json!({ "watcherPaused": "yes" })),
        (Channel::CryptoUnlock, json!({ "passphrase": 42 })),
        (Channel::CryptoPrepareEncryption, json!({ "unexpected": true })),
        (Channel::CryptoEnableEncryption, json!({ "passphrase": "secret", "recoveryConfirmation": "key", "extra": true })),
        (Channel::CryptoEnableEncryption, json!({ "passphrase": x(4097), "recoveryConfirmation": "key" })),
        (Channel::CryptoEnableEncryption, json!({ "passphrase": "secret", "recoveryConfirmation": x(257) })),
        (Channel::CryptoResetPassphrase, json!({ "recoveryKey": "key", "nextPassphrase": 42 })),
        (Channel::CryptoResetPassphrase, json!({ "recoveryKey": x(257), "nextPassphrase": "secret" })),
        (Channel::CryptoResetPassphrase, json!({ "recoveryKey": "key", "nextPassphrase": x(4097) })),
        (Channel::CryptoRotatePassphrase, json!({ "currentPassphrase": x(4097), "nextPassphrase": "secret" })),
        (Channel::CryptoUnlock, json!({ "passphrase": x(4097) })),
        (Channel::CryptoUnlockRecovery, json!({ "recoveryKey": x(257) })),
        (Channel::PasteExecute, json!({ "itemId": "clip-1", "source": "arbitrary-shell" })),
        (Channel::PasteExecute, json!({ "itemId": "clip-1", "source": "quick-armory", "payload": { "id": "clip-1", "type": "text", "content": "forged" } })),
        (Channel::PasteExecute, json!({ "itemId": "  ", "source": "quick-armory" })),
        (Channel::HistoryQuery, with(("limit", json!("all")))),
        (Channel::PairingGetState, json!({ "unknown": true })),
        (Channel::PairingStart, Value::Null),
        (Channel::PairingCancel, json!({ "unknown": true })),
        (Channel::PairingApprove, json!({ "pairingId": "short" })),
        (Channel::PairingReject, json!({ "pairingId": "browser_123", "command": "arbitrary-shell" })),
        (Channel::PairingRevoke, json!({ "pairingId": "browser.456" })),
        // OCR text, content replacement and snippet tags.
        (Channel::HistorySetOcrText, json!({ "id": "clip-1", "text": x(20_001) })),
        (Channel::HistorySetOcrText, json!({ "id": "clip-1", "text": 42 })),
        (Channel::HistorySetOcrText, json!({ "id": "", "text": "ok" })),
        (Channel::HistoryReplaceContent, json!({ "id": "clip-1", "content": "   " })),
        (Channel::HistoryReplaceContent, json!({ "id": "clip-1", "content": "ok", "type": "image" })),
        (Channel::HistorySetSnippetTag, json!({ "id": "clip-1", "tag": " firma" })),
        (Channel::HistorySetSnippetTag, json!({ "id": "clip-1", "tag": "firma--mail" })),
        (Channel::HistorySetSnippetTag, json!({ "id": "clip-1", "tag": "a".repeat(33) })),
        (Channel::HistorySetSnippetTag, json!({ "id": "clip-1" })),
        (Channel::HistoryGetBySnippetTag, json!({ "tag": "::firma" })),
        (Channel::HistoryGetAppIcon, json!({ "executable": "" })),
        (Channel::HistoryGetAppIcon, json!({ "executable": "a\0.exe" })),
        (Channel::HistoryGetAppIcon, json!({ "executable": x(4_097) })),
    ];
    let harness = Harness::new();
    for (channel, request) in requests {
        assert_fails_closed(
            &harness,
            channel,
            &text(&request),
            &format!("{} {:.80}", channel.as_str(), text(&request)),
        )
        .await;
    }
}

/// The accepted request with its first string (or string-array) member made too
/// large: same shape, only the size is wrong. Requests without such a member are
/// replaced by a text above the request bound.
fn oversized_request(channel: Channel, valid: &Value) -> String {
    if channel == Channel::HistoryImport {
        return text(&json!({ "json": x(MAX_HISTORY_TRANSFER_CHARS + 1) }));
    }
    if channel == Channel::HistoryAddDerivedImage {
        return text(&json!({ "dataUrl": x(MAX_DERIVED_IMAGE_CHARS + 1) }));
    }
    let huge = x(MAX_IPC_REQUEST_CHARS + 1);
    if let Some(members) = valid.as_object() {
        for (key, value) in members {
            let replaced = match value {
                Value::String(_) => Some(Value::String(huge.clone())),
                Value::Array(items) if items.first().is_some_and(Value::is_string) => {
                    Some(json!([huge]))
                }
                _ => None,
            };
            if let Some(replaced) = replaced {
                let mut request: Map<String, Value> = members.clone();
                request.insert(key.clone(), replaced);
                return text(&Value::Object(request));
            }
        }
    }
    text(&Value::String(huge))
}

// ipc-boundary: every channel rejects hostile requests from every surface.
#[tokio::test]
async fn invoke_rejects_hostile_requests_at_every_surface_boundary() {
    let harness = Harness::new();
    for channel in Channel::ALL {
        let channel = *channel;
        let name = channel.as_str();
        let base = valid_request(channel);
        let oversized = oversized_request(channel, &base);
        for surface in SURFACES {
            let valid = match (channel, surface) {
                (Channel::OverlayGetState, Surface::Armory) => json!({ "surface": "quick-armory" }),
                _ => base.clone(),
            };

            harness.mock.clear();
            let result = harness.call(surface, channel, &valid).await;
            if channel.allowed(surface) {
                result.unwrap_or_else(|error| {
                    panic!("{name} on {surface:?}: valid fixture was rejected: {error}")
                });
                assert_eq!(
                    harness.mock.calls().len(),
                    1,
                    "{name} on {surface:?}: valid fixture must reach controller"
                );
            } else {
                assert_rejected(&result, &format!("{name} on {surface:?}: unauthorized"));
                assert!(
                    harness.mock.calls().is_empty(),
                    "{name} on {surface:?}: unauthorized reached controller"
                );
            }

            assert_fails_closed_at(
                &harness,
                surface,
                channel,
                "null",
                &format!("{name} on {surface:?}: malformed"),
            )
            .await;
            assert_fails_closed_at(
                &harness,
                surface,
                channel,
                &oversized,
                &format!("{name} on {surface:?}: oversized"),
            )
            .await;
            let mut with_unknown = valid.as_object().cloned().expect("object request");
            with_unknown.insert("__unexpected".to_owned(), Value::Bool(true));
            assert_fails_closed_at(
                &harness,
                surface,
                channel,
                &text(&Value::Object(with_unknown)),
                &format!("{name} on {surface:?}: unknown field"),
            )
            .await;
        }
    }
}

// ipc-boundary: quick-paste settings accept slots 1..=9, but no unknown key or value type.
#[tokio::test]
async fn invoke_quick_paste_settings_accepts_all_nine_slots_and_rejects_unknown_fields() {
    let harness = Harness::new();
    for index in 1..=9 {
        let mut shortcuts = Map::new();
        shortcuts.insert(format!("pasteItem{index}"), json!(format!("Control+Alt+{index}")));
        harness
            .call(
                home_surface(Channel::SettingsUpdateDesktop),
                Channel::SettingsUpdateDesktop,
                &json!({ "shortcuts": shortcuts }),
            )
            .await
            .unwrap_or_else(|error| panic!("pasteItem{index}: {error}"));
        assert_eq!(harness.mock.calls().len(), 1, "pasteItem{index}");
        harness.mock.clear();
    }
    for shortcuts in [
        json!({ "pasteItem10": "Control+Alt+0" }),
        json!({ "pasteItem1": 1 }),
    ] {
        assert_fails_closed(
            &harness,
            Channel::SettingsUpdateDesktop,
            &text(&json!({ "shortcuts": shortcuts })),
            "invalid quick-paste shortcut setting",
        )
        .await;
    }
}

// ipc-boundary: "rejects paths, bytes and NUL IDs at the native drag boundary".
#[tokio::test]
async fn invoke_drag_boundary_rejects_paths_bytes_and_nul_ids() {
    let harness = Harness::new();
    for payload in [
        json!({ "id": "clip-1", "file": "/tmp/file.png" }),
        json!({ "id": "clip-1", "icon": "data:image/png;base64,YQ==" }),
        json!({ "id": "clip\u{0}" }),
    ] {
        assert_fails_closed(
            &harness,
            Channel::HistoryStartImageDrag,
            &text(&payload),
            &format!("drag {payload}"),
        )
        .await;
    }
}

// ipc-boundary: "allows more than 1 MiB only for bounded derived raster captures".
#[tokio::test]
async fn invoke_allows_more_than_one_mib_only_for_derived_raster_captures() {
    let harness = Harness::new();
    let data_url = format!("data:image/png;base64,{}", "A".repeat(2 * 1024 * 1024));
    harness
        .call(
            home_surface(Channel::HistoryAddDerivedImage),
            Channel::HistoryAddDerivedImage,
            &json!({ "dataUrl": data_url }),
        )
        .await
        .expect("a 2 MiB derived image is within its own bound");
    let calls = harness.mock.calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].args, json!([data_url]));

    assert_fails_closed(
        &harness,
        Channel::HistoryReplaceContent,
        &text(&json!({ "id": "clip-1", "content": data_url })),
        "the same 2 MiB as replacement content",
    )
    .await;
}

#[tokio::test]
async fn invoke_derived_image_bound_is_exact() {
    let harness = Harness::new();
    let prefix = "data:image/png;base64,";
    // Base64 bodies are a multiple of four characters; this is the largest within 16 MiB.
    let body = (MAX_DERIVED_IMAGE_CHARS - prefix.len()) / 4 * 4;
    let at_limit = format!("{prefix}{}", "A".repeat(body));
    assert!(at_limit.len() <= MAX_DERIVED_IMAGE_CHARS);
    harness
        .call(
            home_surface(Channel::HistoryAddDerivedImage),
            Channel::HistoryAddDerivedImage,
            &json!({ "dataUrl": at_limit }),
        )
        .await
        .expect("a derived image of exactly the maximum size is accepted");
    assert_eq!(harness.mock.calls().len(), 1);

    let above = format!("{prefix}{}", "A".repeat(body + 4));
    assert!(above.len() > MAX_DERIVED_IMAGE_CHARS);
    assert_fails_closed(
        &harness,
        Channel::HistoryAddDerivedImage,
        &text(&json!({ "dataUrl": above })),
        "a derived image above the maximum",
    )
    .await;
}

// The history import is bounded by its own limit, not the 1 MiB request cap.
#[tokio::test]
async fn invoke_history_import_is_not_bound_by_the_request_cap() {
    let harness = Harness::new();
    let json_text = format!("[{}]", "0,".repeat(2 * 1024 * 1024) + "0");
    harness
        .call(
            home_surface(Channel::HistoryImport),
            Channel::HistoryImport,
            &json!({ "json": json_text }),
        )
        .await
        .expect("a multi-MiB import is within its own bound");
    assert_eq!(harness.mock.calls()[0].args, json!([json_text]));
    assert_fails_closed(
        &harness,
        Channel::HistoryImport,
        &text(&json!({ "json": "" })),
        "an empty import",
    )
    .await;
}

// ipc-boundary: "bounds opaque ids and the serialized request size".
#[tokio::test]
async fn invoke_bounds_opaque_ids_and_the_serialized_request_size() {
    let harness = Harness::new();
    let at_limit = text(&json!({ "id": "i".repeat(256) }));
    harness
        .invoke(
            home_surface(Channel::HistoryGetPayload),
            Channel::HistoryGetPayload,
            &at_limit,
        )
        .await
        .expect("a 256-unit id");
    assert_eq!(harness.mock.calls().len(), 1);
    assert_fails_closed(
        &harness,
        Channel::HistoryGetPayload,
        &text(&json!({ "id": "i".repeat(257) })),
        "a 257-unit id",
    )
    .await;

    // A shape-valid query whose search text alone exceeds the request bound.
    let mut query = valid_query();
    query["query"] = Value::String("q".repeat(MAX_IPC_REQUEST_CHARS));
    assert_fails_closed(
        &harness,
        Channel::HistoryQuery,
        &text(&query),
        "an over-long search text",
    )
    .await;

    // The bound counts UTF-16 units of the compact request: exactly at the cap passes.
    query["query"] = Value::String(String::new());
    let overhead = text(&query).len();
    query["query"] = Value::String("q".repeat(MAX_IPC_REQUEST_CHARS - overhead));
    assert_eq!(text(&query).len(), MAX_IPC_REQUEST_CHARS);
    harness.mock.clear();
    harness
        .call(
            home_surface(Channel::HistoryQuery),
            Channel::HistoryQuery,
            &query,
        )
        .await
        .expect("a request of exactly the maximum size");
    assert_eq!(harness.mock.calls().len(), 1);
    query["query"] = Value::String("q".repeat(MAX_IPC_REQUEST_CHARS - overhead + 1));
    assert_fails_closed(
        &harness,
        Channel::HistoryQuery,
        &text(&query),
        "a request one unit above the maximum",
    )
    .await;
}

// ipc-boundary: "rejects raw over-limit input on %s".
#[tokio::test]
async fn invoke_bounds_crypto_secrets() {
    let harness = Harness::new();
    let cases = [
        (Channel::CryptoUnlock, json!({ "passphrase": x(4097) })),
        (Channel::CryptoUnlockRecovery, json!({ "recoveryKey": x(257) })),
        (Channel::CryptoRotatePassphrase, json!({ "currentPassphrase": "old", "nextPassphrase": x(4097) })),
        (Channel::CryptoEnableEncryption, json!({ "passphrase": x(4097), "recoveryConfirmation": "key" })),
        (Channel::CryptoEnableEncryption, json!({ "passphrase": "secret", "recoveryConfirmation": x(257) })),
        (Channel::CryptoResetPassphrase, json!({ "recoveryKey": x(257), "nextPassphrase": "secret" })),
        (Channel::CryptoResetPassphrase, json!({ "recoveryKey": "key", "nextPassphrase": x(4097) })),
    ];
    for (channel, payload) in cases {
        assert_fails_closed(
            &harness,
            channel,
            &text(&payload),
            &format!("{} over-limit secret", channel.as_str()),
        )
        .await;
    }
    // ipc-validation: "preserves new secrets for main policy validation".
    let emoji = "😀".repeat(1025);
    let longest = x(4096);
    let passphrases: [&str; 5] = ["", "   ", "short", &emoji, &longest];
    for passphrase in passphrases {
        harness.mock.clear();
        harness
            .call(
                home_surface(Channel::CryptoEnableEncryption),
                Channel::CryptoEnableEncryption,
                &json!({ "passphrase": passphrase, "recoveryConfirmation": " key " }),
            )
            .await
            .expect("policy-invalid secrets are the controller's to judge");
        assert_eq!(
            harness.mock.calls()[0].args,
            json!([passphrase, " key "]),
            "secrets reach the controller verbatim"
        );
    }
}

#[tokio::test]
async fn invoke_rejects_malformed_json_text() {
    let harness = Harness::new();
    let deep = format!("{}{}", "[".repeat(600), "]".repeat(600));
    let texts: [&str; 15] = [
        "",
        " ",
        "{",
        "{\"id\":\"clip-1\"",
        "{\"id\":\"clip-1\"} {}",
        "{\"id\":\"clip-1\"},",
        "{'id':'clip-1'}",
        "{\"id\":NaN}",
        "{\"id\":\"clip-1\",}",
        "\u{feff}{\"id\":\"clip-1\"}",
        "undefined",
        "\"id\"",
        "[]",
        "true",
        &deep,
    ];
    for request in texts {
        assert_fails_closed(
            &harness,
            Channel::HistoryGetPayload,
            request,
            &format!("malformed {:.40?}", request),
        )
        .await;
    }
}

#[tokio::test]
async fn invoke_rejects_padding_beyond_what_a_bounded_request_can_occupy() {
    let harness = Harness::new();
    let request = r#"{"id":"clip-1"}"#;
    // Six bytes per unit is the widest compact encoding: a legitimate request
    // never needs more, whitespace padding is rejected before decoding.
    let within = format!("{request}{}", " ".repeat(6 * MAX_IPC_REQUEST_CHARS - request.len()));
    harness
        .invoke(
            home_surface(Channel::HistoryGetPayload),
            Channel::HistoryGetPayload,
            &within,
        )
        .await
        .expect("padding within the widest encoding is still a valid request");
    let beyond = format!("{within} ");
    assert_fails_closed(
        &harness,
        Channel::HistoryGetPayload,
        &beyond,
        "padding beyond the widest encoding",
    )
    .await;
    assert!(json::parse(beyond.as_bytes()).is_ok(), "the padded text is itself valid JSON");
}
