//! Platform-independent desktop data contracts. Persistence uses the native host JSON codec.
pub mod history;
pub mod ports;
pub mod settings;
pub mod sync;
pub mod validation;

pub use history::*;
pub use settings::*;
pub use sync::{CryptoProfileMetadata, HybridLogicalClock, RevisionVector, SyncOperation};
use serde::{Deserialize, Serialize};

pub type DesktopResult<T> = Result<T, DesktopError>;

#[derive(Debug, thiserror::Error)]
#[error("{code}: {message}")]
pub struct DesktopError {
    pub code: &'static str,
    pub message: String,
}
impl DesktopError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
    pub fn invalid(message: impl Into<String>) -> Self { Self::new("INVALID_DATA", message) }
    pub fn locked() -> Self { Self::new("PROFILE_LOCKED", "The profile is locked") }
}
impl From<std::io::Error> for DesktopError {
    fn from(error: std::io::Error) -> Self { Self::new("IO", error.to_string()) }
}
impl From<serde_json::Error> for DesktopError {
    fn from(error: serde_json::Error) -> Self { Self::new("INVALID_JSON", error.to_string()) }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Surface { Tooltip, Armory, Settings, ProfileSetup, OcrRuntime }

/// ECMAScript ordinal string order, including lone UTF-16 surrogate encodings.
pub fn compare_strings(left: &str, right: &str) -> std::cmp::Ordering {
    clipboard_manager_host::json::utf16(left).cmp(clipboard_manager_host::json::utf16(right))
}

/// Encode native Unicode once before passing a string to the lossless JSON writer.
pub fn native_string(value: &str) -> String { value.replace('\u{FDD0}', "\u{FDD0}\u{FDD0}") }

pub fn string_len(value: &str) -> usize { clipboard_manager_host::json::utf16(value).count() }

pub fn trim_js(value: &str) -> &str {
    value.trim_matches(|c: char| matches!(c, '\u{0009}'..='\u{000D}' | '\u{0020}' | '\u{00A0}' | '\u{1680}' | '\u{2000}'..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}'))
}
