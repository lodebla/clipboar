//! Platform-independent desktop data contracts. Persistence uses the native host JSON codec.
//!
//! Model strings use the host codec's lossless UTF-16 convention. Decode JSON with
//! that codec, not serde's UTF-8-only JSON parser. For native Rust Unicode, use
//! `ClipboardItem::from_native` / `HistoryQuery::from_native`, or `native_string`
//! at other individual string boundaries. Never encode an already-decoded model twice.
pub mod armory;
pub mod category;
pub mod history;
pub mod ipc;
pub mod link_preview;
pub mod native_protocol;
pub mod pairing;
pub mod paste;
pub mod ports;
pub mod settings;
pub mod surface_events;
pub mod sync;
pub mod validation;

pub use armory::*;
pub use history::*;
pub use ipc::Channel;
pub use pairing::*;
pub use paste::*;
use serde::{Deserialize, Serialize};
pub use settings::*;
pub use surface_events::*;
pub use sync::{CryptoProfileMetadata, HybridLogicalClock, RevisionVector, SyncOperation};

pub type DesktopResult<T> = Result<T, DesktopError>;

#[derive(Debug, thiserror::Error)]
#[error("{code}: {message}")]
pub struct DesktopError {
    pub code: &'static str,
    pub message: String,
}
impl DesktopError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new("INVALID_DATA", message)
    }
    pub fn locked() -> Self {
        Self::new("PROFILE_LOCKED", "The profile is locked")
    }
}
impl From<std::io::Error> for DesktopError {
    fn from(error: std::io::Error) -> Self {
        Self::new("IO", error.to_string())
    }
}
impl From<serde_json::Error> for DesktopError {
    fn from(error: serde_json::Error) -> Self {
        Self::new("INVALID_JSON", error.to_string())
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Surface {
    Tooltip,
    Armory,
    Settings,
    ProfileSetup,
    OcrRuntime,
}

/// ECMAScript ordinal string order, including lone UTF-16 surrogate encodings.
pub fn compare_strings(left: &str, right: &str) -> std::cmp::Ordering {
    clipboard_manager_host::json::utf16(left).cmp(clipboard_manager_host::json::utf16(right))
}

/// Encode native Unicode once before passing a string to the lossless JSON writer.
pub fn native_string(value: &str) -> String {
    value.replace('\u{FDD0}', "\u{FDD0}\u{FDD0}")
}

pub(crate) fn encode_native_string(value: &mut String) {
    if value.contains('\u{FDD0}') {
        *value = native_string(value);
    }
}

/// ECMAScript-style lowercasing without treating surrogate escape digits as text.
pub fn lowercase(value: &str) -> String {
    if !value.contains('\u{FDD0}') {
        return value.to_lowercase();
    }
    fn append_segment(segment: &str, output: &mut String) {
        for c in segment.to_lowercase().chars() {
            output.push(c);
            if c == '\u{FDD0}' {
                output.push(c);
            }
        }
    }
    let mut segment = String::with_capacity(value.len());
    let mut output = String::with_capacity(value.len());
    for scalar in char::decode_utf16(clipboard_manager_host::json::utf16(value)) {
        match scalar {
            Ok(c) => segment.push(c),
            Err(error) => {
                append_segment(&segment, &mut output);
                segment.clear();
                use std::fmt::Write;
                write!(output, "\u{FDD0}{:04x}", error.unpaired_surrogate()).expect("String write");
            }
        }
    }
    append_segment(&segment, &mut output);
    output
}

pub fn string_len(value: &str) -> usize {
    clipboard_manager_host::json::utf16(value).count()
}

pub fn trim_js(value: &str) -> &str {
    value.trim_matches(|c: char| matches!(c, '\u{0009}'..='\u{000D}' | '\u{0020}' | '\u{00A0}' | '\u{1680}' | '\u{2000}'..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}'))
}

/// JS data equality, without serde's artificial distinction between integer and float Numbers.
pub fn equal_json(left: &serde_json::Value, right: &serde_json::Value) -> bool {
    use serde_json::Value;
    match (left, right) {
        (Value::Number(a), Value::Number(b)) => a.as_f64().zip(b.as_f64()).is_some_and(|(a, b)| {
            a == b && (a != 0.0 || a.is_sign_negative() == b.is_sign_negative())
        }),
        (Value::String(a), Value::String(b)) => compare_strings(a, b).is_eq(),
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| equal_json(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(k, v)| b.get(k).is_some_and(|w| equal_json(v, w)))
        }
        _ => left == right,
    }
}
