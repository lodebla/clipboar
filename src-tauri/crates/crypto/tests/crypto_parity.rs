mod common;
use async_trait::async_trait;
use clipboard_manager_host::json;
use common::*;
use desktop_contracts::{
    ClipboardType, CryptoProfileMetadata, DesktopResult,
    ports::KeyStore,
    sync::{SyncEnvelope, SyncOperation},
};
use desktop_crypto::{
    MailboxRecordType, ProfileCrypto, RecordExpectation, SensitiveRecord, UnlockSecret,
    decode_base64_url, encode_base64_url, passphrase_policy::*, repository_envelope::*,
};
use serde::{Deserialize, de::Deserializer};
use serde_json::Value;
use std::{
    cell::RefCell,
    future::Future,
    pin::pin,
    sync::Arc,
    task::{Context, Poll, Waker},
};
use tokio::sync::Notify;

thread_local! {
    static LOCK_DURING_DESERIALIZE: RefCell<Option<Arc<ProfileCrypto>>> = const { RefCell::new(None) };
}

struct LockingBody;
impl<'de> Deserialize<'de> for LockingBody {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let _: Value = Deserialize::deserialize(deserializer)?;
        if let Some(profile) = LOCK_DURING_DESERIALIZE.with(|slot| slot.borrow_mut().take()) {
            profile.lock();
        }
        Ok(Self)
    }
}

#[tokio::test]
async fn a_lock_during_deserialization_invalidates_record_results() {
    let profile = Arc::new(loaded_profile().await);
    let case = &vectors().cases[0];
    let encoded = bytes(&format!("envelopes/{}", case.encrypted_file));
    LOCK_DURING_DESERIALIZE.with(|slot| *slot.borrow_mut() = Some(profile.clone()));
    let result = profile
        .decode_record::<LockingBody>(&encoded, &expectation(&case.record))
        .await;
    assert_eq!(
        result.err().expect("stale record must fail").code,
        "PROFILE_LOCKED"
    );
}

#[tokio::test]
async fn a_lock_during_deserialization_invalidates_mailbox_results() {
    let profile = Arc::new(
        ProfileCrypto::load(
            model("sealed-mailbox/metadata.json"),
            Arc::new(FixtureKeyStore),
            Arc::new(SequenceEntropy::new(10)),
        )
        .unwrap(),
    );
    LOCK_DURING_DESERIALIZE.with(|slot| *slot.borrow_mut() = Some(profile.clone()));
    let result = profile
        .decode_mailbox::<LockingBody>(
            &bytes("sealed-mailbox/locked-operation.envelope"),
            MailboxRecordType::Operation,
            Some("actor/op"),
        )
        .await;
    assert_eq!(
        result.err().expect("stale mailbox must fail").code,
        "PROFILE_LOCKED"
    );
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordCase {
    record: SensitiveRecord<Value>,
    plain_file: String,
    encrypted_file: String,
    aad_file: String,
    identity_file: String,
    identity_hex: String,
    record_id_hash: String,
}
#[derive(Deserialize)]
struct NegativeCase {
    label: String,
    file: String,
    expectation: RecordExpectation,
    error: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClipCase {
    #[serde(rename = "type")]
    clip_type: ClipboardType,
    content: String,
    plain: String,
    encrypted: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncCase {
    operation: SyncOperation,
    body: Value,
    aad_bytes: String,
}
#[derive(Deserialize)]
struct Base64Case {
    value: String,
    decoded: Option<Vec<u8>>,
}
#[derive(Deserialize)]
struct PolicyCase {
    value: String,
    issue: Option<String>,
}
#[derive(Deserialize)]
struct RecoveryCase {
    value: String,
    normalized: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Vectors {
    cases: Vec<RecordCase>,
    negatives: Vec<NegativeCase>,
    clip_id_cases: Vec<ClipCase>,
    sync_cases: Vec<SyncCase>,
    base64_cases: Vec<Base64Case>,
    policy_cases: Vec<PolicyCase>,
    recovery_cases: Vec<RecoveryCase>,
}
fn vectors() -> Vectors {
    model("envelopes/fixtures.json")
}
fn expectation(record: &SensitiveRecord<Value>) -> RecordExpectation {
    RecordExpectation {
        profile_id: Some(profile_input().profile_id),
        record_type: Some(record.record_type),
        record_id: Some(record.record_id.clone()),
        object_revision: Some(record.object_revision.clone()),
        ..Default::default()
    }
}

#[tokio::test]
async fn real_ts_profile_slots_and_all_record_bytes_match_exactly() {
    let input = profile_input();
    let encrypted = created_profile().await;
    let plain = ProfileCrypto::create_plain(&input.profile_id).unwrap();
    assert_eq!(encrypted.metadata(), input.metadata);
    let vectors = vectors();
    for case in vectors.cases {
        let plain_bytes = bytes(&format!("envelopes/{}", case.plain_file));
        let encrypted_bytes = bytes(&format!("envelopes/{}", case.encrypted_file));
        assert_eq!(
            plain.encode_record(case.record.clone()).await.unwrap(),
            plain_bytes,
            "{} plain",
            case.plain_file
        );
        assert_eq!(
            encrypted.encode_record(case.record.clone()).await.unwrap(),
            encrypted_bytes,
            "{} encrypted",
            case.encrypted_file
        );
        assert_eq!(
            plain
                .decode_record::<Value>(&plain_bytes, &expectation(&case.record))
                .await
                .unwrap(),
            case.record
        );
        assert_eq!(
            encrypted
                .decode_record::<Value>(&encrypted_bytes, &expectation(&case.record))
                .await
                .unwrap(),
            case.record
        );
        // Legacy no-codec envelopes are pretty+LF; decoding must not require compact input.
        let mut legacy = json::pretty_bytes(&json::parse(&plain_bytes).unwrap());
        legacy.push(b'\n');
        assert_eq!(
            plain
                .decode_record::<Value>(&legacy, &expectation(&case.record))
                .await
                .unwrap(),
            case.record
        );
        let envelope =
            parse_repository_envelope(&encrypted_bytes, &RecordExpectation::default()).unwrap();
        let RepositoryEnvelope::Encrypted { aad, .. } = envelope else {
            panic!("expected encrypted")
        };
        assert_eq!(
            serialize_repository_aad(&aad).unwrap(),
            bytes(&format!("envelopes/{}", case.aad_file))
        );
        assert_eq!(
            repository_storage_segment(case.record.record_type, &case.record.record_id),
            case.identity_hex
        );
        assert_eq!(
            repository_envelope_record_id(case.record.record_type, &case.record.record_id),
            case.record_id_hash
        );
        let identity: Vec<u8> = case
            .record
            .record_type
            .as_str()
            .encode_utf16()
            .chain(std::iter::once(0))
            .chain(json::utf16(&case.record.record_id))
            .flat_map(u16::to_le_bytes)
            .collect();
        assert_eq!(
            identity,
            bytes(&format!("envelopes/{}", case.identity_file))
        );
        assert_eq!(encrypted_bytes.last(), Some(&b'\n'));
    }
    for case in vectors.sync_cases {
        assert_eq!(
            encrypted
                .encrypt_sync_body(case.operation.kind, &case.operation.target_id, &case.body)
                .await
                .unwrap(),
            case.operation.encrypted_body
        );
    }
}

#[tokio::test]
async fn real_ts_negative_envelopes_fail_closed_with_matching_errors() {
    let profile = loaded_profile().await;
    for case in vectors().negatives {
        let result = profile
            .decode_record::<Value>(
                &bytes(&format!("envelopes/{}", case.file)),
                &case.expectation,
            )
            .await;
        assert_eq!(result.unwrap_err().code, case.error, "{}", case.label);
    }
    let input = profile_input();
    let plain = ProfileCrypto::create_plain(&input.profile_id).unwrap();
    let first = &vectors().cases[0];
    assert_eq!(
        plain
            .decode_record::<Value>(
                &bytes(&format!("envelopes/{}", first.encrypted_file)),
                &RecordExpectation::default()
            )
            .await
            .unwrap_err()
            .code,
        "UNSUPPORTED_CRYPTO_MODE"
    );
    profile.lock();
    assert_eq!(
        profile
            .decode_record::<Value>(
                &bytes(&format!("envelopes/{}", first.encrypted_file)),
                &RecordExpectation::default()
            )
            .await
            .unwrap_err()
            .code,
        "PROFILE_LOCKED"
    );
}

#[tokio::test]
async fn sync_bodies_and_clip_ids_consume_real_ts_vectors() {
    let profile = loaded_profile().await;
    let plain = ProfileCrypto::create_plain(&profile.profile_id()).unwrap();
    for case in vectors().clip_id_cases {
        assert_eq!(
            plain.clip_id(case.clip_type, &case.content).await.unwrap(),
            case.plain
        );
        assert_eq!(
            profile
                .clip_id(case.clip_type, &case.content)
                .await
                .unwrap(),
            case.encrypted
        );
    }
    for case in vectors().sync_cases {
        assert_eq!(
            profile.decrypt_sync_body(&case.operation).await.unwrap(),
            case.body
        );
        let SyncEnvelope::Encrypted { aad, .. } = &case.operation.encrypted_body else {
            panic!("encrypted sync fixture")
        };
        assert_eq!(
            encode_base64_url(&json::bytes(&serde_json::to_value(aad).unwrap())),
            case.aad_bytes
        );
        for (label, mutation) in [
            ("profile", 0),
            ("version", 1),
            ("id", 2),
            ("kind", 3),
            ("schema", 4),
            ("tag", 5),
            ("plain", 6),
        ] {
            let mut changed = case.operation.clone();
            if mutation == 6 {
                changed.encrypted_body = SyncEnvelope::Plain { body: Value::Null };
            } else if let SyncEnvelope::Encrypted {
                key_version,
                nonce: _,
                ciphertext,
                aad,
            } = &mut changed.encrypted_body
            {
                match mutation {
                    0 => aad.profile_id = "wrong".into(),
                    1 => *key_version = 2.0,
                    2 => aad.record_id = "wrong".into(),
                    3 => aad.record_type = "wrong".into(),
                    4 => aad.schema_version = 2.0,
                    _ => {
                        let mut data = decode_base64_url(ciphertext).unwrap();
                        data[0] ^= 1;
                        *ciphertext = encode_base64_url(&data);
                    }
                }
            }
            assert!(
                profile.decrypt_sync_body(&changed).await.is_err(),
                "{label}"
            );
        }
    }
}

#[test]
fn base64_policy_and_recovery_normalization_match_real_ts() {
    let vectors = vectors();
    for case in vectors.base64_cases {
        assert_eq!(
            decode_base64_url(&case.value),
            case.decoded,
            "base64 {}",
            case.value
        );
    }
    for case in vectors.policy_cases {
        assert_eq!(
            passphrase_issue(&case.value).map(|issue| issue.as_str().to_owned()),
            case.issue
        );
    }
    for case in vectors.recovery_cases {
        assert_eq!(normalize_recovery_key(&case.value), case.normalized);
    }
    let recovery = generate_recovery_key(&SequenceEntropy::new(1)).unwrap();
    assert_eq!(recovery.split('-').count(), 8);
    assert_eq!(recovery.replace('-', "").len(), 40);
    assert!(same_recovery_key(
        &recovery,
        &recovery.to_lowercase().replace('-', " ")
    ));
}

#[tokio::test]
async fn lifecycle_rotation_reset_and_cutover_preserve_master_and_existing_bytes() {
    let profile = created_profile().await;
    let input = profile_input();
    let case = &vectors().cases[0];
    let encoded = profile.encode_record(case.record.clone()).await.unwrap();
    let original_master = profile.export_master_key().unwrap();
    profile.lock();
    assert!(profile.is_locked());
    assert_eq!(
        profile.unlock_with_passphrase("wrong").await.error_code(),
        Some("WRONG_PASSPHRASE")
    );
    assert_eq!(
        profile.unlock_with_recovery_key("wrong").await.error_code(),
        Some("WRONG_RECOVERY_KEY")
    );
    assert!(
        profile
            .unlock_with_recovery_key(&input.recovery_key.to_lowercase().replace('-', " "))
            .await
            .is_success()
    );
    assert_eq!(*profile.export_master_key().unwrap(), *original_master);
    assert_eq!(
        profile
            .prepare_passphrase_rotation("wrong", "replacement-passphrase")
            .await
            .unwrap_err()
            .code,
        "WRONG_PASSPHRASE"
    );
    let candidate = profile
        .prepare_passphrase_rotation(&input.passphrase, "replacement-passphrase")
        .await
        .unwrap();
    assert_eq!(profile.metadata(), input.metadata); // prepare does not publish.
    profile.install_rotated_metadata(candidate.clone()).unwrap();
    assert_eq!(candidate.key_version, input.metadata.key_version);
    assert_eq!(candidate.kdf, input.metadata.kdf);
    assert_eq!(candidate.mailbox_key, input.metadata.mailbox_key);
    assert_eq!(
        candidate.wrapping_slots[1..],
        input.metadata.wrapping_slots[1..]
    );
    profile.lock();
    assert_eq!(
        profile
            .unlock_with_passphrase(&input.passphrase)
            .await
            .error_code(),
        Some("WRONG_PASSPHRASE")
    );
    assert!(
        profile
            .unlock_with_passphrase("replacement-passphrase")
            .await
            .is_success()
    );
    assert_eq!(
        profile
            .decode_record::<Value>(&encoded, &expectation(&case.record))
            .await
            .unwrap(),
        case.record
    );
    profile.lock();
    let reset = profile
        .prepare_passphrase_reset(&input.recovery_key, "reset-passphrase")
        .await
        .unwrap();
    profile.install_rotated_metadata(reset).unwrap();
    profile.lock();
    assert!(
        profile
            .unlock_with_passphrase("reset-passphrase")
            .await
            .is_success()
    );
    assert_eq!(*profile.export_master_key().unwrap(), *original_master);
    let plain = ProfileCrypto::create_plain(&input.profile_id).unwrap();
    plain.install_encryption(&profile).unwrap();
    assert!(plain.is_encrypted());
    assert_eq!(
        plain
            .decode_record::<Value>(&encoded, &expectation(&case.record))
            .await
            .unwrap(),
        case.record
    );
    assert_eq!(
        plain.install_encryption(&profile).unwrap_err().code,
        "PROFILE_MISMATCH"
    );
    let mut wrong = profile.metadata();
    wrong.profile_id = "wrong".into();
    assert_eq!(
        profile.install_rotated_metadata(wrong).unwrap_err().code,
        "PROFILE_MISMATCH"
    );
    profile.lock();
    assert!(profile.unlock(UnlockSecret::Windows).await.is_success());
}

#[tokio::test]
async fn locked_desktop_mailbox_is_separate_from_master_envelopes_and_host_sealing() {
    let input = profile_input();
    let profile = ProfileCrypto::load(
        model("sealed-mailbox/metadata.json"),
        Arc::new(FixtureKeyStore),
        Arc::new(SequenceEntropy::new(10)),
    )
    .unwrap();
    assert!(profile.is_locked());
    let operation = serde_json::json!({"content":"locked synthetic mailbox","nullable":null});
    let ack = serde_json::json!({"actor":{"wallTime":1700000000000.5_f64,"counter":1}});
    let operation_bytes = bytes("sealed-mailbox/locked-operation.envelope");
    let ack_bytes = bytes("sealed-mailbox/locked-ack.envelope");
    assert_eq!(
        profile
            .encode_mailbox(MailboxRecordType::Operation, "actor/op", &operation)
            .await
            .unwrap(),
        operation_bytes
    );
    assert_eq!(
        profile
            .encode_mailbox(MailboxRecordType::Ack, "ack-id", &ack)
            .await
            .unwrap(),
        ack_bytes
    );
    assert_eq!(
        profile
            .decode_mailbox::<Value>(
                &operation_bytes,
                MailboxRecordType::Operation,
                Some("actor/op")
            )
            .await
            .unwrap(),
        operation
    );
    assert_eq!(
        profile
            .decode_mailbox::<Value>(&ack_bytes, MailboxRecordType::Ack, None)
            .await
            .unwrap(),
        ack
    );
    assert!(
        profile
            .decode_mailbox::<Value>(&operation_bytes, MailboxRecordType::Ack, None)
            .await
            .is_err()
    );
    assert!(
        profile
            .decode_mailbox::<Value>(
                &operation_bytes,
                MailboxRecordType::Operation,
                Some("wrong")
            )
            .await
            .is_err()
    );
    assert!(profile.is_locked());
    let sealed = bytes("sealed-mailbox/operation.sealed");
    let frozen = value("sealed-mailbox/frozen.json");
    assert_eq!(
        profile.mailbox_sealing_public_key().await.unwrap().to_vec(),
        decode_base64_url(frozen["recipientPublicKey"].as_str().unwrap()).unwrap()
    );
    assert_eq!(
        profile.open_sealed_mailbox(&sealed).await.unwrap(),
        json::parse(&bytes("sealed-mailbox/operation.plain.json")).unwrap()
    );
    assert!(profile.is_locked());
    assert!(
        profile
            .decode_record::<Value>(&operation_bytes, &RecordExpectation::default())
            .await
            .is_err()
    );
    assert!(
        profile
            .unlock_with_passphrase(&input.passphrase)
            .await
            .is_success()
    );
    assert_eq!(
        profile
            .decode_record::<Value>(&operation_bytes, &RecordExpectation::default())
            .await
            .unwrap_err()
            .code,
        "AUTHENTICATION_FAILED"
    );
}

fn pending_once<F: Future>(mut future: std::pin::Pin<&mut F>) {
    let waker = Waker::noop();
    assert!(matches!(
        future.as_mut().poll(&mut Context::from_waker(waker)),
        Poll::Pending
    ));
}
#[tokio::test]
async fn a_concurrent_lock_invalidates_decode_encode_sync_and_key_snapshots() {
    let profile = loaded_profile().await;
    let case = &vectors().cases[0];
    let encoded = bytes(&format!("envelopes/{}", case.encrypted_file));
    let expected = expectation(&case.record);
    let snapshot = profile.master_key_snapshot().unwrap();
    let mut decode = pin!(profile.decode_record::<Value>(&encoded, &expected));
    pending_once(decode.as_mut());
    profile.lock();
    assert_eq!(decode.await.unwrap_err().code, "PROFILE_LOCKED");
    assert_eq!(
        profile
            .ensure_generation(snapshot.generation)
            .unwrap_err()
            .code,
        "PROFILE_LOCKED"
    );
    assert!(
        profile
            .unlock_with_passphrase(&profile_input().passphrase)
            .await
            .is_success()
    );
    let mut encode = pin!(profile.encode_record(case.record.clone()));
    pending_once(encode.as_mut());
    profile.lock();
    assert_eq!(encode.await.unwrap_err().code, "PROFILE_LOCKED");
    assert!(
        profile
            .unlock_with_passphrase(&profile_input().passphrase)
            .await
            .is_success()
    );
    let op = &vectors().sync_cases[0].operation;
    let mut sync = pin!(profile.decrypt_sync_body(op));
    pending_once(sync.as_mut());
    profile.lock();
    assert_eq!(sync.await.unwrap_err().code, "PROFILE_LOCKED");
}

struct BlockingKeyStore {
    started: Notify,
    release: Notify,
}
#[async_trait]
impl KeyStore for BlockingKeyStore {
    fn available(&self) -> bool {
        true
    }
    async fn protect(&self, purpose: &str, value: &[u8]) -> DesktopResult<Vec<u8>> {
        FixtureKeyStore.protect(purpose, value).await
    }
    async fn unprotect(&self, purpose: &str, value: &[u8]) -> DesktopResult<Vec<u8>> {
        let result = FixtureKeyStore.unprotect(purpose, value).await;
        self.started.notify_one();
        self.release.notified().await;
        result
    }
}
#[tokio::test]
async fn a_key_store_unlock_or_mailbox_restore_cannot_undo_a_later_lock() {
    let store = Arc::new(BlockingKeyStore {
        started: Notify::new(),
        release: Notify::new(),
    });
    let profile = Arc::new(
        ProfileCrypto::load(
            profile_input().metadata,
            store.clone(),
            Arc::new(SequenceEntropy::new(10)),
        )
        .unwrap(),
    );
    let p = profile.clone();
    let job = tokio::spawn(async move { p.unlock(UnlockSecret::Windows).await });
    store.started.notified().await;
    profile.lock();
    store.release.notify_one();
    assert_eq!(job.await.unwrap().error_code(), Some("PROFILE_LOCKED"));
    assert!(profile.is_locked());
    let p = profile.clone();
    let job = tokio::spawn(async move { p.mailbox_sealing_public_key().await });
    store.started.notified().await;
    profile.lock();
    store.release.notify_one();
    assert_eq!(job.await.unwrap().unwrap_err().code, "PROFILE_LOCKED");
    assert!(profile.is_locked());
}

#[tokio::test]
async fn persisted_kdf_iterations_and_legacy_raw_recovery_match_ts_inputs() {
    let input = profile_input();
    let case = &vectors().cases[0];
    let legacy = ProfileCrypto::load(
        model("envelopes/legacy-kdf-metadata.json"),
        Arc::new(FixtureKeyStore),
        Arc::new(SequenceEntropy::new(1)),
    )
    .unwrap();
    assert_eq!(legacy.metadata().kdf.iterations, 17.0);
    assert!(
        legacy
            .unlock_with_passphrase(&input.passphrase)
            .await
            .is_success()
    );
    assert_eq!(
        legacy
            .decode_record::<Value>(
                &bytes("envelopes/legacy-kdf.envelope"),
                &expectation(&case.record)
            )
            .await
            .unwrap(),
        case.record
    );
    let raw = ProfileCrypto::load(
        model("envelopes/raw-recovery-metadata.json"),
        Arc::new(FixtureKeyStore),
        Arc::new(SequenceEntropy::new(1)),
    )
    .unwrap();
    assert!(
        raw.unlock_with_recovery_key("recovery-key")
            .await
            .is_success()
    );
    assert_eq!(
        raw.decode_record::<Value>(
            &bytes("envelopes/raw-recovery.envelope"),
            &expectation(&case.record)
        )
        .await
        .unwrap(),
        case.record
    );
}

#[tokio::test]
async fn pbkdf_jobs_and_legacy_recovery_fallback_obey_the_same_lock_generation() {
    let input = profile_input();
    let profile = ProfileCrypto::load(
        input.metadata,
        Arc::new(FixtureKeyStore),
        Arc::new(SequenceEntropy::new(20)),
    )
    .unwrap();
    let mut unlock = pin!(profile.unlock_with_passphrase(&input.passphrase));
    pending_once(unlock.as_mut());
    profile.lock();
    assert_eq!(unlock.await.error_code(), Some("PROFILE_LOCKED"));
    assert!(profile.is_locked());
    assert!(
        profile
            .unlock_with_passphrase(&input.passphrase)
            .await
            .is_success()
    );
    let mut rotate =
        pin!(profile.prepare_passphrase_rotation(&input.passphrase, "replacement-passphrase"));
    pending_once(rotate.as_mut());
    profile.lock();
    assert_eq!(rotate.await.unwrap_err().code, "PROFILE_LOCKED");
    let raw = ProfileCrypto::load(
        model("envelopes/raw-recovery-metadata.json"),
        Arc::new(FixtureKeyStore),
        Arc::new(SequenceEntropy::new(1)),
    )
    .unwrap();
    let mut unlock = pin!(raw.unlock_with_recovery_key("recovery-key"));
    pending_once(unlock.as_mut());
    raw.lock();
    assert_eq!(unlock.await.error_code(), Some("PROFILE_LOCKED"));
    assert!(raw.is_locked());
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NumericRepositoryCase {
    label: String,
    metadata: CryptoProfileMetadata,
    record: SensitiveRecord<Value>,
    file: String,
    aad_bytes: String,
    accepted: bool,
    decode_error: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NumericSyncCase {
    label: String,
    metadata: CryptoProfileMetadata,
    operation: Value,
    body: Value,
    aad_bytes: String,
    accepted: bool,
    decrypt_error: Option<String>,
}
#[derive(Deserialize)]
struct NumericMetadataCase {
    label: String,
    metadata: CryptoProfileMetadata,
    accepted: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NumericKdfCase {
    label: String,
    metadata: CryptoProfileMetadata,
    passphrase_result: Value,
    recovery_result: Value,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NumericVectors {
    repository_cases: Vec<NumericRepositoryCase>,
    sync_cases: Vec<NumericSyncCase>,
    metadata_cases: Vec<NumericMetadataCase>,
    kdf_cases: Vec<NumericKdfCase>,
}
fn numeric_vectors() -> NumericVectors {
    model("envelopes/numeric-contracts.json")
}

#[tokio::test]
async fn numeric_repository_envelopes_preserve_ts_safe_integer_boundaries() {
    for case in numeric_vectors().repository_cases {
        let encoded = bytes(&format!("envelopes/{}", case.file));
        let expected = RecordExpectation {
            key_version: Some(case.metadata.key_version),
            ..Default::default()
        };
        let parsed = parse_repository_envelope(&encoded, &expected);
        assert_eq!(
            parsed.is_ok(),
            case.accepted,
            "{} repository parser",
            case.label
        );
        let profile = ProfileCrypto::load(
            case.metadata.clone(),
            Arc::new(FixtureKeyStore),
            Arc::new(SequenceEntropy::new(0x71)),
        )
        .unwrap();
        let unlocked = profile.unlock(UnlockSecret::Windows).await;
        assert!(unlocked.is_success(), "{}", case.label);
        assert_eq!(
            profile.key_version(),
            case.metadata.key_version,
            "{}",
            case.label
        );
        assert_eq!(
            serde_json::to_value(unlocked).unwrap()["keyVersion"].as_f64(),
            Some(case.metadata.key_version)
        );
        assert_eq!(
            profile.encode_record(case.record.clone()).await.unwrap(),
            encoded,
            "{} encoded bytes",
            case.label
        );
        let decoded = profile
            .decode_record::<Value>(&encoded, &expectation(&case.record))
            .await;
        match case.decode_error {
            Some(code) => assert_eq!(decoded.unwrap_err().code, code, "{}", case.label),
            None => {
                assert_eq!(decoded.unwrap(), case.record, "{}", case.label);
                let RepositoryEnvelope::Encrypted { aad, .. } = parsed.unwrap() else {
                    panic!("numeric encrypted fixture")
                };
                assert_eq!(
                    serialize_repository_aad(&aad).unwrap(),
                    decode_base64_url(&case.aad_bytes).unwrap(),
                    "{} AAD bytes",
                    case.label
                );
                let wrong = RecordExpectation {
                    key_version: Some(1.0),
                    ..Default::default()
                };
                assert!(
                    parse_repository_envelope(&encoded, &wrong).is_err(),
                    "{} key expectation",
                    case.label
                );
            }
        }
    }
}

#[tokio::test]
async fn numeric_sync_parsing_is_broader_than_the_authenticated_schema() {
    for case in numeric_vectors().sync_cases {
        let operation = SyncOperation::parse(case.operation);
        assert_eq!(
            operation.is_some(),
            case.accepted,
            "{} sync parser",
            case.label
        );
        let Some(operation) = operation else {
            continue;
        };
        let profile = ProfileCrypto::load(
            case.metadata.clone(),
            Arc::new(FixtureKeyStore),
            Arc::new(SequenceEntropy::new(1)),
        )
        .unwrap();
        assert!(
            profile.unlock(UnlockSecret::Windows).await.is_success(),
            "{}",
            case.label
        );
        let SyncEnvelope::Encrypted { nonce, aad, .. } = &operation.encrypted_body else {
            panic!("numeric encrypted sync fixture")
        };
        assert_eq!(
            json::bytes(&serde_json::to_value(aad).unwrap()),
            decode_base64_url(&case.aad_bytes).unwrap(),
            "{} sync AAD bytes",
            case.label
        );
        if aad.schema_version == 1.0 {
            let nonce: [u8; 12] = decode_base64_url(nonce).unwrap().try_into().unwrap();
            let encoded = desktop_crypto::sync_body::encrypt_sync_body(
                &[1; 32],
                &case.metadata.profile_id,
                case.metadata.key_version,
                operation.kind,
                &operation.target_id,
                &case.body,
                &nonce,
            )
            .unwrap();
            assert_eq!(
                encoded, operation.encrypted_body,
                "{} encrypted body",
                case.label
            );
        }
        let decoded = profile.decrypt_sync_body(&operation).await;
        match case.decrypt_error {
            Some(code) => assert_eq!(decoded.unwrap_err().code, code, "{}", case.label),
            None => assert_eq!(decoded.unwrap(), case.body, "{}", case.label),
        }
    }
}

#[tokio::test]
async fn profile_metadata_and_pbkdf_invocation_have_distinct_numeric_domains() {
    let input = profile_input();
    let vectors = numeric_vectors();
    for case in vectors.metadata_cases {
        let result = ProfileCrypto::load(
            case.metadata,
            Arc::new(FixtureKeyStore),
            Arc::new(SequenceEntropy::new(1)),
        );
        assert_eq!(result.is_ok(), case.accepted, "{} metadata", case.label);
    }
    for case in vectors.kdf_cases {
        let profile = ProfileCrypto::load(
            case.metadata,
            Arc::new(FixtureKeyStore),
            Arc::new(SequenceEntropy::new(1)),
        )
        .unwrap();
        assert_eq!(
            json::bytes(
                &serde_json::to_value(profile.unlock_with_passphrase(&input.passphrase).await)
                    .unwrap()
            ),
            json::bytes(&case.passphrase_result),
            "{} passphrase",
            case.label
        );
        assert_eq!(
            json::bytes(
                &serde_json::to_value(profile.unlock_with_recovery_key(&input.recovery_key).await)
                    .unwrap()
            ),
            json::bytes(&case.recovery_result),
            "{} recovery",
            case.label
        );
        assert!(profile.is_locked(), "{}", case.label);
    }
    for invalid in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, -1.0, 0.5] {
        for field in ["keyVersion", "iterations"] {
            let mut metadata = input.metadata.clone();
            if field == "keyVersion" {
                metadata.key_version = invalid;
            } else {
                metadata.kdf.iterations = invalid;
            }
            assert!(
                ProfileCrypto::load(
                    metadata,
                    Arc::new(FixtureKeyStore),
                    Arc::new(SequenceEntropy::new(1))
                )
                .is_err(),
                "{field} {invalid}"
            );
        }
    }
}
