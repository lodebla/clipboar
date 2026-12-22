use crate::{
    endpoint::{self, Descriptor},
    mailbox::{self, MailboxError},
    protocol::{self, MAX_LINK_FRAME, encode_base64, new_id},
    runtime::Event,
};
use hmac::{Hmac, Mac};
use rand::{RngCore, rngs::OsRng};
use serde_json::{Value, json};
use sha2::Sha256;
#[cfg(unix)]
use std::io::{Read, Write};
use std::{
    collections::HashMap,
    io,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        mpsc::{self, Receiver, Sender},
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use zeroize::Zeroize;

pub fn proof(secret: &[u8], role: &str, server: &str, client: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret).expect("valid HMAC key");
    mac.update(role.as_bytes());
    mac.update(b"\n");
    mac.update(server.as_bytes());
    mac.update(b"\n");
    mac.update(client.as_bytes());
    encode_base64(&mac.finalize().into_bytes())
}
pub fn verify_proof(secret: &[u8], role: &str, server: &str, client: &str, actual: &str) -> bool {
    let expected = proof(secret, role, server, client);
    if expected.len() != actual.len() {
        return false;
    }
    expected
        .bytes()
        .zip(actual.bytes())
        .fold(0_u8, |difference, (a, b)| difference | (a ^ b))
        == 0
}
fn nonce() -> String {
    let mut bytes = [0; 32];
    OsRng.fill_bytes(&mut bytes);
    encode_base64(&bytes)
}
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn is_nonce(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        s.len() == 43
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}
fn exact(value: &Value, keys: &[&str]) -> bool {
    value
        .as_object()
        .is_some_and(|m| m.len() == keys.len() && m.keys().all(|k| keys.contains(&k.as_str())))
}
fn valid_link(value: &Value) -> bool {
    if value["link"] != 1 {
        return false;
    }
    match value["type"].as_str() {
        Some("challenge") => exact(value, &["link", "type", "nonce"]) && is_nonce(&value["nonce"]),
        Some("ready") => {
            exact(value, &["link", "type", "proof", "profileMode"])
                && is_nonce(&value["proof"])
                && matches!(
                    value["profileMode"].as_str(),
                    Some("plain" | "encrypted" | "unknown")
                )
        }
        Some("response") => {
            exact(value, &["link", "type", "requestId", "message"])
                && protocol::is_id(&value["requestId"])
        }
        Some("event") => exact(value, &["link", "type", "message"]),
        _ => false,
    }
}

#[derive(Clone, Copy, Debug)]
pub struct RelayFailure {
    pub code: &'static str,
    pub retryable: bool,
}
impl RelayFailure {
    fn unavailable() -> Self {
        Self {
            code: "DESKTOP_UNAVAILABLE",
            retryable: true,
        }
    }
}
pub enum Command {
    Forward { token: String, message: Value },
    Close,
}
#[derive(Clone, Debug)]
pub struct State {
    pub live: bool,
    pub available: bool,
    pub full: bool,
    pub profile: &'static str,
}
impl Default for State {
    fn default() -> Self {
        Self {
            live: false,
            available: false,
            full: false,
            profile: "unknown",
        }
    }
}
pub struct Relay {
    commands: Sender<Command>,
    pub state: Arc<Mutex<State>>,
}
impl Relay {
    pub fn start(config: PathBuf, events: mpsc::SyncSender<Event>) -> Self {
        let (commands, rx) = mpsc::channel();
        let state = Arc::new(Mutex::new(State::default()));
        let worker_state = Arc::clone(&state);
        let (first_tx, first_rx) = mpsc::channel();
        thread::spawn(move || run(config, rx, events, worker_state, first_tx));
        let _ = first_rx.recv_timeout(Duration::from_millis(1500));
        Self { commands, state }
    }
    pub fn forward(&self, token: String, message: Value) {
        let _ = self.commands.send(Command::Forward { token, message });
    }
    pub fn close(&self) {
        let _ = self.commands.send(Command::Close);
    }
    pub fn snapshot(&self) -> State {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

#[cfg(unix)]
struct Socket(std::os::unix::net::UnixStream);
#[cfg(unix)]
impl Socket {
    fn connect(endpoint: &str) -> io::Result<Self> {
        let stream = std::os::unix::net::UnixStream::connect(crate::json::utf8_lossy(endpoint))?;
        stream.set_read_timeout(Some(Duration::from_millis(20)))?;
        stream.set_write_timeout(Some(Duration::from_secs(15)))?;
        Ok(Self(stream))
    }
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.0.read(buf)
    }
    fn write_all(&mut self, buf: &[u8]) -> io::Result<()> {
        self.0.write_all(buf)
    }
}
#[cfg(windows)]
struct Socket {
    pipe: std::fs::File,
    event: std::os::windows::io::OwnedHandle,
}
#[cfg(windows)]
impl Socket {
    fn connect(endpoint: &str) -> io::Result<Self> {
        use std::os::windows::{ffi::OsStringExt, fs::OpenOptionsExt, io::FromRawHandle};
        use windows_sys::Win32::{
            Storage::FileSystem::FILE_FLAG_OVERLAPPED, System::Threading::CreateEventW,
        };
        let path = std::ffi::OsString::from_wide(&crate::json::utf16(endpoint).collect::<Vec<_>>());
        let pipe = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(FILE_FLAG_OVERLAPPED)
            .open(path)?;
        let event = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
        if event.is_null() {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            pipe,
            event: unsafe { std::os::windows::io::OwnedHandle::from_raw_handle(event) },
        })
    }
    fn complete_io(
        &self,
        timeout: Duration,
        start: impl FnOnce(
            windows_sys::Win32::Foundation::HANDLE,
            *mut windows_sys::Win32::System::IO::OVERLAPPED,
        ) -> windows_sys::Win32::Foundation::BOOL,
    ) -> io::Result<usize> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::{
            Foundation::{ERROR_IO_PENDING, WAIT_TIMEOUT},
            System::{
                IO::{CancelIoEx, GetOverlappedResult, GetOverlappedResultEx, OVERLAPPED},
                Threading::ResetEvent,
            },
        };
        let pipe = self.pipe.as_raw_handle();
        let event = self.event.as_raw_handle();
        if unsafe { ResetEvent(event) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
        overlapped.hEvent = event;
        if start(pipe, &mut overlapped) == 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(ERROR_IO_PENDING as i32) {
                return Err(error);
            }
        }
        let mut transferred = 0;
        let milliseconds = timeout.as_millis().clamp(1, u128::from(u32::MAX - 1)) as u32;
        if unsafe { GetOverlappedResultEx(pipe, &overlapped, &mut transferred, milliseconds, 0) }
            == 0
        {
            let error = io::Error::last_os_error();
            // Cancellation is asynchronous. Drain completion before the caller's
            // buffer, OVERLAPPED, or event can be freed or reused.
            unsafe {
                CancelIoEx(pipe, &overlapped);
                GetOverlappedResult(pipe, &overlapped, &mut transferred, 1);
            }
            return Err(if error.raw_os_error() == Some(WAIT_TIMEOUT as i32) {
                io::ErrorKind::TimedOut.into()
            } else {
                error
            });
        }
        Ok(transferred as usize)
    }
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        use std::os::windows::io::AsRawHandle;
        let mut available = 0;
        let ok = unsafe {
            windows_sys::Win32::System::Pipes::PeekNamedPipe(
                self.pipe.as_raw_handle(),
                std::ptr::null_mut(),
                0,
                std::ptr::null_mut(),
                &mut available,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        if available == 0 {
            thread::sleep(Duration::from_millis(20));
            return Err(io::ErrorKind::WouldBlock.into());
        }
        let count = buf.len().min(available as usize);
        self.complete_io(Duration::from_millis(20), |pipe, overlapped| unsafe {
            windows_sys::Win32::Storage::FileSystem::ReadFile(
                pipe,
                buf.as_mut_ptr(),
                count as u32,
                std::ptr::null_mut(),
                overlapped,
            )
        })
    }
    fn write_all(&mut self, buf: &[u8]) -> io::Result<()> {
        self.write_all_with_timeout(buf, Duration::from_secs(15))
    }
    fn write_all_with_timeout(&mut self, mut buf: &[u8], timeout: Duration) -> io::Result<()> {
        let started = Instant::now();
        while !buf.is_empty() {
            let remaining = timeout
                .checked_sub(started.elapsed())
                .filter(|remaining| !remaining.is_zero())
                .ok_or(io::ErrorKind::TimedOut)?;
            let count = self.complete_io(remaining, |pipe, overlapped| unsafe {
                windows_sys::Win32::Storage::FileSystem::WriteFile(
                    pipe,
                    buf.as_ptr(),
                    buf.len().min(u32::MAX as usize) as u32,
                    std::ptr::null_mut(),
                    overlapped,
                )
            })?;
            if count == 0 {
                return Err(io::ErrorKind::WriteZero.into());
            }
            buf = &buf[count..];
        }
        Ok(())
    }
}
struct Connection {
    socket: Socket,
    pending_bytes: Vec<u8>,
    server_nonce: Option<String>,
    client_nonce: String,
    secret: Vec<u8>,
    started: Instant,
    live: bool,
    pending: HashMap<String, (String, Instant)>,
}
impl Drop for Connection {
    fn drop(&mut self) {
        self.secret.zeroize();
    }
}
impl Connection {
    fn send(&mut self, value: &Value) -> io::Result<bool> {
        let Some(frame) = protocol::encode_frame(value, MAX_LINK_FRAME) else {
            return Ok(false);
        };
        self.socket.write_all(&frame)?;
        Ok(true)
    }
    fn receive(&mut self) -> io::Result<Vec<Value>> {
        let mut buffer = [0; 64 * 1024];
        let read = match self.socket.read(&mut buffer) {
            Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
            Ok(n) => n,
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) =>
            {
                return Ok(Vec::new());
            }
            Err(e) => return Err(e),
        };
        self.pending_bytes.extend_from_slice(&buffer[..read]);
        let mut offset = 0;
        let mut values = Vec::new();
        while self.pending_bytes.len() - offset >= 4 {
            let len = u32::from_le_bytes(
                self.pending_bytes[offset..offset + 4]
                    .try_into()
                    .expect("frame header"),
            ) as usize;
            if len > MAX_LINK_FRAME {
                return Err(io::ErrorKind::InvalidData.into());
            }
            if self.pending_bytes.len() - offset < 4 + len {
                break;
            }
            let value: Value =
                crate::json::parse_frame(&self.pending_bytes[offset + 4..offset + 4 + len])
                    .map_err(|_| io::ErrorKind::InvalidData)?;
            if !valid_link(&value) {
                return Err(io::ErrorKind::InvalidData.into());
            }
            values.push(value);
            offset += 4 + len;
        }
        if offset > 0 {
            self.pending_bytes.drain(..offset);
        }
        Ok(values)
    }
}
fn set_state(
    state: &Arc<Mutex<State>>,
    connection: Option<&Connection>,
    descriptor: Option<&Descriptor>,
    live_mode: &'static str,
) {
    let mut state = state.lock().unwrap_or_else(|e| e.into_inner());
    state.live = connection.is_some_and(|c| c.live);
    state.available = descriptor.is_some();
    state.profile = if state.live {
        live_mode
    } else {
        descriptor.map_or("unknown", |d| {
            if d.profile_mode == "encrypted" {
                "encrypted"
            } else {
                "plain"
            }
        })
    };
}
fn notify(events: &mpsc::SyncSender<Event>) {
    let _ = events.send(Event::DesktopStatus);
}
fn finish(events: &mpsc::SyncSender<Event>, token: String, result: Result<Value, RelayFailure>) {
    let _ = events.send(Event::RelayResult { token, result });
}

fn run(
    config: PathBuf,
    commands: Receiver<Command>,
    events: mpsc::SyncSender<Event>,
    state: Arc<Mutex<State>>,
    first: Sender<()>,
) {
    let mut descriptor: Option<Descriptor> = None;
    let mut connection: Option<Connection> = None;
    let mut live_mode = "unknown";
    let mut retry = Instant::now();
    let mut secret_cache: Option<(SystemTime, u64, Vec<u8>)> = None;
    let mut first = Some(first);
    loop {
        if connection.is_none() && Instant::now() >= retry {
            descriptor = endpoint::read_descriptor(&config);
            set_state(&state, None, descriptor.as_ref(), live_mode);
            if let Some(d) = descriptor.as_ref() {
                let secret_file = config.join("desktop-link.secret");
                let info = std::fs::metadata(secret_file)
                    .ok()
                    .and_then(|m| Some((m.modified().ok()?, m.len())));
                if let Some((mtime, len)) = info {
                    if secret_cache
                        .as_ref()
                        .is_none_or(|(t, n, _)| *t != mtime || *n != len)
                    {
                        if let Some((_, _, mut old)) = secret_cache.take() {
                            old.zeroize();
                        }
                        secret_cache = endpoint::read_secret(&config).map(|s| (mtime, len, s));
                    }
                    if let Some((_, _, secret)) = &secret_cache
                        && let Ok(socket) = Socket::connect(&d.endpoint)
                    {
                        connection = Some(Connection {
                            socket,
                            pending_bytes: Vec::new(),
                            server_nonce: None,
                            client_nonce: nonce(),
                            secret: secret.clone(),
                            started: Instant::now(),
                            live: false,
                            pending: HashMap::new(),
                        });
                    }
                }
            }
            if connection.is_none() {
                if let Some(first) = first.take() {
                    let _ = first.send(());
                }
                retry = Instant::now() + Duration::from_secs(5);
            }
        }
        let command = if connection.is_some() {
            commands.try_recv().ok()
        } else {
            match commands.recv_timeout(
                retry
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(50)),
            ) {
                Ok(c) => Some(c),
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Err(_) => None,
            }
        };
        if let Some(command) = command {
            match command {
                Command::Close => break,
                Command::Forward { token, mut message } => {
                    if let Some(c) = connection.as_mut().filter(|c| c.live) {
                        let request_id = new_id();
                        let mut request = json!({"link":1,"type":"request","requestId":request_id,"deadline":now_ms()+14_000});
                        request["message"] = message;
                        match c.send(&request) {
                            Ok(true) => {
                                c.pending.insert(
                                    request_id,
                                    (token, Instant::now() + Duration::from_secs(15)),
                                );
                            }
                            Ok(false) => finish(
                                &events,
                                token,
                                Err(RelayFailure {
                                    code: "RESPONSE_TOO_LARGE",
                                    retryable: false,
                                }),
                            ),
                            Err(_) => {
                                finish(&events, token, Err(RelayFailure::unavailable()));
                                drop_connection(
                                    &mut connection,
                                    &events,
                                    &state,
                                    &mut retry,
                                    descriptor.as_ref(),
                                    &mut live_mode,
                                    &mut first,
                                );
                            }
                        }
                    } else if message["type"] != "PUSH_OPERATIONS" {
                        finish(&events, token, Err(RelayFailure::unavailable()));
                    } else {
                        descriptor = endpoint::read_descriptor(&config).or(descriptor);
                        set_state(&state, connection.as_ref(), descriptor.as_ref(), live_mode);
                        let result = if let Some(d) = descriptor.as_ref() {
                            match mailbox::write_operations(
                                d,
                                message["operations"]
                                    .as_array()
                                    .map(Vec::as_slice)
                                    .unwrap_or(&[]),
                            ) {
                                Ok(()) => {
                                    state.lock().unwrap_or_else(|e| e.into_inner()).full = false;
                                    let mut reply = protocol::message("ACK");
                                    let operation_ids = message["operations"]
                                        .as_array_mut()
                                        .map(|operations| {
                                            operations
                                                .iter_mut()
                                                .map(|op| op["operationId"].take())
                                                .collect()
                                        })
                                        .unwrap_or_default();
                                    reply["ack"] = json!({"actorId":"offline-mailbox","vector":{}});
                                    reply["ack"]["operationIds"] = Value::Array(operation_ids);
                                    Ok(reply)
                                }
                                Err(MailboxError::Full) => {
                                    state.lock().unwrap_or_else(|e| e.into_inner()).full = true;
                                    Err(RelayFailure {
                                        code: "MAILBOX_FULL",
                                        retryable: false,
                                    })
                                }
                                Err(MailboxError::Busy) => Err(RelayFailure::unavailable()),
                                Err(MailboxError::Io) => Err(RelayFailure {
                                    code: "INTERNAL",
                                    retryable: true,
                                }),
                            }
                        } else {
                            Err(RelayFailure::unavailable())
                        };
                        finish(&events, token, result);
                    }
                }
            }
        }
        let mut failed = false;
        if let Some(c) = connection.as_mut() {
            if !c.live && c.started.elapsed() >= Duration::from_secs(5) {
                failed = true;
            } else {
                match c.receive() {
                    Err(_) => failed = true,
                    Ok(messages) => {
                        for mut value in messages {
                            if !c.live {
                                if value["type"] == "challenge" && c.server_nonce.is_none() {
                                    let server =
                                        value["nonce"].as_str().unwrap_or_default().to_owned();
                                    let auth = json!({"link":1,"type":"auth","clientNonce":c.client_nonce,"proof":proof(&c.secret,"client",&server,&c.client_nonce)});
                                    c.server_nonce = Some(server);
                                    if c.send(&auth).is_err() {
                                        failed = true;
                                        break;
                                    }
                                } else if value["type"] == "ready"
                                    && c.server_nonce.as_ref().is_some_and(|s| {
                                        verify_proof(
                                            &c.secret,
                                            "server",
                                            s,
                                            &c.client_nonce,
                                            value["proof"].as_str().unwrap_or_default(),
                                        )
                                    })
                                {
                                    c.live = true;
                                    live_mode = match value["profileMode"].as_str() {
                                        Some("encrypted") => "encrypted",
                                        Some("plain") => "plain",
                                        _ => "unknown",
                                    };
                                    state.lock().unwrap_or_else(|e| e.into_inner()).full = false;
                                    set_state(&state, Some(c), descriptor.as_ref(), live_mode);
                                    if let Some(first) = first.take() {
                                        let _ = first.send(());
                                    }
                                    notify(&events);
                                } else {
                                    failed = true;
                                    break;
                                }
                            } else if value["type"] == "response" {
                                if let Some((token, _)) = value["requestId"]
                                    .as_str()
                                    .and_then(|id| c.pending.remove(id))
                                {
                                    finish(&events, token, Ok(value["message"].take()));
                                }
                            } else if value["type"] == "event" {
                                let _ = events.send(Event::DesktopMessage(value["message"].take()));
                            } else {
                                failed = true;
                                break;
                            }
                        }
                    }
                }
            }
            c.pending
                .retain(|_, (_, expires)| *expires > Instant::now());
        }
        if failed {
            drop_connection(
                &mut connection,
                &events,
                &state,
                &mut retry,
                descriptor.as_ref(),
                &mut live_mode,
                &mut first,
            );
        }
    }
    if let Some((_, _, mut secret)) = secret_cache {
        secret.zeroize();
    }
}
fn drop_connection(
    connection: &mut Option<Connection>,
    events: &mpsc::SyncSender<Event>,
    state: &Arc<Mutex<State>>,
    retry: &mut Instant,
    descriptor: Option<&Descriptor>,
    live_mode: &mut &'static str,
    first: &mut Option<Sender<()>>,
) {
    if let Some(mut c) = connection.take() {
        let was_live = c.live;
        for (_, (token, _)) in c.pending.drain() {
            finish(events, token, Err(RelayFailure::unavailable()));
        }
        *live_mode = "unknown";
        set_state(state, None, descriptor, "unknown");
        if was_live {
            notify(events);
        }
    }
    if let Some(first) = first.take() {
        let _ = first.send(());
    }
    *retry = Instant::now() + Duration::from_secs(5);
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::os::windows::io::{AsRawHandle, FromRawHandle};
    use windows_sys::Win32::{
        Foundation::{ERROR_PIPE_CONNECTED, INVALID_HANDLE_VALUE},
        Storage::FileSystem::PIPE_ACCESS_DUPLEX,
        System::Pipes::{ConnectNamedPipe, CreateNamedPipeW, PIPE_TYPE_BYTE, PIPE_WAIT},
    };

    fn pipe_pair() -> (std::fs::File, Socket) {
        let endpoint = format!(r"\\.\pipe\clipboard-host-test-{}", new_id());
        let name: Vec<_> = endpoint.encode_utf16().chain(Some(0)).collect();
        let handle = unsafe {
            CreateNamedPipeW(
                name.as_ptr(),
                PIPE_ACCESS_DUPLEX,
                PIPE_TYPE_BYTE | PIPE_WAIT,
                1,
                1024,
                1024,
                0,
                std::ptr::null(),
            )
        };
        assert_ne!(handle, INVALID_HANDLE_VALUE);
        let server = unsafe { std::fs::File::from_raw_handle(handle) };
        let client = Socket::connect(&endpoint).unwrap();
        if unsafe { ConnectNamedPipe(server.as_raw_handle(), std::ptr::null_mut()) } == 0 {
            assert_eq!(
                io::Error::last_os_error().raw_os_error(),
                Some(ERROR_PIPE_CONNECTED as i32)
            );
        }
        (server, client)
    }

    #[test]
    fn named_pipe_reads_and_writes_preserve_bytes() {
        let (mut server, mut client) = pipe_pair();
        client.write_all(b"request").unwrap();
        let mut request = [0; 7];
        server.read_exact(&mut request).unwrap();
        assert_eq!(&request, b"request");
        server.write_all(b"response").unwrap();
        let mut response = [0; 8];
        assert_eq!(client.read(&mut response).unwrap(), response.len());
        assert_eq!(&response, b"response");
    }

    #[test]
    fn stalled_named_pipe_write_times_out_and_releases_the_connection() {
        let (mut server, mut client) = pipe_pair();
        let started = Instant::now();
        let result =
            client.write_all_with_timeout(&vec![0; 1024 * 1024], Duration::from_millis(100));
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::TimedOut);
        assert!(started.elapsed() < Duration::from_secs(2));
        drop(client);
        // A pending write must not retain the client handle after cancellation.
        let mut received = Vec::new();
        let result = server.read_to_end(&mut received);
        assert!(result.is_ok() || result.unwrap_err().kind() == io::ErrorKind::BrokenPipe);
    }
}
