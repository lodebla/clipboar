//! Main must build native/host first and set CLIPBOARD_NATIVE_HOST_BINARY to
//! its absolute binary path. Missing/unusable binaries fail; this test never skips.
mod common;
use clipboard_manager_host::{
    json,
    protocol::{self, ChunkAssembler, FrameReader},
};
use common::*;
use desktop_contracts::{RevisionVector, SyncOperation, ports::HistoryStore, surface_events::SurfaceSyncStatus};
use desktop_crypto::ProfileCrypto;
use desktop_store::{FileHistoryStore, StoreOptions};
use desktop_sync::{
    DesktopSync, SyncOptions,
    endpoint::NativeSecretProtector,
};
use serde_json::{Value, json as value};
use std::{
    fs,
    io::{self, BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    sync::{Arc, Mutex, mpsc},
    thread::JoinHandle,
    time::Duration,
};

struct CapturedStdout {
    source: ChildStdout,
    bytes: Arc<Mutex<Vec<u8>>>,
}
impl Read for CapturedStdout {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let count = self.source.read(buffer)?;
        self.bytes.lock().unwrap().extend_from_slice(&buffer[..count]);
        Ok(count)
    }
}

const HOST_BINARY_ENV: &str = "CLIPBOARD_NATIVE_HOST_BINARY";
struct NativeHost {
    child: Child,
    stdin: Option<ChildStdin>,
    messages: mpsc::Receiver<Value>,
    reader: Option<JoinHandle<Result<(), String>>>,
    stderr_reader: Option<JoinHandle<Vec<u8>>>,
    stdout_bytes: Arc<Mutex<Vec<u8>>>,
    frames: Arc<Mutex<Vec<Value>>>,
}
impl NativeHost {
    fn spawn(config: &std::path::Path) -> Self {
        let path = PathBuf::from(
            std::env::var_os(HOST_BINARY_ENV)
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
            .stderr(Stdio::piped())
            .spawn()
            .expect("native/host binary must be executable");
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let stdout_bytes = Arc::new(Mutex::new(Vec::new()));
        let frames_seen = Arc::new(Mutex::new(Vec::new()));
        let captured = CapturedStdout { source: stdout, bytes: stdout_bytes.clone() };
        let seen_by_reader = frames_seen.clone();
        let (send, messages) = mpsc::channel();
        let reader = std::thread::spawn(move || {
            let mut frames = FrameReader::new(captured, protocol::MAX_FRAME);
            let mut chunks = ChunkAssembler::default();
            loop {
                let frame = match frames.next_frame() {
                    Ok(Some(Ok(frame))) => frame,
                    Ok(Some(Err(code))) => return Err(format!("invalid native host frame: {code}")),
                    Ok(None) => return Ok(()),
                    Err(error) => return Err(error.to_string()),
                };
                let message = if frame["type"] == "CHUNK" {
                    match chunks.accept(&frame["chunk"]) {
                        Ok(Some(value)) => value,
                        Ok(None) => continue,
                        Err(error) => return Err(format!("invalid chunked transfer: {error:?}")),
                    }
                } else {
                    frame
                };
                seen_by_reader.lock().unwrap().push(message.clone());
                if send.send(message).is_err() {
                    return Ok(());
                }
            }
        });
        let stderr_reader = std::thread::spawn(move || {
            let mut stderr = stderr;
            let mut bytes = Vec::new();
            let _ = stderr.read_to_end(&mut bytes);
            bytes
        });
        Self {
            child,
            stdin: Some(stdin),
            messages,
            reader: Some(reader),
            stderr_reader: Some(stderr_reader),
            stdout_bytes,
            frames: frames_seen,
        }
    }
    fn send(&mut self, message: Value) {
        let stdin = self.stdin.as_mut().expect("native host stdin open");
        for frame in
            protocol::split_message(&message, protocol::new_id).expect("valid native transfer size")
        {
            stdin.write_all(&frame).expect("native host stdin open");
        }
        stdin.flush().unwrap();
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
    fn finish(mut self) -> NativeHostExit {
        drop(self.stdin.take());
        let status = self.child.wait().expect("native host exits after stdin closes");
        let reader = self.reader.take().unwrap().join().unwrap();
        let stderr = self.stderr_reader.take().unwrap().join().unwrap();
        let stdout = self.stdout_bytes.lock().unwrap().clone();
        let frames = self.frames.lock().unwrap().clone();
        (frames, stdout, stderr, reader, status)
    }
}
/// Frames, raw stdout, stderr, reader outcome and exit status of a finished native host.
type NativeHostExit = (Vec<Value>, Vec<u8>, Vec<u8>, Result<(), String>, std::process::ExitStatus);

impl Drop for NativeHost {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
        if let Some(reader) = self.stderr_reader.take() {
            let _ = reader.join();
        }
    }
}

fn assert_stdout_contains_only_protocol_frames(stdout: &[u8]) {
    let mut cursor = 0;
    while cursor < stdout.len() {
        assert!(stdout.len() - cursor >= 4, "native host wrote unframed stdout bytes");
        let length = u32::from_le_bytes(stdout[cursor..cursor + 4].try_into().unwrap()) as usize;
        cursor += 4;
        assert!(length <= protocol::MAX_FRAME, "native host exceeded the protocol frame limit");
        let end = cursor.checked_add(length).expect("frame end does not overflow");
        assert!(end <= stdout.len(), "native host wrote a truncated protocol frame");
        let message = clipboard_manager_host::json::parse_frame(&stdout[cursor..end])
            .expect("native host stdout contains valid framed JSON");
        assert_eq!(message["protocolVersion"], 1);
        assert!(message["id"].is_string());
        assert!(message["type"].is_string());
        cursor = end;
    }
}
#[test]
fn native_binary_hello_auth_push_pull_ack_and_chunk_relay_reach_real_store() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    let env = runtime.block_on(Environment::plain());
    let service = runtime.block_on(env.sync(None));
    let mut native = NativeHost::spawn(&env.config);
    native.send(value!({"protocolVersion":1,"id":"before-hello","type":"PULL_OPERATIONS","since":{},"limit":1}));
    assert_eq!(
        native.reply("before-hello")["error"]["code"],
        "HANDSHAKE_REQUIRED"
    );
    native.send(value!({"protocolVersion":1,"id":"hello-native","type":"HELLO","client":{"kind":"probe","actorId":"browser-fixture","extensionVersion":"fixture"},"profile":{"profileId":"fixture-profile","mode":"plain"}}));
    let hello = native.reply("hello-native");
    assert_eq!(hello["type"], "STATUS");
    assert_eq!(hello["status"]["desktop"], "live");
    assert_eq!(hello["status"]["profile"], "plain");
    assert_eq!(
        service.status(),
        SurfaceSyncStatus::Live,
        "live requires the native binary to complete mutual HMAC authentication"
    );
    let operation = fixture_operation();
    native.send(value!({"protocolVersion":1,"id":"push-native1","type":"PUSH_OPERATIONS","operations":[operation]}));
    let ack = native.reply("push-native1");
    assert_eq!(
        ack["type"],
        "ACK",
        "Native host returned: {ack}; store committed: {}",
        runtime
            .block_on(env.store.get_payload("fixture-clip"))
            .unwrap()
            .is_some()
    );
    assert_eq!(ack["ack"]["operationIds"], value!(["operation-fixture"]));
    let payload = runtime
        .block_on(env.store.get_payload("fixture-clip"))
        .unwrap()
        .unwrap();
    assert_eq!(payload.content, "Fixture è 😀");
    native.send(value!({"protocolVersion":1,"id":"pull-native1","type":"PULL_OPERATIONS","since":{},"limit":256}));
    let pulled = native.reply("pull-native1");
    assert_eq!(pulled["type"], "PUSH_OPERATIONS");
    assert_eq!(pulled["operations"][0]["operationId"], "operation-fixture");
    native.send(value!({"protocolVersion":1,"id":"ack-native01","type":"ACK","ack":{"actorId":"browser-fixture","vector":ack["ack"]["vector"]}}));
    assert_eq!(native.reply("ack-native01")["type"], "STATUS");

    // Force real browser-side CHUNK -> host assembly -> authenticated local link,
    // and the reverse split path on pull, with a genuine operation shape.
    let mut large = serde_json::to_value(fixture_operation()).unwrap();
    large["operationId"] = "operation-large".into();
    large["targetId"] = "large-clip".into();
    large["clock"]["wallTime"] = Value::from(43);
    large["encryptedBody"]["body"]["item"]["id"] = "large-clip".into();
    large["encryptedBody"]["body"]["item"]["content"] =
        Value::String("è".repeat(protocol::MAX_FRAME));
    let large_content_bytes = json::bytes(&large["encryptedBody"]["body"]["item"]["content"]).len();
    assert!(large_content_bytes > protocol::MAX_FRAME);
    native.send(value!({"protocolVersion":1,"id":"push-large01","type":"PUSH_OPERATIONS","operations":[large]}));
    assert_eq!(native.reply("push-large01")["type"], "ACK");
    native.send(value!({"protocolVersion":1,"id":"pull-large01","type":"PULL_OPERATIONS","since":{},"limit":256}));
    let pulled = native.reply("pull-large01");
    assert_eq!(pulled["type"], "PUSH_OPERATIONS");
    assert_eq!(pulled["operations"].as_array().unwrap().len(), 2);
    assert!(
        runtime
            .block_on(env.store.get_payload("large-clip"))
            .unwrap()
            .unwrap()
            .content
            .len()
            > protocol::MAX_FRAME
    );
    assert_eq!(
        runtime
            .block_on(env.store.export_operations(RevisionVector::new(), None))
            .unwrap()
            .len(),
        2
    );
    drop(native);
    runtime.block_on(service.stop()).unwrap();
    runtime.block_on(env.store.close()).unwrap();
}
#[test]
fn security_native_binary_keeps_private_data_in_framed_protocol_without_logging_it() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    let env = runtime.block_on(Environment::plain());
    let service = runtime.block_on(env.sync(None));
    let mut native = NativeHost::spawn(&env.config);
    let secret = format!("native-private-{}", uuid::Uuid::new_v4().simple());

    native.send(value!({
        "protocolVersion": 1,
        "id": "before-hello-private",
        "type": "PULL_OPERATIONS",
        "since": {},
        "limit": 1,
        "privateMarker": secret
    }));
    let rejected_before_hello = native.reply("before-hello-private");
    assert_eq!(rejected_before_hello["type"], "ERROR");
    assert!(!rejected_before_hello.to_string().contains(&secret));

    native.send(value!({
        "protocolVersion": 1,
        "id": "hello-private",
        "type": "HELLO",
        "client": { "kind": "probe", "actorId": "browser-private", "extensionVersion": "fixture" },
        "profile": { "profileId": "fixture-profile", "mode": "plain" }
    }));
    assert_eq!(native.reply("hello-private")["type"], "STATUS");
    assert_eq!(service.status(), SurfaceSyncStatus::Live);

    let mut operation = serde_json::to_value(fixture_operation()).unwrap();
    operation["operationId"] = "private-operation-01".into();
    operation["actorId"] = "browser-private".into();
    operation["clock"]["actorId"] = "browser-private".into();
    operation["targetId"] = "private-clip".into();
    operation["encryptedBody"]["body"]["item"]["id"] = "private-clip".into();
    operation["encryptedBody"]["body"]["item"]["content"] = secret.clone().into();
    native.send(value!({
        "protocolVersion": 1,
        "id": "push-private",
        "type": "PUSH_OPERATIONS",
        "operations": [operation]
    }));
    assert_eq!(native.reply("push-private")["type"], "ACK");
    assert_eq!(
        runtime.block_on(env.store.get_payload("private-clip")).unwrap().unwrap().content,
        secret
    );

    native.send(value!({
        "protocolVersion": 1,
        "id": "pull-private",
        "type": "PULL_OPERATIONS",
        "since": {},
        "limit": 256
    }));
    let pulled = native.reply("pull-private");
    assert_eq!(pulled["type"], "PUSH_OPERATIONS");
    assert!(pulled.to_string().contains(&secret));

    native.send(value!({
        "protocolVersion": 1,
        "id": "invalid-private",
        "type": "PUSH_OPERATIONS",
        "operations": [{ "privateMarker": secret }]
    }));
    let rejected = native.reply("invalid-private");
    assert_eq!(rejected["type"], "ERROR");
    assert!(!rejected.to_string().contains(&secret));

    let (frames, stdout, stderr, reader_result, status) = native.finish();
    assert!(status.success(), "native host exited unsuccessfully: {status}");
    assert!(reader_result.is_ok(), "native host stdout was not valid framed protocol: {reader_result:?}");
    assert_stdout_contains_only_protocol_frames(&stdout);
    assert!(stderr.is_empty(), "native host wrote to stderr: {}", String::from_utf8_lossy(&stderr));
    assert_eq!(
        frames
            .iter()
            .filter(|frame| frame["type"] == "PUSH_OPERATIONS" && frame.to_string().contains(&secret))
            .count(),
        1,
        "the private value should appear only in the valid sync response frame"
    );
    assert!(frames
        .iter()
        .filter(|frame| frame["type"] != "PUSH_OPERATIONS")
        .all(|frame| !frame.to_string().contains(&secret)));

    runtime.block_on(service.stop()).unwrap();
    runtime.block_on(env.store.close()).unwrap();
}
fn run_sync_crash_child() {
    let Some(root) = std::env::var_os("DESKTOP_STORE_CRASH_ROOT") else {
        return;
    };
    let runtime = tokio::runtime::Runtime::new().unwrap();
    runtime.block_on(async {
        let root = PathBuf::from(root);
        let config = root.parent().unwrap().join("config");
        let crypto = Arc::new(ProfileCrypto::create_plain("fixture-profile").unwrap());
        let store = Arc::new(
            FileHistoryStore::new(StoreOptions::new(
                root.clone(),
                "desktop-crash".into(),
                crypto.clone(),
                None,
                Arc::new(TestClock::new(1_000_000)),
                Arc::new(TestIds::default()),
            ))
            .unwrap(),
        );
        store.open().await.unwrap();
        let checkpoint = Arc::new(|| {
            println!("CRASH_BOUNDARY");
            std::io::stdout().flush().unwrap();
            loop {
                std::thread::park();
            }
        });
        let _service = DesktopSync::start(SyncOptions {
            profile_root: root,
            config_dir: config.clone(),
            actor_id: "desktop-crash".into(),
            store: store.clone(),
            mailbox: store.clone(),
            crypto,
            pairing: None,
            protector: Arc::new(NativeSecretProtector),
            clock: Arc::new(TestClock::new(1_000_000)),
            entropy: Arc::new(TestEntropy::default()),
            ids: Arc::new(TestIds::default()),
            drain_interval: Duration::from_secs(60),
            on_status: None,
            on_remote_commit: None,
            on_dead_letter: None,
            on_push_committed: Some(checkpoint),
        })
        .await
        .unwrap();
        let mut native = NativeHost::spawn(&config);
        native.send(value!({
            "protocolVersion": 1,
            "id": "crash-hello",
            "type": "HELLO",
            "client": { "kind": "probe", "actorId": "browser-crash", "extensionVersion": "fixture" },
            "profile": { "profileId": "fixture-profile", "mode": "plain" }
        }));
        assert_eq!(native.reply("crash-hello")["type"], "STATUS");

        let mut operation = serde_json::to_value(fixture_operation()).unwrap();
        operation["operationId"] = "crash-operation-1".into();
        operation["actorId"] = "browser-crash".into();
        operation["clock"]["wallTime"] = 101.into();
        operation["clock"]["counter"] = 0.into();
        operation["clock"]["actorId"] = "browser-crash".into();
        operation["targetId"] = "crash-item-1".into();
        operation["encryptedBody"]["body"]["item"]["id"] = "crash-item-1".into();
        operation["encryptedBody"]["body"]["item"]["content"] = "crash-content-1".into();
        native.send(value!({
            "protocolVersion": 1,
            "id": "crash-push",
            "type": "PUSH_OPERATIONS",
            "operations": [operation]
        }));
        let _ = native.reply("crash-push");
        panic!("sync returned an acknowledgement before the crash checkpoint");
    });
}

fn kill_sync_child_at(root: &Path) {
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "crash_sync_child", "--nocapture"])
        .env("DESKTOP_STORE_CRASH_ROOT", root)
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
        panic!("Sync child failed before applying remote operations: {}", String::from_utf8_lossy(&failure.stderr));
    }
    child.kill().unwrap();
    let status = child.wait().unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        assert_eq!(status.signal(), Some(9), "the sync process must be SIGKILLed");
    }
    #[cfg(not(unix))]
    assert!(!status.success(), "the sync process must be forcefully terminated");
}

#[test]
fn crash_sync_child() {
    if std::env::var_os("DESKTOP_STORE_CRASH_ROOT").is_some() {
        run_sync_crash_child();
    }
}

#[tokio::test]
async fn crash_sigkill_after_remote_apply_before_ack_restarts_without_duplicate_commit() {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path().join("profile");
    kill_sync_child_at(&root);

    let crypto = Arc::new(ProfileCrypto::create_plain("fixture-profile").unwrap());
    let store = FileHistoryStore::new(StoreOptions::new(
        root.clone(),
        "desktop-crash".into(),
        crypto,
        None,
        Arc::new(TestClock::new(1_000_000)),
        Arc::new(TestIds::default()),
    ))
    .unwrap();
    store.open().await.unwrap();
    let catalog = store.get_catalog().await.unwrap();
    assert_eq!(
        store.get_payload("crash-item-1").await.unwrap().unwrap().content,
        "crash-content-1"
    );
    let operations = store.export_operations(RevisionVector::default(), None).await.unwrap();
    assert_eq!(
        operations.iter().filter(|op| op.operation_id == "crash-operation-1").count(),
        1
    );
    let current = fs::read_to_string(root.join("CURRENT")).unwrap();
    let generation = current.trim();
    let committed: Value = serde_json::from_slice(
        &fs::read(root.join("generations").join(generation).join("COMMITTED")).unwrap(),
    )
    .unwrap();
    assert_eq!(committed["generation"], generation);
    assert_eq!(committed["revision"].as_f64(), Some(catalog.revision));

    let mut duplicate = serde_json::to_value(fixture_operation()).unwrap();
    duplicate["operationId"] = "crash-operation-1".into();
    duplicate["actorId"] = "browser-crash".into();
    duplicate["clock"]["wallTime"] = 101.into();
    duplicate["clock"]["counter"] = 0.into();
    duplicate["clock"]["actorId"] = "browser-crash".into();
    duplicate["targetId"] = "crash-item-1".into();
    duplicate["encryptedBody"]["body"]["item"]["id"] = "crash-item-1".into();
    duplicate["encryptedBody"]["body"]["item"]["content"] = "crash-content-1".into();
    store
        .apply_operations(vec![SyncOperation::parse(duplicate).unwrap()])
        .await
        .unwrap();
    assert_eq!(store.get_catalog().await.unwrap().revision, catalog.revision);
    assert_eq!(
        store
            .export_operations(RevisionVector::default(), None)
            .await
            .unwrap()
            .iter()
            .filter(|op| op.operation_id == "crash-operation-1")
            .count(),
        1
    );
    store.close().await.unwrap();
}

