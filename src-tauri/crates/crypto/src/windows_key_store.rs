//! Electron's Windows SafeStorage v10 format, not raw DPAPI. Production stores
//! open the existing Local State key and never replace missing/corrupt material.
use crate::{decrypt, encrypt, error, random_array};
use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use clipboard_manager_host::json;
use desktop_contracts::{
    DesktopResult,
    ports::{CryptoEntropy, KeyStore},
};
use std::{path::Path, sync::Arc};
use zeroize::{Zeroize, Zeroizing};

pub struct UnavailableKeyStore;
#[async_trait]
impl KeyStore for UnavailableKeyStore {
    fn available(&self) -> bool {
        false
    }
    async fn protect(&self, _: &str, _: &[u8]) -> DesktopResult<Vec<u8>> {
        Err(error("WINDOWS_KEY_STORE_UNAVAILABLE"))
    }
    async fn unprotect(&self, _: &str, _: &[u8]) -> DesktopResult<Vec<u8>> {
        Err(error("WINDOWS_KEY_STORE_UNAVAILABLE"))
    }
}

pub struct LegacySafeStorageKeyStore {
    key: Zeroizing<[u8; 32]>,
    entropy: Arc<dyn CryptoEntropy>,
}
impl LegacySafeStorageKeyStore {
    /// Must point at Electron's legacy session-data Local State, not Tauri's
    /// WebView2 profile. No creation/replacement is permitted on this read path.
    pub fn open_existing(
        local_state: &Path,
        entropy: Arc<dyn CryptoEntropy>,
    ) -> DesktopResult<Self> {
        if !cfg!(windows) {
            return Err(error("WINDOWS_KEY_STORE_UNAVAILABLE"));
        }
        let bytes = std::fs::read(local_state).map_err(|_| error("CORRUPT_WINDOWS_KEY_BLOB"))?;
        let key = unwrap_local_state_key(&bytes, |blob| {
            native_dpapi::unprotect(blob, &[]).map_err(|_| error("CORRUPT_WINDOWS_KEY_BLOB"))
        })?;
        Ok(Self { key, entropy })
    }
}
#[async_trait]
impl KeyStore for LegacySafeStorageKeyStore {
    fn available(&self) -> bool {
        cfg!(windows)
    }
    async fn protect(&self, purpose: &str, value: &[u8]) -> DesktopResult<Vec<u8>> {
        if !self.available() {
            return Err(error("WINDOWS_KEY_STORE_UNAVAILABLE"));
        }
        let nonce = random_array::<12>(&*self.entropy)?;
        encode_safe_storage_v10(&self.key, purpose, value, &nonce)
    }
    async fn unprotect(&self, purpose: &str, blob: &[u8]) -> DesktopResult<Vec<u8>> {
        if !self.available() {
            return Err(error("WINDOWS_KEY_STORE_UNAVAILABLE"));
        }
        Ok(decode_safe_storage_v10(&self.key, purpose, blob)?.to_vec())
    }
}

/// Portable codec entry point for synthetic fixtures. The production KeyStore
/// remains Windows-only; the injected DPAPI callback is invoked with just the
/// bytes following the literal DPAPI prefix, and no optional entropy.
pub fn unwrap_local_state_key(
    local_state: &[u8],
    unprotect: impl FnOnce(&[u8]) -> DesktopResult<Vec<u8>>,
) -> DesktopResult<Zeroizing<[u8; 32]>> {
    let value = json::parse(local_state).map_err(|_| error("CORRUPT_WINDOWS_KEY_BLOB"))?;
    let encoded = value
        .get("os_crypt")
        .and_then(|v| v.get("encrypted_key"))
        .and_then(|v| v.as_str())
        .ok_or_else(|| error("CORRUPT_WINDOWS_KEY_BLOB"))?;
    let blob = crate::mailbox_seal::node_base64(encoded);
    let protected = blob
        .strip_prefix(b"DPAPI")
        .ok_or_else(|| error("CORRUPT_WINDOWS_KEY_BLOB"))?;
    if protected.is_empty() {
        return Err(error("CORRUPT_WINDOWS_KEY_BLOB"));
    }
    let key = Zeroizing::new(unprotect(protected)?);
    Ok(Zeroizing::new(
        key.as_slice()
            .try_into()
            .map_err(|_| error("CORRUPT_WINDOWS_KEY_BLOB"))?,
    ))
}

pub fn encode_safe_storage_v10(
    key: &[u8; 32],
    purpose: &str,
    value: &[u8],
    nonce: &[u8; 12],
) -> DesktopResult<Vec<u8>> {
    let mut sealed = serde_json::json!({"v":1,"purpose":purpose,"key":STANDARD.encode(value)});
    let plaintext = Zeroizing::new(json::bytes(&sealed));
    if let Some(serde_json::Value::String(encoded)) = sealed.get_mut("key") {
        encoded.zeroize();
    }
    let ciphertext =
        encrypt(key, nonce, &plaintext, &[]).map_err(|_| error("CORRUPT_WINDOWS_KEY_BLOB"))?;
    let mut output = Vec::with_capacity(15 + ciphertext.len());
    output.extend_from_slice(b"v10");
    output.extend_from_slice(nonce);
    output.extend_from_slice(&ciphertext);
    Ok(output)
}
pub fn decode_safe_storage_v10(
    key: &[u8; 32],
    purpose: &str,
    blob: &[u8],
) -> DesktopResult<Zeroizing<Vec<u8>>> {
    if !blob.starts_with(b"v10") || blob.len() < 3 + 12 + 16 {
        return Err(error("CORRUPT_WINDOWS_KEY_BLOB"));
    }
    let plaintext = decrypt(key, &blob[3..15], &blob[15..], &[])
        .map_err(|_| error("CORRUPT_WINDOWS_KEY_BLOB"))?;
    let mut value = json::parse(&plaintext).map_err(|_| error("CORRUPT_WINDOWS_KEY_BLOB"))?;
    let result = if value.get("v").and_then(serde_json::Value::as_u64) != Some(1)
        || value.get("purpose").and_then(serde_json::Value::as_str) != Some(purpose)
    {
        Err(error("CORRUPT_WINDOWS_KEY_BLOB"))
    } else {
        value
            .get("key")
            .and_then(serde_json::Value::as_str)
            .map(|encoded| Zeroizing::new(crate::mailbox_seal::node_base64(encoded)))
            .ok_or_else(|| error("CORRUPT_WINDOWS_KEY_BLOB"))
    };
    if let Some(serde_json::Value::String(encoded)) = value.get_mut("key") {
        encoded.zeroize();
    }
    result
}
