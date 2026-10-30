use crate::{authentication_failed, decode_base64_url, decrypt, encode_base64_url, encrypt, error};
use clipboard_manager_host::json;
use desktop_contracts::{
    DesktopResult,
    sync::{SyncAad, SyncEnvelope, SyncOperation, SyncOperationKind},
};
use serde_json::Value;

pub fn encrypt_sync_body(
    key: &[u8; 32],
    profile_id: &str,
    key_version: f64,
    kind: SyncOperationKind,
    target_id: &str,
    body: &Value,
    nonce: &[u8; 12],
) -> DesktopResult<SyncEnvelope> {
    let aad = SyncAad {
        profile_id: profile_id.into(),
        record_type: kind.record_type().into(),
        record_id: target_id.into(),
        schema_version: 1.0,
    };
    let plaintext = zeroize::Zeroizing::new(json::bytes(body));
    let ciphertext = encrypt(
        key,
        nonce,
        &plaintext,
        &json::bytes(&serde_json::to_value(&aad)?),
    )?;
    Ok(SyncEnvelope::Encrypted {
        key_version,
        nonce: encode_base64_url(nonce),
        ciphertext: encode_base64_url(&ciphertext),
        aad,
    })
}
pub fn decrypt_sync_body(
    key: &[u8; 32],
    profile_id: &str,
    key_version: f64,
    operation: &SyncOperation,
) -> DesktopResult<Value> {
    let SyncEnvelope::Encrypted {
        key_version: version,
        nonce,
        ciphertext,
        aad,
    } = &operation.encrypted_body
    else {
        return Err(error("UNSUPPORTED_CRYPTO_MODE"));
    };
    if aad.profile_id != profile_id {
        return Err(error("PROFILE_MISMATCH"));
    }
    if *version != key_version {
        return Err(error("WRONG_KEY_VERSION"));
    }
    if aad.record_id != operation.target_id
        || aad.record_type != operation.kind.record_type()
        || aad.schema_version != 1.0
    {
        return Err(authentication_failed());
    }
    let nonce = decode_base64_url(nonce).ok_or_else(authentication_failed)?;
    let ciphertext = decode_base64_url(ciphertext).ok_or_else(authentication_failed)?;
    let plaintext = decrypt(
        key,
        &nonce,
        &ciphertext,
        &json::bytes(&serde_json::to_value(aad)?),
    )?;
    json::parse(&plaintext).map_err(|_| authentication_failed())
}
