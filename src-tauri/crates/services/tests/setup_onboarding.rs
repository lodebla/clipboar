//! First run: ports `tests/unit/electron/first-run.test.ts` (Phase A, profile creation) and the
//! onboarding cases of `tests/unit/electron/app-runtime.test.ts` (979-1042, Phase B state).
mod settings_support;

use async_trait::async_trait;
use desktop_contracts::DesktopSurfaceSettings;
use desktop_crypto::{ProfileCrypto, UnlockSecret};
use desktop_services::{
    controllers::{OnboardingController, SetupController},
    crypto::compose_crypto_profile,
    deps::DirectPasteProbe,
    dto::{BrowserPairingStatus, CryptoMode, ProfileChoice},
    onboarding::{
        ONBOARDING_FILE, OnboardingDeps, OnboardingService, OnboardingState, first_run_enabled,
        read_onboarding_state, write_onboarding_state,
    },
    ports::BuildInfo,
    setup::{SetupDeps, SetupOutcome, SetupService, profile_exists},
};
use settings_support::{
    FakePairing, FakeShortcuts, MemoryKeyStore, PASSPHRASE, StaticSettings, TestClock, TestEntropy,
    TestIds,
};
use std::{path::PathBuf, sync::Arc};

fn build(packaged: bool) -> BuildInfo {
    BuildInfo {
        version: "1.0.0".into(),
        platform: "linux".into(),
        arch: "x64".into(),
        packaged,
    }
}

// first-run.ts firstRunEnabled: installed builds, or an explicit opt-in for development and E2E.
#[test]
fn first_run_is_enabled_for_packaged_builds_and_by_environment() {
    assert!(first_run_enabled(&build(true), |_| None));
    assert!(!first_run_enabled(&build(false), |_| None));
    assert!(first_run_enabled(&build(false), |name| {
        (name == "CLIPBOARD_DESKTOP_ONBOARDING").then(|| "1".to_owned())
    }));
    assert!(!first_run_enabled(&build(false), |_| Some("0".to_owned())));
}

struct Setup {
    _dir: tempfile::TempDir,
    user_data: PathBuf,
    key_store: Arc<MemoryKeyStore>,
    entropy: Arc<TestEntropy>,
    service: Arc<SetupService>,
}

fn setup() -> Setup {
    let dir = tempfile::tempdir().unwrap();
    let user_data = dir.path().join("user-data");
    let key_store = Arc::new(MemoryKeyStore);
    let entropy = Arc::new(TestEntropy::default());
    let service = SetupService::new(SetupDeps {
        user_data_root: user_data.clone(),
        key_store: key_store.clone(),
        entropy: entropy.clone(),
        clock: Arc::new(TestClock::new(5_000)),
        ids: Arc::new(TestIds::default()),
    });
    Setup {
        _dir: dir,
        user_data,
        key_store,
        entropy,
        service,
    }
}

// "creates a plain profile and refuses a too-short passphrase" (plain half) + never overwrites.
#[tokio::test]
async fn plain_profile_is_created_and_starts_phase_b() {
    let s = setup();
    assert!(!profile_exists(&s.user_data));
    let created = s
        .service
        .create_profile(ProfileChoice::Plain)
        .await
        .unwrap();
    assert!(created.success && created.error.is_none());
    assert!(profile_exists(&s.user_data));
    assert_eq!(
        read_onboarding_state(&s.user_data),
        Some(OnboardingState {
            completed_at: None,
            browser_pairing: BrowserPairingStatus::Pending
        })
    );
    assert_eq!(s.service.finish().await, SetupOutcome::Created);
    let composed = compose_crypto_profile(
        &s.user_data.join("profile"),
        s.key_store.clone(),
        s.entropy.clone(),
    )
    .await
    .unwrap();
    assert!(!composed.is_encrypted());
    let again = s
        .service
        .create_profile(ProfileChoice::Plain)
        .await
        .unwrap();
    assert!(!again.success);
    assert_eq!(again.error.as_deref(), Some("PROFILE_EXISTS"));
}

// "creates an encrypted profile that opens with the passphrase or the recovery key, then starts Phase B"
// and "generates recovery keys the user can type back loosely".
#[tokio::test]
async fn encrypted_profile_needs_the_confirmed_key_and_opens_with_either_secret() {
    let s = setup();
    // No key was shown yet: nothing can match it.
    let early = s
        .service
        .create_profile(ProfileChoice::Encrypted {
            passphrase: PASSPHRASE.into(),
            recovery_confirmation: "anything".into(),
        })
        .await
        .unwrap();
    assert_eq!(early.error.as_deref(), Some("RECOVERY_KEY_MISMATCH"));

    let key = s.service.generate_recovery_key().await.unwrap();
    assert_eq!(key.len(), 47);
    assert_eq!(s.service.generate_recovery_key().await.unwrap(), key);
    let short = s
        .service
        .create_profile(ProfileChoice::Encrypted {
            passphrase: "short".into(),
            recovery_confirmation: key.clone(),
        })
        .await
        .unwrap();
    assert_eq!(short.error.as_deref(), Some("PASSPHRASE_INVALID"));
    let wrong = s
        .service
        .create_profile(ProfileChoice::Encrypted {
            passphrase: PASSPHRASE.into(),
            recovery_confirmation: "WRONG".into(),
        })
        .await
        .unwrap();
    assert_eq!(wrong.error.as_deref(), Some("RECOVERY_KEY_MISMATCH"));
    assert!(!profile_exists(&s.user_data));

    let typed_loosely = key.replace('-', "").to_lowercase();
    let created = s
        .service
        .create_profile(ProfileChoice::Encrypted {
            passphrase: PASSPHRASE.into(),
            recovery_confirmation: typed_loosely,
        })
        .await
        .unwrap();
    assert!(created.success, "{created:?}");
    assert!(profile_exists(&s.user_data));
    assert!(read_onboarding_state(&s.user_data).is_some());

    let crypto = compose_crypto_profile(
        &s.user_data.join("profile"),
        s.key_store.clone(),
        s.entropy.clone(),
    )
    .await
    .unwrap();
    assert!(crypto.is_encrypted());
    crypto.lock();
    assert!(
        crypto
            .unlock(UnlockSecret::Passphrase(PASSPHRASE))
            .await
            .is_success()
    );
    crypto.lock();
    assert!(
        crypto
            .unlock(UnlockSecret::RecoveryKey(&key))
            .await
            .is_success()
    );
}

// profile-setup-window.ts: closing the window before a profile exists cancels the start.
#[tokio::test]
async fn a_session_without_a_profile_is_cancelled() {
    let s = setup();
    assert_eq!(s.service.finish().await, SetupOutcome::Cancelled);
    let short = s
        .service
        .create_profile(ProfileChoice::Encrypted {
            passphrase: "short".into(),
            recovery_confirmation: "x".into(),
        })
        .await
        .unwrap();
    assert!(!short.success);
    assert_eq!(s.service.finish().await, SetupOutcome::Cancelled);
    assert!(!profile_exists(&s.user_data));
}

struct FakeProbe(bool);

#[async_trait]
impl DirectPasteProbe for FakeProbe {
    async fn direct_paste_available(&self) -> bool {
        self.0
    }
}

fn onboarding(
    user_data: PathBuf,
    pairing: Arc<FakePairing>,
    clock: Arc<TestClock>,
) -> Arc<OnboardingService> {
    OnboardingService::new(OnboardingDeps {
        user_data_root: user_data,
        pairing,
        settings: StaticSettings::defaults(),
        crypto: Arc::new(ProfileCrypto::create_plain("desktop").unwrap()),
        shortcuts: Some(Arc::new(FakeShortcuts(vec![(
            "toggleTooltip".to_owned(),
            "Alt+Space".to_owned(),
        )]))),
        direct_paste: Arc::new(FakeProbe(true)),
        clock,
    })
}

// app-runtime.test.ts 979: NOT_PAIRED, postponing completes, a later pairing upgrades the record.
#[tokio::test]
async fn onboarding_completes_and_upgrades_a_postponed_pairing() {
    let dir = tempfile::tempdir().unwrap();
    let user_data = dir.path().to_owned();
    write_onboarding_state(
        &user_data,
        &OnboardingState {
            completed_at: None,
            browser_pairing: BrowserPairingStatus::Pending,
        },
    )
    .unwrap();
    let pairing = FakePairing::with_paired(&[]);
    let service = onboarding(
        user_data.clone(),
        pairing.clone(),
        Arc::new(TestClock::new(1_234_567)),
    );

    let state = service.get_state().await.unwrap();
    assert!(state.active);
    assert!(matches!(
        state.browser_pairing,
        BrowserPairingStatus::Pending
    ));
    assert_eq!(state.completed_at, None);
    assert!(matches!(state.profile_mode, CryptoMode::Plain));
    assert_eq!(state.shortcut_conflicts, vec!["toggleTooltip".to_owned()]);
    assert!(state.direct_paste);
    let defaults = DesktopSurfaceSettings::default();
    assert_eq!(
        state.shortcuts.toggle_tooltip,
        defaults.shortcuts["toggleTooltip"]
    );
    assert_eq!(state.launch_at_login, defaults.launch_at_login);

    let refused = service
        .complete(BrowserPairingStatus::Paired)
        .await
        .unwrap_err();
    assert_eq!(refused.code, "NOT_PAIRED");
    assert!(service.get_state().await.unwrap().active);

    service
        .complete(BrowserPairingStatus::Postponed)
        .await
        .unwrap();
    let done = service.get_state().await.unwrap();
    assert!(!done.active);
    assert_eq!(done.completed_at, Some(1_234_567.0));
    assert!(matches!(
        done.browser_pairing,
        BrowserPairingStatus::Postponed
    ));

    pairing.add("browser_1");
    let upgraded = service.get_state().await.unwrap();
    assert!(matches!(
        upgraded.browser_pairing,
        BrowserPairingStatus::Paired
    ));
    assert_eq!(
        read_onboarding_state(&user_data).unwrap().browser_pairing,
        BrowserPairingStatus::Paired
    );
    // With a browser paired the renderer may now claim it.
    service
        .complete(BrowserPairingStatus::Paired)
        .await
        .unwrap();
}

// readOnboardingState: profiles that predate onboarding, and invalid files, are never interrupted.
#[tokio::test]
async fn profiles_without_a_valid_record_are_not_in_onboarding() {
    let dir = tempfile::tempdir().unwrap();
    let user_data = dir.path().to_owned();
    let service = onboarding(
        user_data.clone(),
        FakePairing::with_paired(&["browser_1"]),
        Arc::new(TestClock::new(1)),
    );
    let state = service.get_state().await.unwrap();
    assert!(!state.active);
    assert!(matches!(
        state.browser_pairing,
        BrowserPairingStatus::Pending
    ));
    assert_eq!(state.completed_at, None);

    let file = user_data.join(ONBOARDING_FILE);
    for invalid in [
        r#"{"version":2,"completedAt":null,"browserPairing":"pending"}"#,
        r#"{"version":1,"completedAt":"x","browserPairing":"pending"}"#,
        r#"{"version":1,"completedAt":1.5,"browserPairing":"pending"}"#,
        r#"{"version":1,"completedAt":null,"browserPairing":"later"}"#,
        "not json",
    ] {
        std::fs::write(&file, invalid).unwrap();
        assert_eq!(read_onboarding_state(&user_data), None, "{invalid}");
    }
    std::fs::write(
        &file,
        r#"{"version":1,"completedAt":1700000000000,"browserPairing":"paired"}"#,
    )
    .unwrap();
    assert_eq!(
        read_onboarding_state(&user_data),
        Some(OnboardingState {
            completed_at: Some(1_700_000_000_000),
            browser_pairing: BrowserPairingStatus::Paired
        })
    );
    assert!(!service.get_state().await.unwrap().active);
}
