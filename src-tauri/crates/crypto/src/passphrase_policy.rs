use crate::{constant_time_equal, random_array};
use clipboard_manager_host::json;
use desktop_contracts::{DesktopResult, ports::CryptoEntropy, trim_js};

pub const PASSPHRASE_MIN_LENGTH: usize = 8;
pub const PASSPHRASE_MAX_LENGTH: usize = 1024;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PassphraseIssue {
    Empty,
    Whitespace,
    TooShort,
    TooLong,
}
impl PassphraseIssue {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Empty => "empty",
            Self::Whitespace => "whitespace",
            Self::TooShort => "too-short",
            Self::TooLong => "too-long",
        }
    }
}
pub fn passphrase_issue(value: &str) -> Option<PassphraseIssue> {
    if value.is_empty() {
        return Some(PassphraseIssue::Empty);
    }
    if trim_js(value).is_empty() {
        return Some(PassphraseIssue::Whitespace);
    }
    let length = char::decode_utf16(json::utf16(value))
        .take(PASSPHRASE_MAX_LENGTH + 1)
        .count();
    if length > PASSPHRASE_MAX_LENGTH {
        Some(PassphraseIssue::TooLong)
    } else if length < PASSPHRASE_MIN_LENGTH {
        Some(PassphraseIssue::TooShort)
    } else {
        None
    }
}
pub fn normalize_recovery_key(value: &str) -> String {
    use std::fmt::Write;
    let mut result = String::new();
    let mut count = 0;
    for scalar in char::decode_utf16(json::utf16(value)) {
        match scalar {
            Ok(character) => {
                if character == '-' || trim_js(&character.to_string()).is_empty() {
                    continue;
                }
                for upper in character.to_uppercase() {
                    if count != 0 && count % 5 == 0 {
                        result.push('-');
                    }
                    if upper == '\u{FDD0}' {
                        result.push('\u{FDD0}');
                    }
                    result.push(upper);
                    count += 1;
                }
            }
            Err(surrogate) => {
                if count != 0 && count % 5 == 0 {
                    result.push('-');
                }
                let _ = write!(result, "\u{FDD0}{:04x}", surrogate.unpaired_surrogate());
                count += 1;
            }
        }
    }
    result
}
pub fn generate_recovery_key(entropy: &dyn CryptoEntropy) -> DesktopResult<String> {
    const ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let bytes = random_array::<40>(entropy)?;
    let mut output = String::with_capacity(47);
    for (i, byte) in bytes.iter().enumerate() {
        if i > 0 && i % 5 == 0 {
            output.push('-');
        }
        output.push(ALPHABET[usize::from(*byte) % ALPHABET.len()] as char);
    }
    Ok(output)
}
pub fn same_recovery_key(expected: &str, typed: &str) -> bool {
    let normalized_expected = zeroize::Zeroizing::new(normalize_recovery_key(expected));
    let normalized_typed = zeroize::Zeroizing::new(normalize_recovery_key(typed));
    constant_time_equal(normalized_expected.as_bytes(), normalized_typed.as_bytes())
        || constant_time_equal(expected.as_bytes(), typed.as_bytes())
}
