//! Crypto settings controller and crypto-profile composition.
//!
//! Ports `createCryptoController` and `composeCryptoProfile` from
//! `src-electron/runtime/app-runtime.ts`.
//!
//! A locked encrypted profile at startup is a valid running state: the profile
//! is composed and auto-unlocked through the [`KeyStore`] when possible, and
//! otherwise stays locked until the user unlocks it from Settings.
use crate::controllers::{ControllerResult, CryptoController, PairingController};
use crate::dto::{CryptoActionResult, CryptoMode, CryptoStatus, UnlockResponse};
use crate::hub::Hub;
use crate::pairing::SyncComponent;
use crate::ports::Callback;
use async_trait::async_trait;
use desktop_contracts::{
    DesktopError, DesktopResult,
    ports::{CryptoEntropy, KeyStore},
};
use desktop_crypto::{
    ProfileCrypto, UnlockSecret,
    passphrase_policy::{generate_recovery_key, passphrase_issue, same_recovery_key},
};
use desktop_store::{
    FileHistoryStore, load_crypto_profile_metadata_from_manifest,
    migration::recover_encryption_migration,
};
use serde_json::json;
use std::{
    io,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};
use zeroize::Zeroizing;

/// Profile id bound to a fresh install (`DEFAULT_PROFILE_ID` in the TypeScript runtime).
pub const DEFAULT_PROFILE_ID: &str = "desktop";

/// Composes the crypto profile the repository codec will use.
///
/// Order: finish or roll back an interrupted encryption migration
/// ([`recover_encryption_migration`]), derive the profile from the plain
/// repository manifest, then auto-unlock an encrypted profile through the
/// [`KeyStore`] (a failure leaves it locked on purpose).
///
/// * No manifest (fresh install): the plain [`DEFAULT_PROFILE_ID`] profile.
/// * Malformed manifest: also the plain default, so that opening the store
///   surfaces the exact recovery error instead of failing composition.
/// * An unreadable manifest or journal is an error.
pub async fn compose_crypto_profile(
    root: &Path,
    key_store: Arc<dyn KeyStore>,
    entropy: Arc<dyn CryptoEntropy>,
) -> DesktopResult<Arc<ProfileCrypto>> {
    let root = root.to_path_buf();
    let manifest = tokio::task::spawn_blocking(move || {
        recover_encryption_migration(&root)?;
        match std::fs::read(root.join("manifest.json")) {
            Ok(bytes) => Ok(clipboard_manager_host::json::parse(&bytes).ok()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(DesktopError::from(error)),
        }
    })
    .await
    .map_err(|_| DesktopError::new("IO", "Crypto composition task failed"))??;
    let metadata = manifest
        .as_ref()
        .and_then(load_crypto_profile_metadata_from_manifest);
    let crypto = match metadata {
        Some(metadata) if metadata.mode == "encrypted" => {
            ProfileCrypto::load(metadata, key_store, entropy)?
        }
        Some(metadata) => ProfileCrypto::create_plain(&metadata.profile_id)?,
        None => ProfileCrypto::create_plain(DEFAULT_PROFILE_ID)?,
    };
    let crypto = Arc::new(crypto);
    if crypto.is_encrypted() {
        // Kept locked on purpose when the key store refuses: the repository
        // fails closed while the profile is locked.
        let _ = crypto.unlock(UnlockSecret::Windows).await;
    }
    Ok(crypto)
}

/// Told after the profile became readable (unlock or passphrase reset) so that
/// deferred work, such as the legacy-history migration, can retry.
pub trait UnlockListener: Send + Sync {
    /// Must not block: spawn any follow-up work.
    fn profile_unlocked(&self);
}

/// The store's encryption operations, as a seam so the controller can be driven
/// with gated or failing backends. [`FileHistoryStore`] is the production backend.
#[async_trait]
pub trait EncryptionBackend: Send + Sync {
    /// Migrates the plain profile to an encrypted one.
    async fn enable_encryption(
        &self,
        passphrase: &str,
        recovery_key: &str,
        key_store: Arc<dyn KeyStore>,
        entropy: Arc<dyn CryptoEntropy>,
    ) -> DesktopResult<()>;
    /// Re-wraps the master key under a new passphrase.
    async fn rotate_passphrase(&self, current: &str, replacement: &str) -> DesktopResult<()>;
    /// Re-wraps the master key under a new passphrase using the recovery key.
    async fn reset_passphrase(&self, recovery_key: &str, replacement: &str) -> DesktopResult<()>;
}

#[async_trait]
impl EncryptionBackend for FileHistoryStore {
    async fn enable_encryption(
        &self,
        passphrase: &str,
        recovery_key: &str,
        key_store: Arc<dyn KeyStore>,
        entropy: Arc<dyn CryptoEntropy>,
    ) -> DesktopResult<()> {
        FileHistoryStore::enable_encryption(self, passphrase, recovery_key, key_store, entropy)
            .await
    }

    async fn rotate_passphrase(&self, current: &str, replacement: &str) -> DesktopResult<()> {
        FileHistoryStore::rotate_passphrase(self, current, replacement).await
    }

    async fn reset_passphrase(&self, recovery_key: &str, replacement: &str) -> DesktopResult<()> {
        FileHistoryStore::reset_passphrase(self, recovery_key, replacement).await
    }
}

/// Constructor dependencies of [`CryptoService`].
pub struct CryptoServiceDeps {
    /// The profile composed by [`compose_crypto_profile`], shared with the store.
    pub crypto: Arc<ProfileCrypto>,
    /// Store operations that change the profile's credentials.
    pub backend: Arc<dyn EncryptionBackend>,
    /// Wraps the new master key when encryption is enabled.
    pub key_store: Arc<dyn KeyStore>,
    /// Randomness for the recovery key and the new wrapping slots.
    pub entropy: Arc<dyn CryptoEntropy>,
    /// Enabling encryption revokes every paired browser through it.
    pub pairing: Arc<dyn PairingController>,
    /// Lock-state, pairing and diagnostics announcements.
    pub hub: Arc<Hub>,
    /// Drops cached link previews (run on every lock request).
    pub clear_link_preview_cache: Callback,
    /// Drops cached app icons (run on every lock request).
    pub clear_app_icon_cache: Callback,
    /// Stops the OCR queue (fire-and-forget; run when the profile locks).
    pub stop_ocr: Callback,
    /// Retries deferred work after a successful unlock or reset.
    pub unlock_listener: Option<Arc<dyn UnlockListener>>,
    /// Present when sync is composed: suspend its sessions across encryption enable.
    pub sync: Option<Arc<SyncComponent>>,
}

/// Implements [`CryptoController`].
///
/// One credential-changing action runs at a time: a concurrent action answers
/// `BUSY` (`prepare_encryption` fails with a `BUSY` error), exactly like the
/// TypeScript controller.
pub struct CryptoService {
    crypto: Arc<ProfileCrypto>,
    backend: Arc<dyn EncryptionBackend>,
    key_store: Arc<dyn KeyStore>,
    entropy: Arc<dyn CryptoEntropy>,
    pairing: Arc<dyn PairingController>,
    hub: Arc<Hub>,
    clear_link_preview_cache: Callback,
    clear_app_icon_cache: Callback,
    stop_ocr: Callback,
    unlock_listener: Option<Arc<dyn UnlockListener>>,
    sync: Option<Arc<SyncComponent>>,
    busy: AtomicBool,
    pending_recovery_key: Mutex<Option<Zeroizing<String>>>,
}

struct Busy<'a>(&'a AtomicBool);

impl Drop for Busy<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

fn mode_of(crypto: &ProfileCrypto) -> CryptoMode {
    if crypto.is_encrypted() {
        CryptoMode::Encrypted
    } else {
        CryptoMode::Plain
    }
}

/// Maps a failure to the renderer-visible action error (`actionError` in TypeScript):
/// busy mailbox or locked profile -> `BUSY`, the five user-fixable codes pass
/// through, everything else is `FAILED`.
fn action_error(error: &DesktopError) -> &'static str {
    match error.code {
        "MAILBOX_BUSY" | "PROFILE_LOCKED" => "BUSY",
        "WRONG_PASSPHRASE" => "WRONG_PASSPHRASE",
        "WRONG_RECOVERY_KEY" => "WRONG_RECOVERY_KEY",
        "PASSPHRASE_INVALID" => "PASSPHRASE_INVALID",
        "ALREADY_ENCRYPTED" => "ALREADY_ENCRYPTED",
        "UNSUPPORTED_CRYPTO_MODE" => "UNSUPPORTED_CRYPTO_MODE",
        _ => "FAILED",
    }
}

fn failure(error: &str) -> CryptoActionResult {
    CryptoActionResult {
        success: false,
        error: Some(error.to_owned()),
    }
}

fn success() -> CryptoActionResult {
    CryptoActionResult {
        success: true,
        error: None,
    }
}

impl CryptoService {
    /// Builds the controller; no work happens until a command arrives.
    pub fn new(deps: CryptoServiceDeps) -> Arc<Self> {
        Arc::new(Self {
            crypto: deps.crypto,
            backend: deps.backend,
            key_store: deps.key_store,
            entropy: deps.entropy,
            pairing: deps.pairing,
            hub: deps.hub,
            clear_link_preview_cache: deps.clear_link_preview_cache,
            clear_app_icon_cache: deps.clear_app_icon_cache,
            stop_ocr: deps.stop_ocr,
            unlock_listener: deps.unlock_listener,
            sync: deps.sync,
            busy: AtomicBool::new(false),
            pending_recovery_key: Mutex::new(None),
        })
    }

    fn begin(&self) -> Option<Busy<'_>> {
        self.busy
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| Busy(&self.busy))
    }

    fn announce_lock_state(&self, locked: bool) {
        self.hub.lock_state_changed(locked);
    }

    fn notify_unlocked(&self) {
        if let Some(listener) = &self.unlock_listener {
            listener.profile_unlocked();
        }
    }

    fn pending_key(&self) -> std::sync::MutexGuard<'_, Option<Zeroizing<String>>> {
        self.pending_recovery_key
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    async fn unlock_with(&self, secret: UnlockSecret<'_>) -> UnlockResponse {
        let outcome = self.crypto.unlock(secret).await;
        if !outcome.is_success() {
            return UnlockResponse {
                success: false,
                mode: None,
                key_version: None,
                error: Some(
                    outcome
                        .error_code()
                        .unwrap_or("AUTHENTICATION_FAILED")
                        .to_owned(),
                ),
            };
        }
        self.announce_lock_state(self.crypto.is_locked());
        self.notify_unlocked();
        UnlockResponse {
            success: true,
            mode: Some(mode_of(&self.crypto)),
            key_version: Some(self.crypto.key_version() as u32),
            error: None,
        }
    }

    async fn enable(&self, passphrase: &str, recovery_key: &str) -> DesktopResult<()> {
        let change = async {
            // Revoke before committing the new mode: a failed revocation must
            // never leave an old pairing usable after an encrypted restart. A code
            // or request issued in plain mode must not complete after it either.
            self.pairing.cancel().await?;
            let state = self.pairing.get_state().await?;
            for request in state.pending {
                self.pairing.reject(&request.pairing_id).await?;
            }
            for browser in state.paired {
                self.pairing.revoke(&browser.pairing_id).await?;
            }
            self.backend
                .enable_encryption(
                    passphrase,
                    recovery_key,
                    self.key_store.clone(),
                    self.entropy.clone(),
                )
                .await?;
            *self.pending_key() = None;
            self.announce_lock_state(self.crypto.is_locked());
            self.hub
                .record(json!({ "code": "ENCRYPTION_ENABLED_BROWSER_REPAIR_REQUIRED" }));
            self.hub.pairing_changed();
            Ok(())
        };
        match &self.sync {
            Some(sync) => sync.change_profile_mode(change).await,
            None => change.await,
        }
    }
}

#[async_trait]
impl CryptoController for CryptoService {
    async fn get_status(&self) -> ControllerResult<CryptoStatus> {
        Ok(CryptoStatus {
            mode: mode_of(&self.crypto),
            locked: self.crypto.is_locked(),
            key_version: self.crypto.key_version() as u32,
        })
    }

    async fn unlock_with_passphrase(&self, passphrase: &str) -> ControllerResult<UnlockResponse> {
        Ok(self.unlock_with(UnlockSecret::Passphrase(passphrase)).await)
    }

    async fn unlock_with_recovery_key(
        &self,
        recovery_key: &str,
    ) -> ControllerResult<UnlockResponse> {
        Ok(self
            .unlock_with(UnlockSecret::RecoveryKey(recovery_key))
            .await)
    }

    async fn rotate_passphrase(
        &self,
        current: &str,
        next: &str,
    ) -> ControllerResult<CryptoActionResult> {
        let Some(_busy) = self.begin() else {
            return Ok(failure("BUSY"));
        };
        if passphrase_issue(next).is_some() {
            return Ok(failure("PASSPHRASE_INVALID"));
        }
        match self.backend.rotate_passphrase(current, next).await {
            Ok(()) => {
                self.announce_lock_state(false);
                Ok(success())
            }
            Err(error) => Ok(failure(action_error(&error))),
        }
    }

    async fn prepare_encryption(&self) -> ControllerResult<String> {
        let Some(_busy) = self.begin() else {
            return Err(DesktopError::new("BUSY", "BUSY"));
        };
        if self.crypto.is_encrypted() {
            return Err(DesktopError::new("ALREADY_ENCRYPTED", "ALREADY_ENCRYPTED"));
        }
        let key = generate_recovery_key(&*self.entropy)?;
        *self.pending_key() = Some(Zeroizing::new(key.clone()));
        Ok(key)
    }

    async fn enable_encryption(
        &self,
        passphrase: &str,
        recovery_confirmation: &str,
    ) -> ControllerResult<CryptoActionResult> {
        let Some(_busy) = self.begin() else {
            return Ok(failure("BUSY"));
        };
        if self.crypto.is_encrypted() {
            return Ok(failure("ALREADY_ENCRYPTED"));
        }
        if passphrase_issue(passphrase).is_some() {
            return Ok(failure("PASSPHRASE_INVALID"));
        }
        let Some(recovery_key) = self.pending_key().clone() else {
            return Ok(failure("NO_PENDING_RECOVERY_KEY"));
        };
        if !same_recovery_key(&recovery_key, recovery_confirmation) {
            return Ok(failure("RECOVERY_MISMATCH"));
        }
        match self.enable(passphrase, &recovery_key).await {
            Ok(()) => Ok(success()),
            Err(error) => Ok(failure(action_error(&error))),
        }
    }

    async fn reset_passphrase(
        &self,
        recovery_key: &str,
        next: &str,
    ) -> ControllerResult<CryptoActionResult> {
        let Some(_busy) = self.begin() else {
            return Ok(failure("BUSY"));
        };
        if passphrase_issue(next).is_some() {
            return Ok(failure("PASSPHRASE_INVALID"));
        }
        match self.backend.reset_passphrase(recovery_key, next).await {
            Ok(()) => {
                self.announce_lock_state(false);
                self.notify_unlocked();
                Ok(success())
            }
            Err(error) => Ok(failure(action_error(&error))),
        }
    }

    async fn lock(&self) -> ControllerResult<()> {
        (self.clear_link_preview_cache)();
        (self.clear_app_icon_cache)();
        if self.crypto.is_locked() {
            return Ok(());
        }
        self.crypto.lock();
        (self.stop_ocr)();
        self.announce_lock_state(self.crypto.is_locked());
        Ok(())
    }
}
