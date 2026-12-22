mod common;
use clipboard_manager_host::protocol::{self, FrameReader};
use common::*;
use desktop_contracts::{
    DesktopError, RevisionVector, ports::HistoryStore, surface_events::SurfaceSyncStatus,
    sync::SyncEnvelope,
};
use desktop_store::mailbox;
use desktop_sync::{
    endpoint,
    local_link::{LinkSession, LocalIpcServer, LocalServerOptions, RequestHandler},
};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    io::Write,
    path::PathBuf,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        Arc, Mutex, mpsc,
        atomic::{AtomicUsize, Ordering},
    },
    thread::JoinHandle,
    time::{Duration, Instant},
};
use zeroize::Zeroizing;

struct NativeHost {
    child: Child,
    stdin: ChildStdin,
    messages: mpsc::Receiver<Value>,
    reader: Option<JoinHandle<()>>,
}
impl NativeHost {
    fn spawn(config: &std::path::Path) -> Self {
        let path = PathBuf::from(
            std::env::var_os("CLIPBOARD_NATIVE_HOST_BINARY")
                .expect("Set CLIPBOARD_NATIVE_HOST_BINARY to the parent-built native/host binary"),
        );
        assert!(
            path.is_absolute() && path.is_file(),
            "CLIPBOARD_NATIVE_HOST_BINARY must name an existing absolute binary path"
        );
        let mut child = Command::new(path)
            .env("CLIPBOARD_NATIVE_HOST_CONFIG_DIR", config)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("native/host binary must be executable");
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let (send, messages) = mpsc::channel();
        let reader = std::thread::spawn(move || {
            let mut frames = FrameReader::new(stdout, protocol::MAX_FRAME);
            while let Ok(Some(Ok(frame))) = frames.next_frame() {
                if send.send(frame).is_err() {
                    break;
                }
            }
        });
        Self {
            child,
            stdin,
            messages,
            reader: Some(reader),
        }
    }

    fn send(&mut self, message: Value) {
        for frame in protocol::split_message(&message, protocol::new_id)
            .expect("valid native message size")
        {
            self.stdin.write_all(&frame).expect("native host stdin open");
        }
        self.stdin.flush().unwrap();
    }

    fn reply(&self, request_id: &str) -> Value {
        let deadline = std::time::Instant::now() + Duration::from_secs(20);
        loop {
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            let message = self
                .messages
                .recv_timeout(remaining)
                .expect("native host must reply before the request deadline");
            if message["replyTo"] == request_id {
                return message;
            }
        }
    }

    fn wait_for(&self, predicate: impl Fn(&Value) -> bool) -> Value {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let message = self
                .messages
                .recv_timeout(remaining)
                .expect("native host must emit a matching protocol message before the deadline");
            if predicate(&message) {
                return message;
            }
        }
    }

    fn wait_quiet(&self, duration: Duration) {
        while self.messages.recv_timeout(duration).is_ok() {}
    }
}
impl Drop for NativeHost {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
    }
}

fn hello(id: &str) -> Value {
    json!({
        "protocolVersion": 1,
        "id": id,
        "type": "HELLO",
        "client": {"kind": "chrome"}
    })
}

fn push(id: &str, operation: &desktop_contracts::SyncOperation) -> Value {
    json!({
        "protocolVersion": 1,
        "id": id,
        "type": "PUSH_OPERATIONS",
        "operations": [operation]
    })
}

async fn offline_config(env: &Environment) {
    let bootstrap = env.sync(None).await;
    bootstrap.stop().await.unwrap();
}

struct ReplySequence {
    replies: Mutex<VecDeque<Value>>,
    calls: Arc<AtomicUsize>,
}

#[async_trait::async_trait]
impl RequestHandler for ReplySequence {
    async fn handle(&self, _request: Value, _session: LinkSession) -> desktop_contracts::DesktopResult<Value> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.replies
            .lock()
            .unwrap()
            .pop_front()
            .ok_or_else(|| DesktopError::new("INTERNAL", "No scripted reply remains"))
    }
}

struct HeldReply {
    request_seen: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
    reply: tokio::sync::Mutex<Option<tokio::sync::oneshot::Receiver<Value>>>,
}

#[async_trait::async_trait]
impl RequestHandler for HeldReply {
    async fn handle(&self, _request: Value, _session: LinkSession) -> desktop_contracts::DesktopResult<Value> {
        if let Some(request_seen) = self.request_seen.lock().unwrap().take() {
            let _ = request_seen.send(());
        }
        self.reply
            .lock()
            .await
            .take()
            .expect("one held response per test")
            .await
            .map_err(|_| DesktopError::new("INTERNAL", "Scripted response was released"))
    }
}

async fn peer_material(env: &Environment) -> (String, [u8; 32]) {
    offline_config(env).await;
    let descriptor = endpoint::read_desktop_endpoint(&env.config)
        .expect("bootstrap publishes the desktop endpoint");
    let secret = endpoint::read_link_secret(&env.config, &endpoint::NativeSecretProtector)
        .await
        .expect("bootstrap publishes the desktop-link secret");
    (
        descriptor.endpoint,
        secret
            .as_slice()
            .try_into()
            .expect("desktop-link secret is exactly 32 bytes"),
    )
}

async fn start_peer(
    env: &Environment,
    endpoint_path: &str,
    secret: [u8; 32],
    profile_mode: Arc<Mutex<&'static str>>,
    handler: Arc<dyn RequestHandler>,
) -> LocalIpcServer {
    LocalIpcServer::start(LocalServerOptions {
        endpoint: endpoint_path.to_owned(),
        secret: Zeroizing::new(secret),
        profile_mode: Arc::new(move || *profile_mode.lock().unwrap()),
        handler,
        clock: env.clock.clone(),
        entropy: env.entropy.clone(),
        ids: env.ids.clone(),
        on_sessions_changed: None,
    })
    .await
    .expect("scripted desktop peer starts on the published authenticated endpoint")
}

fn push_empty(id: &str) -> Value {
    json!({
        "protocolVersion": 1,
        "id": id,
        "type": "PUSH_OPERATIONS",
        "operations": []
    })
}

fn ack_reply(id: &str) -> Value {
    json!({
        "protocolVersion": 1,
        "id": id,
        "type": "ACK",
        "ack": { "actorId": "desktop-fixture", "vector": {}, "operationIds": [] }
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_binary_offline_plain_mailbox_drains_once_across_startup_and_restart() {
    let env = Environment::plain().await;
    offline_config(&env).await;

    let operation = fixture_operation();
    let mut host = NativeHost::spawn(&env.config);
    host.send(hello("hello-offline-1"));
    assert_eq!(host.reply("hello-offline-1")["status"]["desktop"], "offline");
    host.send(push("push-offline-1", &operation));
    assert_eq!(host.reply("push-offline-1")["type"], "ACK");
    host.send(push("push-offline-2", &operation));
    assert_eq!(host.reply("push-offline-2")["type"], "ACK");
    drop(host);

    let records = mailbox::list_incoming_records(&env.root).unwrap();
    assert_eq!(records.len(), 1);
    let first = env.sync(None).await;
    wait_until(|| mailbox::list_incoming_records(&env.root).unwrap().is_empty()).await;
    assert!(mailbox::list_incoming_records(&env.root).unwrap().is_empty());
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
    assert_eq!(
        env.store
            .export_operations(RevisionVector::new(), None)
            .await
            .unwrap()
            .len(),
        1
    );
    first.stop().await.unwrap();

    let restarted = env.sync(None).await;
    restarted.drain_mailbox().await.unwrap();
    assert_eq!(env.store.get_catalog().await.unwrap().revision, revision);
    assert_eq!(
        env.store
            .export_operations(RevisionVector::new(), None)
            .await
            .unwrap()
            .len(),
        1
    );
    restarted.stop().await.unwrap();
    env.store.close().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_binary_offline_encrypted_mailbox_seals_records_and_drains_once() {
    let env = Environment::encrypted().await;
    offline_config(&env).await;

    let mut operation = fixture_operation();
    let SyncEnvelope::Plain { body } = &operation.encrypted_body else {
        unreachable!()
    };
    operation.encrypted_body = env
        .crypto
        .encrypt_sync_body(operation.kind, &operation.target_id, body)
        .await
        .unwrap();
    let mut plaintext = fixture_operation();
    plaintext.operation_id = "operation-plaintext-in-encrypted".into();

    let mut host = NativeHost::spawn(&env.config);
    host.send(hello("hello-encrypted-offline"));
    assert_eq!(
        host.reply("hello-encrypted-offline")["status"]["profile"],
        "encrypted"
    );
    host.send(push("push-encrypted-plain", &plaintext));
    assert_eq!(
        host.reply("push-encrypted-plain")["error"]["code"],
        "PLAINTEXT_IN_ENCRYPTED_PROFILE"
    );
    host.send(push("push-encrypted-1", &operation));
    assert_eq!(host.reply("push-encrypted-1")["type"], "ACK");
    host.send(push("push-encrypted-2", &operation));
    assert_eq!(host.reply("push-encrypted-2")["type"], "ACK");
    drop(host);

    let records = mailbox::list_incoming_records(&env.root).unwrap();
    assert_eq!(records.len(), 1);
    let bytes = std::fs::read(&records[0].file).unwrap();
    for secret in [
        "Fixture è 😀",
        operation.operation_id.as_str(),
        operation.actor_id.as_str(),
        operation.target_id.as_str(),
    ] {
        assert!(!bytes.windows(secret.len()).any(|window| window == secret.as_bytes()));
    }

    let service = env.sync(None).await;
    wait_until(|| mailbox::list_incoming_records(&env.root).unwrap().is_empty()).await;
    assert!(mailbox::list_incoming_records(&env.root).unwrap().is_empty());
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
    assert_eq!(
        env.store
            .export_operations(RevisionVector::new(), None)
            .await
            .unwrap()
            .len(),
        1
    );
    service.stop().await.unwrap();

    let restarted = env.sync(None).await;
    restarted.drain_mailbox().await.unwrap();
    assert_eq!(env.store.get_catalog().await.unwrap().revision, revision);
    assert!(mailbox::list_incoming_records(&env.root).unwrap().is_empty());
    restarted.stop().await.unwrap();
    env.store.close().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_binary_reports_full_offline_mailbox_and_diagnostics_without_writing() {
    let env = Environment::plain().await;
    offline_config(&env).await;
    let mut descriptor = endpoint::read_desktop_endpoint(&env.config).unwrap();
    descriptor.quota = 1;
    endpoint::write_desktop_endpoint(&env.config, &descriptor)
        .await
        .unwrap();

    let mut host = NativeHost::spawn(&env.config);
    host.send(hello("hello-offline-quota"));
    assert_eq!(host.reply("hello-offline-quota")["status"]["desktop"], "offline");
    host.send(push("push-offline-quota", &fixture_operation()));
    assert_eq!(
        host.reply("push-offline-quota")["error"]["code"],
        "MAILBOX_FULL"
    );
    host.send(hello("hello-offline-full"));
    assert_eq!(host.reply("hello-offline-full")["status"]["mailbox"], "full");
    host.send(json!({
        "protocolVersion": 1,
        "id": "diagnostics-offline-full",
        "type": "DIAGNOSTICS"
    }));
    assert_eq!(
        host.reply("diagnostics-offline-full")["diagnostics"]["lastErrorCode"],
        "MAILBOX_FULL"
    );
    drop(host);
    assert!(mailbox::list_incoming_records(&env.root).unwrap().is_empty());
    env.store.close().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_binary_reports_authenticated_desktop_disconnect_as_retryable_error() {
    let env = Environment::plain().await;
    let service = env.sync(None).await;
    let mut host = NativeHost::spawn(&env.config);
    host.send(hello("hello-live-disconnect"));
    assert_eq!(
        host.reply("hello-live-disconnect")["status"]["desktop"],
        "live"
    );
    wait_until(|| service.status() == SurfaceSyncStatus::Live).await;

    service.stop().await.unwrap();
    host.send(json!({
        "protocolVersion": 1,
        "id": "pull-after-disconnect",
        "type": "PULL_OPERATIONS",
        "since": {},
        "limit": 1
    }));
    let error = host.reply("pull-after-disconnect");
    assert_eq!(error["error"]["code"], "DESKTOP_UNAVAILABLE");
    assert_eq!(error["error"]["retryable"], true);

    drop(host);
    env.store.close().await.unwrap();
}


#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_binary_rejects_malformed_and_wrong_type_authenticated_replies() {
    let env = Environment::plain().await;
    let (endpoint_path, secret) = peer_material(&env).await;
    let calls = Arc::new(AtomicUsize::new(0));
    let handler = Arc::new(ReplySequence {
        replies: Mutex::new(VecDeque::from([
            json!({
                "protocolVersion": 1,
                "id": "desktop-malformed",
                "type": "ACK",
                "ack": { "actorId": "desktop", "vector": "malformed", "operationIds": [] }
            }),
            json!({
                "protocolVersion": 1,
                "id": "desktop-wrong-type",
                "type": "STATUS",
                "status": {
                    "hostVersion": "9.9.9",
                    "desktop": "offline",
                    "mailbox": "full",
                    "profile": "encrypted"
                }
            }),
        ])),
        calls: calls.clone(),
    });
    let peer = start_peer(
        &env,
        &endpoint_path,
        secret,
        Arc::new(Mutex::new("plain")),
        handler,
    )
    .await;
    let mut host = NativeHost::spawn(&env.config);
    host.send(hello("hello-scripted-replies"));
    assert_eq!(host.reply("hello-scripted-replies")["status"]["desktop"], "live");

    for request_id in ["push-malformed-reply", "push-wrong-type-reply"] {
        host.send(push_empty(request_id));
        let reply = host.reply(request_id);
        assert_eq!(reply["type"], "ERROR");
        assert_eq!(reply["replyTo"], request_id);
        assert_eq!(reply["error"]["code"], "INTERNAL");
        assert_eq!(reply["error"]["retryable"], true);
    }
    assert_eq!(calls.load(Ordering::SeqCst), 2);

    peer.close().await.unwrap();
    drop(host);
    env.store.close().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_binary_normalizes_desktop_events_and_errors_without_forwarding_diagnostics() {
    let env = Environment::plain().await;
    let (endpoint_path, secret) = peer_material(&env).await;
    let calls = Arc::new(AtomicUsize::new(0));
    let handler = Arc::new(ReplySequence {
        replies: Mutex::new(VecDeque::from([json!({
            "protocolVersion": 1,
            "id": "desktop-error",
            "type": "ERROR",
            "error": {
                "code": "MAILBOX_FULL",
                "message": "secret text leaked in a message",
                "retryable": false
            }
        })])),
        calls: calls.clone(),
    });
    let peer = start_peer(
        &env,
        &endpoint_path,
        secret,
        Arc::new(Mutex::new("plain")),
        handler,
    )
    .await;
    let mut host = NativeHost::spawn(&env.config);
    host.send(hello("hello-normalized-events"));
    assert_eq!(host.reply("hello-normalized-events")["status"]["desktop"], "live");
    host.wait_quiet(Duration::from_millis(100));

    for (id, desktop, mailbox, profile) in [
        ("desktop-status-1", "offline", "full", "encrypted"),
        ("desktop-status-2", "offline", "unavailable", "unknown"),
    ] {
        peer.broadcast(
            json!({
                "protocolVersion": 1,
                "id": id,
                "type": "STATUS",
                "status": {
                    "hostVersion": "9.9.9",
                    "desktop": desktop,
                    "mailbox": mailbox,
                    "profile": profile
                }
            }),
            |_| true,
        );
        let status = host.wait_for(|message| message["type"] == "STATUS");
        assert_ne!(status["id"], id);
        assert_eq!(status["status"]["desktop"], "live");
        assert_eq!(status["status"]["mailbox"], "available");
        assert_eq!(status["status"]["profile"], "plain");
        assert_ne!(status["status"]["hostVersion"], "9.9.9");
    }

    host.wait_quiet(Duration::from_millis(50));
    peer.broadcast(
        json!({
            "protocolVersion": 1,
            "id": "desktop-diagnostics-event",
            "type": "DIAGNOSTICS",
            "diagnostics": {
                "hostVersion": "9.9.9",
                "protocolVersion": 1,
                "desktop": "offline",
                "mailbox": "full",
                "profile": "encrypted",
                "framesIn": 1,
                "framesOut": 2,
                "errors": 3,
                "lastErrorCode": "MAILBOX_FULL"
            }
        }),
        |_| true,
    );
    assert!(
        matches!(
            host.messages.recv_timeout(Duration::from_millis(100)),
            Err(mpsc::RecvTimeoutError::Timeout)
        ),
        "desktop diagnostics events are not reissued to the browser"
    );

    host.send(push_empty("push-normalized-error"));
    let error = host.reply("push-normalized-error");
    assert_eq!(error["error"]["code"], "MAILBOX_FULL");
    assert_eq!(error["error"]["message"], "The offline mailbox is full");
    assert_eq!(error["error"]["retryable"], false);
    assert!(!error.to_string().contains("secret text"));

    host.send(json!({
        "protocolVersion": 1,
        "id": "diagnostics-local",
        "type": "DIAGNOSTICS"
    }));
    let diagnostics = host.reply("diagnostics-local");
    assert_eq!(diagnostics["type"], "DIAGNOSTICS");
    assert_eq!(diagnostics["diagnostics"]["desktop"], "live");
    assert_eq!(diagnostics["diagnostics"]["lastErrorCode"], "MAILBOX_FULL");
    assert!(!diagnostics.to_string().contains("secret text"));
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    peer.close().await.unwrap();
    let offline = host.wait_for(|message| {
        message["type"] == "STATUS" && message["status"]["desktop"] == "offline"
    });
    assert_eq!(offline["status"]["profile"], "plain");
    drop(host);
    env.store.close().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_binary_fails_closed_when_the_live_profile_is_unknown_until_reauthenticated() {
    let env = Environment::plain().await;
    let (endpoint_path, secret) = peer_material(&env).await;
    let profile_mode = Arc::new(Mutex::new("unknown"));
    let calls = Arc::new(AtomicUsize::new(0));
    let handler = Arc::new(ReplySequence {
        replies: Mutex::new(VecDeque::from([ack_reply("desktop-ack-1")])),
        calls: calls.clone(),
    });
    let first_peer = start_peer(
        &env,
        &endpoint_path,
        secret,
        profile_mode.clone(),
        handler.clone(),
    )
    .await;
    let mut host = NativeHost::spawn(&env.config);
    host.send(hello("hello-unknown-profile"));
    assert_eq!(host.reply("hello-unknown-profile")["status"]["profile"], "unknown");
    host.send(push_empty("push-profile-unknown"));
    assert_eq!(
        host.reply("push-profile-unknown")["error"]["code"],
        "PROFILE_UNKNOWN"
    );
    assert_eq!(calls.load(Ordering::SeqCst), 0);

    first_peer.close().await.unwrap();
    *profile_mode.lock().unwrap() = "encrypted";
    let second_peer = start_peer(&env, &endpoint_path, secret, profile_mode, handler).await;
    let authenticated = host.wait_for(|message| {
        message["type"] == "STATUS" && message["status"]["profile"] == "encrypted"
    });
    assert_eq!(authenticated["status"]["desktop"], "live");

    host.send(push_empty("push-profile-known"));
    assert_eq!(host.reply("push-profile-known")["type"], "ACK");
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    second_peer.close().await.unwrap();
    drop(host);
    env.store.close().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_binary_turns_a_dropped_authenticated_relay_into_a_retryable_error() {
    let env = Environment::plain().await;
    let (endpoint_path, secret) = peer_material(&env).await;
    let (request_seen, request_arrived) = tokio::sync::oneshot::channel();
    let (release_reply, held_reply) = tokio::sync::oneshot::channel();
    let handler = Arc::new(HeldReply {
        request_seen: Mutex::new(Some(request_seen)),
        reply: tokio::sync::Mutex::new(Some(held_reply)),
    });
    let peer = Arc::new(
        start_peer(
            &env,
            &endpoint_path,
            secret,
            Arc::new(Mutex::new("plain")),
            handler,
        )
        .await,
    );
    let mut host = NativeHost::spawn(&env.config);
    host.send(hello("hello-drop-relay"));
    assert_eq!(host.reply("hello-drop-relay")["status"]["desktop"], "live");
    host.send(push_empty("push-drop-relay"));
    tokio::time::timeout(Duration::from_secs(5), request_arrived)
        .await
        .expect("desktop peer receives the authenticated relay")
        .expect("desktop peer request notification remains open");

    let closing_peer = Arc::clone(&peer);
    let closing = tokio::spawn(async move { closing_peer.close().await });
    let error = host.reply("push-drop-relay");
    assert_eq!(error["error"]["code"], "DESKTOP_UNAVAILABLE");
    assert_eq!(error["error"]["retryable"], true);
    release_reply
        .send(ack_reply("desktop-late-ack"))
        .expect("release the outstanding desktop handler before server shutdown completes");
    closing.await.unwrap().unwrap();

    drop(host);
    env.store.close().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_binary_times_out_a_silent_desktop_at_the_production_request_deadline() {
    let env = Environment::plain().await;
    let (endpoint_path, secret) = peer_material(&env).await;
    let (request_seen, request_arrived) = tokio::sync::oneshot::channel();
    let (release_reply, held_reply) = tokio::sync::oneshot::channel();
    let handler = Arc::new(HeldReply {
        request_seen: Mutex::new(Some(request_seen)),
        reply: tokio::sync::Mutex::new(Some(held_reply)),
    });
    let peer = start_peer(
        &env,
        &endpoint_path,
        secret,
        Arc::new(Mutex::new("plain")),
        handler,
    )
    .await;
    let mut host = NativeHost::spawn(&env.config);
    host.send(hello("hello-silent-desktop"));
    assert_eq!(host.reply("hello-silent-desktop")["status"]["desktop"], "live");
    host.send(push_empty("push-silent-desktop"));
    tokio::time::timeout(Duration::from_secs(5), request_arrived)
        .await
        .expect("desktop peer receives the authenticated relay")
        .expect("desktop peer request notification remains open");

    let started = Instant::now();
    let error = host.reply("push-silent-desktop");
    let elapsed = started.elapsed();
    assert_eq!(error["error"]["code"], "TIMEOUT");
    assert_eq!(error["error"]["retryable"], true);
    assert!(elapsed >= Duration::from_millis(14_900), "timed out after {elapsed:?}");
    assert!(elapsed < Duration::from_secs(20), "timed out after {elapsed:?}");

    release_reply
        .send(ack_reply("desktop-late-ack"))
        .expect("release the outstanding desktop handler before server shutdown");
    peer.close().await.unwrap();
    drop(host);
    env.store.close().await.unwrap();
}
