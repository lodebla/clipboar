mod support;
use async_trait::async_trait;
use desktop_contracts::{ports::HistoryStore, *};
use desktop_crypto::{MailboxRecordType, ProfileCrypto};
use desktop_store::{
    FailPoint, FileHistoryStore,
    mailbox::{self, DrainPoint, IncomingRecordKind, MailboxDrainTarget, MailboxNamespace, MailboxStorage},
};
use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Command, Stdio},
    sync::Arc,
};
use support::*;

fn pause_at_crash_boundary() {
    println!("CRASH_BOUNDARY");
    std::io::stdout().flush().unwrap();
    loop {
        std::thread::park();
    }
}

fn kill_child_at(test: &str, root: &Path, point: &str, operation: &str) {
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", test, "--nocapture"])
        .env("DESKTOP_STORE_CRASH_ROOT", root)
        .env("DESKTOP_STORE_CRASH_POINT", point)
        .env("DESKTOP_STORE_CRASH_OPERATION", operation)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap());
    let mut observed = false;
    let mut line = String::new();
    while output.read_line(&mut line).unwrap() != 0 {
        if line.contains("CRASH_BOUNDARY") {
            observed = true;
            break;
        }
        line.clear();
    }
    if !observed {
        let failure = child.wait_with_output().unwrap();
        panic!("Child failed before {point}: {}", String::from_utf8_lossy(&failure.stderr));
    }
    child.kill().unwrap();
    let status = child.wait().unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        assert_eq!(status.signal(), Some(9), "the store process must be SIGKILLed at {point}");
    }
    #[cfg(not(unix))]
    assert!(!status.success(), "the store process must be forcefully terminated at {point}");

}
async fn assert_current_generation_is_committed(store: &FileHistoryStore, root: &Path) {
    let current = fs::read_to_string(root.join("CURRENT")).unwrap();
    let generation = current.trim();
    let marker = read_json(store.layout().generation(generation).commit);
    assert_eq!(marker["generation"], generation);
    assert_eq!(
        marker["revision"].as_f64(),
        Some(store.get_catalog().await.unwrap().revision),
        "CURRENT must select the generation whose COMMITTED marker matches the visible catalog"
    );
}

fn mailbox_operation(index: usize) -> SyncOperation {
    let id = format!("crash-item-{index}");
    let actor = "browser-crash";
    SyncOperation::parse(json!({
        "schemaVersion": 1,
        "operationId": format!("crash-operation-{index}"),
        "actorId": actor,
        "clock": { "wallTime": 100 + index, "counter": 0, "actorId": actor },
        "kind": "clip-upsert",
        "targetId": id,
        "encryptedBody": { "mode": "none", "body": { "item": {
            "id": id,
            "timestamp": 100 + index,
            "type": "text",
            "content": format!("crash-content-{index}"),
            "isPinned": false,
            "source": "extension"
        } } }
    }))
    .unwrap()
}

struct ProcessMailboxTarget {
    store: Arc<FileHistoryStore>,
    crash_at: Option<DrainPoint>,
}

#[async_trait]
impl MailboxDrainTarget for ProcessMailboxTarget {
    async fn decode_envelope(&self, bytes: &[u8], storage_id: &str) -> DesktopResult<Value> {
        if self.store.crypto().is_encrypted() {
            self.store
                .crypto()
                .decode_mailbox(bytes, MailboxRecordType::Operation, Some(storage_id))
                .await
        } else {
            clipboard_manager_host::json::parse(bytes)
                .map_err(|_| DesktopError::invalid("Invalid mailbox JSON"))
        }
    }

    async fn open_sealed(&self, bytes: &[u8]) -> DesktopResult<Value> {
        self.store.crypto().open_sealed_mailbox(bytes).await
    }

    async fn apply(&self, operations: Vec<SyncOperation>) -> DesktopResult<()> {
        self.store.apply_operations(operations).await.map(|_| ())
    }

    async fn acknowledge(&self, actor_id: &str, vector: RevisionVector) -> DesktopResult<()> {
        self.store
            .persist_mailbox_acknowledgement(actor_id, &vector)
            .await
            .map(|_| ())
    }

    fn on_drain_point(&self, point: DrainPoint) {
        if self.crash_at == Some(point) {
            pause_at_crash_boundary();
        }
    }
}

async fn pending_mailbox_operations(
    store: &FileHistoryStore,
    root: &Path,
) -> Vec<SyncOperation> {
    let mut operations = Vec::new();
    for record in mailbox::list_incoming_records(root).unwrap() {
        let bytes = fs::read(&record.file).unwrap();
        let value = match record.kind {
            IncomingRecordKind::Sealed => store.crypto().open_sealed_mailbox(&bytes).await.unwrap(),
            IncomingRecordKind::Envelope => {
                let id = record.file.file_stem().unwrap().to_str().unwrap();
                store.crypto()
                    .decode_mailbox::<Value>(&bytes, MailboxRecordType::Operation, Some(id))
                    .await
                    .unwrap()
            }
            IncomingRecordKind::Plain => clipboard_manager_host::json::parse(&bytes).unwrap(),
        };
        operations.push(SyncOperation::parse(value).unwrap());
    }
    operations
}
/// Child entrypoint: the parent kills this process at an observed public failpoint,
/// without unwinding destructors or manufacturing a crash journal.
#[test]
fn crash_child() {
    let Some(root) = std::env::var_os("DESKTOP_STORE_CRASH_ROOT") else {
        return;
    };
    let point = std::env::var("DESKTOP_STORE_CRASH_POINT").unwrap();
    let operation = std::env::var("DESKTOP_STORE_CRASH_OPERATION").unwrap_or_else(|_| "store".into());
    let selected = FailPoint::ALL
        .into_iter()
        .find(|p| p.as_str() == point)
        .unwrap();
    let runtime = tokio::runtime::Runtime::new().unwrap();
    runtime.block_on(async {
        let root = std::path::PathBuf::from(root);
        let crypto = load_crypto(&root, true).await;
        let callback = Arc::new(move |point: FailPoint| {
            if point == selected {
                pause_at_crash_boundary();
            }
        });
        let store =
            FileHistoryStore::new(options(&root, crypto).with_fail_point_callback(callback))
                .unwrap();
        if selected == FailPoint::RecoveryRepair {
            store.open().await.unwrap();
        } else if selected.as_str().starts_with("rotation-") {
            if operation == "reset" {
                store.reset_passphrase(RECOVERY, "process reset replacement passphrase").await.unwrap();
            } else {
                store.rotate_passphrase(PASSPHRASE, "process replacement passphrase").await.unwrap();
            }
        } else if selected.as_str().starts_with("encryption-") {
            store
                .enable_encryption(
                    PASSPHRASE,
                    RECOVERY,
                    Arc::new(FixtureKeyStore),
                    Arc::new(Entropy::new(1)),
                )
                .await
                .unwrap();
        } else {
            store
                .transact(vec![HistoryCommand::SetPinned {
                    id: "link-1".into(),
                    pinned: true,
                }])
                .await
                .unwrap();
        }
        panic!("Requested crash boundary was not reached");
    });
}
#[tokio::test]
async fn crash_real_process_sigkill_at_every_store_failpoint_preserves_current_visibility() {
    for point in FailPoint::ALL {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("profile");
        let rotation = point.as_str().starts_with("rotation-");
        let migration = point.as_str().starts_with("encryption-");
        let recovery = point == FailPoint::RecoveryRepair;
        let published = !rotation
            && !migration
            && !recovery
            && matches!(
                point,
                FailPoint::AfterCurrentPublication
                    | FailPoint::JournalCleanup
                    | FailPoint::AfterJournalCleanup
                    | FailPoint::BeforeRetention
                    | FailPoint::AfterRetention
            );
        let source = if rotation {
            "encrypted-profile/profile"
        } else if recovery {
            "plain-profile/crashes/invalid-current/profile"
        } else {
            "plain-profile/profile"
        };
        copy_tree(&fixture(source), &root);
        let original_current = fs::read_to_string(root.join("CURRENT")).unwrap_or_default();
        let expected = read_json(fixture(if rotation {
            "encrypted-profile/expected.json"
        } else if recovery {
            "plain-profile/crashes/invalid-current/expected.json"
        } else {
            "plain-profile/expected.json"
        }));
        kill_child_at("crash_child", &root, point.as_str(), "store");
        if rotation {
            assert_eq!(
                fs::read_to_string(root.join("CURRENT")).unwrap(),
                original_current,
                "passphrase rotation must not publish another history generation"
            );
        }
        if !rotation && !migration && !recovery {
            let current = fs::read_to_string(root.join("CURRENT")).unwrap();
            if published {
                assert_ne!(current.trim(), original_current.trim(), "{} must publish CURRENT", point.as_str());
            } else {
                assert_eq!(current.trim(), original_current.trim(), "{} must leave CURRENT unchanged", point.as_str());
            }
        }
        if point == FailPoint::BeforeRetention {
            assert!(root.join("generations/generation-8").exists());
        } else if point == FailPoint::AfterRetention {
            assert!(!root.join("generations/generation-8").exists());
        }
        desktop_store::migration::recover_encryption_migration(&root).unwrap();
        let metadata = desktop_store::load_crypto_profile_metadata_from_manifest(&read_json(
            root.join("manifest.json"),
        ))
        .unwrap();
        let crypto = Arc::new(
            ProfileCrypto::load(
                metadata,
                Arc::new(FixtureKeyStore),
                Arc::new(Entropy::new(200)),
            )
            .unwrap(),
        );
        if crypto.is_encrypted() {
            assert!(
                crypto
                    .unlock_with_passphrase(if point == FailPoint::RotationAfterManifest {
                        "process replacement passphrase"
                    } else {
                        PASSPHRASE
                    })
                    .await
                    .is_success()
            );
        }
        let store = FileHistoryStore::new(options(&root, crypto)).unwrap();
        let catalog = store.get_catalog().await.unwrap();
        assert_current_generation_is_committed(&store, &root).await;
        assert_eq!(
            catalog.revision,
            expected["catalog"]["revision"].as_f64().unwrap() + if published { 1.0 } else { 0.0 },
            "{}",
            point.as_str()
        );
        if published {
            assert!(
                catalog
                    .entries
                    .iter()
                    .find(|e| e.id == "link-1")
                    .unwrap()
                    .is_pinned
            );
        } else {
            assert_eq!(model(catalog).unwrap(), expected["catalog"]);
        }
        if migration {
            assert_eq!(
                store.crypto().is_encrypted(),
                matches!(
                    point,
                    FailPoint::EncryptionAfterManifest | FailPoint::EncryptionAfterCleanup
                )
            );
        }
    }
}

#[tokio::test]
async fn crash_real_process_reset_sigkill_preserves_old_or_new_passphrase_and_recovery_key() {
    for (point, committed) in [
        (FailPoint::RotationBeforeWrap, false),
        (FailPoint::RotationManifest, false),
        (FailPoint::RotationAfterManifest, true),
    ] {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path().join("profile");
        copy_tree(&fixture("encrypted-profile/profile"), &root);
        let initial_current = fs::read_to_string(root.join("CURRENT")).unwrap();
        kill_child_at("crash_child", &root, point.as_str(), "reset");
        assert_eq!(fs::read_to_string(root.join("CURRENT")).unwrap(), initial_current);

        let metadata = desktop_store::load_crypto_profile_metadata_from_manifest(&read_json(
            root.join("manifest.json"),
        )).unwrap();
        let crypto = Arc::new(ProfileCrypto::load(
            metadata,
            Arc::new(FixtureKeyStore),
            Arc::new(Entropy::new(201)),
        ).unwrap());
        let expected = if committed {
            "process reset replacement passphrase"
        } else {
            PASSPHRASE
        };
        let wrong = if committed {
            PASSPHRASE
        } else {
            "process reset replacement passphrase"
        };
        assert!(crypto.unlock_with_passphrase(expected).await.is_success(), "{point:?}");
        crypto.lock();
        assert!(!crypto.unlock_with_passphrase(wrong).await.is_success(), "{point:?}");
        crypto.lock();
        assert!(crypto.unlock_with_recovery_key(RECOVERY).await.is_success(), "{point:?}");

        let store = FileHistoryStore::new(options(&root, crypto)).unwrap();
        let catalog = store.get_catalog().await.unwrap();
        assert_current_generation_is_committed(&store, &root).await;
        assert_eq!(model(catalog).unwrap(), read_json(fixture("encrypted-profile/expected.json"))["catalog"]);
    }
}

#[test]
fn crash_mailbox_child() {
    let Some(root) = std::env::var_os("DESKTOP_STORE_CRASH_ROOT") else {
        return;
    };
    let root = std::path::PathBuf::from(root);
    let point = std::env::var("DESKTOP_STORE_CRASH_POINT").unwrap();
    let crash_at = if point.ends_with("after-apply") {
        DrainPoint::AfterApply
    } else if point.ends_with("after-ack") {
        DrainPoint::AfterAck
    } else if point == "mailbox-mid-batch" {
        DrainPoint::MidBatch
    } else {
        panic!("Unknown mailbox crash point: {point}");
    };
    let runtime = tokio::runtime::Runtime::new().unwrap();
    runtime.block_on(async {
        let crypto = load_crypto(&root, true).await;
        let store = Arc::new(FileHistoryStore::new(options(&root, crypto)).unwrap());
        store.open().await.unwrap();
        let target = ProcessMailboxTarget { store, crash_at: Some(crash_at) };
        let batch_size = if crash_at == DrainPoint::MidBatch { 1 } else { 256 };
        let _ = mailbox::drain_mailbox(&root, &target, batch_size).await.unwrap();
        panic!("Requested mailbox crash boundary was not reached");
    });
}

#[tokio::test]
async fn crash_real_process_mailbox_sigkill_replays_without_duplicate_commits() {
    for point in [
        "mailbox-after-apply",
        "mailbox-after-ack",
        "mailbox-mid-batch",
        "encrypted-mailbox-after-apply",
        "encrypted-mailbox-after-ack",
    ] {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path().join("profile");
        let encrypted = point.starts_with("encrypted-");
        copy_tree(
            &fixture(if encrypted { "encrypted-profile/profile" } else { "plain-profile/profile" }),
            &root,
        );
        let crypto = load_crypto(&root, true).await;
        let store = Arc::new(FileHistoryStore::new(options(&root, crypto)).unwrap());
        store.open().await.unwrap();
        let original_revision = store.get_catalog().await.unwrap().revision;
        let expected_operations = if encrypted {
            pending_mailbox_operations(&store, &root).await
        } else {
            let count = if point == "mailbox-mid-batch" { 3 } else { 1 };
            let operations: Vec<_> = (1..=count).map(mailbox_operation).collect();
            for operation in &operations {
                store.persist_mailbox_operation(operation, MailboxNamespace::Incoming)
                    .await.unwrap();
            }
            operations
        };
        assert!(!expected_operations.is_empty());
        store.close().await.unwrap();
        drop(store);

        kill_child_at("crash_mailbox_child", &root, point, "mailbox");
        let crypto = load_crypto(&root, true).await;
        let store = Arc::new(FileHistoryStore::new(options(&root, crypto)).unwrap());
        store.open().await.unwrap();
        assert_current_generation_is_committed(&store, &root).await;
        let recovery = ProcessMailboxTarget { store: store.clone(), crash_at: None };
        mailbox::drain_mailbox(&root, &recovery, 1).await.unwrap();
        assert!(mailbox::list_incoming_records(&root).unwrap().is_empty(), "{point}");

        let catalog = store.get_catalog().await.unwrap();
        let first_export = store.export_operations(Default::default(), None).await.unwrap();
        for expected in &expected_operations {
            assert_eq!(
                first_export.iter().filter(|operation| operation.operation_id == expected.operation_id).count(),
                1,
                "{point}: {} must be applied once",
                expected.operation_id
            );
        }
        if !encrypted {
            for expected in &expected_operations {
                assert_eq!(
                    store.get_payload(&expected.target_id).await.unwrap().unwrap().content,
                    format!("crash-content-{}", expected.operation_id.rsplit('-').next().unwrap()),
                    "{point}: replay must retain each payload once"
                );
            }
            assert_eq!(
                catalog.revision,
                original_revision + expected_operations.len() as f64,
                "{point}: crash replay must not add another commit"
            );
        } else {
            assert!(catalog.revision >= original_revision);
        }
        let operation_ids: Vec<_> = first_export.iter().map(|operation| operation.operation_id.clone()).collect();
        let stable_revision = catalog.revision;
        let empty = mailbox::drain_mailbox(&root, &recovery, 1).await.unwrap();
        assert_eq!(empty.applied, 0);
        assert_eq!(store.get_catalog().await.unwrap().revision, stable_revision);
        assert_eq!(
            store.export_operations(Default::default(), None).await.unwrap()
                .iter().map(|operation| operation.operation_id.clone()).collect::<Vec<_>>(),
            operation_ids
        );
        assert_current_generation_is_committed(&store, &root).await;
    }
}
