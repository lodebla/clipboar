mod common;
use async_trait::async_trait;
use common::*;
use desktop_contracts::{
    DesktopError, DesktopResult, RevisionVector, SyncOperation,
    ports::{Clock, HistoryStore},
    surface_events::SurfaceSyncStatus,
    sync::SyncEnvelope,
};
use desktop_crypto::{ProfileCrypto, UnlockSecret, handoff, windows_key_store::UnavailableKeyStore};
use desktop_store::{
    FileHistoryStore,
    mailbox::{self, MailboxNamespace, MailboxStorage},
};
use desktop_sync::{DesktopSync, endpoint};
use serde_json::{Value, json};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};
use tokio::sync::Notify;

fn push(operation: &SyncOperation) -> Value {
    message(
        "PUSH_OPERATIONS",
        "native-push01",
        "operations",
        serde_json::to_value([operation]).unwrap(),
    )
}
fn pull() -> Value {
    json!({"protocolVersion":1,"id":"native-pull01","type":"PULL_OPERATIONS","since":{},"limit":256})
}

struct AdmissionGate {
    store: Arc<FileHistoryStore>,
    entered: Notify,
    release: Notify,
    calls: AtomicUsize,
    lock_held: AtomicBool,
    root: std::path::PathBuf,
}
#[async_trait]
impl MailboxStorage for AdmissionGate {
    async fn persist_mailbox_operation(
        &self,
        operation: &SyncOperation,
        namespace: MailboxNamespace,
    ) -> DesktopResult<String> {
        if self.calls.fetch_add(1, Ordering::SeqCst) == 0 {
            self.lock_held.store(
                self.root.join("mailbox/.admission.lock").is_file(),
                Ordering::SeqCst,
            );
            self.entered.notify_one();
            self.release.notified().await;
        }
        self.store
            .persist_mailbox_operation(operation, namespace)
            .await
    }
    async fn persist_mailbox_acknowledgement(
        &self,
        actor: &str,
        vector: &RevisionVector,
    ) -> DesktopResult<String> {
        self.store
            .persist_mailbox_acknowledgement(actor, vector)
            .await
    }
    async fn current_revision_vector(&self) -> DesktopResult<RevisionVector> {
        self.store.current_revision_vector().await
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn locked_mailbox_batch_admission_excludes_concurrent_desktop_and_native_writers() {
    let env = Environment::encrypted().await;
    let pairing = env.pairing();
    let browser = handoff::generate_identity_key_pair(env.entropy.as_ref()).unwrap();
    let (pairing_id, _) = pair(&pairing, &browser, "Chrome").await;
    let gate = Arc::new(AdmissionGate {
        store: env.store.clone(),
        entered: Notify::new(),
        release: Notify::new(),
        calls: AtomicUsize::new(0),
        lock_held: AtomicBool::new(false),
        root: env.root.clone(),
    });
    let mut options = env.sync_options(Some(pairing));
    options.mailbox = gate.clone();
    let service = DesktopSync::start(options).await.unwrap();
    service.drain_mailbox().await.unwrap();
    let mut peers = Vec::new();
    for index in 0..2 {
        let mut peer = LinkPeer::for_config(&env.config).await;
        let session = handoff::create_key_session_request(
            "fixture-profile",
            &pairing_id,
            &browser.private_key,
            env.entropy.as_ref(),
        )
        .unwrap();
        let response = peer
            .request(
                &format!("quota-key-{index:02}"),
                env.clock.now_ms() + 1000.0,
                message(
                    "OPEN_KEY_SESSION",
                    "quota-key001",
                    "session",
                    serde_json::to_value(session.request).unwrap(),
                ),
            )
            .await;
        assert_eq!(response["type"], "OPEN_KEY_SESSION");
        peers.push(peer);
    }
    let mut operation = fixture_operation();
    let SyncEnvelope::Plain { body } = &mut operation.encrypted_body else {
        unreachable!()
    };
    body["item"]["content"] = "x".repeat(64 * 1024).into();
    operation.encrypted_body = env
        .crypto
        .encrypt_sync_body(operation.kind, &operation.target_id, body)
        .await
        .unwrap();
    let bytes = clipboard_manager_host::json::bytes(&serde_json::to_value(&operation).unwrap());
    let estimate = std::str::from_utf8(&bytes).unwrap().encode_utf16().count() as u64 * 2 + 1024;
    env.crypto.lock();
    let reserve = env.root.join("mailbox/incoming/quota.reserve");
    std::fs::File::create(&reserve)
        .unwrap()
        .set_len(endpoint::MAILBOX_QUOTA_BYTES - estimate)
        .unwrap();
    let mut first = peers.remove(0);
    let deadline = env.clock.now_ms() + 1000.0;
    let first_push = push(&operation);
    let first =
        tokio::spawn(async move { first.request("quota-first01", deadline, first_push).await });
    gate.entered.notified().await;
    let descriptor = endpoint::read_desktop_endpoint(&env.config).unwrap();
    let mut native_operation = operation.clone();
    native_operation.operation_id = "quota-native-op".into();
    let host_started = Arc::new(Notify::new());
    let started = host_started.clone();
    let host = tokio::task::spawn_blocking(move || {
        started.notify_one();
        mailbox::write_incoming_operations(&descriptor, &[native_operation])
    });
    host_started.notified().await;
    let mut second = peers.remove(0);
    operation.operation_id = "quota-second-op".into();
    let second = tokio::spawn(async move {
        second
            .request("quota-second1", deadline, push(&operation))
            .await
    });
    let admitted_concurrently = tokio::time::timeout(
        std::time::Duration::from_millis(250),
        wait_until(|| gate.calls.load(Ordering::SeqCst) > 1 || host.is_finished()),
    )
    .await
    .is_ok();
    gate.release.notify_one();
    let first = first.await.unwrap();
    let second = second.await.unwrap();
    let host = host.await.unwrap();
    service.stop().await.unwrap();
    assert!(
        gate.lock_held.load(Ordering::SeqCst),
        "publication must hold the host lock"
    );
    assert!(
        !admitted_concurrently,
        "another writer bypassed whole-batch admission"
    );
    assert_eq!(first["type"], "ACK");
    assert_eq!(second["error"]["code"], "MAILBOX_FULL");
    assert_eq!(host.unwrap_err().code, "MAILBOX_FULL");
    assert!(mailbox::incoming_mailbox_bytes(&env.root).unwrap() <= endpoint::MAILBOX_QUOTA_BYTES);
    env.store.close().await.unwrap();
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn authenticated_push_pull_ack_and_duplicate_delivery_use_the_real_history_store() {
    let env = Environment::plain().await;
    let statuses = Arc::new(Mutex::new(Vec::new()));
    let recorded = statuses.clone();
    let mut options = env.sync_options(None);
    options.on_status = Some(Arc::new(move |status| {
        recorded.lock().unwrap().push(status)
    }));
    let service = DesktopSync::start(options).await.unwrap();
    assert_eq!(service.status(), SurfaceSyncStatus::Offline);
    let mut peer = LinkPeer::for_config(&env.config).await;
    wait_until(|| service.status() == SurfaceSyncStatus::Live).await;
    let operation = fixture_operation();
    let ack = peer
        .request(
            "push-live-01",
            env.clock.now_ms() + 1000.0,
            push(&operation),
        )
        .await;
    assert_eq!(ack["type"], "ACK");
    assert_eq!(ack["ack"]["operationIds"], json!([operation.operation_id]));
    assert_eq!(ack["ack"]["vector"]["browser-fixture"]["wallTime"], 42);
    assert_eq!(
        env.store
            .get_payload(&operation.target_id)
            .await
            .unwrap()
            .unwrap()
            .content,
        "Fixture è 😀"
    );
    let revision = env.store.get_catalog().await.unwrap().revision;
    let ack_again = peer
        .request(
            "push-replay1",
            env.clock.now_ms() + 1000.0,
            push(&operation),
        )
        .await;
    assert_eq!(ack_again["type"], "ACK");
    assert_eq!(env.store.get_catalog().await.unwrap().revision, revision);
    assert_eq!(
        env.store
            .export_operations(RevisionVector::new(), None)
            .await
            .unwrap()
            .len(),
        1
    );
    let pulled = peer
        .request("pull-live-01", env.clock.now_ms() + 1000.0, pull())
        .await;
    assert_eq!(pulled["type"], "PUSH_OPERATIONS");
    assert_eq!(
        pulled["operations"][0]["operationId"],
        operation.operation_id
    );
    let status = peer.request("ack-live-001", env.clock.now_ms() + 1000.0, json!({"protocolVersion":1,"id":"native-ack01","type":"ACK","ack":{"actorId":"browser-fixture","vector":ack["ack"]["vector"]}})).await;
    assert_eq!(status["type"], "STATUS");
    drop(peer);
    wait_until(|| service.status() == SurfaceSyncStatus::Offline).await;
    service.stop().await.unwrap();
    service.stop().await.unwrap();
    assert_eq!(
        *statuses.lock().unwrap(),
        vec![SurfaceSyncStatus::Live, SurfaceSyncStatus::Offline]
    );
    env.store.close().await.unwrap();
}

struct AckGate {
    store: Arc<FileHistoryStore>,
    fail: AtomicBool,
}
#[async_trait]
impl MailboxStorage for AckGate {
    async fn persist_mailbox_operation(
        &self,
        operation: &SyncOperation,
        namespace: MailboxNamespace,
    ) -> DesktopResult<String> {
        self.store
            .persist_mailbox_operation(operation, namespace)
            .await
    }
    async fn persist_mailbox_acknowledgement(
        &self,
        actor: &str,
        vector: &RevisionVector,
    ) -> DesktopResult<String> {
        if self.fail.load(Ordering::Acquire) {
            return Err(DesktopError::new(
                "IO",
                "Injected acknowledgement publication failure",
            ));
        }
        self.store
            .persist_mailbox_acknowledgement(actor, vector)
            .await
    }
    async fn current_revision_vector(&self) -> DesktopResult<RevisionVector> {
        self.store.current_revision_vector().await
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn live_commit_is_durable_before_ack_and_resend_repairs_an_ack_publication_failure() {
    let env = Environment::plain().await;
    let gate = Arc::new(AckGate {
        store: env.store.clone(),
        fail: AtomicBool::new(true),
    });
    let mut options = env.sync_options(None);
    options.mailbox = gate.clone();
    let service = DesktopSync::start(options).await.unwrap();
    let mut peer = LinkPeer::for_config(&env.config).await;
    let operation = fixture_operation();
    assert_eq!(
        peer.request(
            "push-noack-1",
            env.clock.now_ms() + 1000.0,
            push(&operation)
        )
        .await["error"]["code"],
        "INTERNAL"
    );
    assert!(
        env.store
            .get_payload(&operation.target_id)
            .await
            .unwrap()
            .is_some()
    );
    let revision = env.store.get_catalog().await.unwrap().revision;
    gate.fail.store(false, Ordering::Release);
    assert_eq!(
        peer.request(
            "push-resend1",
            env.clock.now_ms() + 1000.0,
            push(&operation)
        )
        .await["type"],
        "ACK"
    );
    assert_eq!(env.store.get_catalog().await.unwrap().revision, revision);
    service.stop().await.unwrap();
    env.store.close().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn plain_mailbox_records_are_applied_acknowledged_and_deleted_only_after_durable_ack() {
    let env = Environment::plain().await;
    let gate = Arc::new(AckGate {
        store: env.store.clone(),
        fail: AtomicBool::new(true),
    });
    let mut options = env.sync_options(None);
    options.mailbox = gate.clone();
    let service = DesktopSync::start(options).await.unwrap();
    service.drain_mailbox().await.unwrap();
    let operation = fixture_operation();
    env.store
        .persist_mailbox_operation(&operation, MailboxNamespace::Incoming)
        .await
        .unwrap();
    let failed = service.drain_mailbox().await.unwrap();
    assert_eq!(failed.deferred, 1);
    assert_eq!(mailbox::list_incoming_records(&env.root).unwrap().len(), 1);
    assert!(
        env.store
            .get_payload(&operation.target_id)
            .await
            .unwrap()
            .is_some()
    );
    let revision = env.store.get_catalog().await.unwrap().revision;
    gate.fail.store(false, Ordering::Release);
    let repaired = service.drain_mailbox().await.unwrap();
    assert_eq!(repaired.applied, 1);
    assert_eq!(repaired.deferred, 0);
    assert!(
        mailbox::list_incoming_records(&env.root)
            .unwrap()
            .is_empty()
    );
    assert_eq!(env.store.get_catalog().await.unwrap().revision, revision);
    assert_eq!(
        env.store.current_revision_vector().await.unwrap()["browser-fixture"].wall_time,
        42.0
    );
    service.stop().await.unwrap();
    env.store.close().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn host_mailbox_writes_deduplicate_and_concurrent_drains_do_not_double_apply() {
    let env = Environment::plain().await;
    let service = env.sync(None).await;
    service.drain_mailbox().await.unwrap();
    let descriptor = endpoint::read_desktop_endpoint(&env.config).unwrap();
    let operation = fixture_operation();
    mailbox::write_incoming_operations(&descriptor, std::slice::from_ref(&operation)).unwrap();
    mailbox::write_incoming_operations(&descriptor, std::slice::from_ref(&operation)).unwrap();
    assert_eq!(mailbox::list_incoming_records(&env.root).unwrap().len(), 1);
    let (first, second) = tokio::join!(service.drain_mailbox(), service.drain_mailbox());
    let first = first.unwrap();
    let second = second.unwrap();
    // Overlapping callers share a result; a caller scheduled after completion
    // may legitimately see the now-empty mailbox instead.
    assert!(first.applied <= 1 && second.applied <= 1);
    assert!(first.applied + second.applied >= 1);
    assert_eq!(
        env.store
            .export_operations(RevisionVector::new(), None)
            .await
            .unwrap()
            .len(),
        1
    );
    service.stop().await.unwrap();
    env.store.close().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn encrypted_links_require_a_real_handoff_and_locked_pushes_drain_after_unlock() {
    let env = Environment::encrypted().await;
    let pairing = env.pairing();
    let browser = handoff::generate_identity_key_pair(env.entropy.as_ref()).unwrap();
    let (pairing_id, desktop_key) = pair(&pairing, &browser, "Chrome").await;
    let service = env.sync(Some(pairing.clone())).await;
    let mut peer = LinkPeer::for_config(&env.config).await;
    let mut operation = fixture_operation();
    let SyncEnvelope::Plain { body } = &operation.encrypted_body else {
        unreachable!()
    };
    operation.encrypted_body = env
        .crypto
        .encrypt_sync_body(operation.kind, &operation.target_id, body)
        .await
        .unwrap();
    assert_eq!(
        peer.request(
            "push-unbound",
            env.clock.now_ms() + 1000.0,
            push(&operation)
        )
        .await["error"]["code"],
        "NOT_PAIRED"
    );
    let session = handoff::create_key_session_request(
        "fixture-profile",
        &pairing_id,
        &browser.private_key,
        env.entropy.as_ref(),
    )
    .unwrap();
    let opened = peer
        .request(
            "key-session1",
            env.clock.now_ms() + 1000.0,
            message(
                "OPEN_KEY_SESSION",
                "native-key01",
                "session",
                serde_json::to_value(&session.request).unwrap(),
            ),
        )
        .await;
    assert_eq!(opened["type"], "OPEN_KEY_SESSION");
    let reply = serde_json::from_value(json!({"desktopEphemeralKey":opened["session"]["desktopEphemeralKey"],"wrappedKey":opened["session"]["wrappedKey"],"signature":opened["session"]["signature"],"expiresAt":opened["session"]["expiresAt"]})).unwrap();
    let key = handoff::open_key_session_reply(
        &session.request,
        &reply,
        &session.ephemeral_private_key,
        &desktop_key,
        env.clock.now_ms(),
    )
    .unwrap();
    assert_eq!(&*key, &*env.crypto.export_master_key().unwrap());
    env.crypto.lock();
    service.notify_lock_changed(true);
    let quota_file = env.root.join("mailbox/incoming/quota.reserve");
    std::fs::create_dir_all(quota_file.parent().unwrap()).unwrap();
    std::fs::File::create(&quota_file)
        .unwrap()
        .set_len(endpoint::MAILBOX_QUOTA_BYTES)
        .unwrap();
    assert_eq!(
        peer.request(
            "mailbox-full",
            env.clock.now_ms() + 1000.0,
            push(&operation)
        )
        .await["error"]["code"],
        "MAILBOX_FULL"
    );
    std::fs::remove_file(quota_file).unwrap();
    let ack = peer
        .request(
            "push-locked1",
            env.clock.now_ms() + 1000.0,
            push(&operation),
        )
        .await;
    assert_eq!(ack["type"], "ACK");
    assert_eq!(ack["ack"]["vector"], json!({}));
    let records = mailbox::list_incoming_records(&env.root).unwrap();
    assert_eq!(records.len(), 1);
    let bytes = std::fs::read(&records[0].file).unwrap();
    assert!(
        !bytes
            .windows("Fixture".len())
            .any(|part| part == b"Fixture")
    );
    // The offline native host stores a distinct X25519 .sealed representation.
    // Both it and the desktop mailbox envelope are opened before store dedup.
    mailbox::write_incoming_operations(
        &endpoint::read_desktop_endpoint(&env.config).unwrap(),
        &[operation.clone()],
    )
    .unwrap();
    assert_eq!(mailbox::list_incoming_records(&env.root).unwrap().len(), 2);
    assert_eq!(
        peer.request("pull-locked1", env.clock.now_ms() + 1000.0, pull())
            .await["error"]["code"],
        "PROFILE_LOCKED"
    );
    assert_eq!(service.drain_mailbox().await.unwrap().applied, 0);
    assert!(
        env.crypto
            .unlock(UnlockSecret::Passphrase("synthetic-passphrase"))
            .await
            .is_success()
    );
    service.notify_lock_changed(false);
    service.drain_mailbox().await.unwrap();
    assert_eq!(
        env.store
            .get_payload(&operation.target_id)
            .await
            .unwrap()
            .unwrap()
            .content,
        "Fixture è 😀"
    );
    assert!(
        mailbox::list_incoming_records(&env.root)
            .unwrap()
            .is_empty()
    );
    pairing.revoke(&pairing_id).await.unwrap();
    service.notify_pairing_revoked(&pairing_id);
    // Revocation is broadcast before close; consume an optional LOCK frame.
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            let mut byte = [0];
            if matches!(
                tokio::io::AsyncReadExt::read(&mut peer.stream, &mut byte).await,
                Ok(0) | Err(_)
            ) {
                break;
            }
        }
    })
    .await
    .unwrap();
    let mut reconnected = LinkPeer::for_config(&env.config).await;
    assert_eq!(
        reconnected
            .request(
                "push-revoked",
                env.clock.now_ms() + 1000.0,
                push(&operation)
            )
            .await["error"]["code"],
        "NOT_PAIRED"
    );
    service.stop().await.unwrap();
    env.store.close().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn invalid_mailbox_records_dead_letter_without_blocking_valid_operations() {
    let env = Environment::plain().await;
    let service = env.sync(None).await;
    service.drain_mailbox().await.unwrap();
    let directory = env.root.join("mailbox/incoming/browser-fixture");
    std::fs::create_dir_all(&directory).unwrap();
    std::fs::write(directory.join("invalid.json"), b"{bad json").unwrap();
    mailbox::write_incoming_operations(
        &endpoint::read_desktop_endpoint(&env.config).unwrap(),
        &[fixture_operation()],
    )
    .unwrap();
    let result = service.drain_mailbox().await.unwrap();
    assert_eq!(result.applied, 1);
    assert_eq!(result.rejected, 1);
    assert!(
        env.store
            .get_payload("fixture-clip")
            .await
            .unwrap()
            .is_some()
    );
    assert!(
        mailbox::list_incoming_records(&env.root)
            .unwrap()
            .is_empty()
    );
    service.stop().await.unwrap();
    env.store.close().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn publish_batches_committed_operations_and_stop_releases_endpoint() {
    let env = Environment::plain().await;
    let service = env.sync(None).await;
    let mut peer = LinkPeer::for_config(&env.config).await;
    wait_until(|| service.status() == SurfaceSyncStatus::Live).await;
    let operation = fixture_operation();
    let operations = (0..257)
        .map(|index| {
            let mut op = operation.clone();
            op.operation_id = format!("publish-{index}");
            op
        })
        .collect::<Vec<_>>();
    service.publish_operations(&operations);
    let first = peer.receive().await;
    let second = peer.receive().await;
    assert_eq!(
        first["message"]["operations"].as_array().unwrap().len(),
        256
    );
    assert_eq!(second["message"]["operations"].as_array().unwrap().len(), 1);
    let descriptor = endpoint::read_desktop_endpoint(&env.config).unwrap();
    service.stop().await.unwrap();
    #[cfg(unix)]
    assert!(!std::path::Path::new(&descriptor.endpoint).exists());
    assert_eq!(service.status(), SurfaceSyncStatus::Offline);
    env.store.close().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn restart_rotates_secret_and_startup_errors_are_visible_without_a_fake_live_link() {
    let env = Environment::plain().await;
    let first = env.sync(None).await;
    let first_secret = endpoint::read_link_secret(&env.config, &endpoint::NativeSecretProtector)
        .await
        .unwrap();
    first.stop().await.unwrap();
    let second = env.sync(None).await;
    let second_secret = endpoint::read_link_secret(&env.config, &endpoint::NativeSecretProtector)
        .await
        .unwrap();
    assert_ne!(&*first_secret, &*second_secret);
    second.stop().await.unwrap();
    std::fs::remove_dir_all(&env.config).unwrap();
    std::fs::write(&env.config, b"not a directory").unwrap();
    let failed = env.sync(None).await;
    assert_eq!(failed.status(), SurfaceSyncStatus::Error);
    failed.stop().await.unwrap();
    assert_eq!(failed.status(), SurfaceSyncStatus::Offline);
    env.store.close().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_start_withdraws_only_a_descriptor_published_for_another_mode() {
    let env = Environment::encrypted().await;
    let healthy = env.sync(None).await;
    let published = endpoint::read_desktop_endpoint(&env.config).unwrap();
    healthy.stop().await.unwrap();
    assert_eq!(published.profile_mode, "encrypted");

    // The same encrypted profile whose OS key store cannot unwrap the mailbox
    // key: startup fails before it can publish a fresh descriptor.
    let start_without_mailbox_key = || async {
        let mut options = env.sync_options(None);
        options.crypto = Arc::new(
            ProfileCrypto::load(env.crypto.metadata(), Arc::new(UnavailableKeyStore), env.entropy.clone())
                .unwrap(),
        );
        let failed = DesktopSync::start(options).await.unwrap();
        assert_eq!(failed.status(), SurfaceSyncStatus::Error);
        failed.stop().await.unwrap();
    };

    start_without_mailbox_key().await;
    let kept = endpoint::read_desktop_endpoint(&env.config)
        .expect("a same-mode descriptor keeps sealed offline delivery");
    assert_eq!(kept.mailbox_public_key, published.mailbox_public_key);

    let mut stale = published.clone();
    stale.profile_mode = "plain".into();
    stale.mailbox_public_key = None;
    endpoint::write_desktop_endpoint(&env.config, &stale).await.unwrap();
    start_without_mailbox_key().await;
    assert!(
        endpoint::read_desktop_endpoint(&env.config).is_none(),
        "a plain descriptor must not survive for an encrypted profile"
    );
    env.store.close().await.unwrap();
}
