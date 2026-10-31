//! The harness stand-in for DPAPI.
//!
//! The Electron E2E harness gave the app a fixed-key `MemoryWindowsKeyStore`
//! (`CLIPBOARD_DESKTOP_E2E_KEY`, 64 hex digits) so encrypted profiles auto-unlock on
//! Linux, and seeded profiles with the same store. [`MemoryKeyStore`] is its Rust twin
//! and keeps the exact blob format, so a profile wrapped here is unwrapped by any
//! store that implements the format (and the TypeScript store):
//!
//! ```text
//! blob = nonce (12 random bytes) || AES-256-GCM ciphertext || tag (16 bytes)
//! AAD  = the wrapping purpose as UTF-8
//! ```
//!
//! It offers no protection beyond the key it holds and must never back a real profile.
use aes_gcm::{
    Aes256Gcm, KeyInit,
    aead::{Aead, Payload},
};
use async_trait::async_trait;
use clipboard_manager_host::json;
use desktop_contracts::{
    DesktopError, DesktopResult,
    ports::{CryptoEntropy, KeyStore},
};
use desktop_crypto::OsEntropy;
use std::sync::Arc;
use zeroize::Zeroizing;

const NONCE_LENGTH: usize = 12;
const TAG_LENGTH: usize = 16;
/// Length of the wrapping key in bytes.
pub const KEY_LENGTH: usize = 32;

fn corrupt_blob() -> DesktopError {
    DesktopError::new(
        "CORRUPT_WINDOWS_KEY_BLOB",
        "The key-store blob cannot be authenticated",
    )
}

/// Parses the 64 hexadecimal digits of `CLIPBOARD_DESKTOP_E2E_KEY` (either case).
pub fn parse_hex_key(hex: &str) -> Option<[u8; KEY_LENGTH]> {
    fn digit(byte: u8) -> Option<u8> {
        match byte {
            b'0'..=b'9' => Some(byte - b'0'),
            b'a'..=b'f' => Some(byte - b'a' + 10),
            b'A'..=b'F' => Some(byte - b'A' + 10),
            _ => None,
        }
    }
    if hex.len() != KEY_LENGTH * 2 {
        return None;
    }
    let mut key = [0; KEY_LENGTH];
    let (pairs, _) = hex.as_bytes().as_chunks::<2>();
    for (slot, pair) in key.iter_mut().zip(pairs) {
        *slot = (digit(pair[0])? << 4) | digit(pair[1])?;
    }
    Some(key)
}

/// A [`KeyStore`] that wraps keys with AES-256-GCM under one fixed key.
pub struct MemoryKeyStore {
    key: Zeroizing<[u8; KEY_LENGTH]>,
    entropy: Arc<dyn CryptoEntropy>,
}

impl MemoryKeyStore {
    /// A store wrapping with `key`, drawing nonces from the operating system.
    pub fn new(key: [u8; KEY_LENGTH]) -> Self {
        Self::with_entropy(key, Arc::new(OsEntropy))
    }
    /// A store drawing nonces from `entropy` (deterministic blobs in tests).
    pub fn with_entropy(key: [u8; KEY_LENGTH], entropy: Arc<dyn CryptoEntropy>) -> Self {
        Self {
            key: Zeroizing::new(key),
            entropy,
        }
    }
    /// A store for the 64 hexadecimal digits of `CLIPBOARD_DESKTOP_E2E_KEY`.
    pub fn from_hex(hex: &str) -> DesktopResult<Self> {
        parse_hex_key(hex).map(Self::new).ok_or_else(|| {
            DesktopError::invalid("The key must be 64 hexadecimal characters (32 bytes)")
        })
    }
    fn cipher(&self) -> DesktopResult<Aes256Gcm> {
        Aes256Gcm::new_from_slice(&self.key[..]).map_err(|_| corrupt_blob())
    }
}

/// UTF-8 purpose bytes as Node's `Buffer.from(purpose, "utf8")` produces them (lone
/// surrogates of the model-string convention become U+FFFD).
fn associated_data(purpose: &str) -> Vec<u8> {
    json::utf8_lossy(purpose).into_bytes()
}

#[async_trait]
impl KeyStore for MemoryKeyStore {
    fn available(&self) -> bool {
        true
    }

    async fn protect(&self, purpose: &str, plaintext: &[u8]) -> DesktopResult<Vec<u8>> {
        let mut nonce = [0; NONCE_LENGTH];
        self.entropy.fill_bytes(&mut nonce)?;
        let sealed = self
            .cipher()?
            .encrypt(
                (&nonce).into(),
                Payload {
                    msg: plaintext,
                    aad: &associated_data(purpose),
                },
            )
            .map_err(|_| corrupt_blob())?;
        let mut blob = Vec::with_capacity(NONCE_LENGTH + sealed.len());
        blob.extend_from_slice(&nonce);
        blob.extend_from_slice(&sealed);
        Ok(blob)
    }

    async fn unprotect(&self, purpose: &str, blob: &[u8]) -> DesktopResult<Vec<u8>> {
        if blob.len() < NONCE_LENGTH + TAG_LENGTH {
            return Err(corrupt_blob());
        }
        let (nonce, sealed) = blob.split_at(NONCE_LENGTH);
        let nonce: &[u8; NONCE_LENGTH] = nonce.try_into().map_err(|_| corrupt_blob())?;
        self.cipher()?
            .decrypt(
                nonce.into(),
                Payload {
                    msg: sealed,
                    aad: &associated_data(purpose),
                },
            )
            .map_err(|_| corrupt_blob())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Produced by the TypeScript `MemoryWindowsKeyStore` (key `0x77 * 32`, purpose
    /// `profile-wrap/slot`, plaintext `0x01..=0x20`) via `protect()`.
    const TS_BLOB: &str = "5d623df151a7a9906d15b0309744e659d425868c89a825db3d48f2e74bc652ad8175c90df60ab9ac868c6afb9cc4b5366fa31c70b37b86fa7b515d5f";

    fn bytes(hex: &str) -> Vec<u8> {
        hex.as_bytes()
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
            .collect()
    }

    #[test]
    fn hex_keys_need_exactly_64_digits() {
        assert_eq!(parse_hex_key(&"7".repeat(64)), Some([0x77; 32]));
        assert_eq!(parse_hex_key(&"aB".repeat(32)), Some([0xab; 32]));
        for bad in ["", &"7".repeat(63), &"7".repeat(65), &"g".repeat(64)] {
            assert_eq!(parse_hex_key(bad), None, "{bad:?}");
        }
        assert!(MemoryKeyStore::from_hex("short").is_err());
    }

    #[tokio::test]
    async fn round_trips_and_binds_the_purpose() {
        let store = MemoryKeyStore::new([7; 32]);
        assert!(store.available());
        let blob = store.protect("purpose", b"secret").await.unwrap();
        assert_eq!(blob.len(), NONCE_LENGTH + 6 + TAG_LENGTH);
        assert_eq!(store.unprotect("purpose", &blob).await.unwrap(), b"secret");
        for failure in [
            store.unprotect("other purpose", &blob).await,
            MemoryKeyStore::new([8; 32])
                .unprotect("purpose", &blob)
                .await,
            store.unprotect("purpose", &blob[..27]).await,
        ] {
            assert_eq!(failure.unwrap_err().code, "CORRUPT_WINDOWS_KEY_BLOB");
        }
    }

    #[tokio::test]
    async fn unwraps_a_blob_written_by_the_typescript_store() {
        let store = MemoryKeyStore::from_hex(&"7".repeat(64)).unwrap();
        let plaintext: Vec<u8> = (1..=32).collect();
        assert_eq!(
            store
                .unprotect("profile-wrap/slot", &bytes(TS_BLOB))
                .await
                .unwrap(),
            plaintext
        );
    }

    #[tokio::test]
    async fn nonces_come_from_the_entropy_source_in_front_of_the_ciphertext() {
        struct Fixed;
        impl CryptoEntropy for Fixed {
            fn fill_bytes(&self, output: &mut [u8]) -> DesktopResult<()> {
                output.fill(0x42);
                Ok(())
            }
        }
        let store = MemoryKeyStore::with_entropy([7; 32], Arc::new(Fixed));
        let blob = store.protect("purpose", b"x").await.unwrap();
        assert_eq!(blob[..NONCE_LENGTH], [0x42; NONCE_LENGTH]);
        assert_eq!(store.protect("purpose", b"x").await.unwrap(), blob);
    }
}
