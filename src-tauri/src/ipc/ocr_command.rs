use super::authz;
use super::state::{AppState, runtime_unavailable};
use crate::ocr_contract::OcrReply;
use clipboard_manager_host::json;
use desktop_contracts::{DesktopResult, Surface, string_len};
use desktop_services::invoke::{error_text, invalid_ipc_payload};
use serde_json::Value;
use std::sync::Arc;
use tauri::{Manager, Runtime, WebviewWindow};

/// Longest accepted job id, in bytes (the broker issues short ASCII ids).
const MAX_JOB_ID_BYTES: usize = 128;

/// Longest text one recognition result may carry, in UTF-16 units. The broker
/// validates it again; refusing it here keeps a hostile page from pushing
/// megabytes through the command.
const MAX_OCR_TEXT_CHARS: usize = 20_000;

/// Widest encoding of an accepted reply: the text at six bytes per unit
/// (`\uXXXX`) plus the envelope, rounded up.
const MAX_REPLY_BYTES: usize = 128 * 1024;

/// The reply of one recognition step as the OCR page sends it:
/// `{"kind":"heartbeat"}`, `{"kind":"result","text":"..."}` or `{"kind":"failure"}`.
/// Anything else (another kind, a missing or extra member, a non-string text, an
/// over-long text, malformed JSON) is invalid. The text is decoded with the lossless
/// codec, so a lone surrogate stays a model string.
fn parse_reply(reply_json: &str) -> DesktopResult<OcrReply> {
    if reply_json.len() > MAX_REPLY_BYTES {
        return Err(invalid_ipc_payload());
    }
    let value = json::parse(reply_json.as_bytes()).map_err(|_| invalid_ipc_payload())?;
    let members = value.as_object().ok_or_else(invalid_ipc_payload)?;
    match (members.get("kind").and_then(Value::as_str), members.len()) {
        (Some("heartbeat"), 1) => Ok(OcrReply::Heartbeat),
        (Some("failure"), 1) => Ok(OcrReply::Failure),
        (Some("result"), 2) => {
            let text = members
                .get("text")
                .and_then(Value::as_str)
                .filter(|text| string_len(text) <= MAX_OCR_TEXT_CHARS)
                .ok_or_else(invalid_ipc_payload)?;
            Ok(OcrReply::Result {
                text: text.to_owned(),
            })
        }
        _ => Err(invalid_ipc_payload()),
    }
}

fn valid_job_id(job_id: &str) -> bool {
    !job_id.is_empty()
        && job_id.len() <= MAX_JOB_ID_BYTES
        && !job_id.chars().any(char::is_control)
}

fn complete<R: Runtime>(
    window: &WebviewWindow<R>,
    job_id: &str,
    reply_json: &str,
) -> Result<(), String> {
    let state: Arc<AppState> = window
        .try_state::<Arc<AppState>>()
        .map(|state| state.inner().clone())
        .ok_or_else(|| error_text(&runtime_unavailable()))?;
    // Who is calling is decided first and from the window alone: the generation
    // handed to the broker is the registered OCR window's, never the page's claim.
    let caller = authz::authenticate(window, state.registry()).map_err(|e| error_text(&e))?;
    if caller.surface != Surface::OcrRuntime || !valid_job_id(job_id) {
        return Err(error_text(&invalid_ipc_payload()));
    }
    let reply = parse_reply(reply_json).map_err(|e| error_text(&e))?;
    let sink = state
        .ocr_sink()
        .ok_or_else(|| error_text(&runtime_unavailable()))?;
    sink.complete(caller.generation, job_id, reply)
}

/// The OCR window's only command: reports one recognition step of job `job_id`.
///
/// Only the registered `ocr-runtime` window showing its own document may call it
/// (and its capability is the only one that grants `allow-ocr-complete`). The reply
/// goes to the installed `OcrCompletionSink` together with the caller's registry
/// generation; the sink's error string is returned verbatim, every authentication or
/// validation failure is `"INVALID_IPC_PAYLOAD: Invalid IPC payload"`.
#[tauri::command]
pub async fn ocr_complete<R: Runtime>(
    window: WebviewWindow<R>,
    job_id: String,
    reply_json: String,
) -> Result<(), String> {
    complete(&window, &job_id, &reply_json)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replies_have_exactly_three_shapes() {
        assert!(matches!(
            parse_reply(r#"{"kind":"heartbeat"}"#),
            Ok(OcrReply::Heartbeat)
        ));
        assert!(matches!(
            parse_reply(r#"{"kind":"failure"}"#),
            Ok(OcrReply::Failure)
        ));
        assert!(matches!(
            parse_reply(r#"{"kind":"result","text":"ciao"}"#),
            Ok(OcrReply::Result { text }) if text == "ciao"
        ));
        for invalid in [
            "",
            "null",
            "[]",
            r#"{}"#,
            r#"{"kind":"progress"}"#,
            r#"{"kind":"heartbeat","text":"x"}"#,
            r#"{"kind":"failure","extra":1}"#,
            r#"{"kind":"result"}"#,
            r#"{"kind":"result","text":1}"#,
            r#"{"kind":"result","text":"x","extra":true}"#,
            r#"{"kind":1}"#,
            r#"{"kind":"result","text":"x""#,
        ] {
            assert!(parse_reply(invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn result_text_is_bounded_in_utf16_units_and_stays_lossless() {
        let fits = format!(r#"{{"kind":"result","text":"{}"}}"#, "a".repeat(MAX_OCR_TEXT_CHARS));
        assert!(parse_reply(&fits).is_ok());
        let over = format!(r#"{{"kind":"result","text":"{}"}}"#, "a".repeat(MAX_OCR_TEXT_CHARS + 1));
        assert!(parse_reply(&over).is_err());
        // 10,001 astral characters are 20,002 units.
        let astral = format!(r#"{{"kind":"result","text":"{}"}}"#, "😀".repeat(10_001));
        assert!(parse_reply(&astral).is_err());
        // A lone surrogate is one unit and survives as a model string.
        let lone = parse_reply(r#"{"kind":"result","text":"a\ud800b"}"#).expect("valid");
        let OcrReply::Result { text } = lone else {
            panic!("a result")
        };
        assert_eq!(string_len(&text), 3);
        assert_eq!(String::from_utf8(json::bytes(&Value::String(text))).expect("utf8"), r#""a\ud800b""#);
        // The widest legitimate reply (every unit escaped) fits the byte bound.
        let widest = format!(r#"{{"kind":"result","text":"{}"}}"#, "\\ud800".repeat(MAX_OCR_TEXT_CHARS));
        assert!(widest.len() <= MAX_REPLY_BYTES);
        assert!(parse_reply(&widest).is_ok());
    }

    #[test]
    fn job_ids_are_short_and_printable() {
        assert!(valid_job_id("ocr-7"));
        assert!(!valid_job_id(""));
        assert!(!valid_job_id("a\nb"));
        assert!(!valid_job_id(&"x".repeat(MAX_JOB_ID_BYTES + 1)));
        assert!(valid_job_id(&"x".repeat(MAX_JOB_ID_BYTES)));
    }
}
