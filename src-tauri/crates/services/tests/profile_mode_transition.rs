//! Enabling encryption must replace the live plain-mode endpoint and its authorization gate.
mod settings_support;

use clipboard_manager_host::{json, link, protocol};
use desktop_contracts::{DesktopResult, SyncOperation, ports::HistoryStore};
use desktop_services::{
    controllers::CryptoController,
    crypto::{CryptoService, CryptoServiceDeps},
    deps::RemoteOperationApplier,
    pairing::{PairingControllerService, PairingDeps, SyncComponent, SyncComponentDeps, create_pairing_service},
};
use desktop_sync::{
    endpoint::{self, NativeSecretProtector},
    pairing::PairRequest,
};
use serde_json::{Value, json as value};
use settings_support::{Fixture, PASSPHRASE};
use std::{path::Path, sync::Arc, time::Duration};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

struct ApplyRemote;
#[async_trait::async_trait]
impl RemoteOperationApplier for ApplyRemote {
    async fn apply_remote_operations(&self, _: Vec<SyncOperation>) -> DesktopResult<()> {
        unreachable!("this regression sends ACKs, never operations")
    }
}

#[cfg(unix)]
type Stream = tokio::net::UnixStream;
#[cfg(windows)]
type Stream = tokio::net::windows::named_pipe::NamedPipeClient;
struct Peer(Stream);
impl Peer {
    async fn connect(config: &Path) -> (Self, Value) {
        let descriptor = endpoint::read_desktop_endpoint(config).unwrap();
        let secret = endpoint::read_link_secret(config, &NativeSecretProtector).await.unwrap();
        #[cfg(unix)]
        let stream = Stream::connect(&descriptor.endpoint).await.unwrap();
        #[cfg(windows)]
        let stream = tokio::net::windows::named_pipe::ClientOptions::new().open(&descriptor.endpoint).unwrap();
        let mut peer = Self(stream);
        let challenge = peer.receive().await;
        assert_eq!(challenge["type"], "challenge");
        let server_nonce = challenge["nonce"].as_str().unwrap();
        let client_nonce = protocol::encode_base64(&[7; 32]);
        peer.send(value!({"link":1,"type":"auth","clientNonce":client_nonce,
            "proof":link::proof(&secret,"client",server_nonce,&client_nonce)})).await;
        let ready = peer.receive().await;
        assert_eq!(ready["type"], "ready");
        assert!(link::verify_proof(&secret, "server", server_nonce, &client_nonce, ready["proof"].as_str().unwrap()));
        (peer, ready)
    }
    async fn send(&mut self, message: Value) {
        self.0.write_all(&protocol::encode_frame(&message, protocol::MAX_LINK_FRAME).unwrap()).await.unwrap();
    }
    async fn receive(&mut self) -> Value {
        tokio::time::timeout(Duration::from_secs(5), async {
            let mut header = [0; 4];
            self.0.read_exact(&mut header).await.unwrap();
            let length = u32::from_le_bytes(header) as usize;
            assert!(length <= protocol::MAX_LINK_FRAME);
            let mut bytes = vec![0; length];
            self.0.read_exact(&mut bytes).await.unwrap();
            json::parse(&bytes).unwrap()
        }).await.expect("authenticated link response")
    }
    async fn ack(&mut self) -> Value {
        self.send(value!({"link":1,"type":"request","requestId":"mode-change-ack","deadline":1_001_000,
            "message":{"protocolVersion":1,"id":"mode-change-ack","type":"ACK",
                "ack":{"actorId":"mode-change-browser","vector":{}}}})).await;
        loop {
            let response = self.receive().await;
            if response["type"] == "response" && response["requestId"] == "mode-change-ack" {
                return response["message"].clone();
            }
        }
    }
    async fn closed(&mut self) -> bool {
        let mut byte = [0];
        matches!(tokio::time::timeout(Duration::from_secs(1), self.0.read(&mut byte)).await,
            Ok(Ok(0) | Err(_)))
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn enabling_encryption_closes_plain_sessions_and_rejects_unpaired_ack() {
    let fixture = Fixture::plain().await;
    let config = fixture.temp.path().join("cfg");
    let pairing = create_pairing_service(PairingDeps {
        directory: fixture.user_data.join("pairing"),
        key_store: fixture.key_store.clone(), crypto: fixture.crypto.clone(),
        clock: fixture.clock.clone(), entropy: fixture.entropy.clone(),
        ids: fixture.ids.clone(), hub: fixture.hub.clone(),
    });
    let sync = Arc::new(SyncComponent::new(SyncComponentDeps {
        profile_root: fixture.profile_root.clone(), config_dir: config.clone(),
        store: fixture.store.clone(), crypto: fixture.crypto.clone(), pairing: pairing.clone(),
        protector: Arc::new(NativeSecretProtector), clock: fixture.clock.clone(),
        entropy: fixture.entropy.clone(), ids: fixture.ids.clone(),
        applier: Arc::new(ApplyRemote), hub: fixture.hub.clone(), drain_interval: Duration::from_secs(60),
    }));
    sync.start().await.unwrap();
    let (mut plain_peer, ready) = Peer::connect(&config).await;
    assert_eq!(ready["profileMode"], "plain");
    assert_eq!(plain_peer.ack().await["type"], "STATUS");
    // A request and a fresh code issued in plain mode must not outlive the change.
    let browser = desktop_crypto::handoff::generate_identity_key_pair(fixture.entropy.as_ref()).unwrap();
    let code = pairing.start().await.unwrap();
    let pending = pairing
        .handle_pair_request(PairRequest {
            browser_identity_key: browser.public_key.clone(),
            browser_label: "Plain Chrome".into(),
            pairing_code: code.code,
        })
        .await
        .unwrap();
    let pending_id = pending.pairing_id.expect("pending request");
    pairing.start().await.unwrap();

    let crypto = CryptoService::new(CryptoServiceDeps {
        crypto: fixture.crypto.clone(), backend: fixture.store.clone(),
        key_store: fixture.key_store.clone(), entropy: fixture.entropy.clone(),
        pairing: PairingControllerService::new(pairing.clone()), hub: fixture.hub.clone(),
        clear_link_preview_cache: Arc::new(|| {}), clear_app_icon_cache: Arc::new(|| {}),
        stop_ocr: Arc::new(|| {}), unlock_listener: None,
        sync: Some(sync.clone()),
    });
    let recovery_key = crypto.prepare_encryption().await.unwrap();
    let result = crypto.enable_encryption(PASSPHRASE, &recovery_key).await.unwrap();
    let descriptor = endpoint::read_desktop_endpoint(&config).unwrap();
    let pairing_after = pairing.state().await.unwrap();
    let late_approval = pairing.approve(&pending_id).await;
    let old_session_closed = plain_peer.closed().await;
    let (mut fresh_peer, ready) = Peer::connect(&config).await;
    let ack = fresh_peer.ack().await;
    drop((plain_peer, fresh_peer));
    sync.stop().await.unwrap();
    fixture.store.close().await.unwrap();

    assert!(result.success);
    assert_eq!(descriptor.profile_mode, "encrypted", "descriptor kept the obsolete plain mode");
    assert!(descriptor.mailbox_public_key.is_some());
    assert!(old_session_closed, "a pre-migration plain session survived enabling encryption");
    assert_eq!(ready["profileMode"], "encrypted");
    assert_eq!(ack["type"], "ERROR");
    assert_eq!(ack["error"]["code"], "NOT_PAIRED");
    assert!(pairing_after.code.is_none(), "a plain-mode pairing code survived encryption");
    assert!(pairing_after.pending.is_empty(), "a plain-mode pairing request survived encryption");
    assert!(late_approval.is_err(), "a plain-mode request was approved after encryption");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_closed_sync_component_never_restarts_or_runs_a_late_mode_change() {
    let fixture = Fixture::plain().await;
    let config = fixture.temp.path().join("cfg");
    let pairing = create_pairing_service(PairingDeps {
        directory: fixture.user_data.join("pairing"),
        key_store: fixture.key_store.clone(), crypto: fixture.crypto.clone(),
        clock: fixture.clock.clone(), entropy: fixture.entropy.clone(),
        ids: fixture.ids.clone(), hub: fixture.hub.clone(),
    });
    let sync = SyncComponent::new(SyncComponentDeps {
        profile_root: fixture.profile_root.clone(), config_dir: config.clone(),
        store: fixture.store.clone(), crypto: fixture.crypto.clone(), pairing,
        protector: Arc::new(NativeSecretProtector), clock: fixture.clock.clone(),
        entropy: fixture.entropy.clone(), ids: fixture.ids.clone(),
        applier: Arc::new(ApplyRemote), hub: fixture.hub.clone(), drain_interval: Duration::from_secs(60),
    });
    sync.start().await.unwrap();
    let link = endpoint::read_desktop_endpoint(&config).unwrap().endpoint;
    sync.close().await.unwrap();

    let ran = std::sync::atomic::AtomicBool::new(false);
    let changed = sync
        .change_profile_mode(async {
            ran.store(true, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        })
        .await;
    sync.start().await.unwrap();
    let reachable = Stream::connect(&link).await.is_ok();
    fixture.store.close().await.unwrap();

    assert!(changed.is_err(), "a mode change ran after shutdown closed sync");
    assert!(!ran.load(std::sync::atomic::Ordering::SeqCst));
    assert!(!reachable, "a late start republished the link after shutdown");
}
