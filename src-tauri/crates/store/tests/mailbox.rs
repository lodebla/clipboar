mod support;
use async_trait::async_trait;
use desktop_contracts::{ports::HistoryStore, *};
use desktop_crypto::MailboxRecordType;
use desktop_store::{
    FileHistoryStore,
    mailbox::{self, MailboxDrainTarget, MailboxNamespace, MailboxStorage},
};
use serde_json::{Value, json};
use std::{
    fs,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
use support::*;
struct DrainTarget {
    store: Arc<FileHistoryStore>,
    fail_ack: AtomicBool,
}
#[async_trait]
impl MailboxDrainTarget for DrainTarget {
    async fn decode_envelope(&self, bytes: &[u8], id: &str) -> DesktopResult<Value> {
        if self.store.crypto().is_encrypted() {
            self.store
                .crypto()
                .decode_mailbox(bytes, MailboxRecordType::Operation, Some(id))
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
    async fn acknowledge(&self, actor: &str, vector: RevisionVector) -> DesktopResult<()> {
        if self.fail_ack.swap(false, Ordering::SeqCst) {
            return Err(DesktopError::new(
                "IO",
                "injected durable acknowledgement failure",
            ));
        }
        self.store
            .persist_mailbox_acknowledgement(actor, &vector)
            .await
            .map(|_| ())
    }
}
fn operation() -> SyncOperation {
    SyncOperation::parse(json!({"schemaVersion":1,"operationId":"mailbox-pin","actorId":"remote-mailbox","clock":{"wallTime":NOW+50.0,"counter":0,"actorId":"remote-mailbox"},"kind":"pin-set","targetId":"link-1","encryptedBody":{"mode":"none","body":{"isPinned":true}}})).unwrap()
}
#[tokio::test]
async fn incoming_records_survive_failed_ack_then_replay_without_duplicate_commit() {
    let temp = tempfile::tempdir().unwrap();
    copy_tree(&fixture("plain-profile/profile"), temp.path());
    let store = Arc::new(support::store(temp.path()).await);
    store.open().await.unwrap();
    let before = store.get_catalog().await.unwrap().revision;
    store
        .persist_mailbox_operation(&operation(), MailboxNamespace::Incoming)
        .await
        .unwrap();
    let target = DrainTarget {
        store: store.clone(),
        fail_ack: AtomicBool::new(true),
    };
    let first = mailbox::drain_mailbox(temp.path(), &target, 256)
        .await
        .unwrap();
    assert_eq!(first.applied, 0);
    assert_eq!(first.deferred, 1);
    assert_eq!(store.get_catalog().await.unwrap().revision, before + 1.0);
    assert_eq!(
        mailbox::list_incoming_records(temp.path()).unwrap().len(),
        1
    );
    let second = mailbox::drain_mailbox(temp.path(), &target, 256)
        .await
        .unwrap();
    assert_eq!(second.applied, 1);
    assert_eq!(second.deferred, 0);
    assert_eq!(store.get_catalog().await.unwrap().revision, before + 1.0);
    assert!(
        mailbox::list_incoming_records(temp.path())
            .unwrap()
            .is_empty()
    );
    assert!(
        !fs::read_dir(store.layout().mailbox_ack.clone())
            .unwrap()
            .collect::<Vec<_>>()
            .is_empty()
    );
}
#[tokio::test]
async fn malformed_and_unsupported_records_are_quarantined_as_original_bytes() {
    let temp = tempfile::tempdir().unwrap();
    let store = Arc::new(plain_store(temp.path()));
    store.open().await.unwrap();
    let invalid = b"{not JSON}";
    let unsupported = b"{\"schemaVersion\":2}";
    fs::write(
        store.layout().mailbox_incoming.join("invalid.envelope"),
        invalid,
    )
    .unwrap();
    fs::write(
        store.layout().mailbox_incoming.join("unsupported.envelope"),
        unsupported,
    )
    .unwrap();
    let target = DrainTarget {
        store: store.clone(),
        fail_ack: AtomicBool::new(false),
    };
    let result = mailbox::drain_mailbox(temp.path(), &target, 256)
        .await
        .unwrap();
    assert_eq!(result.rejected, 2);
    assert_eq!(result.applied, 0);
    let bytes: Vec<_> = fs::read_dir(&store.layout().mailbox_dead_letter)
        .unwrap()
        .map(|e| fs::read(e.unwrap().path()).unwrap())
        .collect();
    assert!(bytes.contains(&invalid.to_vec()));
    assert!(bytes.contains(&unsupported.to_vec()));
    assert!(
        mailbox::list_incoming_records(temp.path())
            .unwrap()
            .is_empty()
    );
}
#[tokio::test]
async fn genuine_ts_locked_mailbox_and_sealed_host_delivery_apply_and_ack_once() {
    let temp = tempfile::tempdir().unwrap();
    copy_tree(&fixture("encrypted-profile/profile"), temp.path());
    let store = Arc::new(support::store(temp.path()).await);
    let target = DrainTarget {
        store: store.clone(),
        fail_ack: AtomicBool::new(false),
    };
    let before = store.get_catalog().await.unwrap().revision;
    let result = mailbox::drain_mailbox(temp.path(), &target, 256)
        .await
        .unwrap();
    assert_eq!(result.applied, 2);
    assert_eq!(result.rejected, 0);
    assert_eq!(result.deferred, 0);
    assert_eq!(store.get_catalog().await.unwrap().revision, before + 1.0);
    assert!(
        store
            .get_catalog()
            .await
            .unwrap()
            .entries
            .iter()
            .find(|e| e.id == "link-1")
            .unwrap()
            .is_pinned
    );
    assert!(
        mailbox::list_incoming_records(temp.path())
            .unwrap()
            .is_empty()
    );
}
#[test]
fn store_reuses_host_admission_lock_and_counts_only_non_symlink_incoming_files() {
    let temp = tempfile::tempdir().unwrap();
    let incoming = temp.path().join("mailbox/incoming/actor");
    fs::create_dir_all(&incoming).unwrap();
    fs::write(incoming.join("op.json"), b"abc").unwrap();
    assert_eq!(mailbox::incoming_mailbox_bytes(temp.path()).unwrap(), 3);
    let lock_root = temp.path().join("mailbox");
    let value = mailbox::with_admission_lock(&lock_root, || {
        assert!(lock_root.join(".admission.lock").exists());
        Ok(7)
    })
    .unwrap();
    assert_eq!(value, 7);
    assert!(!lock_root.join(".admission.lock").exists());
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(incoming.join("op.json"), incoming.join("alias.json")).unwrap();
        assert_eq!(mailbox::incoming_mailbox_bytes(temp.path()).unwrap(), 3);
    }
}
