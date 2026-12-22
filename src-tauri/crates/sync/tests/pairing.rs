mod common;
use common::*;
use desktop_contracts::{pairing::DesktopPairingState, ports::Clock};
use desktop_crypto::{
    handoff::{self, KeySessionRequest},
    windows_key_store::UnavailableKeyStore,
};
use desktop_sync::pairing::{
    KeySessionOutcome, PAIRING_CODE_TTL_MS, PairRequest, PairingOptions, PairingService,
};
use std::sync::{Arc, Mutex};

fn request(key: &str, code: &str, label: &str) -> PairRequest {
    PairRequest {
        browser_identity_key: key.into(),
        browser_label: label.into(),
        pairing_code: code.into(),
    }
}
fn frozen(env: &Environment) -> Arc<PairingService> {
    let directory = env.temporary.path().join("pairing");
    std::fs::create_dir_all(&directory).unwrap();
    std::fs::write(
        directory.join("pairing.json"),
        fixture("pairing/state.json"),
    )
    .unwrap();
    env.pairing()
}
fn refused(outcome: KeySessionOutcome, code: &str) {
    match outcome {
        KeySessionOutcome::Refused(actual) => assert_eq!(actual, code),
        KeySessionOutcome::Open(_) => panic!("key session must be refused"),
    }
}

#[tokio::test]
async fn stored_ts_identity_and_pairings_survive_restart_without_rewriting_bytes() {
    let env = Environment::plain().await;
    let service = frozen(&env);
    let vector = fixture_value("pairing/lifecycle.json");
    let state = service.state().await.unwrap();
    let expected: DesktopPairingState =
        serde_json::from_value(vector["approvedState"].clone()).unwrap();
    assert_eq!(state, expected);
    drop(service);
    let restarted = env.pairing();
    assert_eq!(restarted.state().await.unwrap(), expected);
    assert_eq!(
        std::fs::read(env.temporary.path().join("pairing/pairing.json")).unwrap(),
        fixture("pairing/state.json")
    );
    let wrong_code = restarted
        .handle_pair_request(request(
            vector["browserIdentityKey"].as_str().unwrap(),
            "ZZZZZZZZ",
            "Chrome fixture",
        ))
        .await
        .unwrap();
    assert_eq!(
        wrong_code.status, "rejected",
        "an existing pairing never substitutes for a fresh code"
    );
}

#[tokio::test]
async fn ts_signed_request_really_hands_off_the_profile_key_and_replay_is_refused() {
    let env = Environment::encrypted().await;
    let service = frozen(&env);
    let vector = fixture_value("pairing/lifecycle.json");
    let session: KeySessionRequest =
        serde_json::from_value(vector["sessionRequest"].clone()).unwrap();
    let outcome = service.handle_key_session(&session).await.unwrap();
    let KeySessionOutcome::Open(reply) = outcome else {
        panic!("valid TS request should open")
    };
    let ephemeral =
        handoff::decode_handoff_base64(vector["browserEphemeralPrivateKey"].as_str().unwrap())
            .unwrap();
    let public = vector["approved"]["desktopIdentityKey"].as_str().unwrap();
    let key =
        handoff::open_key_session_reply(&session, &reply, &ephemeral, public, env.clock.now_ms())
            .unwrap();
    assert_eq!(&*key, &*env.crypto.export_master_key().unwrap());
    refused(
        service.handle_key_session(&session).await.unwrap(),
        "INVALID_MESSAGE",
    );
    let mut wrong_profile = session.clone();
    wrong_profile.profile_id = "another-profile".into();
    refused(
        service.handle_key_session(&wrong_profile).await.unwrap(),
        "INVALID_MESSAGE",
    );
    let mut invalid_signature = session.clone();
    invalid_signature.browser_signature = "AAAA".into();
    refused(
        service
            .handle_key_session(&invalid_signature)
            .await
            .unwrap(),
        "INVALID_MESSAGE",
    );
    let mut unknown = session.clone();
    unknown.pairing_id = "not-paired-1".into();
    refused(
        service.handle_key_session(&unknown).await.unwrap(),
        "NOT_PAIRED",
    );
}

#[tokio::test]
async fn revoke_is_persistent_increments_generation_once_and_blocks_further_key_release() {
    let env = Environment::encrypted().await;
    let service = frozen(&env);
    let vector = fixture_value("pairing/lifecycle.json");
    let session: KeySessionRequest =
        serde_json::from_value(vector["sessionRequest"].clone()).unwrap();
    let (revoked, outcome) = tokio::join!(
        service.revoke(&session.pairing_id),
        service.handle_key_session(&session)
    );
    revoked.unwrap();
    refused(outcome.unwrap(), "NOT_PAIRED");
    assert_eq!(service.state().await.unwrap().paired.len(), 0);
    let file = env.temporary.path().join("pairing/pairing.json");
    assert_eq!(
        std::fs::read(&file).unwrap(),
        fixture("pairing/revoked-state.json")
    );
    service.revoke(&session.pairing_id).await.unwrap();
    assert_eq!(
        std::fs::read(&file).unwrap(),
        fixture("pairing/revoked-state.json")
    );
    refused(
        env.pairing().handle_key_session(&session).await.unwrap(),
        "NOT_PAIRED",
    );
}

#[tokio::test]
async fn code_is_single_use_requires_approval_and_serialized_reject_cannot_undo_approval() {
    let env = Environment::plain().await;
    let service = env.pairing();
    let browser = handoff::generate_identity_key_pair(env.entropy.as_ref()).unwrap();
    let other = handoff::generate_identity_key_pair(env.entropy.as_ref()).unwrap();
    let code = service.start().await.unwrap();
    assert_eq!(code.code.len(), 8);
    assert_eq!(code.expires_at, env.clock.now_ms() + PAIRING_CODE_TTL_MS);
    let pending = service
        .handle_pair_request(request(&browser.public_key, &code.code, "Chrome"))
        .await
        .unwrap();
    assert_eq!(pending.status, "pending");
    assert!(service.state().await.unwrap().code.is_none());
    assert_eq!(
        service
            .handle_pair_request(request(&other.public_key, &code.code, "Firefox"))
            .await
            .unwrap()
            .status,
        "rejected"
    );
    let id = pending.pairing_id.unwrap();
    let (approve, reject) = tokio::join!(service.approve(&id), service.reject(&id));
    approve.unwrap();
    reject.unwrap();
    assert!(service.is_paired(&id).await.unwrap());
    assert_eq!(
        service
            .handle_pair_request(request(&browser.public_key, "WRONG000", "Chrome"))
            .await
            .unwrap()
            .status,
        "approved"
    );
    let state = service.state().await.unwrap();
    assert_eq!(state.paired.len(), 1);
    assert!(state.pending.is_empty());
    let bytes = std::fs::read(env.temporary.path().join("pairing/pairing.json")).unwrap();
    let pkcs8 = &*browser.private_key;
    assert!(!bytes.windows(pkcs8.len()).any(|part| part == pkcs8));
}

#[tokio::test]
async fn wrong_expired_cancelled_and_five_attempt_codes_are_refused() {
    let env = Environment::plain().await;
    let service = env.pairing();
    let browser = handoff::generate_identity_key_pair(env.entropy.as_ref()).unwrap();
    let code = service.start().await.unwrap();
    for _ in 0..5 {
        assert_eq!(
            service
                .handle_pair_request(request(&browser.public_key, "WRONG000", "Chrome"))
                .await
                .unwrap()
                .status,
            "rejected"
        );
    }
    assert!(service.state().await.unwrap().code.is_none());
    assert_eq!(
        service
            .handle_pair_request(request(&browser.public_key, &code.code, "Chrome"))
            .await
            .unwrap()
            .status,
        "rejected"
    );
    let code = service.start().await.unwrap();
    env.clock.set(code.expires_at as u64);
    assert_eq!(
        service
            .handle_pair_request(request(&browser.public_key, &code.code, "Chrome"))
            .await
            .unwrap()
            .status,
        "rejected"
    );
    let code = service.start().await.unwrap();
    service.cancel().await;
    assert_eq!(
        service
            .handle_pair_request(request(&browser.public_key, &code.code, "Chrome"))
            .await
            .unwrap()
            .status,
        "rejected"
    );
}

#[tokio::test]
async fn rejected_and_expired_pending_requests_cannot_be_approved() {
    let env = Environment::plain().await;
    let service = env.pairing();
    let first = handoff::generate_identity_key_pair(env.entropy.as_ref()).unwrap();
    let code = service.start().await.unwrap();
    let pending = service
        .handle_pair_request(request(&first.public_key, &code.code, "Chrome"))
        .await
        .unwrap();
    let id = pending.pairing_id.unwrap();
    service.reject(&id).await.unwrap();
    assert_eq!(
        service.approve(&id).await.unwrap_err().code,
        "PAIRING_NOT_PENDING"
    );
    assert_eq!(
        service
            .handle_pair_request(request(&first.public_key, &code.code, "Chrome"))
            .await
            .unwrap()
            .status,
        "rejected"
    );
    let second = handoff::generate_identity_key_pair(env.entropy.as_ref()).unwrap();
    let code = service.start().await.unwrap();
    let pending = service
        .handle_pair_request(request(&second.public_key, &code.code, "Firefox"))
        .await
        .unwrap();
    env.clock.set(code.expires_at as u64);
    assert_eq!(
        service
            .approve(pending.pairing_id.as_ref().unwrap())
            .await
            .unwrap_err()
            .code,
        "PAIRING_NOT_PENDING"
    );
}

#[tokio::test]
async fn malformed_browser_key_does_not_consume_code_and_unavailable_identity_fails_closed() {
    let env = Environment::plain().await;
    let service = env.pairing();
    let code = service.start().await.unwrap();
    assert_eq!(
        service
            .handle_pair_request(request("AAAA", &code.code, "bad"))
            .await
            .unwrap()
            .status,
        "rejected"
    );
    assert!(service.state().await.unwrap().code.is_some());
    let unavailable = PairingService::new(PairingOptions {
        directory: env.temporary.path().join("unavailable"),
        key_store: Arc::new(UnavailableKeyStore),
        crypto: env.crypto.clone(),
        clock: env.clock.clone(),
        entropy: env.entropy.clone(),
        ids: env.ids.clone(),
        on_changed: None,
        on_revoked: None,
    });
    assert_eq!(
        unavailable.start().await.unwrap_err().code,
        "PAIRING_UNAVAILABLE"
    );
    assert!(!unavailable.state().await.unwrap().available);
    assert_eq!(
        unavailable
            .handle_pair_request(request("AAAA", "ABCDEFGH", "bad"))
            .await
            .unwrap()
            .status,
        "rejected"
    );
}

#[tokio::test]
async fn locked_and_plain_profiles_never_release_a_master_key() {
    let encrypted = Environment::encrypted().await;
    let service = frozen(&encrypted);
    let session =
        serde_json::from_value(fixture_value("pairing/lifecycle.json")["sessionRequest"].clone())
            .unwrap();
    encrypted.crypto.lock();
    refused(
        service.handle_key_session(&session).await.unwrap(),
        "PROFILE_LOCKED",
    );
    let plain = Environment::plain().await;
    let service = frozen(&plain);
    refused(
        service.handle_key_session(&session).await.unwrap(),
        "INVALID_MESSAGE",
    );
}

#[tokio::test]
async fn one_revoked_browser_does_not_remove_other_pairings_and_callbacks_use_only_ids() {
    let env = Environment::plain().await;
    let revoked = Arc::new(Mutex::new(Vec::new()));
    let records = revoked.clone();
    let service = PairingService::new(PairingOptions {
        directory: env.temporary.path().join("pairing"),
        key_store: Arc::new(SyntheticKeyStore),
        crypto: env.crypto.clone(),
        clock: env.clock.clone(),
        entropy: env.entropy.clone(),
        ids: env.ids.clone(),
        on_changed: None,
        on_revoked: Some(Arc::new(move |id| {
            records.lock().unwrap().push(id.to_owned())
        })),
    });
    let one = handoff::generate_identity_key_pair(env.entropy.as_ref()).unwrap();
    let two = handoff::generate_identity_key_pair(env.entropy.as_ref()).unwrap();
    let (first, _) = pair(&service, &one, "Chrome").await;
    let (second, _) = pair(&service, &two, "Edge").await;
    service.revoke(&first).await.unwrap();
    assert!(!service.is_paired(&first).await.unwrap());
    assert!(service.is_paired(&second).await.unwrap());
    assert_eq!(*revoked.lock().unwrap(), vec![first]);
}

struct PausedEntropy {
    entered: std::sync::mpsc::SyncSender<()>,
    release: Mutex<std::sync::mpsc::Receiver<()>>,
    pause: std::sync::atomic::AtomicBool,
    base: TestEntropy,
}
impl desktop_contracts::ports::CryptoEntropy for PausedEntropy {
    fn fill_bytes(&self, output: &mut [u8]) -> desktop_contracts::DesktopResult<()> {
        if self.pause.swap(false, std::sync::atomic::Ordering::SeqCst) {
            self.entered.send(()).unwrap();
            self.release.lock().unwrap().recv().unwrap();
        }
        desktop_contracts::ports::CryptoEntropy::fill_bytes(&self.base, output)
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn locking_during_real_handoff_wrap_invalidates_the_key_snapshot_before_release() {
    let env = Environment::encrypted().await;
    drop(frozen(&env));
    let (entered, notified) = std::sync::mpsc::sync_channel(1);
    let (resume, release) = std::sync::mpsc::channel();
    let entropy = Arc::new(PausedEntropy {
        entered,
        release: Mutex::new(release),
        pause: std::sync::atomic::AtomicBool::new(true),
        base: TestEntropy::default(),
    });
    let service = Arc::new(PairingService::new(PairingOptions {
        directory: env.temporary.path().join("pairing"),
        key_store: Arc::new(SyntheticKeyStore),
        crypto: env.crypto.clone(),
        clock: env.clock.clone(),
        entropy,
        ids: env.ids.clone(),
        on_changed: None,
        on_revoked: None,
    }));
    let request: KeySessionRequest =
        serde_json::from_value(fixture_value("pairing/lifecycle.json")["sessionRequest"].clone())
            .unwrap();
    let session = tokio::spawn(async move { service.handle_key_session(&request).await });
    notified
        .recv_timeout(std::time::Duration::from_secs(10))
        .unwrap();
    env.crypto.lock();
    resume.send(()).unwrap();
    refused(session.await.unwrap().unwrap(), "PROFILE_LOCKED");
}

#[cfg(unix)]
#[tokio::test]
async fn failed_revocation_publication_stays_retryable_and_durable_after_restart() {
    use std::os::unix::fs::PermissionsExt;
    let env = Environment::encrypted().await;
    let service = env.pairing();
    let browser = handoff::generate_identity_key_pair(env.entropy.as_ref()).unwrap();
    let (pairing_id, _) = pair(&service, &browser, "Chrome fixture").await;
    let directory = env.temporary.path().join("pairing");
    std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o500)).unwrap();
    let failed = service.revoke(&pairing_id).await;
    let listed_after_failure = service.state().await.unwrap().paired.len();
    std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700)).unwrap();
    assert!(failed.is_err(), "read-only pairing directory must reject publication");
    assert_eq!(listed_after_failure, 1, "an unpublished revocation disappeared from memory");
    assert!(service.is_paired(&pairing_id).await.unwrap());

    service.revoke(&pairing_id).await.unwrap();
    drop(service);
    let restarted = env.pairing();
    assert!(!restarted.is_paired(&pairing_id).await.unwrap());
    assert!(restarted.state().await.unwrap().paired.is_empty());
}

#[tokio::test]
async fn unreadable_pairing_state_fails_closed_without_replacing_stored_pairings() {
    let env = Environment::encrypted().await;
    let directory = env.temporary.path().join("pairing");
    let file = directory.join("pairing.json");
    let stored = env.temporary.path().join("pairing.json.saved");
    let service = frozen(&env);
    let vector = fixture_value("pairing/lifecycle.json");
    let session: KeySessionRequest =
        serde_json::from_value(vector["sessionRequest"].clone()).unwrap();
    drop(service);

    // A path that exists but cannot be read as a file, unlike a missing one.
    std::fs::rename(&file, &stored).unwrap();
    std::fs::create_dir(&file).unwrap();
    let restarted = env.pairing();
    assert!(restarted.state().await.is_err());
    assert!(restarted.is_paired(&session.pairing_id).await.is_err());
    std::fs::remove_dir(&file).unwrap();
    std::fs::rename(&stored, &file).unwrap();

    assert!(restarted.is_paired(&session.pairing_id).await.unwrap());
    assert_eq!(std::fs::read(&file).unwrap(), fixture("pairing/state.json"));
}
