mod support;
use desktop_contracts::{ports::HistoryStore, *};
use desktop_crypto::{MailboxRecordType, ProfileCrypto};
use desktop_store::{
    FailPoint, FileHistoryStore,
    mailbox::{MailboxNamespace, MailboxStorage},
    migration::recover_encryption_migration,
};
use std::{fs, sync::Arc};
use support::*;
#[tokio::test]
async fn reads_all_ts_encryption_cutover_sides_and_orphan_staging() {
    let cases = read_json(fixture("plain-profile/migrations.json"));
    for case in cases.as_array().unwrap() {
        let temp = tempfile::tempdir().unwrap();
        copy_tree(
            &fixture(&format!(
                "plain-profile/{}",
                case["profile"].as_str().unwrap()
            )),
            temp.path(),
        );
        recover_encryption_migration(temp.path()).unwrap();
        let store = support::store(temp.path()).await;
        let expected = read_json(fixture(&format!(
            "plain-profile/{}",
            case["expected"].as_str().unwrap()
        )));
        assert_profile(&store, &expected["profile"]).await;
        assert!(!temp.path().join(".encryption-stage").exists());
        assert!(!temp.path().join("encryption-migration.json").exists());
        let once = file_bytes(temp.path());
        recover_encryption_migration(temp.path()).unwrap();
        assert_eq!(file_bytes(temp.path()), once);
    }
}
#[tokio::test]
async fn encrypted_locked_mailbox_and_host_sealed_records_use_mailbox_key_not_master_key() {
    let temp = tempfile::tempdir().unwrap();
    copy_tree(&fixture("encrypted-profile/profile"), temp.path());
    let crypto = load_crypto(temp.path(), false).await;
    let store = FileHistoryStore::new(options(temp.path(), crypto.clone())).unwrap();
    assert_eq!(store.open().await.unwrap_err().code, "PROFILE_LOCKED");
    let vector = read_json(fixture("encrypted-profile/locked-mailbox.json"));
    let record = fs::read(temp.path().join("mailbox/incoming/locked-storage.envelope")).unwrap();
    assert_eq!(
        crypto
            .decode_mailbox::<serde_json::Value>(
                &record,
                MailboxRecordType::Operation,
                Some("locked-storage")
            )
            .await
            .unwrap(),
        vector["operation"]
    );
    assert_eq!(
        store.get_payload("link-1").await.unwrap_err().code,
        "PROFILE_LOCKED"
    );
    assert_eq!(
        store
            .query_history(Default::default())
            .await
            .unwrap_err()
            .code,
        "PROFILE_LOCKED"
    );
    assert_eq!(
        store.export_history().await.unwrap_err().code,
        "PROFILE_LOCKED"
    );
    assert_eq!(
        store
            .import_history("{\"format\":\"clipboard-manager-history\",\"items\":[]}")
            .await
            .unwrap_err()
            .code,
        "PROFILE_LOCKED"
    );
    assert_eq!(
        store
            .transact(vec![HistoryCommand::Put(item("locked", "secret"))])
            .await
            .unwrap_err()
            .code,
        "PROFILE_LOCKED"
    );
    let frozen = read_json(fixture("encrypted-profile/host-sealed.json"));
    let name = frozen["name"].as_str().unwrap();
    assert_eq!(
        crypto
            .open_sealed_mailbox(
                &fs::read(temp.path().join("mailbox/incoming").join(name)).unwrap()
            )
            .await
            .unwrap(),
        frozen["operation"]
    );
    let operation: SyncOperation = serde_json::from_value(vector["operation"].clone()).unwrap();
    let id = store
        .persist_mailbox_operation(&operation, MailboxNamespace::Incoming)
        .await
        .unwrap();
    let envelope = fs::read(
        store
            .layout()
            .mailbox_record(MailboxNamespace::Incoming, &id),
    )
    .unwrap();
    let raw = String::from_utf8(envelope.clone()).unwrap();
    assert!(!raw.contains("link-1"));
    assert_eq!(
        crypto
            .decode_mailbox::<SyncOperation>(&envelope, MailboxRecordType::Operation, Some(&id))
            .await
            .unwrap(),
        operation
    );
    store
        .persist_mailbox_acknowledgement("browser", &Default::default())
        .await
        .unwrap();
    assert!(crypto.unlock_with_passphrase(PASSPHRASE).await.is_success());
    store.open().await.unwrap();
}
#[tokio::test]
async fn plain_to_encrypted_clean_cutover_preserves_history_and_removes_every_plain_file() {
    let temp = tempfile::tempdir().unwrap();
    copy_tree(&fixture("plain-profile/profile"), temp.path());
    let store = support::store(temp.path()).await;
    let before = store.get_catalog().await.unwrap();
    let expected_payload = store.get_payload("link-1").await.unwrap();
    let operations = store
        .export_operations(Default::default(), None)
        .await
        .unwrap();
    store
        .enable_encryption(
            PASSPHRASE,
            RECOVERY,
            Arc::new(FixtureKeyStore),
            Arc::new(Entropy::new(1)),
        )
        .await
        .unwrap();
    assert!(store.crypto().is_encrypted());
    assert_eq!(store.get_catalog().await.unwrap(), before);
    assert_eq!(store.get_payload("link-1").await.unwrap(), expected_payload);
    assert_eq!(
        store
            .export_operations(Default::default(), None)
            .await
            .unwrap()
            .len(),
        operations.len()
    );
    for (path, bytes) in file_bytes(temp.path()) {
        let text = String::from_utf8_lossy(&bytes);
        assert!(
            !text.contains("https://example.com/article"),
            "plaintext object remains in {}",
            path.display()
        );
        assert!(
            !path.to_string_lossy().contains("link-1"),
            "encrypted names must hide object ids"
        );
    }
    store.close().await.unwrap();
    let reopened = support::store(temp.path()).await;
    assert_eq!(reopened.get_catalog().await.unwrap(), before);
    assert_eq!(
        reopened.get_payload("link-1").await.unwrap(),
        expected_payload
    );
}
#[tokio::test]
async fn rust_migration_failpoints_follow_manifest_only_cutover_and_are_recoverable() {
    for point in [
        FailPoint::EncryptionAfterStage,
        FailPoint::EncryptionBeforeManifest,
        FailPoint::EncryptionAfterManifest,
        FailPoint::EncryptionAfterCleanup,
    ] {
        let temp = tempfile::tempdir().unwrap();
        copy_tree(&fixture("plain-profile/profile"), temp.path());
        let crypto = load_crypto(temp.path(), true).await;
        let store =
            FileHistoryStore::new(options(temp.path(), crypto).with_fail_point(point)).unwrap();
        let before = store.get_catalog().await.unwrap();
        assert!(
            store
                .enable_encryption(
                    PASSPHRASE,
                    RECOVERY,
                    Arc::new(FixtureKeyStore),
                    Arc::new(Entropy::new(1))
                )
                .await
                .is_err()
        );
        store.close().await.unwrap();
        recover_encryption_migration(temp.path()).unwrap();
        let reopened = support::store(temp.path()).await;
        assert_eq!(
            reopened.crypto().is_encrypted(),
            matches!(
                point,
                FailPoint::EncryptionAfterManifest | FailPoint::EncryptionAfterCleanup
            )
        );
        assert_eq!(reopened.get_catalog().await.unwrap(), before);
    }
}
#[tokio::test]
async fn rotation_rewraps_only_manifest_and_reset_uses_recovery_key() {
    let temp = tempfile::tempdir().unwrap();
    copy_tree(&fixture("encrypted-profile/profile"), temp.path());
    let store = support::store(temp.path()).await;
    store.open().await.unwrap();
    let before = file_bytes(temp.path());
    store
        .rotate_passphrase(PASSPHRASE, "replacement synthetic passphrase")
        .await
        .unwrap();
    for (path, bytes) in &before {
        if path != std::path::Path::new("manifest.json") {
            assert_eq!(&fs::read(temp.path().join(path)).unwrap(), bytes);
        }
    }
    store.crypto().lock();
    assert!(
        !store
            .crypto()
            .unlock_with_passphrase(PASSPHRASE)
            .await
            .is_success()
    );
    assert!(
        store
            .crypto()
            .unlock_with_passphrase("replacement synthetic passphrase")
            .await
            .is_success()
    );
    store
        .reset_passphrase(RECOVERY, "reset synthetic passphrase")
        .await
        .unwrap();
    store.crypto().lock();
    assert!(
        store
            .crypto()
            .unlock_with_passphrase("reset synthetic passphrase")
            .await
            .is_success()
    );
}
#[tokio::test]
async fn all_rotation_failpoints_preserve_durable_old_or_new_metadata() {
    for point in [
        FailPoint::RotationBeforeWrap,
        FailPoint::RotationManifest,
        FailPoint::RotationAfterManifest,
    ] {
        let temp = tempfile::tempdir().unwrap();
        copy_tree(&fixture("encrypted-profile/profile"), temp.path());
        let crypto = load_crypto(temp.path(), true).await;
        let store =
            FileHistoryStore::new(options(temp.path(), crypto).with_fail_point(point)).unwrap();
        assert!(
            store
                .rotate_passphrase(PASSPHRASE, "replacement synthetic passphrase")
                .await
                .is_err()
        );
        let metadata = desktop_store::load_crypto_profile_metadata_from_manifest(&read_json(
            temp.path().join("manifest.json"),
        ))
        .unwrap();
        let loaded = ProfileCrypto::load(
            metadata,
            Arc::new(FixtureKeyStore),
            Arc::new(Entropy::new(200)),
        )
        .unwrap();
        let expected = if point == FailPoint::RotationAfterManifest {
            "replacement synthetic passphrase"
        } else {
            PASSPHRASE
        };
        assert!(loaded.unlock_with_passphrase(expected).await.is_success());
    }
}
