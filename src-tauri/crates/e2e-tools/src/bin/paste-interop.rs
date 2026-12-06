use desktop_contracts::{HistoryPayload, TargetLease};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, BufWriter};
use tokio::sync::mpsc;
#[cfg(windows)]
use tokio::sync::{Mutex, oneshot};

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    id: u64,
    op: String,
    #[serde(default)]
    lease: Option<TargetLease>,
    #[serde(default)]
    payload: Option<HistoryPayload>,
    #[serde(default)]
    source: Option<String>,
    #[serde(default = "default_true")]
    retain_confirmed_item: bool,
    #[serde(default)]
    delay_ms: u64,
    #[serde(default)]
    external_mutation: bool,
    #[serde(default)]
    request_id: Option<u64>,
}

#[cfg_attr(not(windows), allow(dead_code))]
fn default_true() -> bool {
    true
}

#[cfg(windows)]
struct RestoreWait {
    request_id: u64,
    acknowledgement: oneshot::Receiver<()>,
}

#[cfg(windows)]
struct MatrixPasteTime {
    events: mpsc::UnboundedSender<Value>,
    acknowledgements: Mutex<std::collections::HashMap<u64, oneshot::Sender<()>>>,
    restore_waits: Mutex<std::collections::VecDeque<RestoreWait>>,
}

#[cfg(windows)]
impl MatrixPasteTime {
    fn new(events: mpsc::UnboundedSender<Value>) -> Self {
        Self {
            events,
            acknowledgements: Mutex::new(std::collections::HashMap::new()),
            restore_waits: Mutex::new(std::collections::VecDeque::new()),
        }
    }

    async fn arm_restore_window(&self, request_id: u64) {
        let (acknowledgement, wait) = oneshot::channel();
        self.acknowledgements
            .lock()
            .await
            .insert(request_id, acknowledgement);
        self.restore_waits.lock().await.push_back(RestoreWait {
            request_id,
            acknowledgement: wait,
        });
    }

    async fn disarm_restore_window(&self, request_id: u64) {
        self.acknowledgements.lock().await.remove(&request_id);
        self.restore_waits
            .lock()
            .await
            .retain(|wait| wait.request_id != request_id);
    }

    async fn release_restore_window(&self, request_id: u64) -> Result<(), String> {
        let acknowledgement = self
            .acknowledgements
            .lock()
            .await
            .remove(&request_id)
            .ok_or_else(|| "no clipboard restore window is awaiting acknowledgement".to_string())?;
        acknowledgement
            .send(())
            .map_err(|_| "clipboard restore window closed before acknowledgement".to_string())
    }
}

#[cfg(windows)]
#[async_trait::async_trait]
impl desktop_platform::paste::PasteTime for MatrixPasteTime {
    fn now_ms(&self) -> u64 {
        desktop_platform::clipboard::now_ms()
    }

    async fn sleep(&self, milliseconds: u64) -> desktop_contracts::DesktopResult<()> {
        if milliseconds == 250 {
            let wait = self.restore_waits.lock().await.pop_front();
            if let Some(wait) = wait {
                self.events
                    .send(json!({
                        "id": wait.request_id,
                        "event": "restore-window",
                    }))
                    .map_err(|_| {
                        desktop_contracts::DesktopError::new(
                            "PASTE_INTEROP_CLOSED",
                            "clipboard restore event stream was closed",
                        )
                    })?;
                wait.acknowledgement.await.map_err(|_| {
                    desktop_contracts::DesktopError::new(
                        "PASTE_INTEROP_CLOSED",
                        "clipboard restore acknowledgement was not received",
                    )
                })?;
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(milliseconds)).await;
        Ok(())
    }
}

#[cfg(windows)]
struct Harness {
    adapter: Arc<desktop_platform::paste::WindowsTargetAdapter>,
    capture: desktop_platform::paste::TargetCaptureService,
    transaction: desktop_platform::paste::PasteTransactionService,
    time: Arc<MatrixPasteTime>,
}

#[cfg(windows)]
struct NoopOverlay;

#[cfg(windows)]
#[async_trait::async_trait]
impl desktop_platform::paste::OverlayUi for NoopOverlay {
    async fn show(
        &self,
        _source: desktop_platform::paste::OverlaySource,
    ) -> desktop_contracts::DesktopResult<()> {
        Ok(())
    }

    async fn hide(
        &self,
        _source: desktop_platform::paste::OverlaySource,
    ) -> desktop_contracts::DesktopResult<()> {
        Ok(())
    }

    fn is_visible(&self, _source: desktop_platform::paste::OverlaySource) -> bool {
        false
    }
}

#[cfg(windows)]
impl Harness {
    async fn new(events: mpsc::UnboundedSender<Value>) -> Result<Self, String> {
        use desktop_platform::{
            clipboard::{Fingerprint, SystemClipboard, WriteSuppression},
            paste::{
                OverlayUi, PasteClipboard, PasteTransactionService, TargetAdapter,
                TargetCaptureService, WindowsTargetAdapter,
            },
        };

        let clipboard = Arc::new(SystemClipboard::new().map_err(|error| error.to_string())?);
        let adapter = Arc::new(WindowsTargetAdapter::new());
        adapter.warm().await.map_err(|error| error.to_string())?;
        let clipboard_port: Arc<dyn PasteClipboard> = clipboard;
        let target: Arc<dyn TargetAdapter> = adapter.clone();
        let capture = TargetCaptureService::new(target.clone(), Vec::new());
        let time = Arc::new(MatrixPasteTime::new(events));
        let transaction = PasteTransactionService::new(
            clipboard_port,
            target,
            Arc::new(NoopOverlay) as Arc<dyn OverlayUi>,
            Fingerprint::new(b"desktop-paste-interop")
                .map_err(|error| error.to_string())?,
            Arc::new(WriteSuppression::default()),
        )
        .with_time(time.clone());
        Ok(Self {
            adapter,
            capture,
            transaction,
            time,
        })
    }

    async fn handle(&self, request: Request) -> Result<Value, String> {
        use desktop_platform::{clipboard, paste::{OverlaySource, TargetAdapter}};
        match request.op.as_str() {
            "capture" => {
                let lease = self
                    .capture
                    .capture_at(clipboard::now_ms() as f64)
                    .await;
                Ok(json!({ "lease": lease }))
            }
            "validate" => {
                let lease = request.lease.ok_or("validate requires a captured lease")?;
                Ok(json!({ "valid": self.adapter.is_valid(&lease).await.map_err(|error| error.to_string())? }))
            }
            "paste" => {
                let lease = request.lease.ok_or("paste requires a captured lease")?;
                let payload = request.payload.ok_or("paste requires a payload")?;
                let source = source(request.source.as_deref())?;
                if request.external_mutation {
                    self.time.arm_restore_window(request.id).await;
                }
                let result = self
                    .transaction
                    .paste(&desktop_platform::paste::PasteTransactionRequest {
                        payload,
                        lease,
                        source,
                        retain_confirmed_item: request.retain_confirmed_item,
                        delay_ms: request.delay_ms,
                    })
                    .await;
                self.time.disarm_restore_window(request.id).await;
                serde_json::to_value(result).map_err(|error| error.to_string())
            }
            "copy-only" => {
                let payload = request.payload.ok_or("copy-only requires a payload")?;
                let source = source(request.source.as_deref())?;
                let result = self
                    .transaction
                    .copy_only(&payload, source, "window-keystroke", "MATRIX_NO_TARGET")
                    .await;
                serde_json::to_value(result).map_err(|error| error.to_string())
            }
            "release-restore" => {
                let request_id = request.request_id.ok_or("release-restore requires request_id")?;
                self.time.release_restore_window(request_id).await?;
                Ok(json!({}))
            }
            _ => Err(format!("unsupported operation: {}", request.op)),
        }
    }

    async fn dispose(&self) {
        use desktop_platform::paste::TargetAdapter;
        self.adapter.dispose().await;
    }
}

#[cfg(windows)]
fn source(value: Option<&str>) -> Result<desktop_platform::paste::OverlaySource, String> {
    match value {
        Some("tooltip") => Ok(desktop_platform::paste::OverlaySource::Tooltip),
        Some("quick-armory") => Ok(desktop_platform::paste::OverlaySource::QuickArmory),
        _ => Err("source must be tooltip or quick-armory".into()),
    }
}

#[cfg(not(windows))]
struct Harness;

#[cfg(not(windows))]
impl Harness {
    async fn new(_events: mpsc::UnboundedSender<Value>) -> Result<Self, String> {
        Ok(Self)
    }

    async fn handle(&self, request: Request) -> Result<Value, String> {
        Err(format!(
            "{} requires a Windows desktop; this binary never substitutes a fake paste target",
            request.op
        ))
    }

    async fn dispose(&self) {}
}

async fn serve() -> Result<(), String> {
    let (responses, mut receiver) = mpsc::unbounded_channel::<Value>();
    let output = tokio::spawn(async move {
        let mut writer = BufWriter::new(tokio::io::stdout());
        while let Some(response) = receiver.recv().await {
            let mut bytes = serde_json::to_vec(&response).map_err(|error| error.to_string())?;
            bytes.push(b'\n');
            writer
                .write_all(&bytes)
                .await
                .map_err(|error| error.to_string())?;
            writer.flush().await.map_err(|error| error.to_string())?;
        }
        Ok::<(), String>(())
    });
    let harness = Arc::new(Harness::new(responses.clone()).await?);

    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut tasks = tokio::task::JoinSet::new();
    while let Some(line) = lines.next_line().await.map_err(|error| error.to_string())? {
        if line.trim().is_empty() {
            continue;
        }
        let value = match serde_json::from_str::<Value>(&line) {
            Ok(value) => value,
            Err(error) => {
                let _ = responses.send(json!({ "id": 0, "error": error.to_string() }));
                continue;
            }
        };
        let id = value.get("id").and_then(Value::as_u64).unwrap_or(0);
        let request = match serde_json::from_value::<Request>(value) {
            Ok(request) => request,
            Err(error) => {
                let _ = responses.send(json!({ "id": id, "error": error.to_string() }));
                continue;
            }
        };
        let harness = harness.clone();
        let responses = responses.clone();
        tasks.spawn(async move {
            let id = request.id;
            let response = match harness.handle(request).await {
                Ok(result) => json!({ "id": id, "result": result }),
                Err(error) => json!({ "id": id, "error": error }),
            };
            let _ = responses.send(response);
        });
    }
    while tasks.join_next().await.is_some() {}
    drop(responses);
    harness.dispose().await;
    drop(harness);
    output
        .await
        .map_err(|error| error.to_string())??;
    Ok(())
}

#[tokio::main]
async fn main() {
    if let Err(error) = serve().await {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
