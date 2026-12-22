//! Fail-closed [`KeyStore`] for profiles without OS key protection.
//!
//! This crate has no Windows key store of its own: the read/write Electron
//! SafeStorage implementation is `desktop_platform::windows::LegacySafeStorageKeyStore`,
//! which reaches [`ProfileCrypto`](crate::ProfileCrypto) only through the [`KeyStore`] port.
use crate::error;
use async_trait::async_trait;
use desktop_contracts::{DesktopResult, ports::KeyStore};

/// A [`KeyStore`] that is never available. Every operation fails closed with the
/// symbolic `WINDOWS_KEY_STORE_UNAVAILABLE` error instead of wrapping or
/// recovering a key without real OS protection.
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn unavailable_key_store_fails_closed_for_every_operation() {
        let store = UnavailableKeyStore;
        assert!(!store.available());
        for failure in [
            store.protect("purpose", &[1; 32]).await.unwrap_err(),
            store.unprotect("purpose", &[1; 60]).await.unwrap_err(),
        ] {
            assert_eq!(failure.code, "WINDOWS_KEY_STORE_UNAVAILABLE");
            assert_eq!(failure.message, "WINDOWS_KEY_STORE_UNAVAILABLE");
        }
    }
}
