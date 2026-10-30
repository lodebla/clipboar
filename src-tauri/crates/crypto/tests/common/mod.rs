#![allow(dead_code)]
use aes_gcm::{
    Aes256Gcm, KeyInit,
    aead::{Aead, Payload},
};
use async_trait::async_trait;
use clipboard_manager_host::json;
use desktop_contracts::{
    CryptoProfileMetadata, DesktopError, DesktopResult,
    ports::{CryptoEntropy, KeyStore},
};
use desktop_crypto::{ProfileCrypto, UnlockSecret};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicU8, Ordering},
    },
};

pub fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../fixtures")
        .join(name)
}
pub fn bytes(name: &str) -> Vec<u8> {
    std::fs::read(fixture(name)).unwrap()
}
pub fn model<T: DeserializeOwned>(name: &str) -> T {
    serde_json::from_value(json::parse(&bytes(name)).unwrap()).unwrap()
}
pub fn value(name: &str) -> Value {
    json::parse(&bytes(name)).unwrap()
}
pub struct SequenceEntropy(AtomicU8);
impl SequenceEntropy {
    pub fn new(start: u8) -> Self {
        Self(AtomicU8::new(start))
    }
}
impl CryptoEntropy for SequenceEntropy {
    fn fill_bytes(&self, output: &mut [u8]) -> DesktopResult<()> {
        output.fill(self.0.fetch_add(1, Ordering::Relaxed) % 255);
        Ok(())
    }
}
pub struct FixtureKeyStore;
#[async_trait]
impl KeyStore for FixtureKeyStore {
    fn available(&self) -> bool {
        true
    }
    async fn protect(&self, purpose: &str, plaintext: &[u8]) -> DesktopResult<Vec<u8>> {
        let nonce = [0xa5; 12];
        let cipher = Aes256Gcm::new_from_slice(&[0x63; 32]).unwrap();
        let sealed = cipher
            .encrypt(
                (&nonce).into(),
                Payload {
                    msg: plaintext,
                    aad: purpose.as_bytes(),
                },
            )
            .unwrap();
        let mut out = nonce.to_vec();
        out.extend_from_slice(&sealed);
        Ok(out)
    }
    async fn unprotect(&self, purpose: &str, blob: &[u8]) -> DesktopResult<Vec<u8>> {
        if blob.len() < 28 {
            return Err(DesktopError::new(
                "CORRUPT_WINDOWS_KEY_BLOB",
                "synthetic fixture blob",
            ));
        }
        let nonce: &[u8; 12] = blob[..12].try_into().unwrap();
        Aes256Gcm::new_from_slice(&[0x63; 32])
            .unwrap()
            .decrypt(
                nonce.into(),
                Payload {
                    msg: &blob[12..],
                    aad: purpose.as_bytes(),
                },
            )
            .map_err(|_| {
                DesktopError::new(
                    "CORRUPT_WINDOWS_KEY_BLOB",
                    "synthetic fixture authentication",
                )
            })
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileInput {
    pub profile_id: String,
    pub metadata: CryptoProfileMetadata,
    pub passphrase: String,
    pub recovery_key: String,
}
pub fn profile_input() -> ProfileInput {
    model("envelopes/fixtures.json")
}
pub async fn created_profile() -> ProfileCrypto {
    let f = profile_input();
    ProfileCrypto::create_encrypted(
        &f.profile_id,
        &f.passphrase,
        &f.recovery_key,
        Arc::new(FixtureKeyStore),
        Arc::new(SequenceEntropy::new(1)),
    )
    .await
    .unwrap()
}
pub async fn loaded_profile() -> ProfileCrypto {
    let f = profile_input();
    let p = ProfileCrypto::load(
        f.metadata,
        Arc::new(FixtureKeyStore),
        Arc::new(SequenceEntropy::new(10)),
    )
    .unwrap();
    assert!(
        p.unlock(UnlockSecret::Passphrase(&f.passphrase))
            .await
            .is_success()
    );
    p
}
