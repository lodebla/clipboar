//! Replies and errors: an unsupported controller reply fails closed and never
//! reaches the renderer, domain errors pass through with their codes, and strings
//! keep their exact UTF-16 content in both directions.
//!
//! Ported from `tests/unit/electron/ipc-validation.test.ts` ("unsupported controller
//! responses", `REJECTED_RESPONSES`). The typed controllers cannot even express some
//! of the oracle's malformed replies (missing members, wrong member types, unknown
//! enum values); those are rejected by the type system and are counted separately.
mod invoke_common;

use desktop_contracts::{Channel, DesktopError, Surface, string_len};
use desktop_services::invoke::{error_text, invalid_ipc_payload};
use invoke_common::*;
use serde_json::{Value, json};

fn pairing_state() -> Value {
    json!({
        "available": true,
        "desktopFingerprint": "ABCD-EFGH-JKLM-NPQR",
        "code": { "code": "ABCDEFGH", "expiresAt": 120000 },
        "pending": [{ "pairingId": "browser_123", "label": "Firefox", "fingerprint": "ABCD-EFGH-JKLM-NPQR", "expiresAt": 120000 }],
        "paired": [{ "pairingId": "browser_456", "label": "Chrome", "fingerprint": "ABCD-EFGH-JKLM-NPQR", "pairedAt": 1000 }]
    })
}

fn tagged_item(extra: Value) -> Value {
    let mut item = json!({ "id": "clip-1", "timestamp": 1, "type": "text", "content": "Saluti", "isPinned": false, "source": "extension" });
    for (key, value) in extra.as_object().expect("object") {
        item[key] = value.clone();
    }
    item
}

fn empty_page(items: Value) -> Value {
    json!({
        "success": true, "items": items, "revision": 1, "token": 1, "hasMore": false, "reset": true,
        "facets": { "tabCounts": {}, "languages": [], "apps": [], "formats": [] }
    })
}

fn text_entry(extra: Value) -> Value {
    let mut entry = json!({ "id": "p", "timestamp": 1, "type": "text", "isPinned": false, "source": "desktop", "preview": "", "hasPayload": true, "thumbnailState": "missing" });
    for (key, value) in extra.as_object().expect("object") {
        entry[key] = value.clone();
    }
    entry
}

/// Replies the oracle rejects, each with the channel it answers.
fn unsupported_replies() -> Vec<(Channel, Value)> {
    let mut with_bad_fingerprint = pairing_state();
    with_bad_fingerprint["pending"][0]["fingerprint"] = json!("bad");
    let mut with_fractional_pairing = pairing_state();
    with_fractional_pairing["paired"][0]["pairedAt"] = json!(1.5);
    let mut with_bad_code = pairing_state();
    with_bad_code["code"] = json!({ "code": "bad", "expiresAt": 120000 });
    let mut with_long_label = pairing_state();
    with_long_label["pending"][0]["label"] = json!("x".repeat(65));
    let file = json!({ "path": "C:/a.txt", "name": "a.txt", "size": 1, "extension": "txt" });
    vec![
        (Channel::HistoryQuery, json!({ "success": true, "items": [] })),
        (Channel::HistoryQuery, Value::Null),
        (
            Channel::HistoryGetArmorySession,
            json!({
                "mode": "chronological",
                "entries": [{ "id": "clip", "timestamp": 1, "type": "text", "preview": "Saluti", "isPinned": false,
                    "sourceApp": { "name": "", "executable": "C:/Apps/editor.exe" } }],
                "lanes": [], "slots": [], "selectedId": "clip"
            }),
        ),
        (Channel::HistorySetPinned, json!({ "revision": 2, "reason": "pin" })),
        (Channel::SyncGetStatus, json!("bogus-status")),
        (Channel::CryptoGetStatus, json!({ "locked": "yes" })),
        (Channel::CryptoUnlock, json!({ "success": true })),
        (Channel::SettingsGetShared, json!({ "themeName": 42 })),
        (Channel::PairingGetState, with_bad_fingerprint),
        (Channel::PairingApprove, with_fractional_pairing),
        (Channel::PairingReject, with_bad_code),
        (Channel::PairingRevoke, with_long_label),
        (Channel::PairingStart, json!({ "code": "ABCDEFGH", "expiresAt": -1 })),
        (Channel::HistoryGetLinkPreview, json!({ "url": "" })),
        (
            Channel::HistoryGetLinkPreview,
            json!({ "url": "https://example.com/", "icon": "data:image/svg+xml;base64,PHN2Zz4=" }),
        ),
        (Channel::HistoryGetBySnippetTag, tagged_item(json!({}))),
        (Channel::HistoryGetBySnippetTag, tagged_item(json!({ "snippetTag": "Firma" }))),
        (
            Channel::HistoryGetBySnippetTag,
            tagged_item(json!({ "snippetTag": "firma", "ocrText": "only images" })),
        ),
        (Channel::HistoryGetAppIcon, json!("data:image/svg+xml;base64,PHN2Zz4=")),
        (
            Channel::HistoryGetAppIcon,
            json!(format!("data:image/png;base64,{}", "A".repeat(70_000))),
        ),
        (
            Channel::HistorySetSnippetTag,
            json!({ "revision": 2, "reason": "update-snippet", "ids": ["clip-1"], "replacement": { "from": "clip-1" } }),
        ),
        (Channel::HistoryQuery, empty_page(json!([text_entry(json!({ "files": [file.clone()] }))]))),
        (
            Channel::HistoryQuery,
            empty_page(json!([text_entry(json!({ "sourceApp": { "name": "", "executable": "x.exe" } }))])),
        ),
        (
            Channel::HistoryQuery,
            empty_page(json!([text_entry(json!({ "type": "image", "thumbnailState": "ready", "snippetTag": "logo" }))])),
        ),
        (Channel::HistoryQuery, empty_page(json!([text_entry(json!({ "positionId": "" }))]))),
        (
            Channel::HistoryQuery,
            empty_page(json!([text_entry(json!({ "type": "file", "preview": "C:/a.txt" }))])),
        ),
        (
            Channel::HistoryGetPayload,
            json!({ "success": true, "payload": { "id": "f", "type": "file", "content": "C:/a.txt" } }),
        ),
        (
            Channel::HistoryGetPayload,
            json!({ "success": true, "payload": { "id": "f", "type": "file", "content": "C:/other.txt", "files": [file.clone()] } }),
        ),
        (
            Channel::HistoryGetPayload,
            json!({ "success": true, "payload": { "id": "t", "type": "text", "content": "C:/a.txt", "files": [file] } }),
        ),
    ]
}

// ipc-validation: "fails closed when %j responds with an unsupported shape".
#[tokio::test]
async fn invoke_fails_closed_for_unsupported_controller_replies() {
    let harness = Harness::new();
    let mut rejected = 0;
    let mut unrepresentable = 0;
    for (channel, reply) in unsupported_replies() {
        harness.mock.clear();
        harness.mock.reply_with(channel, reply.clone());
        let name = channel.as_str();
        let result = harness
            .call(home_surface(channel), channel, &valid_request(channel))
            .await;
        match result {
            Err(error) if error.code == "INVALID_IPC_PAYLOAD" => {
                assert_eq!(error.message, "Invalid IPC payload", "{name}");
                rejected += 1;
            }
            Err(error) if error.code == "MOCK_UNREPRESENTABLE" => unrepresentable += 1,
            other => panic!("{name}: unsupported reply {reply} was forwarded: {other:?}"),
        }
        assert_eq!(harness.mock.calls().len(), 1, "{name}: the controller ran once");
    }
    assert!(
        rejected >= 12,
        "the dispatcher itself must reject the representable replies ({rejected} rejected, {unrepresentable} unrepresentable)"
    );
}

#[tokio::test]
async fn invoke_accepts_the_unmodified_pairing_state_the_rejections_start_from() {
    let harness = Harness::new();
    harness
        .mock
        .reply_with(Channel::PairingGetState, pairing_state());
    let reply = harness
        .call(
            home_surface(Channel::PairingGetState),
            Channel::PairingGetState,
            &json!({}),
        )
        .await
        .expect("a valid pairing state");
    assert_eq!(canon(&parse_reply(&reply)), canon(&pairing_state()));
}

#[tokio::test]
async fn invoke_never_leaks_an_invalid_controller_value() {
    let harness = Harness::new();
    harness.mock.reply_with(
        Channel::HistoryGetAppIcon,
        json!("data:image/svg+xml;base64,SECRET-MARKER"),
    );
    let error = harness
        .call(
            home_surface(Channel::HistoryGetAppIcon),
            Channel::HistoryGetAppIcon,
            &valid_request(Channel::HistoryGetAppIcon),
        )
        .await
        .expect_err("an SVG icon is not a supported reply");
    assert_eq!(error_text(&error), "INVALID_IPC_PAYLOAD: Invalid IPC payload");
    assert!(!error_text(&error).contains("SECRET-MARKER"));
}

#[tokio::test]
async fn invoke_returns_controller_errors_unchanged_with_their_domain_codes() {
    let cases = [
        (Channel::HistorySetSnippetTag, "SNIPPET_TAG_CONFLICT", "SNIPPET_TAG_CONFLICT"),
        (Channel::SettingsUpdateDesktop, "SHORTCUT_CONFLICT", "Alt+1 is already taken"),
        (Channel::HistoryExport, "HISTORY_EXPORT_TOO_LARGE", "The history is too large to export"),
        (Channel::HistoryQuery, "PROFILE_LOCKED", "The profile is locked"),
        (Channel::PairingApprove, "PAIRING_EXPIRED", "The pairing expired"),
    ];
    for (channel, code, message) in cases {
        let harness = Harness::new();
        harness.mock.fail_with(code, message);
        let error = harness
            .call(home_surface(channel), channel, &valid_request(channel))
            .await
            .expect_err("the controller failed");
        assert_eq!((error.code, error.message.as_str()), (code, message));
        // What the renderer bridge receives (and the UI's `message.includes(code)` tests).
        let wire = error_text(&error);
        assert_eq!(wire, format!("{code}: {message}"));
        assert!(wire.contains(code));
    }
}

#[test]
fn invoke_error_text_is_the_code_a_colon_and_the_message() {
    assert_eq!(
        error_text(&invalid_ipc_payload()),
        "INVALID_IPC_PAYLOAD: Invalid IPC payload"
    );
    let error = DesktopError::new("SOME_CODE", "some message");
    assert_eq!(error_text(&error), "SOME_CODE: some message");
}

#[tokio::test]
async fn invoke_keeps_lone_surrogates_lossless_in_both_directions() {
    let harness = Harness::new();
    // Request: a lone high surrogate between two letters survives into the controller.
    let request = r#"{"id":"clip-1","content":"a\ud83db"}"#;
    harness
        .invoke(Surface::Tooltip, Channel::HistoryReplaceContent, request)
        .await
        .expect("a lone surrogate is a valid JSON string");
    let received = harness.mock.calls()[0].args[1].clone();
    assert_eq!(string_len(received.as_str().expect("string")), 3);
    assert_eq!(text(&received), r#""a\ud83db""#);

    // Reply: a lone low surrogate is written back as the same escape.
    let model = model_string(r#""x\udc00y""#);
    harness
        .mock
        .reply_with(Channel::HistoryExport, Value::String(model));
    let reply = harness
        .call(Surface::Settings, Channel::HistoryExport, &json!({}))
        .await
        .expect("export");
    assert_eq!(reply, r#""x\udc00y""#);
}

#[tokio::test]
async fn invoke_decodes_escaped_and_raw_astral_characters_alike() {
    let harness = Harness::new();
    for request in [
        r#"{"id":"clip-1","content":"😀"}"#,
        r#"{"id":"clip-1","content":"\ud83d\ude00"}"#,
    ] {
        harness.mock.clear();
        harness
            .invoke(Surface::Tooltip, Channel::HistoryReplaceContent, request)
            .await
            .expect("an astral character");
        let received = harness.mock.calls()[0].args[1].clone();
        assert_eq!(received, json!("😀"), "{request}");
        assert_eq!(string_len("😀"), 2);
    }
    // JSON.stringify leaves non-ASCII characters unescaped; so do replies.
    harness
        .mock
        .reply_with(Channel::HistoryExport, json!("😀 é"));
    let reply = harness
        .call(Surface::Settings, Channel::HistoryExport, &json!({}))
        .await
        .expect("export");
    assert_eq!(reply, "\"😀 é\"");
}
