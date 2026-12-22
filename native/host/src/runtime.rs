use crate::{
    endpoint,
    link::{Relay, RelayFailure},
    protocol::{self, ChunkAssembler, FrameReader, MAX_FRAME},
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    io::{self, Write},
    sync::{
        Arc, Condvar, Mutex,
        mpsc::{self, SyncSender},
    },
    thread,
    time::{Duration, Instant},
};

pub enum Event {
    Browser(Result<Value, &'static str>),
    Eof,
    DesktopStatus,
    DesktopMessage(Value),
    RelayResult {
        token: String,
        result: Result<Value, RelayFailure>,
    },
    OutputClosed,
}
struct Queue {
    frames: VecDeque<Vec<u8>>,
    bytes: usize,
    closed: bool,
}
struct Output {
    queue: Mutex<Queue>,
    changed: Condvar,
}
impl Output {
    fn new() -> Self {
        Self {
            queue: Mutex::new(Queue {
                frames: VecDeque::new(),
                bytes: 0,
                closed: false,
            }),
            changed: Condvar::new(),
        }
    }
    fn emit(&self, frame: Vec<u8>) -> bool {
        let mut queue = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        if queue.closed || queue.bytes > 32 * 1024 * 1024 {
            return false;
        }
        queue.bytes += frame.len();
        queue.frames.push_back(frame);
        self.changed.notify_all();
        true
    }
    fn input_ready(&self) -> bool {
        let mut queue = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        while !queue.closed && queue.bytes > 64 * 1024 {
            queue = self.changed.wait(queue).unwrap_or_else(|e| e.into_inner());
        }
        !queue.closed
    }
    fn close(&self) {
        let mut queue = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        queue.closed = true;
        self.changed.notify_all();
    }
    fn run(&self, events: SyncSender<Event>) {
        let stdout = io::stdout();
        let mut stdout = stdout.lock();
        loop {
            let frame = {
                let mut q = self.queue.lock().unwrap_or_else(|e| e.into_inner());
                while q.frames.is_empty() && !q.closed {
                    q = self.changed.wait(q).unwrap_or_else(|e| e.into_inner());
                }
                match q.frames.pop_front() {
                    Some(f) => f,
                    None => break,
                }
            };
            if stdout
                .write_all(&frame)
                .and_then(|()| stdout.flush())
                .is_err()
            {
                self.close();
                let _ = events.send(Event::OutputClosed);
                break;
            }
            let mut q = self.queue.lock().unwrap_or_else(|e| e.into_inner());
            q.bytes = q.bytes.saturating_sub(frame.len());
            self.changed.notify_all();
        }
    }
}
struct ReplyContext {
    id: String,
    expected: &'static str,
}
struct Pending {
    request: ReplyContext,
    expires: Instant,
}
struct Runtime {
    relay: Relay,
    output: Arc<Output>,
    hello: Option<Value>,
    assembler: ChunkAssembler,
    pending: HashMap<String, Pending>,
    frames_in: u64,
    frames_out: u64,
    errors: u64,
    last_error: &'static str,
    closed: bool,
}
impl Runtime {
    fn profile(&self) -> &str {
        let profile = self.relay.snapshot().profile;
        if profile != "unknown" {
            profile
        } else {
            self.hello
                .as_ref()
                .and_then(|h| h["profile"]["mode"].as_str())
                .unwrap_or("unknown")
        }
    }
    fn encrypted(&self) -> bool {
        self.relay.snapshot().profile == "encrypted"
            || self
                .hello
                .as_ref()
                .is_some_and(|h| h["profile"]["mode"] == "encrypted")
    }
    fn status(&self, reply_to: Option<&str>) -> Value {
        let snapshot = self.relay.snapshot();
        let mut message = protocol::message("STATUS");
        if let Some(id) = reply_to {
            message["replyTo"] = id.into();
        }
        message["status"] = json!({"hostVersion":env!("CLIPBOARD_APP_VERSION"),"desktop":if snapshot.live{"live"}else{"offline"},"mailbox":if !snapshot.available{"unavailable"}else if snapshot.full{"full"}else{"available"},"profile":self.profile()});
        message
    }
    fn emit(&mut self, value: Value) -> bool {
        let Some(parts) = protocol::split_message(&value, protocol::new_id) else {
            return false;
        };
        for frame in parts {
            self.frames_out += 1;
            if !self.output.emit(frame) {
                self.closed = true;
                return false;
            }
        }
        true
    }
    fn error(&mut self, code: &'static str, retryable: bool, reply_to: Option<&str>) {
        self.error_details(code, retryable, reply_to, false);
    }
    fn error_details(
        &mut self,
        code: &'static str,
        retryable: bool,
        reply_to: Option<&str>,
        supported_versions: bool,
    ) {
        self.errors += 1;
        self.last_error = code;
        let mut value = protocol::message("ERROR");
        if let Some(id) = reply_to {
            value["replyTo"] = id.into();
        }
        value["error"] = json!({"code":code,"message":protocol::error_text(code).unwrap_or("Internal relay error"),"retryable":retryable});
        if supported_versions {
            value["error"]["supportedVersions"] = json!([1]);
        }
        self.emit(value);
    }
    fn handle(&mut self, value: Value) {
        let message = match protocol::parse_message(value, true, self.encrypted()) {
            Ok(value) => value,
            Err(e) => {
                self.error_details(
                    e.code,
                    false,
                    e.reply_to.as_deref(),
                    e.code == "UNSUPPORTED_VERSION",
                );
                return;
            }
        };
        let kind = message["type"].as_str().unwrap_or("");
        let id = message["id"].as_str().unwrap_or("");
        if kind == "CHUNK" {
            let transfer = message["chunk"]["transferId"].as_str().unwrap_or("");
            match self.assembler.accept(&message["chunk"]) {
                Err(protocol::ChunkError::InvalidTransfer) => {
                    self.error("TRANSFER_INVALID", false, Some(transfer))
                }
                Err(protocol::ChunkError::InvalidMessage) => {
                    self.error("INVALID_MESSAGE", false, None)
                }
                Ok(Some(value)) if value["type"] == "CHUNK" => {
                    self.error("TRANSFER_INVALID", false, Some(transfer))
                }
                Ok(Some(value)) => self.handle(value),
                Ok(None) => {}
            }
            return;
        }
        if kind == "HELLO" {
            self.hello = Some(message.clone());
            self.emit(self.status(Some(id)));
            return;
        }
        if self.hello.is_none() {
            self.error("HANDSHAKE_REQUIRED", true, Some(id));
            return;
        }
        if kind == "DIAGNOSTICS" {
            let snapshot = self.relay.snapshot();
            let mut value = protocol::message("DIAGNOSTICS");
            value["replyTo"] = id.into();
            value["diagnostics"] = json!({"hostVersion":env!("CLIPBOARD_APP_VERSION"),"protocolVersion":1,"desktop":if snapshot.live{"live"}else{"offline"},"mailbox":if !snapshot.available{"unavailable"}else if snapshot.full{"full"}else{"available"},"profile":self.profile(),"framesIn":self.frames_in,"framesOut":self.frames_out,"errors":self.errors,"lastErrorCode":self.last_error});
            self.emit(value);
            return;
        }
        if ["PUSH_OPERATIONS", "PULL_OPERATIONS", "ACK"].contains(&kind)
            && self.profile() == "unknown"
        {
            self.error("PROFILE_UNKNOWN", true, Some(id));
            return;
        }
        let token = protocol::new_id();
        self.pending.insert(
            token.clone(),
            Pending {
                request: ReplyContext {
                    id: id.to_owned(),
                    expected: protocol::expected_reply(kind),
                },
                expires: Instant::now() + Duration::from_secs(15),
            },
        );
        self.relay.forward(token, message);
    }
    fn deliver(&mut self, mut candidate: Value, request: Option<ReplyContext>) {
        let reply_to = request.as_ref().map(|request| request.id.as_str());
        if let Some(id) = reply_to
            && let Some(object) = candidate.as_object_mut()
        {
            object.insert("replyTo".into(), id.into());
        }
        let message = match protocol::parse_message(candidate, false, self.encrypted()) {
            Ok(v) => v,
            Err(e) => {
                if e.code == "PLAINTEXT_IN_ENCRYPTED_PROFILE" {
                    self.error(e.code, false, reply_to);
                } else if request.is_some() {
                    self.error("INTERNAL", true, reply_to);
                }
                return;
            }
        };
        let kind = message["type"].as_str().unwrap_or("");
        let Some(request) = request.as_ref() else {
            if kind == "STATUS" {
                self.emit(self.status(None));
            } else if ["LOCK", "PUSH_OPERATIONS"].contains(&kind) {
                self.emit(message);
            }
            return;
        };
        if kind == "ERROR" {
            let code = message["error"]["code"]
                .as_str()
                .and_then(canonical_code)
                .unwrap_or("INTERNAL");
            self.error(
                code,
                message["error"]["retryable"].as_bool().unwrap_or(true),
                reply_to,
            );
            return;
        }
        if kind != request.expected {
            self.error("INTERNAL", true, reply_to);
            return;
        }
        let reply = if kind == "STATUS" {
            self.status(reply_to)
        } else {
            message
        };
        if !self.emit(reply) {
            self.error("RESPONSE_TOO_LARGE", false, reply_to);
        }
    }
}
fn canonical_code(value: &str) -> Option<&'static str> {
    [
        "FRAME_TOO_LARGE",
        "MALFORMED_JSON",
        "INVALID_MESSAGE",
        "INVALID_ID",
        "UNKNOWN_TYPE",
        "UNSUPPORTED_VERSION",
        "HANDSHAKE_REQUIRED",
        "PROFILE_UNKNOWN",
        "TRANSFER_INVALID",
        "PLAINTEXT_IN_ENCRYPTED_PROFILE",
        "DESKTOP_UNAVAILABLE",
        "PROFILE_LOCKED",
        "NOT_PAIRED",
        "MAILBOX_FULL",
        "RESPONSE_TOO_LARGE",
        "TIMEOUT",
        "INTERNAL",
    ]
    .into_iter()
    .find(|code| *code == value)
}

pub fn run() {
    let (events, receiver) = mpsc::sync_channel(64);
    let output = Arc::new(Output::new());
    let writer_output = Arc::clone(&output);
    let writer_events = events.clone();
    let writer = thread::spawn(move || writer_output.run(writer_events));
    let relay = Relay::start(endpoint::config_dir(), events.clone());
    // The old runtime subscribes only after its initial relay attempt.
    // Discard events before that boundary, before attaching browser stdin.
    while receiver.try_recv().is_ok() {}
    let reader_output = Arc::clone(&output);
    let reader_events = events;
    thread::spawn(move || {
        let stdin = io::stdin();
        let mut reader = FrameReader::new(stdin.lock(), MAX_FRAME);
        loop {
            if !reader_output.input_ready() {
                break;
            }
            match reader.next_frame() {
                Ok(Some(frame)) => {
                    if reader_events.send(Event::Browser(frame)).is_err() {
                        break;
                    }
                }
                _ => {
                    let _ = reader_events.send(Event::Eof);
                    break;
                }
            }
        }
    });
    let mut runtime = Runtime {
        relay,
        output: Arc::clone(&output),
        hello: None,
        assembler: ChunkAssembler::default(),
        pending: HashMap::new(),
        frames_in: 0,
        frames_out: 0,
        errors: 0,
        last_error: "",
        closed: false,
    };
    while !runtime.closed {
        match receiver.recv_timeout(Duration::from_millis(20)) {
            Ok(Event::Eof | Event::OutputClosed) => break,
            Ok(Event::Browser(frame)) => {
                runtime.frames_in += 1;
                match frame {
                    Ok(value) => runtime.handle(value),
                    Err(code) => runtime.error(code, false, None),
                }
            }
            Ok(Event::DesktopStatus) => {
                runtime.emit(runtime.status(None));
            }
            Ok(Event::DesktopMessage(value)) => runtime.deliver(value, None),
            Ok(Event::RelayResult { token, result }) => {
                if let Some(pending) = runtime.pending.remove(&token) {
                    match result {
                        Ok(value) => runtime.deliver(value, Some(pending.request)),
                        Err(error) => {
                            runtime.error(error.code, error.retryable, Some(&pending.request.id))
                        }
                    }
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        let expired: Vec<_> = runtime
            .pending
            .iter()
            .filter(|(_, p)| p.expires <= Instant::now())
            .map(|(id, _)| id.clone())
            .collect();
        for token in expired {
            if let Some(pending) = runtime.pending.remove(&token) {
                runtime.error("TIMEOUT", true, Some(&pending.request.id));
            }
        }
    }
    runtime.relay.close();
    output.close();
    drop(receiver);
    let _ = writer.join();
}
