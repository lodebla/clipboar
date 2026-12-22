//! First-run Phase A: the user chooses an encrypted or plain profile before
//! anything else starts.
//!
//! Ports the profile half of `src-electron/install/first-run.ts` and the session
//! rules of `src-electron/install/profile-setup-window.ts`. The window itself and
//! the "created / cancelled" start decision belong to the shell; this module owns
//! what the two `setup:*` commands do.
use crate::controllers::{ControllerResult, SetupController};
use crate::crypto::DEFAULT_PROFILE_ID;
use crate::dto::{CryptoActionResult, ProfileChoice};
use crate::onboarding::{OnboardingState, write_onboarding_state};
use crate::pairing::ACTOR_ID;
use async_trait::async_trait;
use desktop_contracts::{
    DesktopError, DesktopResult,
    ports::{Clock, CryptoEntropy, HistoryStore, IdSource, KeyStore},
};
use desktop_crypto::{
    ProfileCrypto,
    passphrase_policy::{generate_recovery_key, passphrase_issue, same_recovery_key},
};
use desktop_store::{FileHistoryStore, StoreOptions, migration::profile_root};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use zeroize::Zeroizing;

use crate::dto::BrowserPairingStatus;

/// Whether a profile (`<user_data>/profile/manifest.json`) already exists.
pub fn profile_exists(user_data: &Path) -> bool {
    std::fs::metadata(profile_root(user_data, None).join("manifest.json"))
        .is_ok_and(|metadata| metadata.is_file())
}

/// The profile chosen in Phase A, with the confirmed recovery key.
#[derive(Clone, PartialEq, Eq)]
pub enum InitialProfile {
    /// Unencrypted profile.
    Plain,
    /// Encrypted profile created with this passphrase and recovery key.
    Encrypted {
        /// The profile passphrase.
        passphrase: String,
        /// The recovery key the user confirmed.
        recovery_key: String,
    },
}

/// Dependencies of [`create_initial_profile`] and [`SetupService`].
#[derive(Clone)]
pub struct SetupDeps {
    /// The user-data root (`<userData>`).
    pub user_data_root: PathBuf,
    /// Wraps the new master key of an encrypted profile.
    pub key_store: Arc<dyn KeyStore>,
    /// Randomness for the recovery key and key wrapping.
    pub entropy: Arc<dyn CryptoEntropy>,
    /// Store clock.
    pub clock: Arc<dyn Clock>,
    /// Store ids.
    pub ids: Arc<dyn IdSource>,
}

/// Creates the profile chosen in Phase A (the manifest is written by the store)
/// and starts Phase B. Refuses to overwrite an existing profile:
/// `PROFILE_EXISTS`; an unacceptable passphrase is `PASSPHRASE_INVALID`.
pub async fn create_initial_profile(
    deps: &SetupDeps,
    choice: &InitialProfile,
) -> DesktopResult<()> {
    if profile_exists(&deps.user_data_root) {
        return Err(DesktopError::new("PROFILE_EXISTS", "PROFILE_EXISTS"));
    }
    if let InitialProfile::Encrypted { passphrase, .. } = choice
        && passphrase_issue(passphrase).is_some()
    {
        return Err(DesktopError::new(
            "PASSPHRASE_INVALID",
            "PASSPHRASE_INVALID",
        ));
    }
    // Phase B state first: once the manifest exists the next start skips Phase A,
    // so an interruption after it still lands in Phase B, never in neither.
    write_onboarding_state(
        &deps.user_data_root,
        &OnboardingState {
            completed_at: None,
            browser_pairing: BrowserPairingStatus::Pending,
        },
    )?;
    let crypto = Arc::new(match choice {
        InitialProfile::Encrypted {
            passphrase,
            recovery_key,
        } => {
            ProfileCrypto::create_encrypted(
                DEFAULT_PROFILE_ID,
                passphrase,
                recovery_key,
                deps.key_store.clone(),
                deps.entropy.clone(),
            )
            .await?
        }
        InitialProfile::Plain => ProfileCrypto::create_plain(DEFAULT_PROFILE_ID)?,
    });
    let store = FileHistoryStore::new(StoreOptions::new(
        profile_root(&deps.user_data_root, None),
        ACTOR_ID.to_owned(),
        crypto.clone(),
        None,
        deps.clock.clone(),
        deps.ids.clone(),
    ))?;
    let opened = store.open().await;
    let closed = store.close().await;
    if crypto.is_encrypted() {
        crypto.lock();
    }
    opened?;
    closed
}

/// How a setup session ended once its window is gone.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SetupOutcome {
    /// The profile is on disk: the application starts.
    Created,
    /// The window closed before a profile was written: the application quits.
    Cancelled,
}

/// Implements [`SetupController`] for one setup session.
///
/// One recovery key is generated per session, shown to the user and confirmed
/// before use. One profile creation runs at a time.
pub struct SetupService {
    deps: SetupDeps,
    recovery_key: Mutex<Option<Zeroizing<String>>>,
    creating: tokio::sync::Mutex<()>,
    created: tokio::sync::watch::Sender<bool>,
}

impl SetupService {
    /// Starts a setup session; nothing is written until a profile is created.
    pub fn new(deps: SetupDeps) -> Arc<Self> {
        Arc::new(Self {
            deps,
            recovery_key: Mutex::new(None),
            creating: tokio::sync::Mutex::new(()),
            created: tokio::sync::watch::Sender::new(false),
        })
    }

    /// Call when the setup window closed. Waits for a profile that is still being
    /// written (it still starts the application), then reports the outcome.
    pub async fn finish(&self) -> SetupOutcome {
        let _settled = self.creating.lock().await;
        if *self.created.borrow() {
            SetupOutcome::Created
        } else {
            SetupOutcome::Cancelled
        }
    }

    /// Resolves after durable profile creation, including creation before subscription.
    pub async fn wait_for_creation(&self) {
        self.created.subscribe().wait_for(|created| *created).await
            .expect("the setup service retains its completion sender");
    }

    fn session_key(&self) -> std::sync::MutexGuard<'_, Option<Zeroizing<String>>> {
        self.recovery_key
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn choice(&self, choice: ProfileChoice) -> Result<InitialProfile, &'static str> {
        match choice {
            ProfileChoice::Plain => Ok(InitialProfile::Plain),
            ProfileChoice::Encrypted {
                passphrase,
                recovery_confirmation,
            } => {
                let key = self.session_key().clone();
                let Some(key) = key.filter(|key| same_recovery_key(key, &recovery_confirmation))
                else {
                    return Err("RECOVERY_KEY_MISMATCH");
                };
                if passphrase_issue(&passphrase).is_some() {
                    return Err("PASSPHRASE_INVALID");
                }
                Ok(InitialProfile::Encrypted {
                    passphrase,
                    recovery_key: (*key).clone(),
                })
            }
        }
    }
}

fn failure(error: &str) -> CryptoActionResult {
    CryptoActionResult {
        success: false,
        error: Some(error.to_owned()),
    }
}

#[async_trait]
impl SetupController for SetupService {
    async fn generate_recovery_key(&self) -> ControllerResult<String> {
        let mut session = self.session_key();
        if let Some(key) = session.as_ref() {
            return Ok((**key).clone());
        }
        let key = generate_recovery_key(&*self.deps.entropy)?;
        *session = Some(Zeroizing::new(key.clone()));
        Ok(key)
    }

    async fn create_profile(&self, choice: ProfileChoice) -> ControllerResult<CryptoActionResult> {
        let Ok(_creating) = self.creating.try_lock() else {
            return Ok(failure("PROFILE_SETUP_BUSY"));
        };
        let initial = match self.choice(choice) {
            Ok(initial) => initial,
            Err(error) => return Ok(failure(error)),
        };
        match create_initial_profile(&self.deps, &initial).await {
            Ok(()) => {
                self.created.send_replace(true);
                *self.session_key() = None;
                Ok(CryptoActionResult {
                    success: true,
                    error: None,
                })
            }
            Err(error) => Ok(failure(error.code)),
        }
    }
}
