#![allow(dead_code)]
//! Shared fixtures of the settings-slice integration tests: a real store and
//! crypto profile over a temporary directory, deterministic clock, ids and
//! entropy, an in-memory key store and recording fakes for the other slices.
use async_trait::async_trait;
use desktop_contracts::{
    DesktopError, DesktopEvent, DesktopPairingState, DesktopResult, DesktopSurfaceSettings,
    PairedBrowser, PairingCode, SharedSettings,
    ports::{Clock, CryptoEntropy, EventSink, HistoryStore, IdSource, KeyStore},
};
use desktop_crypto::ProfileCrypto;
use desktop_services::{
    controllers::{ControllerResult, PairingController},
    deps::{SettingsView, ShortcutConflict, ShortcutStatus, WatcherStatusSource},
    diagnostics::DiagnosticsService,
    hub::Hub,
    ports::Callback,
};
use desktop_store::{FileHistoryStore, StoreOptions};
use serde_json::{Value, json};
use std::{
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
};

pub const PASSPHRASE: &str = "synthetic-passphrase";
pub const NEW_PASSPHRASE: &str = "another-synthetic-passphrase";
pub const RECOVERY_KEY: &str = "ABCDE-FGHJK-LMNPQ-RSTUV-WXYZ2-34567-89ABC-DEFGH";

pub struct TestClock(AtomicU64);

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

/// Purpose-bound reversible wrapping; a test double for the Windows key store.
pub struct MemoryKeyStore;

impl MemoryKeyStore {
    fn prefix(purpose: &str) -> Vec<u8> {
        format!("memory-key-store:{purpose}:").into_bytes()
    }
}

#[async_trait]
impl KeyStore for MemoryKeyStore {
    fn available(&self) -> bool {
        true
    }
    async fn protect(&self, purpose: &str, plaintext: &[u8]) -> DesktopResult<Vec<u8>> {
        let mut blob = Self::prefix(purpose);
        blob.extend(plaintext.iter().map(|byte| byte ^ 0x5a));
        Ok(blob)
    }
    async fn unprotect(&self, purpose: &str, blob: &[u8]) -> DesktopResult<Vec<u8>> {
        let prefix = Self::prefix(purpose);
        let body = blob.strip_prefix(prefix.as_slice()).ok_or_else(|| {
            DesktopError::new(
                "CORRUPT_WINDOWS_KEY_BLOB",
                "Memory key store rejected the blob",
            )
        })?;
        Ok(body.iter().map(|byte| byte ^ 0x5a).collect())
    }
}

/// A key store whose operations always fail, like a locked-down machine.
pub struct DeadKeyStore;

#[async_trait]
impl KeyStore for DeadKeyStore {
    fn available(&self) -> bool {
        false
    }
    async fn protect(&self, _purpose: &str, _plaintext: &[u8]) -> DesktopResult<Vec<u8>> {
        Err(DesktopError::new(
            "WINDOWS_KEY_STORE_UNAVAILABLE",
            "dead key store",
        ))
    }
    async fn unprotect(&self, _purpose: &str, _blob: &[u8]) -> DesktopResult<Vec<u8>> {
        Err(DesktopError::new(
            "WINDOWS_KEY_STORE_UNAVAILABLE",
            "dead key store",
        ))
    }
}

#[derive(Default)]
pub struct RecordingEvents(Mutex<Vec<DesktopEvent>>);

impl RecordingEvents {
    pub fn all(&self) -> Vec<DesktopEvent> {
        self.0.lock().unwrap().clone()
    }
    pub fn clear(&self) {
        self.0.lock().unwrap().clear();
    }
    pub fn contains(&self, event: &DesktopEvent) -> bool {
        self.0.lock().unwrap().contains(event)
    }
}

impl EventSink for RecordingEvents {
    fn emit(&self, event: DesktopEvent) -> DesktopResult<()> {
        self.0.lock().unwrap().push(event);
        Ok(())
    }
}

pub struct Fixture {
    pub temp: tempfile::TempDir,
    pub user_data: PathBuf,
    pub profile_root: PathBuf,
    pub clock: Arc<TestClock>,
    pub ids: Arc<TestIds>,
    pub entropy: Arc<TestEntropy>,
    pub key_store: Arc<MemoryKeyStore>,
    pub crypto: Arc<ProfileCrypto>,
    pub store: Arc<FileHistoryStore>,
    pub events: Arc<RecordingEvents>,
    pub diagnostics: Arc<DiagnosticsService>,
    pub hub: Arc<Hub>,
}

impl Fixture {
    pub async fn plain() -> Self {
        Self::create(false).await
    }

    pub async fn encrypted() -> Self {
        Self::create(true).await
    }

    async fn create(encrypted: bool) -> Self {
        let temp = tempfile::tempdir().unwrap();
        let user_data = temp.path().join("user-data");
        let profile_root = user_data.join("profile");
        let clock = Arc::new(TestClock::new(1_000_000));
        let ids = Arc::new(TestIds::default());
        let entropy = Arc::new(TestEntropy::default());
        let key_store = Arc::new(MemoryKeyStore);
        let crypto = Arc::new(if encrypted {
            ProfileCrypto::create_encrypted(
                "desktop",
                PASSPHRASE,
                RECOVERY_KEY,
                key_store.clone(),
                entropy.clone(),
            )
            .await
            .unwrap()
        } else {
            ProfileCrypto::create_plain("desktop").unwrap()
        });
        let store = Arc::new(
            FileHistoryStore::new(StoreOptions::new(
                profile_root.clone(),
                "desktop-app".into(),
                crypto.clone(),
                None,
                clock.clone(),
                ids.clone(),
            ))
            .unwrap(),
        );
        store.open().await.unwrap();
        let events = Arc::new(RecordingEvents::default());
        let now: Arc<dyn Fn() -> f64 + Send + Sync> = Arc::new(|| 1000.0);
        let diagnostics = DiagnosticsService::new("1.0.0", "linux", "x64", now);
        let hub = Hub::new(events.clone(), diagnostics.clone());
        Self {
            temp,
            user_data,
            profile_root,
            clock,
            ids,
            entropy,
            key_store,
            crypto,
            store,
            events,
            diagnostics,
            hub,
        }
    }

    /// The diagnostics events recorded so far (redacted).
    pub async fn recorded(&self) -> Vec<Value> {
        self.diagnostics.snapshot().await["events"]
            .as_array()
            .cloned()
            .unwrap_or_default()
    }

    pub async fn recorded_codes(&self) -> Vec<String> {
        self.recorded()
            .await
            .iter()
            .filter_map(|event| event["code"].as_str().map(str::to_owned))
            .collect()
    }
}

/// A callback and the number of times it ran.
pub fn counting_callback() -> (Arc<AtomicUsize>, Callback) {
    let count = Arc::new(AtomicUsize::new(0));
    let counter = count.clone();
    (
        count,
        Arc::new(move || {
            counter.fetch_add(1, Ordering::SeqCst);
        }),
    )
}

/// Paired-browser list that records revocations.
pub struct FakePairing {
    pub paired: Mutex<Vec<PairedBrowser>>,
    pub revoked: Mutex<Vec<String>>,
}

impl FakePairing {
    pub fn with_paired(ids: &[&str]) -> Arc<Self> {
        Arc::new(Self {
            paired: Mutex::new(
                ids.iter()
                    .map(|id| PairedBrowser {
                        pairing_id: (*id).to_owned(),
                        label: "Chrome".to_owned(),
                        fingerprint: "ABCD-EFGH-JKLM-NPQR".to_owned(),
                        paired_at: 1000.0,
                    })
                    .collect(),
            ),
            revoked: Mutex::new(Vec::new()),
        })
    }

    pub fn add(&self, id: &str) {
        self.paired.lock().unwrap().push(PairedBrowser {
            pairing_id: id.to_owned(),
            label: "Firefox".to_owned(),
            fingerprint: "ABCD-EFGH-JKLM-NPQR".to_owned(),
            paired_at: 2000.0,
        });
    }

    fn state(&self) -> DesktopPairingState {
        DesktopPairingState {
            available: true,
            desktop_fingerprint: None,
            code: None,
            pending: Vec::new(),
            paired: self.paired.lock().unwrap().clone(),
        }
    }
}

#[async_trait]
impl PairingController for FakePairing {
    async fn get_state(&self) -> ControllerResult<DesktopPairingState> {
        Ok(self.state())
    }
    async fn start(&self) -> ControllerResult<PairingCode> {
        Ok(PairingCode {
            code: "000000".to_owned(),
            expires_at: 0.0,
        })
    }
    async fn cancel(&self) -> ControllerResult<()> {
        Ok(())
    }
    async fn approve(&self, _pairing_id: &str) -> ControllerResult<DesktopPairingState> {
        Ok(self.state())
    }
    async fn reject(&self, _pairing_id: &str) -> ControllerResult<DesktopPairingState> {
        Ok(self.state())
    }
    async fn revoke(&self, pairing_id: &str) -> ControllerResult<DesktopPairingState> {
        self.paired
            .lock()
            .unwrap()
            .retain(|browser| browser.pairing_id != pairing_id);
        self.revoked.lock().unwrap().push(pairing_id.to_owned());
        Ok(self.state())
    }
}

/// Settings view with fixed surface settings.
pub struct StaticSettings(pub Mutex<DesktopSurfaceSettings>);

impl StaticSettings {
    pub fn defaults() -> Arc<Self> {
        Arc::new(Self(Mutex::new(DesktopSurfaceSettings::default())))
    }
}

#[async_trait]
impl SettingsView for StaticSettings {
    async fn shared(&self) -> DesktopResult<SharedSettings> {
        Ok(SharedSettings::default())
    }
    async fn desktop(&self) -> DesktopResult<DesktopSurfaceSettings> {
        Ok(self.0.lock().unwrap().clone())
    }
    async fn update_desktop(&self, _patch: Value) -> DesktopResult<DesktopSurfaceSettings> {
        Err(DesktopError::invalid(
            "The static settings view is read-only",
        ))
    }
}

pub struct FakeShortcuts(pub Vec<(String, String)>);

impl ShortcutStatus for FakeShortcuts {
    fn conflicts(&self) -> Vec<ShortcutConflict> {
        self.0
            .iter()
            .map(|(action, accelerator)| ShortcutConflict {
                action: action.clone(),
                accelerator: accelerator.clone(),
            })
            .collect()
    }
}

pub struct FakeWatcher(pub Value);

impl WatcherStatusSource for FakeWatcher {
    fn watcher_status(&self) -> Option<Value> {
        Some(self.0.clone())
    }
}

pub fn leaky_watcher_status() -> Value {
    json!({ "running": true, "watcherPaused": false, "content": "leak" })
}
