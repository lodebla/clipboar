//! The seed spec: one JSON object describing the profile to write.
//!
//! ```json
//! {
//!   "encryption": { "profileId": "...", "passphrase": "...", "keyHex": "<64 hex>", "recoveryKey": "..." },
//!   "settings":   { "shared": { "themeName": "nord" }, "desktop": { "tooltipPlacement": "near-caret" } },
//!   "batches":    [ [ { "type": "add", "item": { ... } } ] ],
//!   "generate":   [ { "kind": "text", "count": 10000 } ]
//! }
//! ```
//!
//! Every section is optional and everything is validated before the first byte is
//! written, strictly: unknown fields, wrong types and values the application would
//! silently ignore are errors that name their path (`generate[1]: unknown field ...`)
//! without echoing the offending value, since the spec carries a passphrase.
//! `seed-profile --print-schema` prints the JSON Schema.
use crate::{
    command::parse_command,
    error::SeedError,
    generate::Generator,
    keystore::{KEY_LENGTH, parse_hex_key},
    settings,
};
use clipboard_manager_host::json;
use desktop_contracts::HistoryCommand;
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::Value;
use std::fmt;
use zeroize::Zeroizing;

/// The `encryption` section: the profile is encrypted and wrapped by the harness key.
pub struct Encryption {
    /// Profile id stored in the manifest (trimmed).
    pub profile_id: String,
    /// Passphrase of the passphrase wrapping slot.
    pub passphrase: Zeroizing<String>,
    /// The harness wrapping key (`CLIPBOARD_DESKTOP_E2E_KEY`).
    pub key: Zeroizing<[u8; KEY_LENGTH]>,
    /// Recovery key of the recovery slot; `None` generates one.
    pub recovery_key: Option<Zeroizing<String>>,
}

impl fmt::Debug for Encryption {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Encryption")
            .field("profile_id", &self.profile_id)
            .finish_non_exhaustive()
    }
}

/// A validated seed spec.
#[derive(Debug, Default)]
pub struct Spec {
    /// `encryption`, absent for a plain profile.
    pub encryption: Option<Encryption>,
    /// `settings.shared`, committed as one settings operation.
    pub shared_settings: Option<Value>,
    /// `settings.desktop`, written to `settings/desktop.json`.
    pub desktop_settings: Option<Value>,
    /// `batches`: each inner list is one transaction.
    pub batches: Vec<Vec<HistoryCommand>>,
    /// `generate`: bulk generators, run after the batches.
    pub generators: Vec<Generator>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawSpec {
    #[serde(rename = "$schema")]
    _schema: Option<String>,
    encryption: Option<Value>,
    settings: Option<Value>,
    #[serde(default)]
    batches: Vec<Value>,
    #[serde(default)]
    generate: Vec<Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RawEncryption {
    profile_id: String,
    passphrase: String,
    key_hex: String,
    recovery_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawSettings {
    shared: Option<Value>,
    desktop: Option<Value>,
}

/// Reduces serde messages that quote the offending value (`invalid type: string
/// "..."`) to the kind and the expectation. Messages naming only fields or variants
/// pass through.
pub(crate) fn redact(message: &str) -> String {
    for prefix in ["invalid type: ", "invalid value: "] {
        if let Some(rest) = message.strip_prefix(prefix) {
            let kind_end = rest.find(['"', '`', ',']).unwrap_or(rest.len());
            let expected = rest.rfind(", expected ").map_or("", |at| &rest[at..]);
            return format!("{prefix}{}{expected}", rest[..kind_end].trim_end());
        }
    }
    message.to_owned()
}

fn decode<T: DeserializeOwned>(value: &Value, path: &str) -> Result<T, SeedError> {
    // Derived structs would also accept a JSON array as a positional tuple.
    if !value.is_object() {
        return Err(invalid(path, "must be an object"));
    }
    T::deserialize(value).map_err(|error| {
        SeedError::invalid_spec(format!("{path}: {}", redact(&error.to_string())))
    })
}

fn invalid(path: &str, message: impl fmt::Display) -> SeedError {
    SeedError::invalid_spec(format!("{path}: {message}"))
}

fn encryption(value: &Value) -> Result<Encryption, SeedError> {
    let raw: RawEncryption = decode(value, "encryption")?;
    let profile_id = raw.profile_id.trim().to_owned();
    if profile_id.is_empty() {
        return Err(invalid("encryption", "`profileId` must not be blank"));
    }
    let key = parse_hex_key(&raw.key_hex).ok_or_else(|| {
        invalid(
            "encryption",
            "`keyHex` must be 64 hexadecimal characters (32 bytes)",
        )
    })?;
    if raw.recovery_key.as_deref().is_some_and(|key| key.trim().is_empty()) {
        return Err(invalid(
            "encryption",
            "`recoveryKey` must not be blank (omit it to generate one)",
        ));
    }
    Ok(Encryption {
        profile_id,
        passphrase: Zeroizing::new(raw.passphrase),
        key: Zeroizing::new(key),
        recovery_key: raw.recovery_key.map(Zeroizing::new),
    })
}

fn section(
    value: Option<Value>,
    path: &str,
    validate: fn(&Value) -> Result<(), String>,
) -> Result<Option<Value>, SeedError> {
    match value {
        None => Ok(None),
        Some(value) if value.as_object().is_some_and(|map| map.is_empty()) => Ok(None),
        Some(value) => validate(&value)
            .map(|()| Some(value))
            .map_err(|error| invalid(path, error)),
    }
}

impl Spec {
    /// Parses and validates the spec bytes (UTF-8 JSON, optionally with a BOM).
    pub fn parse(bytes: &[u8]) -> Result<Self, SeedError> {
        let bytes = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
        let value = json::parse(bytes)
            .map_err(|_| SeedError::invalid_spec("the spec is not valid JSON (or nests too deeply)"))?;
        Self::from_value(&value)
    }

    /// Validates an already parsed spec.
    pub fn from_value(value: &Value) -> Result<Self, SeedError> {
        let raw: RawSpec = decode(value, "spec")?;
        let (shared, desktop) = match raw.settings {
            None => (None, None),
            Some(value) => {
                let settings: RawSettings = decode(&value, "settings")?;
                (
                    section(settings.shared, "settings.shared", settings::validate_shared)?,
                    section(settings.desktop, "settings.desktop", settings::validate_desktop)?,
                )
            }
        };
        let batches = raw
            .batches
            .iter()
            .enumerate()
            .map(|(batch, commands)| -> Result<Vec<HistoryCommand>, SeedError> {
                let path = format!("batches[{batch}]");
                commands
                    .as_array()
                    .ok_or_else(|| invalid(&path, "must be an array of commands"))?
                    .iter()
                    .enumerate()
                    .map(|(index, command)| {
                        parse_command(command).map_err(|error| invalid(&format!("{path}[{index}]"), error))
                    })
                    .collect()
            })
            .collect::<Result<_, SeedError>>()?;
        let generators = raw
            .generate
            .iter()
            .enumerate()
            .map(|(index, generator)| {
                Generator::from_value(generator)
                    .map_err(|error| invalid(&format!("generate[{index}]"), error))
            })
            .collect::<Result<_, _>>()?;
        Ok(Self {
            encryption: raw.encryption.as_ref().map(encryption).transpose()?,
            shared_settings: shared,
            desktop_settings: desktop,
            batches,
            generators,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parse(value: Value) -> Result<Spec, SeedError> {
        Spec::from_value(&value)
    }

    fn message(value: Value) -> String {
        let error = parse(value).unwrap_err();
        assert_eq!(error.code, "INVALID_SPEC");
        error.message
    }

    fn key() -> String {
        "7".repeat(64)
    }

    #[test]
    fn every_section_is_optional() {
        let spec = parse(json!({})).unwrap();
        assert!(spec.encryption.is_none() && spec.batches.is_empty() && spec.generators.is_empty());
        assert!(spec.shared_settings.is_none() && spec.desktop_settings.is_none());
        let spec = parse(json!({"$schema": "x", "encryption": null, "settings": {"shared": {}, "desktop": {}}}))
            .unwrap();
        assert!(spec.encryption.is_none() && spec.shared_settings.is_none());
    }

    #[test]
    fn parses_bytes_with_a_bom_and_rejects_garbage() {
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend_from_slice(br#"{"generate":[{"kind":"text","count":3}]}"#);
        assert_eq!(Spec::parse(&bytes).unwrap().generators.len(), 1);
        for bad in [&b"{"[..], b"", b"not json", &[0xFF, 0xFE]] {
            assert_eq!(Spec::parse(bad).unwrap_err().code, "INVALID_SPEC");
        }
    }

    #[test]
    fn unknown_fields_are_errors_at_every_level() {
        assert!(message(json!({"generates": []})).contains("unknown field `generates`"));
        assert!(message(json!({"settings": {"local": {}}})).contains("settings: unknown field `local`"));
        assert!(
            message(json!({"encryption": {"profileId": "p", "passphrase": "x", "keyHex": key(), "salt": 1}}))
                .contains("encryption: unknown field `salt`")
        );
        assert!(message(json!({"generate": [{"kind": "text", "count": 1}, {"kind": "text", "count": 1, "n": 2}]}))
            .starts_with("generate[1]: unknown field `n`"));
        assert!(message(json!({"batches": [[{"type": "delete", "ids": []}], [{"type": "zap"}]]}))
            .starts_with("batches[1][0]: unknown variant `zap`"));
        assert!(message(json!({"batches": [{"type": "delete"}]})).contains("batches[0]: must be an array"));
        assert!(message(json!([])).starts_with("spec: must be an object"));
    }

    #[test]
    fn encryption_is_validated_without_echoing_secrets() {
        let spec = parse(json!({"encryption": {"profileId": " p ", "passphrase": "correct horse", "keyHex": key(), "recoveryKey": "rk-1"}}))
            .unwrap();
        let encryption = spec.encryption.unwrap();
        assert_eq!(encryption.profile_id, "p");
        assert_eq!(*encryption.key, [0x77; 32]);
        assert_eq!(encryption.recovery_key.as_deref().map(String::as_str), Some("rk-1"));
        let rendered = format!("{encryption:?}");
        assert!(rendered.contains("\"p\"") && !rendered.contains("correct") && !rendered.contains("rk-1"));

        for (section, expected) in [
            (json!({"profileId": "p", "passphrase": "hunter2hunter2", "keyHex": "zz"}), "`keyHex` must be 64"),
            (json!({"profileId": "  ", "passphrase": "hunter2hunter2", "keyHex": key()}), "`profileId` must not be blank"),
            (json!({"profileId": "p", "passphrase": "hunter2hunter2", "keyHex": key(), "recoveryKey": " "}), "`recoveryKey` must not be blank"),
            (json!({"profileId": "p", "keyHex": key()}), "missing field `passphrase`"),
            (json!({"profileId": "p", "passphrase": 4242424242u64, "keyHex": key()}), "invalid type: integer, expected a string"),
            (json!("hunter2hunter2"), "encryption: must be an object"),
        ] {
            let text = message(json!({"encryption": section}));
            assert!(text.contains(expected), "{text}");
            assert!(!text.contains("hunter2") && !text.contains("4242424242"), "{text}");
        }
    }

    #[test]
    fn settings_are_checked_strictly() {
        let spec = parse(json!({"settings": {"shared": {"themeName": "nord"}, "desktop": {"tooltipPinned": true}}}))
            .unwrap();
        assert_eq!(spec.shared_settings, Some(json!({"themeName": "nord"})));
        assert_eq!(spec.desktop_settings, Some(json!({"tooltipPinned": true})));
        assert!(message(json!({"settings": {"shared": {"themeName": "pink"}}})).starts_with("settings.shared: `themeName`"));
        assert!(message(json!({"settings": {"desktop": {"nope": 1}}})).starts_with("settings.desktop: unknown setting"));
        assert!(message(json!({"settings": {"shared": [1]}})).starts_with("settings.shared: must be an object"));
    }

    #[test]
    fn commands_and_generators_are_collected_in_order() {
        let spec = parse(json!({
            "batches": [
                [{"type": "add", "item": {"id": "a", "timestamp": 1, "type": "text", "content": "c", "isPinned": false, "source": "desktop"}},
                 {"type": "set-pinned", "id": "a", "isPinned": true}],
                [],
            ],
            "generate": [{"kind": "text", "count": 2}, {"kind": "image", "count": 1}],
        }))
        .unwrap();
        assert_eq!(spec.batches.iter().map(Vec::len).collect::<Vec<_>>(), [2, 0]);
        assert_eq!(spec.generators.len(), 2);
    }

    #[test]
    fn redaction_keeps_names_and_drops_values() {
        assert_eq!(
            redact("invalid type: string \"a, expected b\", expected u32"),
            "invalid type: string, expected u32"
        );
        assert_eq!(
            redact("invalid value: integer `-1`, expected u32"),
            "invalid value: integer, expected u32"
        );
        assert_eq!(redact("invalid type: null, expected a string"), "invalid type: null, expected a string");
        assert_eq!(redact("unknown field `x`, expected `y`"), "unknown field `x`, expected `y`");
    }
}
