mod common;
use async_trait::async_trait;
use clipboard_manager_host::protocol;
use common::*;
use desktop_contracts::{DesktopResult, ports::Clock};
use desktop_sync::local_link::{LinkSession, LocalIpcServer, LocalServerOptions, RequestHandler};
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};
use tokio::{io::AsyncWriteExt, sync::Notify};
use zeroize::Zeroizing;

struct Handler {
    calls: AtomicUsize,
    entered: Notify,
    release: Notify,
    gated: AtomicBool,
}
#[async_trait]
impl RequestHandler for Handler {
    async fn handle(&self, request: Value, session: LinkSession) -> DesktopResult<Value> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        if let Some(id) = request["ack"]["actorId"].as_str() {
            session.bind(id);
        }
        let release = self.release.notified();
        tokio::pin!(release);
        release.as_mut().enable();
        if self.gated.load(Ordering::SeqCst) {
            self.entered.notify_one();
            release.await;
        }
        Ok(
            json!({"protocolVersion":1,"id":"response-0001","type":"STATUS","status":{"hostVersion":"test","desktop":"live","mailbox":"available","profile":"plain"}}),
        )
    }
}
async fn setup(
    gated: bool,
) -> (
    tempfile::TempDir,
    LocalIpcServer,
    Arc<Handler>,
    Arc<TestClock>,
    String,
) {
    let root = tempfile::tempdir().unwrap();
    #[cfg(unix)]
    let endpoint = root.path().join("test.sock").to_string_lossy().into_owned();
    #[cfg(windows)]
    let endpoint = format!(r"\\.\pipe\clipboard-sync-test-{}", protocol::new_id());
    let clock = Arc::new(TestClock::new(1000));
    let handler = Arc::new(Handler {
        calls: AtomicUsize::new(0),
        entered: Notify::new(),
        release: Notify::new(),
        gated: AtomicBool::new(gated),
    });
    let server = LocalIpcServer::start(LocalServerOptions {
        endpoint: endpoint.clone(),
        secret: Zeroizing::new([1; 32]),
        profile_mode: Arc::new(|| "plain"),
        handler: handler.clone(),
        clock: clock.clone(),
        entropy: Arc::new(TestEntropy::default()),
        ids: Arc::new(TestIds::default()),
        on_sessions_changed: None,
    })
    .await
    .unwrap();
    (root, server, handler, clock, endpoint)
}
fn lock_request() -> Value {
    json!({"protocolVersion":1,"id":"request-lock","type":"LOCK"})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn request_flood_applies_backpressure_before_retaining_unbounded_batches() {
    let (_root, server, handler, _clock, endpoint) = setup(true).await;
    let mut peer = LinkPeer::connect(&endpoint).await;
    peer.authenticate(&[1; 32]).await;
    let flood = tokio::spawn(async move {
        for index in 0..32 {
            let mut operation = serde_json::to_value(fixture_operation()).unwrap();
            operation["encryptedBody"]["body"]["item"]["content"] = "x".repeat(1024 * 1024).into();
            peer.send(json!({
                "link":1,"type":"request","requestId":format!("flood-{index:08}"),
                "deadline":2000,"message":{
                    "protocolVersion":1,"id":"flood-push01","type":"PUSH_OPERATIONS",
                    "operations":[operation]
                }
            }))
            .await;
        }
        peer
    });
    wait_until(|| handler.calls.load(Ordering::SeqCst) >= 4).await;
    let over_capacity = tokio::time::timeout(
        std::time::Duration::from_millis(250),
        wait_until(|| handler.calls.load(Ordering::SeqCst) > 4),
    )
    .await
    .is_ok();
    handler.gated.store(false, Ordering::SeqCst);
    handler.release.notify_waiters();
    let mut peer = flood.await.unwrap();
    for _ in 0..32 {
        assert_eq!(peer.receive().await["type"], "response");
    }
    server.close().await.unwrap();
    assert!(
        !over_capacity,
        "more than four request batches were retained"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stalled_broadcast_consumers_cannot_accumulate_an_unbounded_output_queue() {
    let (_root, server, _handler, _clock, endpoint) = setup(false).await;
    let mut peer = LinkPeer::connect(&endpoint).await;
    peer.authenticate(&[1; 32]).await;
    wait_until(|| server.sessions() == 1).await;
    let message = json!({
        "protocolVersion":1,"id":"broadcast-01","type":"LOCK",
        "reason":"x".repeat(1024 * 1024)
    });
    for _ in 0..32 {
        server.broadcast(message.clone(), |_| true);
    }
    let closed = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        wait_until(|| server.sessions() == 0),
    )
    .await
    .is_ok();
    server.close().await.unwrap();
    assert!(closed, "stalled consumer kept an unbounded broadcast queue");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unproven_peers_and_unauthenticated_requests_are_closed() {
    let (_root, server, handler, _clock, endpoint) = setup(false).await;
    let mut wrong = LinkPeer::connect(&endpoint).await;
    let challenge = wrong.receive().await;
    assert_eq!(challenge["type"], "challenge");
    wrong.send(json!({"link":1,"type":"auth","clientNonce":protocol::encode_base64(&[8;32]),"proof":protocol::encode_base64(&[9;32])})).await;
    wrong.expect_closed().await;
    assert_eq!(server.sessions(), 0);
    let mut early = LinkPeer::connect(&endpoint).await;
    early.receive().await;
    early.send(json!({"link":1,"type":"request","requestId":"too-early-01","deadline":2000,"message":lock_request()})).await;
    early.expect_closed().await;
    assert_eq!(handler.calls.load(Ordering::SeqCst), 0);
    server.close().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn authentication_deadline_is_five_seconds_and_shutdown_closes_idle_handshakes() {
    let (_root, server, _handler, _clock, endpoint) = setup(false).await;
    let mut idle = LinkPeer::connect(&endpoint).await;
    idle.receive().await;
    let started = tokio::time::Instant::now();
    idle.expect_closed().await;
    assert!(started.elapsed() >= std::time::Duration::from_secs(4));
    assert_eq!(server.sessions(), 0);
    let mut closing = LinkPeer::connect(&endpoint).await;
    closing.receive().await;
    tokio::time::timeout(std::time::Duration::from_secs(2), server.close())
        .await
        .unwrap()
        .unwrap();
    closing.expect_closed().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn expired_requests_never_dispatch_but_exact_deadline_is_valid() {
    let (_root, server, handler, clock, endpoint) = setup(false).await;
    let mut peer = LinkPeer::connect(&endpoint).await;
    peer.authenticate(&[1; 32]).await;
    wait_until(|| server.sessions() == 1).await;
    let expired = peer
        .request("expired-0001", clock.now_ms() - 1.0, lock_request())
        .await;
    assert_eq!(expired["error"]["code"], "TIMEOUT");
    assert_eq!(expired["error"]["retryable"], true);
    assert_eq!(handler.calls.load(Ordering::SeqCst), 0);
    let boundary = peer
        .request("boundary-001", clock.now_ms(), lock_request())
        .await;
    assert_eq!(boundary["type"], "STATUS");
    assert_eq!(handler.calls.load(Ordering::SeqCst), 1);
    server.close().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_completed_request_after_its_deadline_returns_only_timeout() {
    let (_root, server, handler, clock, endpoint) = setup(true).await;
    let mut peer = LinkPeer::connect(&endpoint).await;
    peer.authenticate(&[1; 32]).await;
    peer.send(json!({"link":1,"type":"request","requestId":"late-000001","deadline":1001,"message":lock_request()})).await;
    handler.entered.notified().await;
    clock.set(1002);
    handler.release.notify_one();
    let response = peer.receive().await;
    assert_eq!(response["message"]["error"]["code"], "TIMEOUT");
    assert_eq!(handler.calls.load(Ordering::SeqCst), 1);
    server.close().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn malformed_oversized_and_wrong_direction_frames_close_or_reject_exactly() {
    let (_root, server, _handler, _clock, endpoint) = setup(false).await;
    let mut malformed = LinkPeer::connect(&endpoint).await;
    malformed.receive().await;
    malformed
        .stream
        .write_all(&[1, 0, 0, 0, b'{'])
        .await
        .unwrap();
    malformed.expect_closed().await;
    let mut oversized = LinkPeer::connect(&endpoint).await;
    oversized.receive().await;
    oversized
        .stream
        .write_all(&((protocol::MAX_LINK_FRAME + 1) as u32).to_le_bytes())
        .await
        .unwrap();
    oversized.expect_closed().await;
    let mut peer = LinkPeer::connect(&endpoint).await;
    peer.authenticate(&[1; 32]).await;
    let response = peer.request("invalid-0001", 2000.0, json!({"protocolVersion":1,"id":"hello-000001","type":"HELLO","client":{"kind":"probe"}})).await;
    assert_eq!(response["error"]["code"], "INVALID_MESSAGE");
    let response = peer
        .request(
            "invalid-0002",
            2000.0,
            json!({"protocolVersion":1,"id":"status-00001","type":"STATUS","status":{}}),
        )
        .await;
    assert_eq!(response["error"]["code"], "UNKNOWN_TYPE");
    let response = peer
        .request(
            "invalid-0003",
            2000.0,
            json!({"protocolVersion":2,"id":"version-0001","type":"LOCK"}),
        )
        .await;
    assert_eq!(response["error"]["code"], "UNSUPPORTED_VERSION");
    assert_eq!(response["error"]["supportedVersions"], json!([1]));
    server.close().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn broadcasts_can_filter_pairings_and_revoke_closes_only_bound_sessions() {
    let (_root, server, _handler, _clock, endpoint) = setup(false).await;
    let mut first = LinkPeer::connect(&endpoint).await;
    first.authenticate(&[1; 32]).await;
    let mut second = LinkPeer::connect(&endpoint).await;
    second.authenticate(&[1; 32]).await;
    first.request("bind-first-1", 2000.0, json!({"protocolVersion":1,"id":"ack-first-01","type":"ACK","ack":{"actorId":"pairing-one","vector":{}}})).await;
    second.request("bind-second1", 2000.0, json!({"protocolVersion":1,"id":"ack-second01","type":"ACK","ack":{"actorId":"pairing-two","vector":{}}})).await;
    server.broadcast(
        json!({"protocolVersion":1,"id":"event-000001","type":"LOCK","reason":"revoked"}),
        |session| session.is_bound_to("pairing-two"),
    );
    assert_eq!(second.receive().await["message"]["reason"], "revoked");
    server.close_pairing_sessions("pairing-one");
    first.expect_closed().await;
    assert_eq!(
        second.request("still-live-1", 2000.0, lock_request()).await["type"],
        "STATUS"
    );
    wait_until(|| server.sessions() == 1).await;
    server.close().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_authentication_proof_cannot_be_replayed_against_another_connection_nonce() {
    let (_root, server, handler, _clock, endpoint) = setup(false).await;
    let mut first = LinkPeer::connect(&endpoint).await;
    let challenge = first.receive().await;
    let client_nonce = protocol::encode_base64(&[7; 32]);
    let auth = json!({"link":1,"type":"auth","clientNonce":client_nonce,"proof":clipboard_manager_host::link::proof(&[1;32],"client",challenge["nonce"].as_str().unwrap(),&client_nonce)});
    first.send(auth.clone()).await;
    assert_eq!(first.receive().await["type"], "ready");
    let mut replay = LinkPeer::connect(&endpoint).await;
    assert_ne!(replay.receive().await["nonce"], challenge["nonce"]);
    replay.send(auth).await;
    replay.expect_closed().await;
    assert_eq!(handler.calls.load(Ordering::SeqCst), 0);
    server.close().await.unwrap();
}
