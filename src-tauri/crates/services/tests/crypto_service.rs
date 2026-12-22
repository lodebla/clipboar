//! `CryptoService` and `compose_crypto_profile`: ports the encryption cases of
//! `tests/unit/electron/app-runtime.test.ts` (1043-1210) and `encryption-migration.test.ts`
//! wiring, over a real store and crypto profile.
mod settings_support;

use async_trait::async_trait;
use desktop_contracts::{
    DesktopError, DesktopEvent, DesktopResult,
    ports::{CryptoEntropy, KeyStore},
};
use desktop_crypto::UnlockSecret;
use desktop_services::{
    controllers::CryptoController,
    crypto::{
        CryptoService, CryptoServiceDeps, EncryptionBackend, UnlockListener, compose_crypto_profile,
    },
    dto::CryptoMode,
};
use desktop_store::FileHistoryStore;
use settings_support::{
    DeadKeyStore, FakePairing, Fixture, NEW_PASSPHRASE, PASSPHRASE, RECOVERY_KEY, TestEntropy,
    counting_callback,
};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use tokio::sync::Notify;

struct UnlockCounter(Arc<AtomicUsize>);

impl UnlockListener for UnlockCounter {
    fn profile_unlocked(&self) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
}

struct Harness {
    fixture: Fixture,
    pairing: Arc<FakePairing>,
    service: Arc<CryptoService>,
    link_clears: Arc<AtomicUsize>,
    icon_clears: Arc<AtomicUsize>,
    ocr_stops: Arc<AtomicUsize>,
    unlocks: Arc<AtomicUsize>,
}

impl Harness {
    fn new(fixture: Fixture, backend: Option<Arc<dyn EncryptionBackend>>, paired: &[&str]) -> Self {
        let pairing = FakePairing::with_paired(paired);
        let (link_clears, link) = counting_callback();
        let (icon_clears, icon) = counting_callback();
        let (ocr_stops, ocr) = counting_callback();
        let unlocks = Arc::new(AtomicUsize::new(0));
        let backend: Arc<dyn EncryptionBackend> = match backend {
            Some(backend) => backend,
            None => fixture.store.clone(),
        };
        let service = CryptoService::new(CryptoServiceDeps {
            crypto: fixture.crypto.clone(),
            backend,
            key_store: fixture.key_store.clone(),
            entropy: fixture.entropy.clone(),
            pairing: pairing.clone(),
            hub: fixture.hub.clone(),
            clear_link_preview_cache: link,
            clear_app_icon_cache: icon,
            stop_ocr: ocr,
            unlock_listener: Some(Arc::new(UnlockCounter(unlocks.clone()))),
            sync: None,
        });
        Self {
            fixture,
            pairing,
            service,
            link_clears,
            icon_clears,
            ocr_stops,
            unlocks,
        }
    }

    fn unlocked_event(&self) -> bool {
        self.fixture
            .events
            .contains(&DesktopEvent::LockStateChanged { locked: false })
    }
}

/// Fails the next backend call with a code, recording every call.
#[derive(Default)]
struct ScriptedBackend {
    next_error: Mutex<Option<&'static str>>,
    calls: Mutex<Vec<String>>,
}

impl ScriptedBackend {
    fn fail_next(&self, code: &'static str) {
        *self.next_error.lock().unwrap() = Some(code);
    }
    fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }
    fn outcome(&self) -> DesktopResult<()> {
        match self.next_error.lock().unwrap().take() {
            Some(code) => Err(DesktopError::new(code, code)),
            None => Ok(()),
        }
    }
}

#[async_trait]
impl EncryptionBackend for ScriptedBackend {
    async fn enable_encryption(
        &self,
        passphrase: &str,
        recovery_key: &str,
        _key_store: Arc<dyn KeyStore>,
        _entropy: Arc<dyn CryptoEntropy>,
    ) -> DesktopResult<()> {
        self.calls
            .lock()
            .unwrap()
            .push(format!("enable:{passphrase}:{recovery_key}"));
        self.outcome()
    }
    async fn rotate_passphrase(&self, current: &str, replacement: &str) -> DesktopResult<()> {
        self.calls
            .lock()
            .unwrap()
            .push(format!("rotate:{current}:{replacement}"));
        self.outcome()
    }
    async fn reset_passphrase(&self, recovery_key: &str, replacement: &str) -> DesktopResult<()> {
        self.calls
            .lock()
            .unwrap()
            .push(format!("reset:{recovery_key}:{replacement}"));
        self.outcome()
    }
}

/// Holds `enable_encryption` until released, to observe the busy guard.
struct GatedBackend {
    inner: Arc<FileHistoryStore>,
    entered: Notify,
    release: Notify,
}

#[async_trait]
impl EncryptionBackend for GatedBackend {
    async fn enable_encryption(
        &self,
        passphrase: &str,
        recovery_key: &str,
        key_store: Arc<dyn KeyStore>,
        entropy: Arc<dyn CryptoEntropy>,
    ) -> DesktopResult<()> {
        self.entered.notify_one();
        self.release.notified().await;
        self.inner
            .enable_encryption(passphrase, recovery_key, key_store, entropy)
            .await
    }
    async fn rotate_passphrase(&self, current: &str, replacement: &str) -> DesktopResult<()> {
        self.inner.rotate_passphrase(current, replacement).await
    }
    async fn reset_passphrase(&self, recovery_key: &str, replacement: &str) -> DesktopResult<()> {
        self.inner.reset_passphrase(recovery_key, replacement).await
    }
}

// compose: no manifest, malformed manifest and plain manifests all open as the plain "desktop" profile.
#[tokio::test]
async fn compose_opens_plain_profiles() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("profile");
    let key_store: Arc<dyn KeyStore> = Arc::new(settings_support::MemoryKeyStore);
    let entropy: Arc<dyn CryptoEntropy> = Arc::new(TestEntropy::default());
    let fresh = compose_crypto_profile(&root, key_store.clone(), entropy.clone())
        .await
        .unwrap();
    assert!(!fresh.is_encrypted() && !fresh.is_locked());

    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("manifest.json"), b"{not json").unwrap();
    let malformed = compose_crypto_profile(&root, key_store.clone(), entropy.clone())
        .await
        .unwrap();
    assert!(!malformed.is_encrypted());

    let plain = Fixture::plain().await;
    let composed = compose_crypto_profile(&plain.profile_root, key_store, entropy)
        .await
        .unwrap();
    assert!(!composed.is_encrypted());
}

// compose: an encrypted manifest unlocks through the key store when it can, and stays locked when it cannot.
#[tokio::test]
async fn compose_unlocks_encrypted_profiles_through_the_key_store() {
    let fixture = Fixture::encrypted().await;
    let entropy: Arc<dyn CryptoEntropy> = Arc::new(TestEntropy::default());
    let unlocked = compose_crypto_profile(
        &fixture.profile_root,
        fixture.key_store.clone(),
        entropy.clone(),
    )
    .await
    .unwrap();
    assert!(unlocked.is_encrypted());
    assert!(!unlocked.is_locked());

    let locked = compose_crypto_profile(&fixture.profile_root, Arc::new(DeadKeyStore), entropy)
        .await
        .unwrap();
    assert!(locked.is_encrypted());
    assert!(locked.is_locked());
}

// app-runtime.test.ts 1043: generated key shown once, loosely typed back, pairings revoked, repair diagnostic.
#[tokio::test]
async fn enabling_encryption_confirms_the_generated_key_and_revokes_pairings() {
    let h = Harness::new(Fixture::plain().await, None, &["browser_123"]);
    let key = h.service.prepare_encryption().await.unwrap();
    assert_eq!(key.len(), 47);
    let typed_loosely = key.replace('-', "").to_lowercase();
    let result = h
        .service
        .enable_encryption(PASSPHRASE, &typed_loosely)
        .await
        .unwrap();
    assert!(result.success, "{result:?}");
    let status = h.service.get_status().await.unwrap();
    assert!(matches!(status.mode, CryptoMode::Encrypted));
    assert!(!status.locked);
    assert_eq!(*h.pairing.revoked.lock().unwrap(), vec!["browser_123"]);
    assert!(h.unlocked_event());
    assert!(h.fixture.events.contains(&DesktopEvent::PairingChanged));
    assert!(
        h.fixture
            .recorded_codes()
            .await
            .contains(&"ENCRYPTION_ENABLED_BROWSER_REPAIR_REQUIRED".to_owned())
    );
    // The manifest on disk is encrypted now, and the pending key is gone.
    let composed = compose_crypto_profile(
        &h.fixture.profile_root,
        h.fixture.key_store.clone(),
        h.fixture.entropy.clone(),
    )
    .await
    .unwrap();
    assert!(composed.is_encrypted());
    let again = h.service.enable_encryption(PASSPHRASE, &key).await.unwrap();
    assert_eq!(again.error.as_deref(), Some("ALREADY_ENCRYPTED"));
    assert_eq!(
        h.service.prepare_encryption().await.unwrap_err().code,
        "ALREADY_ENCRYPTED"
    );
}

// app-runtime.test.ts 1043: validation order and replacement of a pending key.
#[tokio::test]
async fn enable_validates_in_order_and_a_new_key_replaces_the_pending_one() {
    let h = Harness::new(Fixture::plain().await, None, &[]);
    let rejected = h
        .service
        .enable_encryption("short", "anything")
        .await
        .unwrap();
    assert_eq!(rejected.error.as_deref(), Some("PASSPHRASE_INVALID"));
    let no_key = h
        .service
        .enable_encryption(PASSPHRASE, "anything")
        .await
        .unwrap();
    assert_eq!(no_key.error.as_deref(), Some("NO_PENDING_RECOVERY_KEY"));
    let first = h.service.prepare_encryption().await.unwrap();
    let second = h.service.prepare_encryption().await.unwrap();
    assert_ne!(first, second);
    let stale = h
        .service
        .enable_encryption(PASSPHRASE, &first)
        .await
        .unwrap();
    assert_eq!(stale.error.as_deref(), Some("RECOVERY_MISMATCH"));
    assert!(h.pairing.revoked.lock().unwrap().is_empty());
    let accepted = h
        .service
        .enable_encryption(PASSPHRASE, &second)
        .await
        .unwrap();
    assert!(accepted.success);
}

// app-runtime.test.ts 1043: concurrent actions are BUSY while one is in flight.
#[tokio::test]
async fn concurrent_actions_are_busy() {
    let fixture = Fixture::plain().await;
    let gated = Arc::new(GatedBackend {
        inner: fixture.store.clone(),
        entered: Notify::new(),
        release: Notify::new(),
    });
    let h = Harness::new(fixture, Some(gated.clone()), &[]);
    let key = h.service.prepare_encryption().await.unwrap();
    let running = {
        let service = h.service.clone();
        let key = key.clone();
        tokio::spawn(async move { service.enable_encryption(PASSPHRASE, &key).await })
    };
    gated.entered.notified().await;
    assert_eq!(
        h.service.prepare_encryption().await.unwrap_err().code,
        "BUSY"
    );
    let enable = h.service.enable_encryption(PASSPHRASE, &key).await.unwrap();
    assert_eq!(enable.error.as_deref(), Some("BUSY"));
    let rotate = h
        .service
        .rotate_passphrase(PASSPHRASE, NEW_PASSPHRASE)
        .await
        .unwrap();
    assert_eq!(rotate.error.as_deref(), Some("BUSY"));
    let reset = h
        .service
        .reset_passphrase(RECOVERY_KEY, NEW_PASSPHRASE)
        .await
        .unwrap();
    assert_eq!(reset.error.as_deref(), Some("BUSY"));
    gated.release.notify_one();
    assert!(running.await.unwrap().unwrap().success);
    // The guard is released afterwards.
    assert_eq!(
        h.service.prepare_encryption().await.unwrap_err().code,
        "ALREADY_ENCRYPTED"
    );
}

// app-runtime.test.ts 1089: backend errors map to the renderer-visible action codes.
#[tokio::test]
async fn rotate_and_reset_map_errors_to_action_codes() {
    let backend = Arc::new(ScriptedBackend::default());
    let h = Harness::new(Fixture::encrypted().await, Some(backend.clone()), &[]);
    let rotate_cases = [
        ("WRONG_PASSPHRASE", "WRONG_PASSPHRASE"),
        ("PROFILE_LOCKED", "BUSY"),
        ("MAILBOX_BUSY", "BUSY"),
        ("UNSUPPORTED_CRYPTO_MODE", "UNSUPPORTED_CRYPTO_MODE"),
        ("AUTHENTICATION_FAILED", "FAILED"),
    ];
    for (code, expected) in rotate_cases {
        backend.fail_next(code);
        let result = h
            .service
            .rotate_passphrase(PASSPHRASE, NEW_PASSPHRASE)
            .await
            .unwrap();
        assert!(!result.success);
        assert_eq!(result.error.as_deref(), Some(expected), "{code}");
    }
    backend.fail_next("WRONG_RECOVERY_KEY");
    let reset = h
        .service
        .reset_passphrase(RECOVERY_KEY, NEW_PASSPHRASE)
        .await
        .unwrap();
    assert_eq!(reset.error.as_deref(), Some("WRONG_RECOVERY_KEY"));
    assert_eq!(h.unlocks.load(Ordering::SeqCst), 0);

    // An unacceptable new passphrase never reaches the backend.
    let calls = backend.calls().len();
    let invalid = h
        .service
        .rotate_passphrase(PASSPHRASE, "short")
        .await
        .unwrap();
    assert_eq!(invalid.error.as_deref(), Some("PASSPHRASE_INVALID"));
    let invalid = h
        .service
        .reset_passphrase(RECOVERY_KEY, "short")
        .await
        .unwrap();
    assert_eq!(invalid.error.as_deref(), Some("PASSPHRASE_INVALID"));
    assert_eq!(backend.calls().len(), calls);

    // Success announces the unlocked state; a reset also counts as an unlock.
    h.fixture.events.clear();
    assert!(
        h.service
            .rotate_passphrase(PASSPHRASE, NEW_PASSPHRASE)
            .await
            .unwrap()
            .success
    );
    assert!(h.unlocked_event());
    assert_eq!(h.unlocks.load(Ordering::SeqCst), 0);
    assert!(
        h.service
            .reset_passphrase(RECOVERY_KEY, NEW_PASSPHRASE)
            .await
            .unwrap()
            .success
    );
    assert_eq!(h.unlocks.load(Ordering::SeqCst), 1);
}

// app-runtime.test.ts 1089: the real store re-wraps the key; the old passphrase stops working.
#[tokio::test]
async fn rotating_and_resetting_with_the_real_store() {
    let h = Harness::new(Fixture::encrypted().await, None, &[]);
    assert!(
        h.service
            .rotate_passphrase(PASSPHRASE, NEW_PASSPHRASE)
            .await
            .unwrap()
            .success
    );
    h.service.lock().await.unwrap();
    let old = h.service.unlock_with_passphrase(PASSPHRASE).await.unwrap();
    assert!(!old.success);
    assert_eq!(old.error.as_deref(), Some("WRONG_PASSPHRASE"));
    let new = h
        .service
        .unlock_with_passphrase(NEW_PASSPHRASE)
        .await
        .unwrap();
    assert!(new.success);
    h.service.lock().await.unwrap();
    let third = "third-synthetic-passphrase";
    assert!(
        h.service
            .reset_passphrase(RECOVERY_KEY, third)
            .await
            .unwrap()
            .success
    );
    h.service.lock().await.unwrap();
    assert!(
        h.service
            .unlock_with_passphrase(third)
            .await
            .unwrap()
            .success
    );
}

// app-runtime.test.ts 1161: a locked start, lock bookkeeping and the unlock announcement.
#[tokio::test]
async fn lock_and_unlock_announce_state_and_clear_caches() {
    let h = Harness::new(Fixture::encrypted().await, None, &[]);
    h.service.lock().await.unwrap();
    assert_eq!(h.link_clears.load(Ordering::SeqCst), 1);
    assert_eq!(h.icon_clears.load(Ordering::SeqCst), 1);
    assert_eq!(h.ocr_stops.load(Ordering::SeqCst), 1);
    assert!(
        h.fixture
            .events
            .contains(&DesktopEvent::LockStateChanged { locked: true })
    );
    // Locking again still drops the caches but neither stops OCR nor announces twice.
    h.service.lock().await.unwrap();
    assert_eq!(h.link_clears.load(Ordering::SeqCst), 2);
    assert_eq!(h.ocr_stops.load(Ordering::SeqCst), 1);
    assert!(h.service.get_status().await.unwrap().locked);

    let wrong = h
        .service
        .unlock_with_passphrase("not-the-passphrase")
        .await
        .unwrap();
    assert!(!wrong.success);
    assert_eq!(wrong.error.as_deref(), Some("WRONG_PASSPHRASE"));
    assert_eq!(h.unlocks.load(Ordering::SeqCst), 0);
    let right = h.service.unlock_with_passphrase(PASSPHRASE).await.unwrap();
    assert!(right.success);
    assert!(matches!(right.mode, Some(CryptoMode::Encrypted)));
    assert!(h.unlocked_event());
    assert_eq!(h.unlocks.load(Ordering::SeqCst), 1);

    h.service.lock().await.unwrap();
    let bad_key = h
        .service
        .unlock_with_recovery_key("WRONG-KEY")
        .await
        .unwrap();
    assert_eq!(bad_key.error.as_deref(), Some("WRONG_RECOVERY_KEY"));
    let by_key = h
        .service
        .unlock_with_recovery_key(RECOVERY_KEY)
        .await
        .unwrap();
    assert!(by_key.success);
    assert_eq!(h.unlocks.load(Ordering::SeqCst), 2);
    assert!(
        h.fixture
            .crypto
            .unlock(UnlockSecret::Passphrase(PASSPHRASE))
            .await
            .is_success()
    );
}
