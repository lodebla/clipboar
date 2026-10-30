use async_trait::async_trait;
use clipboard_manager_host::{
    link,
    protocol::{self, FrameReader},
};
use desktop_contracts::{
    DesktopError, DesktopResult,
    ports::{Clock, CryptoEntropy, IdSource},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::{Semaphore, mpsc, watch},
    task::{JoinHandle, JoinSet},
};
use zeroize::Zeroizing;

pub const LINK_AUTH_TIMEOUT: Duration = Duration::from_secs(5);
pub const MAX_LINK_FRAME_BYTES: usize = protocol::MAX_LINK_FRAME;
// Each admitted input and queued output is capped by MAX_LINK_FRAME_BYTES.
pub const MAX_IN_FLIGHT_REQUESTS: usize = 4;
const OUTGOING_FRAME_CAPACITY: usize = 4;

fn exact(value: &Value, keys: &[&str]) -> bool {
    value
        .as_object()
        .is_some_and(|m| m.len() == keys.len() && m.keys().all(|k| keys.contains(&k.as_str())))
}
fn nonce(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        s.len() == 43
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}
/// Server and client schemas are frozen by shared/native-protocol and desktop-link.ts.
pub fn valid_link_message(value: &Value) -> bool {
    if value["link"] != 1 {
        return false;
    }
    match value["type"].as_str() {
        Some("challenge") => exact(value, &["link", "type", "nonce"]) && nonce(&value["nonce"]),
        Some("auth") => {
            exact(value, &["link", "type", "clientNonce", "proof"])
                && nonce(&value["clientNonce"])
                && nonce(&value["proof"])
        }
        Some("ready") => {
            exact(value, &["link", "type", "proof", "profileMode"])
                && nonce(&value["proof"])
                && matches!(
                    value["profileMode"].as_str(),
                    Some("plain" | "encrypted" | "unknown")
                )
        }
        Some("request") => {
            exact(value, &["link", "type", "requestId", "deadline", "message"])
                && protocol::is_id(&value["requestId"])
                && value["deadline"].as_f64().is_some_and(|v| {
                    v.is_finite() && v.fract() == 0.0 && v.abs() <= 9_007_199_254_740_991.0
                })
        }
        Some("response") => {
            exact(value, &["link", "type", "requestId", "message"])
                && protocol::is_id(&value["requestId"])
        }
        Some("event") => exact(value, &["link", "type", "message"]),
        _ => false,
    }
}

pub fn create_link_nonce(entropy: &dyn CryptoEntropy) -> DesktopResult<String> {
    let mut bytes = [0; 32];
    entropy.fill_bytes(&mut bytes)?;
    Ok(protocol::encode_base64(&bytes))
}

#[derive(Clone, Default)]
pub struct LinkSession {
    pairing_id: Arc<Mutex<Option<String>>>,
}
impl LinkSession {
    pub fn pairing_id(&self) -> Option<String> {
        self.pairing_id.lock().expect("session lock").clone()
    }
    pub fn is_bound(&self) -> bool {
        self.pairing_id.lock().expect("session lock").is_some()
    }
    pub fn is_bound_to(&self, pairing_id: &str) -> bool {
        self.pairing_id.lock().expect("session lock").as_deref() == Some(pairing_id)
    }
    pub fn bind(&self, pairing_id: &str) {
        *self.pairing_id.lock().expect("session lock") = Some(pairing_id.to_owned());
    }
}

#[async_trait]
pub trait RequestHandler: Send + Sync {
    async fn handle(&self, request: Value, session: LinkSession) -> DesktopResult<Value>;
}

pub struct LocalServerOptions {
    pub endpoint: String,
    pub secret: Zeroizing<[u8; 32]>,
    pub profile_mode: Arc<dyn Fn() -> &'static str + Send + Sync>,
    pub handler: Arc<dyn RequestHandler>,
    pub clock: Arc<dyn Clock>,
    pub entropy: Arc<dyn CryptoEntropy>,
    pub ids: Arc<dyn IdSource>,
    pub on_sessions_changed: Option<Arc<dyn Fn(usize) + Send + Sync>>,
}

struct ConnectionControl {
    session: LinkSession,
    outgoing: mpsc::Sender<Arc<[u8]>>,
    cancel: watch::Sender<bool>,
    authenticated: AtomicBool,
}
struct Inner {
    options: LocalServerOptions,
    connections: Mutex<HashMap<usize, Arc<ConnectionControl>>>,
    notifications: Mutex<()>,
    next_id: AtomicUsize,
}
impl Inner {
    fn sessions(&self) -> usize {
        self.connections
            .lock()
            .expect("connections lock")
            .values()
            .filter(|c| c.authenticated.load(Ordering::Acquire))
            .count()
    }
    fn changed(&self) {
        let _notification = self
            .notifications
            .lock()
            .expect("session notification lock");
        if let Some(callback) = &self.options.on_sessions_changed {
            callback(self.sessions());
        }
    }
    fn remove(&self, id: usize) {
        let removed = self
            .connections
            .lock()
            .expect("connections lock")
            .remove(&id);
        if removed.is_some_and(|c| c.authenticated.load(Ordering::Acquire)) {
            self.changed();
        }
    }
    fn error(&self, code: &'static str, retryable: bool) -> Value {
        native_error(self.options.ids.create_id(), code, retryable)
    }
}

pub fn native_error(id: String, code: &'static str, retryable: bool) -> Value {
    let message = protocol::error_text(code).unwrap_or("Internal error");
    let mut error = json!({"protocolVersion":1,"id":id,"type":"ERROR","error":{"code":code,"message":message,"retryable":retryable}});
    if code == "UNSUPPORTED_VERSION" {
        error["error"]["supportedVersions"] = json!([1]);
    }
    error
}

pub struct LocalIpcServer {
    inner: Arc<Inner>,
    cancel: watch::Sender<bool>,
    task: tokio::sync::Mutex<Option<JoinHandle<()>>>,
}
impl LocalIpcServer {
    pub async fn start(options: LocalServerOptions) -> DesktopResult<Self> {
        let (cancel, stop) = watch::channel(false);
        let inner = Arc::new(Inner {
            options,
            connections: Mutex::new(HashMap::new()),
            notifications: Mutex::new(()),
            next_id: AtomicUsize::new(0),
        });
        #[cfg(unix)]
        let task = {
            match tokio::fs::remove_file(&inner.options.endpoint).await {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(_) => return Err(link_failure()),
            }
            let listener = tokio::net::UnixListener::bind(Path::new(&inner.options.endpoint))
                .map_err(|_| link_failure())?;
            use std::os::unix::fs::PermissionsExt;
            if tokio::fs::set_permissions(
                &inner.options.endpoint,
                std::fs::Permissions::from_mode(0o600),
            )
            .await
            .is_err()
            {
                let _ = tokio::fs::remove_file(&inner.options.endpoint).await;
                return Err(link_failure());
            }
            tokio::spawn(accept_unix(inner.clone(), listener, stop))
        };
        #[cfg(windows)]
        let task = {
            let first = tokio::net::windows::named_pipe::ServerOptions::new()
                .first_pipe_instance(true)
                .reject_remote_clients(true)
                .create(&inner.options.endpoint)
                .map_err(|_| link_failure())?;
            tokio::spawn(accept_windows(inner.clone(), first, stop))
        };
        Ok(Self {
            inner,
            cancel,
            task: tokio::sync::Mutex::new(Some(task)),
        })
    }
    pub fn sessions(&self) -> usize {
        self.inner.sessions()
    }
    pub fn broadcast(&self, message: Value, to: impl Fn(&LinkSession) -> bool) {
        let Some(frame) = protocol::encode_frame(
            &json!({"link":1,"type":"event","message":message}),
            MAX_LINK_FRAME_BYTES,
        ) else {
            return;
        };
        let frame: Arc<[u8]> = frame.into();
        let connections: Vec<_> = self
            .inner
            .connections
            .lock()
            .expect("connections lock")
            .values()
            .filter(|c| c.authenticated.load(Ordering::Acquire))
            .cloned()
            .collect();
        for connection in connections {
            if to(&connection.session) && connection.outgoing.try_send(frame.clone()).is_err() {
                let _ = connection.cancel.send(true);
            }
        }
    }
    pub fn close_pairing_sessions(&self, pairing_id: &str) {
        for connection in self
            .inner
            .connections
            .lock()
            .expect("connections lock")
            .values()
        {
            if connection.session.is_bound_to(pairing_id) {
                let _ = connection.cancel.send(true);
            }
        }
    }
    pub async fn close(&self) -> DesktopResult<()> {
        let _ = self.cancel.send(true);
        if let Some(task) = self.task.lock().await.take() {
            task.await.map_err(|_| link_failure())?;
        }
        Ok(())
    }
}
impl Drop for LocalIpcServer {
    fn drop(&mut self) {
        let _ = self.cancel.send(true);
    }
}
fn link_failure() -> DesktopError {
    DesktopError::new("DESKTOP_UNAVAILABLE", "Desktop link unavailable")
}

#[cfg(unix)]
async fn accept_unix(
    inner: Arc<Inner>,
    listener: tokio::net::UnixListener,
    mut stop: watch::Receiver<bool>,
) {
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            biased;
            _ = stop.changed() => break,
            Some(_) = connections.join_next(), if !connections.is_empty() => {},
            accepted = listener.accept() => {
                match accepted { Ok((stream, _)) => { connections.spawn(serve(inner.clone(), stream, stop.clone())); }, Err(_) => break }
            }
        }
    }
    finish_connections(&inner, &mut connections).await;
    let _ = tokio::fs::remove_file(&inner.options.endpoint).await;
}
#[cfg(windows)]
async fn accept_windows(
    inner: Arc<Inner>,
    mut pipe: tokio::net::windows::named_pipe::NamedPipeServer,
    mut stop: watch::Receiver<bool>,
) {
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            biased;
            _ = stop.changed() => break,
            Some(_) = connections.join_next(), if !connections.is_empty() => {},
            connected = pipe.connect() => {
                if connected.is_err() { break; }
                let next = tokio::net::windows::named_pipe::ServerOptions::new().reject_remote_clients(true).create(&inner.options.endpoint);
                let Ok(next) = next else { break; };
                connections.spawn(serve(inner.clone(), pipe, stop.clone()));
                pipe = next;
            }
        }
    }
    finish_connections(&inner, &mut connections).await;
}
async fn finish_connections(inner: &Inner, connections: &mut JoinSet<()>) {
    for connection in inner.connections.lock().expect("connections lock").values() {
        let _ = connection.cancel.send(true);
    }
    while connections.join_next().await.is_some() {}
}

/// Bridges asynchronous socket I/O to the host's sole FrameReader, without an
/// extra framed-body allocation or a second decoder. Shutdown interrupts reads.
struct BlockingReader<R> {
    reader: R,
    runtime: tokio::runtime::Handle,
    cancel: watch::Receiver<bool>,
}
impl<R: AsyncRead + Unpin> io::Read for BlockingReader<R> {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        if *self.cancel.borrow() {
            return Ok(0);
        }
        let Self {
            reader,
            runtime,
            cancel,
        } = self;
        runtime.block_on(async {
            tokio::select! {
                biased;
                _ = cancel.changed() => Ok(0),
                read = reader.read(bytes) => read,
            }
        })
    }
}
async fn write_frames<W: AsyncWrite + Unpin>(
    mut writer: W,
    mut frames: mpsc::Receiver<Arc<[u8]>>,
    mut cancel: watch::Receiver<bool>,
) {
    loop {
        tokio::select! {
            biased;
            _ = cancel.changed() => break,
            frame = frames.recv() => match frame {
                Some(frame) => {
                    let written = tokio::select! { _ = cancel.changed() => break, written = writer.write_all(&frame) => written };
                    if written.is_err() { break; }
                },
                None => break,
            }
        }
    }
    let _ = writer.shutdown().await;
}

async fn send(control: &ConnectionControl, value: Value) -> bool {
    let mut cancel = control.cancel.subscribe();
    if *cancel.borrow() {
        return false;
    }
    let slot = tokio::select! {
        biased;
        _ = cancel.changed() => return false,
        slot = control.outgoing.reserve() => match slot {
            Ok(slot) => slot,
            Err(_) => return false,
        },
    };
    let Some(frame) = protocol::encode_frame(&value, MAX_LINK_FRAME_BYTES) else {
        return false;
    };
    slot.send(frame.into());
    true
}

async fn serve<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
    inner: Arc<Inner>,
    stream: S,
    mut server_stop: watch::Receiver<bool>,
) {
    let id = inner.next_id.fetch_add(1, Ordering::Relaxed);
    let (cancel, mut stopped) = watch::channel(false);
    let (outgoing, output) = mpsc::channel(OUTGOING_FRAME_CAPACITY);
    let control = Arc::new(ConnectionControl {
        session: LinkSession::default(),
        outgoing,
        cancel,
        authenticated: AtomicBool::new(false),
    });
    inner
        .connections
        .lock()
        .expect("connections lock")
        .insert(id, control.clone());
    let shutdown_control = control.clone();
    let shutdown_task = tokio::spawn(async move {
        if !*server_stop.borrow() {
            let _ = server_stop.changed().await;
        }
        let _ = shutdown_control.cancel.send(true);
    });
    let (reader, writer) = tokio::io::split(stream);
    let writer_control = control.clone();
    let writer_task = tokio::spawn(async move {
        write_frames(writer, output, writer_control.cancel.subscribe()).await;
        let _ = writer_control.cancel.send(true);
    });
    let (input, mut frames) = mpsc::channel(1);
    let reader = BlockingReader {
        reader,
        runtime: tokio::runtime::Handle::current(),
        cancel: control.cancel.subscribe(),
    };
    let admission = Arc::new(Semaphore::new(MAX_IN_FLIGHT_REQUESTS));
    // Acquire before FrameReader allocates/decodes the next body. The token stays
    // with the request until its response has entered the bounded output queue.
    let runtime = tokio::runtime::Handle::current();
    let mut reader_stop = control.cancel.subscribe();
    let reader_task = tokio::task::spawn_blocking(move || {
        let mut reader = FrameReader::new(reader, MAX_LINK_FRAME_BYTES);
        loop {
            let permit = runtime.block_on(async {
                if *reader_stop.borrow() {
                    return None;
                }
                tokio::select! {
                    biased;
                    _ = reader_stop.changed() => None,
                    permit = admission.clone().acquire_owned() => permit.ok(),
                }
            });
            let Some(permit) = permit else { break };
            let Ok(Some(Ok(frame))) = reader.next_frame() else {
                break;
            };
            if !valid_link_message(&frame) || input.blocking_send((permit, frame)).is_err() {
                break;
            }
        }
    });
    let mut requests = JoinSet::new();
    let server_nonce = create_link_nonce(inner.options.entropy.as_ref());
    if let Ok(server_nonce) = server_nonce {
        let challenged = send(
            &control,
            json!({"link":1,"type":"challenge","nonce":server_nonce}),
        )
        .await;
        let auth = if challenged {
            tokio::select! {
                biased;
                _ = stopped.changed() => None,
                auth = tokio::time::timeout(LINK_AUTH_TIMEOUT, frames.recv()) => auth.ok().flatten().map(|(_, auth)| auth),
            }
        } else {
            None
        };
        if let Some(auth) = auth.filter(|v| {
            v["type"] == "auth"
                && link::verify_proof(
                    &*inner.options.secret,
                    "client",
                    &server_nonce,
                    v["clientNonce"].as_str().unwrap_or(""),
                    v["proof"].as_str().unwrap_or(""),
                )
        }) {
            let client_nonce = auth["clientNonce"].as_str().expect("validated nonce");
            let proof = link::proof(
                &*inner.options.secret,
                "server",
                &server_nonce,
                client_nonce,
            );
            if send(&control, json!({"link":1,"type":"ready","proof":proof,"profileMode":(inner.options.profile_mode)()})).await {
                control.authenticated.store(true, Ordering::Release);
                inner.changed();
                loop {
                    tokio::select! {
                        biased;
                        _ = stopped.changed() => break,
                        Some(_) = requests.join_next(), if !requests.is_empty() => {},
                        frame = frames.recv() => {
                            let Some((permit, frame)) = frame.filter(|(_, v)| v["type"] == "request") else { break; };
                            let inner = inner.clone();
                            let control = control.clone();
                            requests.spawn(async move {
                                let _permit = permit;
                                dispatch(inner, control, frame).await;
                            });
                        }
                    }
                }
            }
        }
    }
    let _ = control.cancel.send(true);
    frames.close();
    drop(frames);
    while requests.join_next().await.is_some() {}
    let _ = reader_task.await;
    let _ = writer_task.await;
    shutdown_task.abort();
    let _ = shutdown_task.await;
    inner.remove(id);
}

async fn dispatch(inner: Arc<Inner>, control: Arc<ConnectionControl>, mut frame: Value) {
    let request_id = frame["requestId"].take();
    let deadline = frame["deadline"].as_f64().expect("validated deadline");
    let response = if inner.options.clock.now_ms() > deadline {
        inner.error("TIMEOUT", true)
    } else {
        let encrypted = (inner.options.profile_mode)() == "encrypted";
        match protocol::parse_message(frame["message"].take(), true, encrypted) {
            Err(error) => inner.error(error.code, false),
            Ok(request)
                if matches!(
                    request["type"].as_str(),
                    Some(
                        "PAIR_REQUEST"
                            | "OPEN_KEY_SESSION"
                            | "PUSH_OPERATIONS"
                            | "PULL_OPERATIONS"
                            | "ACK"
                            | "LOCK"
                    )
                ) =>
            {
                match inner
                    .options
                    .handler
                    .handle(request, control.session.clone())
                    .await
                {
                    Ok(_) if inner.options.clock.now_ms() > deadline => {
                        inner.error("TIMEOUT", true)
                    }
                    Ok(reply) => reply,
                    Err(_) => inner.error("INTERNAL", true),
                }
            }
            Ok(_) => inner.error("INVALID_MESSAGE", false),
        }
    };
    if !send(
        &control,
        json!({"link":1,"type":"response","requestId":request_id,"message":response}),
    )
    .await
    {
        let _ = control.cancel.send(true);
    }
}
