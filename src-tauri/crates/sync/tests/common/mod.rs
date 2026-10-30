#![allow(dead_code)]
use aes_gcm::{
    Aes256Gcm, KeyInit,
    aead::{Aead, Payload},
};
use async_trait::async_trait;
use clipboard_manager_host::{json, link, protocol};
use desktop_contracts::{
    DesktopError, DesktopResult, SyncOperation,
    ports::{Clock, CryptoEntropy, HistoryStore, IdSource, KeyStore},
};
use desktop_crypto::{ProfileCrypto, handoff};
use desktop_store::{FileHistoryStore, StoreOptions};
use desktop_sync::{
    DesktopSync, SyncOptions,
    endpoint::{self, NativeSecretProtector},
    pairing::{PairRequest, PairingOptions, PairingService},
};
use serde_json::{Value, json as value};
use std::{
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub fn fixture(name: &str) -> Vec<u8> {
    std::fs::read(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../fixtures")
            .join(name),
    )
    .expect("TS fixtures must be generated before Rust tests")
}
pub fn fixture_value(name: &str) -> Value {
    json::parse(&fixture(name)).expect("valid TS fixture")
}
pub fn fixture_operation() -> SyncOperation {
    SyncOperation::parse(fixture_value("sync-link/wire-operations.json")[0].take())
        .expect("valid TS operation")
}

pub struct TestClock(pub AtomicU64);
impl TestClock {
    pub fn new(now: u64) -> Self {
        Self(AtomicU64::new(now))
    }
    pub fn set(&self, now: u64) {
        self.0.store(now, Ordering::SeqCst);
    }
}
impl Clock for TestClock {
    fn now_ms(&self) -> f64 {
        self.0.load(Ordering::SeqCst) as f64
    }
}
#[derive(Default)]
pub struct TestIds(AtomicUsize);
impl IdSource for TestIds {
    fn create_id(&self) -> String {
        format!(
            "00000000-0000-4000-8000-{:012}",
            self.0.fetch_add(1, Ordering::SeqCst) + 1
        )
    }
}
#[derive(Default)]
pub struct TestEntropy(AtomicUsize);
impl CryptoEntropy for TestEntropy {
    fn fill_bytes(&self, output: &mut [u8]) -> DesktopResult<()> {
        output.fill((self.0.fetch_add(1, Ordering::SeqCst) % 200 + 1) as u8);
        Ok(())
    }
}
/// Test-only raw AES wrapping, matching TS MemoryWindowsKeyStore, not a
/// production key-store fallback. Purpose is authenticated as exact UTF-8.
pub struct SyntheticKeyStore;
#[async_trait]
impl KeyStore for SyntheticKeyStore {
    fn available(&self) -> bool {
        true
    }
    async fn protect(&self, purpose: &str, plaintext: &[u8]) -> DesktopResult<Vec<u8>> {
        let cipher = Aes256Gcm::new_from_slice(&[4; 32]).unwrap();
        let nonce = [0xa5; 12];
        let mut bytes = nonce.to_vec();
        bytes.extend(
            cipher
                .encrypt(
                    (&nonce).into(),
                    Payload {
                        msg: plaintext,
                        aad: purpose.as_bytes(),
                    },
                )
                .map_err(|_| test_key_error())?,
        );
        Ok(bytes)
    }
    async fn unprotect(&self, purpose: &str, bytes: &[u8]) -> DesktopResult<Vec<u8>> {
        if bytes.len() < 28 {
            return Err(test_key_error());
        }
        let nonce: &[u8; 12] = bytes[..12].try_into().unwrap();
        Aes256Gcm::new_from_slice(&[4; 32])
            .unwrap()
            .decrypt(
                nonce.into(),
                Payload {
                    msg: &bytes[12..],
                    aad: purpose.as_bytes(),
                },
            )
            .map_err(|_| test_key_error())
    }
}
fn test_key_error() -> DesktopError {
    DesktopError::new(
        "CORRUPT_WINDOWS_KEY_BLOB",
        "Synthetic key-store authentication failed",
    )
}

pub struct Environment {
    pub temporary: tempfile::TempDir,
    pub root: PathBuf,
    pub config: PathBuf,
    pub crypto: Arc<ProfileCrypto>,
    pub store: Arc<FileHistoryStore>,
    pub clock: Arc<TestClock>,
    pub entropy: Arc<TestEntropy>,
    pub ids: Arc<TestIds>,
}
impl Environment {
    pub async fn plain() -> Self {
        Self::create(false).await
    }
    pub async fn encrypted() -> Self {
        Self::create(true).await
    }
    async fn create(encrypted: bool) -> Self {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path().join("profile");
        let config = temporary.path().join("cfg");
        let clock = Arc::new(TestClock::new(1_000_000));
        let entropy = Arc::new(TestEntropy::default());
        let ids = Arc::new(TestIds::default());
        let crypto = Arc::new(if encrypted {
            ProfileCrypto::create_encrypted(
                "fixture-profile",
                "synthetic-passphrase",
                "ABCDE-FGHJK-LMNPQ-RSTUV-WXYZ2-34567-89ABC-DEFGH",
                Arc::new(SyntheticKeyStore),
                entropy.clone(),
            )
            .await
            .unwrap()
        } else {
            ProfileCrypto::create_plain("fixture-profile").unwrap()
        });
        let store = Arc::new(
            FileHistoryStore::new(StoreOptions::new(
                root.clone(),
                "desktop-fixture".into(),
                crypto.clone(),
                None,
                clock.clone(),
                ids.clone(),
            ))
            .unwrap(),
        );
        store.open().await.unwrap();
        Self {
            temporary,
            root,
            config,
            crypto,
            store,
            clock,
            entropy,
            ids,
        }
    }
    pub fn pairing(&self) -> Arc<PairingService> {
        Arc::new(PairingService::new(PairingOptions {
            directory: self.temporary.path().join("pairing"),
            key_store: Arc::new(SyntheticKeyStore),
            crypto: self.crypto.clone(),
            clock: self.clock.clone(),
            entropy: self.entropy.clone(),
            ids: self.ids.clone(),
            on_changed: None,
            on_revoked: None,
        }))
    }
    pub fn sync_options(&self, pairing: Option<Arc<PairingService>>) -> SyncOptions {
        SyncOptions {
            profile_root: self.root.clone(),
            config_dir: self.config.clone(),
            actor_id: "desktop-fixture".into(),
            store: self.store.clone(),
            mailbox: self.store.clone(),
            crypto: self.crypto.clone(),
            pairing,
            protector: Arc::new(NativeSecretProtector),
            clock: self.clock.clone(),
            entropy: self.entropy.clone(),
            ids: self.ids.clone(),
            drain_interval: Duration::from_secs(60),
            on_status: None,
            on_remote_commit: None,
            on_dead_letter: None,
            on_push_committed: None,
        }
    }
    pub async fn sync(&self, pairing: Option<Arc<PairingService>>) -> DesktopSync {
        DesktopSync::start(self.sync_options(pairing))
            .await
            .unwrap()
    }
}

pub async fn pair(
    service: &PairingService,
    browser: &handoff::IdentityKeyPair,
    label: &str,
) -> (String, String) {
    let code = service.start().await.unwrap();
    let request = PairRequest {
        browser_identity_key: browser.public_key.clone(),
        browser_label: label.into(),
        pairing_code: code.code,
    };
    let pending = service.handle_pair_request(request.clone()).await.unwrap();
    assert_eq!(pending.status, "pending");
    let id = pending.pairing_id.unwrap();
    service.approve(&id).await.unwrap();
    let approved = service.handle_pair_request(request).await.unwrap();
    assert_eq!(approved.status, "approved");
    (id, approved.desktop_identity_key.unwrap())
}

#[cfg(unix)]
type TestStream = tokio::net::UnixStream;
#[cfg(windows)]
type TestStream = tokio::net::windows::named_pipe::NamedPipeClient;
pub struct LinkPeer {
    pub stream: TestStream,
}
impl LinkPeer {
    pub async fn connect(endpoint: &str) -> Self {
        #[cfg(unix)]
        let stream = TestStream::connect(endpoint).await.unwrap();
        #[cfg(windows)]
        let stream = tokio::net::windows::named_pipe::ClientOptions::new()
            .open(endpoint)
            .unwrap();
        Self { stream }
    }
    pub async fn for_config(config: &Path) -> Self {
        let descriptor = endpoint::read_desktop_endpoint(config).expect("published descriptor");
        let secret = endpoint::read_link_secret(config, &NativeSecretProtector)
            .await
            .expect("published secret");
        let mut peer = Self::connect(&descriptor.endpoint).await;
        peer.authenticate(&secret).await;
        peer
    }
    pub async fn authenticate(&mut self, secret: &[u8]) -> Value {
        let challenge = self.receive().await;
        assert_eq!(challenge["type"], "challenge");
        let server_nonce = challenge["nonce"].as_str().unwrap();
        let client_nonce = protocol::encode_base64(&[7; 32]);
        self.send(value!({"link":1,"type":"auth","clientNonce":client_nonce,"proof":link::proof(secret,"client",server_nonce,&client_nonce)})).await;
        let ready = self.receive().await;
        assert_eq!(ready["type"], "ready");
        assert!(link::verify_proof(
            secret,
            "server",
            server_nonce,
            &client_nonce,
            ready["proof"].as_str().unwrap()
        ));
        ready
    }
    pub async fn send(&mut self, value: Value) {
        let frame = protocol::encode_frame(&value, protocol::MAX_LINK_FRAME).unwrap();
        self.stream.write_all(&frame).await.unwrap();
    }
    pub async fn receive(&mut self) -> Value {
        tokio::time::timeout(Duration::from_secs(10), async {
            let mut header = [0; 4];
            self.stream.read_exact(&mut header).await.unwrap();
            let length = u32::from_le_bytes(header) as usize;
            assert!(length <= protocol::MAX_LINK_FRAME);
            let mut bytes = vec![0; length];
            self.stream.read_exact(&mut bytes).await.unwrap();
            json::parse(&bytes).unwrap()
        })
        .await
        .expect("link response deadline")
    }
    pub async fn request(&mut self, id: &str, deadline: f64, message: Value) -> Value {
        self.send(value!({"link":1,"type":"request","requestId":id,"deadline":deadline,"message":message})).await;
        loop {
            let response = self.receive().await;
            if response["type"] == "response" && response["requestId"] == id {
                return response["message"].clone();
            }
        }
    }
    pub async fn expect_closed(&mut self) {
        let mut byte = [0];
        let count = tokio::time::timeout(Duration::from_secs(7), self.stream.read(&mut byte))
            .await
            .expect("peer closes connection");
        assert!(matches!(count, Ok(0) | Err(_)));
    }
}
pub fn message(kind: &str, id: &str, field: &str, value: Value) -> Value {
    let mut message = value!({"protocolVersion":1,"id":id,"type":kind});
    message[field] = value;
    message
}
pub async fn wait_until(mut predicate: impl FnMut() -> bool) {
    tokio::time::timeout(Duration::from_secs(10), async {
        while !predicate() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}
