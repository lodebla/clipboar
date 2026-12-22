use crate::{authentication_failed, decode_base64_url, encode_base64_url};
use clipboard_manager_host::json;
use desktop_contracts::{DesktopResult, trim_js};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use sha2::{Digest, Sha256};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RecordType {
    Catalog,
    SharedSettings,
    QuickSlots,
    Clip,
    Thumbnail,
    LinkPreview,
    SearchIndex,
    Journal,
    MailboxOperation,
    MailboxAck,
    Recovery,
}
impl RecordType {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Catalog => "catalog",
            Self::SharedSettings => "shared-settings",
            Self::QuickSlots => "quick-slots",
            Self::Clip => "clip",
            Self::Thumbnail => "thumbnail",
            Self::LinkPreview => "link-preview",
            Self::SearchIndex => "search-index",
            Self::Journal => "journal",
            Self::MailboxOperation => "mailbox-operation",
            Self::MailboxAck => "mailbox-ack",
            Self::Recovery => "recovery",
        }
    }
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MailboxRecordType {
    Operation,
    Ack,
}
impl From<MailboxRecordType> for RecordType {
    fn from(value: MailboxRecordType) -> Self {
        match value {
            MailboxRecordType::Operation => Self::MailboxOperation,
            MailboxRecordType::Ack => Self::MailboxAck,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SensitiveRecord<T = Value> {
    pub record_type: RecordType,
    pub record_id: String,
    pub object_revision: String,
    pub body: T,
}
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RecordExpectation {
    pub profile_id: Option<String>,
    pub record_type: Option<RecordType>,
    pub record_id: Option<String>,
    pub object_revision: Option<String>,
    pub key_version: Option<f64>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordAuthentication {
    pub profile_id: String,
    pub record_type: RecordType,
    pub record_id: String,
    pub object_revision: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryAad {
    pub profile_id: String,
    pub record_type: RecordType,
    pub record_id: String,
    pub object_revision: String,
    pub key_version: f64,
    pub schema_version: u32,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "mode")]
pub enum RepositoryEnvelope {
    #[serde(rename = "none", rename_all = "camelCase")]
    Plain {
        schema_version: u32,
        authentication: RecordAuthentication,
        body: Value,
    },
    #[serde(rename = "aes-256-gcm", rename_all = "camelCase")]
    Encrypted {
        schema_version: u32,
        key_version: f64,
        nonce: String,
        ciphertext: String,
        aad: RepositoryAad,
    },
}

pub fn repository_identity_digest(record_type: RecordType, record_id: &str) -> [u8; 32] {
    let mut hash = Sha256::new();
    for unit in record_type
        .as_str()
        .encode_utf16()
        .chain(std::iter::once(0))
        .chain(json::utf16(record_id))
    {
        hash.update(unit.to_le_bytes());
    }
    hash.finalize().into()
}
pub fn repository_envelope_record_id(record_type: RecordType, record_id: &str) -> String {
    encode_base64_url(&repository_identity_digest(record_type, record_id))
}
pub fn repository_storage_segment(record_type: RecordType, record_id: &str) -> String {
    use std::fmt::Write;
    let mut output = String::with_capacity(64);
    for byte in repository_identity_digest(record_type, record_id) {
        let _ = write!(output, "{byte:02x}");
    }
    output
}
pub fn create_repository_aad(
    profile_id: &str,
    record_type: RecordType,
    record_id: &str,
    object_revision: &str,
    key_version: f64,
) -> RepositoryAad {
    RepositoryAad {
        profile_id: profile_id.into(),
        record_type,
        record_id: record_id.into(),
        object_revision: object_revision.into(),
        key_version,
        schema_version: 1,
    }
}
pub fn serialize_repository_aad(aad: &RepositoryAad) -> DesktopResult<Vec<u8>> {
    Ok(json::bytes(&serde_json::to_value(aad)?))
}

/// The serde enum's discriminant order is not a wire format: explicitly construct
/// the TS envelope field order before using the shared ECMAScript writer.
pub fn encode_repository_envelope(envelope: &RepositoryEnvelope) -> DesktopResult<Vec<u8>> {
    let value = match envelope {
        RepositoryEnvelope::Plain {
            schema_version,
            authentication,
            body,
        } => {
            serde_json::json!({"schemaVersion":schema_version,"mode":"none","authentication":authentication,"body":body})
        }
        RepositoryEnvelope::Encrypted {
            schema_version,
            key_version,
            nonce,
            ciphertext,
            aad,
        } => {
            serde_json::json!({"schemaVersion":schema_version,"mode":"aes-256-gcm","keyVersion":key_version,"nonce":nonce,"ciphertext":ciphertext,"aad":aad})
        }
    };
    let mut bytes = json::bytes(&value);
    bytes.push(b'\n');
    Ok(bytes)
}

pub fn parse_repository_envelope(
    bytes: &[u8],
    expected: &RecordExpectation,
) -> DesktopResult<RepositoryEnvelope> {
    let value = json::parse(bytes).map_err(|_| authentication_failed())?;
    // Explicit body presence distinguishes a missing property from JSON null.
    if value.get("schemaVersion") != Some(&Value::from(1)) {
        return Err(authentication_failed());
    }
    let has_body = value.get("body").is_some();
    let envelope: RepositoryEnvelope =
        serde_json::from_value(value).map_err(|_| authentication_failed())?;
    let (profile, kind, id, revision, version) = match &envelope {
        RepositoryEnvelope::Plain {
            authentication: a, ..
        } => {
            if !has_body {
                return Err(authentication_failed());
            }
            (
                &a.profile_id,
                a.record_type,
                &a.record_id,
                &a.object_revision,
                None,
            )
        }
        RepositoryEnvelope::Encrypted {
            key_version,
            nonce,
            ciphertext,
            aad,
            ..
        } => {
            if !crate::is_safe_positive_integer(*key_version)
                || aad.schema_version != 1
                || aad.key_version != *key_version
                || decode_base64_url(nonce).is_none_or(|v| v.len() != 12)
                || decode_base64_url(ciphertext).is_none_or(|v| v.len() < 16)
            {
                return Err(authentication_failed());
            }
            (
                &aad.profile_id,
                aad.record_type,
                &aad.record_id,
                &aad.object_revision,
                Some(*key_version),
            )
        }
    };
    if trim_js(profile).is_empty()
        || trim_js(id).is_empty()
        || trim_js(revision).is_empty()
        || expected.profile_id.as_ref().is_some_and(|v| v != profile)
        || expected.record_type.is_some_and(|v| v != kind)
        || expected.record_id.as_ref().is_some_and(|v| v != id)
        || expected
            .object_revision
            .as_ref()
            .is_some_and(|v| v != revision)
        || expected.key_version.is_some_and(|v| Some(v) != version)
    {
        return Err(authentication_failed());
    }
    Ok(envelope)
}

pub(crate) fn decode_inner<T: DeserializeOwned>(
    plaintext: &[u8],
    aad: &RepositoryAad,
    expected_id: Option<&str>,
) -> DesktopResult<SensitiveRecord<T>> {
    let value = json::parse(plaintext).map_err(|_| authentication_failed())?;
    if value.get("body").is_none() {
        return Err(authentication_failed());
    }
    let inner: SensitiveRecord<T> =
        serde_json::from_value(value).map_err(|_| authentication_failed())?;
    if trim_js(&inner.record_id).is_empty()
        || trim_js(&inner.object_revision).is_empty()
        || inner.record_type != aad.record_type
        || inner.object_revision != aad.object_revision
        || expected_id.is_some_and(|v| v != inner.record_id)
        || repository_envelope_record_id(inner.record_type, &inner.record_id) != aad.record_id
    {
        return Err(authentication_failed());
    }
    Ok(inner)
}

pub(crate) fn encrypted_expectation(expected: &RecordExpectation) -> RecordExpectation {
    let mut result = expected.clone();
    if let (Some(kind), Some(id)) = (expected.record_type, &expected.record_id) {
        result.record_id = Some(repository_envelope_record_id(kind, id));
    }
    result
}
