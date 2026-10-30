//! Main must build native/host first and set CLIPBOARD_NATIVE_HOST_BINARY to
//! its absolute binary path. Missing/unusable binaries fail; this test never skips.
mod common;
use clipboard_manager_host::{
    json,
    protocol::{self, ChunkAssembler, FrameReader},
};
use common::*;
use desktop_contracts::{RevisionVector, ports::HistoryStore, surface_events::SurfaceSyncStatus};
use serde_json::{Value, json as value};
use std::{
    io::Write,
    path::PathBuf,
    process::{Child, ChildStdin, Command, Stdio},
    sync::mpsc,
    thread::JoinHandle,
    time::Duration,
};

const HOST_BINARY_ENV: &str = "CLIPBOARD_NATIVE_HOST_BINARY";
struct NativeHost {
    child: Child,
    stdin: ChildStdin,
    messages: mpsc::Receiver<Value>,
    reader: Option<JoinHandle<()>>,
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
            .stderr(Stdio::null())
            .spawn()
            .expect("native/host binary must be executable");
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let (send, messages) = mpsc::channel();
        let reader = std::thread::spawn(move || {
            let mut frames = FrameReader::new(stdout, protocol::MAX_FRAME);
            let mut chunks = ChunkAssembler::default();
            while let Ok(Some(Ok(frame))) = frames.next_frame() {
                let message = if frame["type"] == "CHUNK" {
                    match chunks.accept(&frame["chunk"]) {
                        Ok(Some(value)) => value,
                        Ok(None) => continue,
                        Err(_) => break,
                    }
                } else {
                    frame
                };
                if send.send(message).is_err() {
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
        for frame in
            protocol::split_message(&message, protocol::new_id).expect("valid native transfer size")
        {
            self.stdin
                .write_all(&frame)
                .expect("native host stdin open");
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
