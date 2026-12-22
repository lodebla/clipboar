use crate::{
    endpoint::{self, EndpointPlatform, MAILBOX_QUOTA_BYTES, SecretProtector},
    local_link::{LinkSession, LocalIpcServer, LocalServerOptions, RequestHandler, native_error},
    pairing::{KeySessionOutcome, PairRequest, PairingService},
};
use async_trait::async_trait;
use clipboard_manager_host::{endpoint::Descriptor, json, protocol};
use desktop_contracts::{
    Commit, DesktopError, DesktopResult, MailboxDrainResult, RevisionVector, SyncOperation,
    ports::{Clock, CryptoEntropy, HistoryStore, IdSource},
    surface_events::SurfaceSyncStatus,
};
use desktop_crypto::{MailboxRecordType, ProfileCrypto};
use desktop_store::mailbox::{
    self, DeadLetterReason, MailboxDrainTarget, MailboxNamespace, MailboxStorage,
};
use serde_json::{Value, json as value};
use std::{
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{sync::watch, task::JoinHandle};
use zeroize::Zeroizing;

pub type RemoteCommitCallback = dyn Fn(&Commit) + Send + Sync;

pub struct SyncOptions {
    pub profile_root: PathBuf,
    pub config_dir: PathBuf,
    pub actor_id: String,
    pub store: Arc<dyn HistoryStore>,
    pub mailbox: Arc<dyn MailboxStorage>,
    pub crypto: Arc<ProfileCrypto>,
    pub pairing: Option<Arc<PairingService>>,
    pub protector: Arc<dyn SecretProtector>,
    pub clock: Arc<dyn Clock>,
    pub entropy: Arc<dyn CryptoEntropy>,
    pub ids: Arc<dyn IdSource>,
    pub drain_interval: Duration,
    pub on_status: Option<Arc<dyn Fn(SurfaceSyncStatus) + Send + Sync>>,
    pub on_remote_commit: Option<Arc<RemoteCommitCallback>>,
    pub on_dead_letter: Option<Arc<dyn Fn(DeadLetterReason) + Send + Sync>>,
    /// Checkpoint after durable apply but before acknowledgement, useful for
    /// process-crash tests. No contents are passed to this callback.
    pub on_push_committed: Option<Arc<dyn Fn() + Send + Sync>>,
}

struct DrainOutcome(Result<MailboxDrainResult, &'static str>);
type DrainReceiver = watch::Receiver<Option<Arc<DrainOutcome>>>;
fn finish_drain(
    draining: &Mutex<Option<DrainReceiver>>,
    complete: &watch::Sender<Option<Arc<DrainOutcome>>>,
    outcome: Arc<DrainOutcome>,
) {
    // A woken caller may immediately request another drain.
    *draining.lock().expect("drain lock") = None;
    let _ = complete.send(Some(outcome));
}

struct State {
    options: SyncOptions,
    mode: String,
    status: Mutex<SurfaceSyncStatus>,
    server: Mutex<Option<Arc<LocalIpcServer>>>,
    draining: Mutex<Option<DrainReceiver>>,
    stopping: AtomicBool,
}
impl State {
    fn set_status(&self, next: SurfaceSyncStatus) {
        let mut status = self.status.lock().expect("status lock");
        if *status == next {
            return;
        }
        *status = next;
        drop(status);
        if let Some(callback) = &self.options.on_status {
            callback(next);
        }
    }
    fn message(&self, kind: &str) -> Value {
        value!({"protocolVersion":1,"id":self.options.ids.create_id(),"type":kind})
    }
    fn failure(&self, code: &'static str, retryable: bool) -> Value {
        native_error(self.options.ids.create_id(), code, retryable)
    }
    fn status_event(&self) -> Value {
        let mut message = self.message("STATUS");
        message["status"] = value!({"hostVersion":"desktop","desktop":"live","mailbox":"available","profile":self.mode});
        message
    }
    fn server(&self) -> Option<Arc<LocalIpcServer>> {
        self.server.lock().expect("server lock").clone()
    }
    async fn authorized(&self, session: &LinkSession) -> DesktopResult<bool> {
        if self.mode != "encrypted" {
            return Ok(true);
        }
        match (&self.options.pairing, session.pairing_id()) {
            (Some(pairing), Some(id)) => pairing.is_paired(&id).await,
            _ => Ok(false),
        }
    }
    async fn apply_remote(&self, operations: Vec<SyncOperation>) -> DesktopResult<()> {
        let commit = self.options.store.apply_operations(operations).await?;
        if let Some(callback) = &self.options.on_remote_commit {
            callback(&commit);
        }
        Ok(())
    }
    async fn handle_request(
        &self,
        mut request: Value,
        session: LinkSession,
    ) -> DesktopResult<Value> {
        let kind = request["type"].as_str().unwrap_or("").to_owned();
        if matches!(kind.as_str(), "PUSH_OPERATIONS" | "PULL_OPERATIONS" | "ACK")
            && !self.authorized(&session).await?
        {
            return Ok(self.failure("NOT_PAIRED", false));
        }
        match kind.as_str() {
            "PUSH_OPERATIONS" => {
                let values = request["operations"].take();
                let locked = self.options.crypto.is_locked();
                let estimate = if locked {
                    values.as_array().ok_or_else(internal)?.iter().try_fold(
                        0_u64,
                        |total, operation| -> DesktopResult<u64> {
                            let bytes = json::bytes(operation);
                            // JS .length counts UTF-16, not UTF-8 bytes.
                            let units = std::str::from_utf8(&bytes)
                                .map_err(|_| DesktopError::invalid("Invalid operation encoding"))?
                                .encode_utf16()
                                .count() as u64;
                            Ok(total.saturating_add(units.saturating_mul(2).saturating_add(1024)))
                        },
                    )?
                } else {
                    0
                };
                let operations: Vec<SyncOperation> = serde_json::from_value(values)?;
                let operation_ids: Vec<_> =
                    operations.iter().map(|o| o.operation_id.clone()).collect();
                if locked {
                    let root = self.options.profile_root.clone();
                    let storage = self.options.mailbox.clone();
                    let runtime = tokio::runtime::Handle::current();
                    let admitted = tokio::task::spawn_blocking(move || {
                        // Match encryption migration's lock order: host admission
                        // first, then the repository mutation queue inside storage.
                        mailbox::with_admission_lock(&root.join("mailbox"), || {
                            runtime.block_on(async {
                                let queued = mailbox::incoming_mailbox_bytes(&root)?;
                                if queued.saturating_add(estimate) > MAILBOX_QUOTA_BYTES {
                                    return Ok(false);
                                }
                                for operation in &operations {
                                    storage
                                        .persist_mailbox_operation(
                                            operation,
                                            MailboxNamespace::Incoming,
                                        )
                                        .await?;
                                }
                                Ok(true)
                            })
                        })
                    })
                    .await
                    .map_err(|_| internal())??;
                    if !admitted {
                        return Ok(self.failure("MAILBOX_FULL", false));
                    }
                    let mut message = self.message("ACK");
                    message["ack"] = value!({"actorId":self.options.actor_id,"vector":{},"operationIds":operation_ids});
                    return Ok(message);
                }
                if !operations.is_empty() {
                    // Acknowledge only after the real repository commit. A crash
                    // before ACK is repaired by ordinary operation-id deduplication.
                    let acknowledgements = acknowledgement_vectors(&operations);
                    self.apply_remote(operations).await?;
                    if let Some(checkpoint) = &self.options.on_push_committed {
                        checkpoint();
                    }
                    for (actor, vector) in acknowledgements {
                        self.options
                            .mailbox
                            .persist_mailbox_acknowledgement(&actor, &vector)
                            .await?;
                    }
                }
                let vector = self.options.mailbox.current_revision_vector().await?;
                let mut message = self.message("ACK");
                message["ack"] = value!({"actorId":self.options.actor_id,"vector":vector,"operationIds":operation_ids});
                Ok(message)
            }
            "PULL_OPERATIONS" => {
                if self.options.crypto.is_locked() {
                    return Ok(self.failure("PROFILE_LOCKED", true));
                }
                let since: RevisionVector = serde_json::from_value(request["since"].take())?;
                let limit = request["limit"].as_f64().ok_or_else(internal)?.min(256.0) as usize;
                let operations = self
                    .options
                    .store
                    .export_operations(since, Some(limit))
                    .await?;
                pull_response(self.message("PUSH_OPERATIONS"), operations)
            }
            "ACK" => {
                let actor = request["ack"]["actorId"]
                    .as_str()
                    .ok_or_else(internal)?
                    .to_owned();
                let vector = serde_json::from_value(request["ack"]["vector"].take())?;
                self.options
                    .mailbox
                    .persist_mailbox_acknowledgement(&actor, &vector)
                    .await?;
                Ok(self.status_event())
            }
            "LOCK" => Ok(self.status_event()),
            "PAIR_REQUEST" => {
                let result = if let Some(pairing) = &self.options.pairing {
                    let request: PairRequest = serde_json::from_value(request["pairing"].take())?;
                    serde_json::to_value(pairing.handle_pair_request(request).await?)?
                } else {
                    value!({"status":"rejected"})
                };
                let mut message = self.message("PAIR_RESULT");
                message["result"] = result;
                Ok(message)
            }
            "OPEN_KEY_SESSION" => {
                let Some(pairing) = &self.options.pairing else {
                    return Ok(self.failure("NOT_PAIRED", false));
                };
                let request: desktop_crypto::handoff::KeySessionRequest =
                    serde_json::from_value(request["session"].take())?;
                match pairing.handle_key_session(&request).await? {
                    KeySessionOutcome::Refused(code) => {
                        Ok(self.failure(code, code == "PROFILE_LOCKED"))
                    }
                    KeySessionOutcome::Open(reply) => {
                        session.bind(&request.pairing_id);
                        let mut wire_session = serde_json::to_value(request)?;
                        let Value::Object(reply) = serde_json::to_value(reply)? else {
                            return Err(internal());
                        };
                        wire_session
                            .as_object_mut()
                            .ok_or_else(internal)?
                            .extend(reply);
                        let mut message = self.message("OPEN_KEY_SESSION");
                        message["session"] = wire_session;
                        Ok(message)
                    }
                }
            }
            _ => Ok(self.failure("INVALID_MESSAGE", false)),
        }
    }
    fn begin_drain(self: &Arc<Self>) -> DrainReceiver {
        let mut draining = self.draining.lock().expect("drain lock");
        if let Some(receiver) = &*draining {
            return receiver.clone();
        }
        let (complete, receiver) = watch::channel(None);
        *draining = Some(receiver.clone());
        let state = self.clone();
        tokio::spawn(async move {
            let result =
                if state.options.crypto.is_locked() || state.stopping.load(Ordering::Acquire) {
                    Ok(MailboxDrainResult::default())
                } else {
                    mailbox::drain_mailbox(&state.options.profile_root, state.as_ref(), 256).await
                };
            let outcome = Arc::new(DrainOutcome(result.map_err(|e| e.code)));
            finish_drain(&state.draining, &complete, outcome);
        });
        receiver
    }
}
struct WeakHandler(std::sync::Weak<State>);
#[async_trait]
impl RequestHandler for WeakHandler {
    async fn handle(&self, request: Value, session: LinkSession) -> DesktopResult<Value> {
        let state = self.0.upgrade().ok_or_else(internal)?;
        Ok(match state.handle_request(request, session).await {
            Ok(reply) => reply,
            Err(error) if error.code == "PROFILE_LOCKED" => state.failure("PROFILE_LOCKED", true),
            Err(error) if error.code == "RESPONSE_TOO_LARGE" => {
                state.failure("RESPONSE_TOO_LARGE", false)
            }
            Err(error) if error.code == "DESKTOP_UNAVAILABLE" => {
                state.failure("DESKTOP_UNAVAILABLE", true)
            }
            Err(_) => state.failure("INTERNAL", true),
        })
    }
}
#[async_trait]
impl MailboxDrainTarget for State {
    async fn decode_envelope(&self, bytes: &[u8], storage_id: &str) -> DesktopResult<Value> {
        if self.mode == "encrypted" {
            self.options
                .crypto
                .decode_mailbox(bytes, MailboxRecordType::Operation, Some(storage_id))
                .await
        } else {
            json::parse(bytes)
                .map_err(|_| DesktopError::new("INVALID_JSON", "Invalid mailbox JSON"))
        }
    }
    async fn open_sealed(&self, bytes: &[u8]) -> DesktopResult<Value> {
        if self.mode != "encrypted" {
            return Err(DesktopError::new(
                "AUTHENTICATION_FAILED",
                "Sealed record in plain profile",
            ));
        }
        self.options.crypto.open_sealed_mailbox(bytes).await
    }
    async fn apply(&self, operations: Vec<SyncOperation>) -> DesktopResult<()> {
        self.apply_remote(operations).await
    }
    async fn acknowledge(&self, actor_id: &str, vector: RevisionVector) -> DesktopResult<()> {
        self.options
            .mailbox
            .persist_mailbox_acknowledgement(actor_id, &vector)
            .await?;
        Ok(())
    }
    fn is_record_failure(&self, error: &DesktopError) -> bool {
        matches!(
            error.code,
            "AUTHENTICATION_FAILED"
                | "PROFILE_MISMATCH"
                | "WRONG_KEY_VERSION"
                | "INVALID_JSON"
                | "INVALID_DATA"
        )
    }
    fn on_dead_letter(&self, reason: DeadLetterReason) {
        if let Some(callback) = &self.options.on_dead_letter {
            callback(reason);
        }
    }
}

fn pull_response(mut message: Value, operations: Vec<SyncOperation>) -> DesktopResult<Value> {
    // The native host adds a validated (at most 64-byte) replyTo before CHUNK
    // serialization. Its transfer cap is tighter than MAX_LINK_FRAME, whose
    // additional 64 KiB covers the local response wrapper.
    const BUDGET: usize = protocol::MAX_TRANSFER - (b",\"replyTo\":\"\"".len() + 64);
    message["operations"] = value!([]);
    let mut size = json::bytes(&message).len();
    let mut prefix = Vec::with_capacity(operations.len());
    let mut encoded = Vec::new();
    for operation in operations {
        let operation = serde_json::to_value(operation)?;
        encoded.clear();
        json::append(&operation, &mut encoded);
        let next_size = size
            .saturating_add(encoded.len())
            .saturating_add(usize::from(!prefix.is_empty()));
        if next_size > BUDGET {
            if prefix.is_empty() {
                return Err(DesktopError::new(
                    "RESPONSE_TOO_LARGE",
                    "A sync operation exceeds the response byte budget",
                ));
            }
            break;
        }
        size = next_size;
        prefix.push(operation);
    }
    message["operations"] = Value::Array(prefix);
    Ok(message)
}

pub use desktop_store::mailbox::acknowledgement_vectors;

pub struct DesktopSync {
    state: Arc<State>,
    stop_timer: watch::Sender<bool>,
    timer: tokio::sync::Mutex<Option<JoinHandle<()>>>,
}
impl DesktopSync {
    pub async fn start(options: SyncOptions) -> DesktopResult<Self> {
        if options.drain_interval.is_zero() {
            return Err(DesktopError::invalid("Drain interval must be positive"));
        }
        let mode = options.crypto.mode();
        let state = Arc::new(State {
            options,
            mode,
            status: Mutex::new(SurfaceSyncStatus::Offline),
            server: Mutex::new(None),
            draining: Mutex::new(None),
            stopping: AtomicBool::new(false),
        });
        let startup = async {
            // A descriptor for another profile or mode must not outlive a failed
            // start: after encryption, a stale `plain` one would let the native
            // host queue plaintext mailbox records. A same-mode descriptor stays
            // so a locked profile keeps receiving sealed offline records.
            if endpoint::read_desktop_endpoint(&state.options.config_dir).is_some_and(|published| {
                published.profile_id != state.options.crypto.profile_id()
                    || published.profile_mode != state.mode
            }) {
                endpoint::remove_desktop_endpoint(&state.options.config_dir).await?;
            }
            let cwd = std::env::current_dir().map_err(|_| internal())?;
            let profile_root = endpoint::resolve_path(&state.options.profile_root, &cwd);
            let link_endpoint = endpoint::desktop_link_endpoint(
                EndpointPlatform::current(),
                &state.options.config_dir,
                &profile_root,
                &cwd,
            );
            let mailbox_public_key = if state.mode == "encrypted" {
                Some(state.options.crypto.mailbox_sealing_public_key().await?)
            } else {
                None
            };
            let descriptor = Descriptor {
                profile_id: state.options.crypto.profile_id(),
                profile_root,
                profile_mode: state.mode.clone(),
                endpoint: link_endpoint.clone(),
                mailbox_public_key,
                quota: MAILBOX_QUOTA_BYTES,
            };
            endpoint::write_desktop_endpoint(&state.options.config_dir, &descriptor).await?;
            let mut secret = Zeroizing::new([0; 32]);
            state.options.entropy.fill_bytes(secret.as_mut())?;
            endpoint::write_link_secret(
                &state.options.config_dir,
                &secret,
                state.options.protector.as_ref(),
            )
            .await?;
            let weak = Arc::downgrade(&state);
            let mode = if state.mode == "encrypted" {
                "encrypted"
            } else {
                "plain"
            };
            let server = LocalIpcServer::start(LocalServerOptions {
                endpoint: link_endpoint,
                secret,
                profile_mode: Arc::new(move || mode),
                handler: Arc::new(WeakHandler(Arc::downgrade(&state))),
                clock: state.options.clock.clone(),
                entropy: state.options.entropy.clone(),
                ids: state.options.ids.clone(),
                on_sessions_changed: Some(Arc::new(move |count| {
                    if let Some(state) = weak.upgrade() {
                        state.set_status(if count > 0 {
                            SurfaceSyncStatus::Live
                        } else {
                            SurfaceSyncStatus::Offline
                        });
                        if count > 0 && !state.stopping.load(Ordering::Acquire) {
                            state.begin_drain();
                        }
                    }
                })),
            })
            .await?;
            *state.server.lock().expect("server lock") = Some(Arc::new(server));
            Ok::<(), DesktopError>(())
        }
        .await;
        if startup.is_err() {
            state.set_status(SurfaceSyncStatus::Error);
        }
        state.begin_drain();
        let (stop_timer, mut stop) = watch::channel(false);
        let timer_state = Arc::downgrade(&state);
        let interval = state.options.drain_interval;
        let timer = tokio::spawn(async move {
            let mut interval =
                tokio::time::interval_at(tokio::time::Instant::now() + interval, interval);
            loop {
                tokio::select! {
                    biased;
                    _ = stop.changed() => break,
                    _ = interval.tick() => if let Some(state) = timer_state.upgrade() { state.begin_drain(); } else { break; },
                }
            }
        });
        Ok(Self {
            state,
            stop_timer,
            timer: tokio::sync::Mutex::new(Some(timer)),
        })
    }
    pub fn status(&self) -> SurfaceSyncStatus {
        *self.state.status.lock().expect("status lock")
    }
    pub fn publish_operations(&self, operations: &[SyncOperation]) {
        let Some(server) = self.state.server() else {
            return;
        };
        for batch in operations.chunks(256) {
            let mut message = self.state.message("PUSH_OPERATIONS");
            if let Ok(value) = serde_json::to_value(batch) {
                message["operations"] = value;
                server.broadcast(message, |session| {
                    self.state.mode != "encrypted" || session.is_bound()
                });
            }
        }
    }
    pub async fn drain_mailbox(&self) -> DesktopResult<MailboxDrainResult> {
        await_drain(self.state.begin_drain()).await
    }
    pub fn notify_lock_changed(&self, locked: bool) {
        if let Some(server) = self.state.server() {
            server.broadcast(self.state.status_event(), |_| true);
            if locked {
                let mut message = self.state.message("LOCK");
                message["reason"] = Value::String("desktop-locked".into());
                server.broadcast(message, |_| true);
            }
        }
        if !locked && !self.state.stopping.load(Ordering::Acquire) {
            self.state.begin_drain();
        }
    }
    pub fn notify_pairing_revoked(&self, pairing_id: &str) {
        if let Some(server) = self.state.server() {
            let mut message = self.state.message("LOCK");
            message["reason"] = Value::String("revoked".into());
            server.broadcast(message, |_| true);
            server.close_pairing_sessions(pairing_id);
        }
    }
    pub async fn stop(&self) -> DesktopResult<()> {
        self.state.stopping.store(true, Ordering::Release);
        let _ = self.stop_timer.send(true);
        if let Some(timer) = self.timer.lock().await.take() {
            timer.await.map_err(|_| internal())?;
        }
        let server = self.state.server.lock().expect("server lock").take();
        if let Some(server) = server {
            server.close().await?;
        }
        let draining = self.state.draining.lock().expect("drain lock").clone();
        if let Some(draining) = draining {
            let _ = await_drain(draining).await;
        }
        self.state.set_status(SurfaceSyncStatus::Offline);
        Ok(())
    }
}
impl Drop for DesktopSync {
    fn drop(&mut self) {
        self.state.stopping.store(true, Ordering::Release);
        let _ = self.stop_timer.send(true);
        self.state.server.lock().expect("server lock").take();
    }
}
async fn await_drain(mut receiver: DrainReceiver) -> DesktopResult<MailboxDrainResult> {
    loop {
        if let Some(outcome) = receiver.borrow().as_ref() {
            return match &outcome.0 {
                Ok(result) => Ok(result.clone()),
                Err(code) => Err(DesktopError::new(code, *code)),
            };
        }
        receiver.changed().await.map_err(|_| internal())?;
    }
}
fn internal() -> DesktopError {
    DesktopError::new("INTERNAL", "Internal sync error")
}

#[cfg(test)]
mod tests {
    use super::*;
    use clipboard_manager_host::protocol;

    fn operation(index: usize, bytes: usize) -> SyncOperation {
        let mut operation: SyncOperation = serde_json::from_value(
            json::parse(include_bytes!(
                "../../../fixtures/sync-link/operations.json"
            ))
            .unwrap()
            .as_array_mut()
            .unwrap()
            .remove(0),
        )
        .unwrap();
        operation.operation_id = format!("operation-{index:08}");
        operation.clock.counter = index as f64;
        let desktop_contracts::sync::SyncEnvelope::Plain { body } = &mut operation.encrypted_body
        else {
            unreachable!();
        };
        body["item"]["content"] = "x".repeat(bytes).into();
        operation
    }

    fn message() -> Value {
        value!({"protocolVersion":1,"id":"pull-response01","type":"PUSH_OPERATIONS"})
    }

    #[test]
    fn pulls_return_the_largest_ordered_prefix_within_the_serialized_frame_budget() {
        let operations = (0..80).map(|index| operation(index, 1024 * 1024)).collect();
        let response = pull_response(message(), operations).unwrap();
        let operations = response["operations"].as_array().unwrap();
        assert_eq!(operations.len(), 63);
        for (index, operation) in operations.iter().enumerate() {
            assert_eq!(operation["operationId"], format!("operation-{index:08}"));
        }
        let relay = value!({
            "link":1,"type":"response","requestId":"r".repeat(64),"message":response
        });
        assert!(protocol::encode_frame(&relay, protocol::MAX_LINK_FRAME).is_some());
        let mut browser_reply = relay["message"].clone();
        browser_reply["replyTo"] = "n".repeat(64).into();
        assert!(json::bytes(&browser_reply).len() <= protocol::MAX_TRANSFER);
        browser_reply["operations"]
            .as_array_mut()
            .unwrap()
            .push(serde_json::to_value(operation(63, 1024 * 1024)).unwrap());
        assert!(json::bytes(&browser_reply).len() > protocol::MAX_TRANSFER);
        let remaining = (63..80)
            .map(|index| operation(index, 1024 * 1024))
            .collect();
        let response = pull_response(message(), remaining).unwrap();
        assert_eq!(response["operations"].as_array().unwrap().len(), 17);
        assert_eq!(
            response["operations"][0]["operationId"],
            "operation-00000063"
        );
    }

    #[test]
    fn a_single_operation_larger_than_the_response_budget_returns_an_explicit_error() {
        let result = pull_response(message(), vec![operation(0, protocol::MAX_LINK_FRAME)]);
        let Err(error) = result else {
            panic!("oversized operation must fail");
        };
        assert_eq!(error.code, "RESPONSE_TOO_LARGE");
    }

    #[test]
    fn completed_drain_receipts_never_wake_callers_while_the_old_flight_is_reusable() {
        use std::{
            future::Future,
            pin::pin,
            task::{Context, Wake, Waker},
        };

        struct ObserveCompletion {
            draining: Arc<Mutex<Option<DrainReceiver>>>,
            cleared_before_wake: AtomicBool,
        }
        impl Wake for ObserveCompletion {
            fn wake(self: Arc<Self>) {
                self.cleared_before_wake
                    .store(self.draining.lock().unwrap().is_none(), Ordering::SeqCst);
            }
        }

        let (complete, mut receiver) = watch::channel(None);
        let draining = Arc::new(Mutex::new(Some(receiver.clone())));
        let observer = Arc::new(ObserveCompletion {
            draining: draining.clone(),
            cleared_before_wake: AtomicBool::new(false),
        });
        let waker = Waker::from(observer.clone());
        let mut changed = pin!(receiver.changed());
        assert!(
            changed
                .as_mut()
                .poll(&mut Context::from_waker(&waker))
                .is_pending()
        );
        finish_drain(
            &draining,
            &complete,
            Arc::new(DrainOutcome(Ok(MailboxDrainResult::default()))),
        );
        assert!(
            observer.cleared_before_wake.load(Ordering::SeqCst),
            "a woken caller can otherwise reuse the completed old drain"
        );
    }
}
