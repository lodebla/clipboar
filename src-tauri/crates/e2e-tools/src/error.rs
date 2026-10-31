//! Stable error codes of the seeder. The code is the machine-readable part (the
//! `error` field of the CLI's failure line); the message is for humans on stderr.
use desktop_contracts::DesktopError;
use std::fmt;

/// The command line is malformed.
pub const USAGE: &str = "USAGE";
/// The spec file or stdin could not be read.
pub const SPEC_UNREADABLE: &str = "SPEC_UNREADABLE";
/// The spec is not valid JSON, has unknown or mistyped fields, or asks for something
/// the application would silently ignore. Nothing is written for these.
pub const INVALID_SPEC: &str = "INVALID_SPEC";
/// The profile on disk is plain while the spec asks for encryption, or the reverse.
pub const PROFILE_MODE_MISMATCH: &str = "PROFILE_MODE_MISMATCH";

/// A failed seed. Store and crypto failures keep their own codes (`PROFILE_LOCKED`,
/// `PASSPHRASE_INVALID`, `INVALID_DATA`, ...); the constants above are the seeder's.
///
/// Messages never contain spec values that could be secrets: spec errors name the
/// failing path and field, not the offending value.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SeedError {
    /// Machine-readable code, printed as the `error` field.
    pub code: String,
    /// Human-readable explanation for stderr.
    pub message: String,
}

impl SeedError {
    /// An error with an arbitrary code.
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
    /// A [`USAGE`] error.
    pub fn usage(message: impl Into<String>) -> Self {
        Self::new(USAGE, message)
    }
    /// An [`INVALID_SPEC`] error.
    pub fn invalid_spec(message: impl Into<String>) -> Self {
        Self::new(INVALID_SPEC, message)
    }
}

impl fmt::Display for SeedError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for SeedError {}

impl From<DesktopError> for SeedError {
    fn from(error: DesktopError) -> Self {
        Self::new(error.code, error.message)
    }
}

impl From<std::io::Error> for SeedError {
    fn from(error: std::io::Error) -> Self {
        Self::new("IO", error.to_string())
    }
}
