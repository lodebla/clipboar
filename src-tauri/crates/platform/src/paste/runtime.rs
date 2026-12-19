use super::*;
use crate::clipboard::{
    CaptureSink, ClipboardObserver, ClipboardWatcher, Fingerprint, WriteSuppression,
};
use async_trait::async_trait;
use desktop_contracts::{ClipboardType, DesktopError, DesktopResult, HistoryPayload, PasteResult};
use std::sync::{Arc, Mutex};

#[derive(Clone, Copy, Debug)]
pub struct PasteSettings {
    pub delay_ms: u64,
    pub retain_armory_item: bool,
    pub auto_paste: bool,
}
impl Default for PasteSettings {
    fn default() -> Self {
        Self {
            delay_ms: 0,
            retain_armory_item: true,
            auto_paste: true,
        }
    }
}
#[async_trait]
pub trait PasteRepository: Send + Sync {
    async fn settings(&self) -> DesktopResult<PasteSettings>;
    async fn payload(&self, id: &str) -> DesktopResult<Option<HistoryPayload>>;

    /// A session token for an eligible single paste, minted before asynchronous work.
    fn learning_epoch(&self) -> Option<u64> {
        None
    }

    /// Records a single paste that actually injected into this captured destination.
    fn record_injected(&self, _epoch: u64, _lease: &TargetLease, _id: &str) {}
}
pub struct PasteRuntimeOptions {
    pub clipboard: Arc<dyn PasteClipboard>,
    pub adapter: Arc<dyn TargetAdapter>,
    pub overlays: Arc<dyn OverlayUi>,
    pub repository: Arc<dyn PasteRepository>,
    pub fingerprint: Fingerprint,
    pub suppression: Arc<WriteSuppression>,
    pub excluded_processes: Vec<u32>,
    pub time: Arc<dyn PasteTime>,
}
struct LifecycleState {
    stopped: bool,
    paste_active: bool,
    active: usize,
}
struct Lifecycle {
    state: Mutex<LifecycleState>,
    operations: tokio::sync::watch::Sender<usize>,
    cancelled: tokio::sync::watch::Sender<bool>,
}
struct Operation {
    lifecycle: Arc<Lifecycle>,
    paste: bool,
}
impl Drop for Operation {
    fn drop(&mut self) {
        let mut state = self.lifecycle.state.lock().expect("runtime mutex");
        state.active -= 1;
        if self.paste {
            state.paste_active = false;
        }
        self.lifecycle.operations.send_replace(state.active);
    }
}
struct RuntimeTime {
    base: Arc<dyn PasteTime>,
    lifecycle: Arc<Lifecycle>,
}
#[async_trait]
impl PasteTime for RuntimeTime {
    fn now_ms(&self) -> u64 {
        self.base.now_ms()
    }
    async fn sleep(&self, milliseconds: u64) -> DesktopResult<()> {
        let mut cancelled = self.lifecycle.cancelled.subscribe();
        if *cancelled.borrow() {
            return Err(DesktopError::new(
                "PASTE_RUNTIME_STOPPED",
                "Paste runtime is stopped",
            ));
        }
        tokio::select! {
            result = self.base.sleep(milliseconds) => result,
            _ = cancelled.changed() => Err(DesktopError::new("PASTE_RUNTIME_STOPPED", "Paste runtime is stopped")),
        }
    }
}

pub struct PasteRuntime {
    pub coordinator: Arc<OverlayLeaseCoordinator>,
    pub capture: Arc<TargetCaptureService>,
    pub suppression: Arc<WriteSuppression>,
    transaction: PasteTransactionService,
    adapter: Arc<dyn TargetAdapter>,
    repository: Arc<dyn PasteRepository>,
    fingerprint: Fingerprint,
    lifecycle: Arc<Lifecycle>,
    time: Arc<dyn PasteTime>,
}
#[derive(Clone, Copy)]
enum Action {
    Paste,
    Copy,
    Foreground,
}
impl PasteRuntime {
    pub fn new(options: PasteRuntimeOptions) -> Arc<Self> {
        let (operations, _) = tokio::sync::watch::channel(0);
        let (cancelled, _) = tokio::sync::watch::channel(false);
        let lifecycle = Arc::new(Lifecycle {
            state: Mutex::new(LifecycleState {
                stopped: false,
                paste_active: false,
                active: 0,
            }),
            operations,
            cancelled,
        });
        let capture = Arc::new(TargetCaptureService::new(
            options.adapter.clone(),
            options.excluded_processes,
        ));
        let coordinator = Arc::new(OverlayLeaseCoordinator::new(
            capture.clone(),
            options.overlays.clone(),
        ));
        let transaction = PasteTransactionService::new(
            options.clipboard,
            options.adapter.clone(),
            options.overlays,
            options.fingerprint.clone(),
            options.suppression.clone(),
        )
        .with_time(Arc::new(RuntimeTime {
            base: options.time.clone(),
            lifecycle: lifecycle.clone(),
        }));
        let runtime = Arc::new(Self {
            coordinator,
            capture,
            suppression: options.suppression,
            transaction,
            adapter: options.adapter,
            repository: options.repository,
            fingerprint: options.fingerprint,
            lifecycle,
            time: options.time,
        });
        let warm_runtime = runtime.clone();
        let warm = runtime.begin(false).expect("new runtime is active");
        tokio::spawn(async move {
            let _operation = warm;
            let _ = warm_runtime.adapter.warm().await;
            warm_runtime
                .coordinator
                .update_readiness(warm_runtime.adapter.readiness());
        });
        if let Some(mut readiness) = runtime.adapter.readiness_changes() {
            let mut cancelled = runtime.lifecycle.cancelled.subscribe();
            let coordinator = runtime.coordinator.clone();
            tokio::spawn(async move {
                loop {
                    if *cancelled.borrow() {
                        break;
                    }
                    tokio::select! {
                        changed = readiness.changed() => { if changed.is_err() { break; } coordinator.update_readiness(*readiness.borrow_and_update()); },
                        _ = cancelled.changed() => break,
                    }
                }
            });
        }
        runtime
    }
    fn begin(&self, paste: bool) -> Result<Operation, &'static str> {
        let mut state = self.lifecycle.state.lock().expect("runtime mutex");
        if state.stopped {
            return Err("paste.runtime-stopped");
        }
        if paste && state.paste_active {
            return Err("paste.busy");
        }
        state.active += 1;
        if paste {
            state.paste_active = true;
        }
        self.lifecycle.operations.send_replace(state.active);
        Ok(Operation {
            lifecycle: self.lifecycle.clone(),
            paste,
        })
    }
    pub fn create_watcher(
        &self,
        clipboard: Arc<dyn ClipboardObserver>,
        sink: Arc<dyn CaptureSink>,
    ) -> Arc<ClipboardWatcher> {
        Arc::new(ClipboardWatcher::new(
            clipboard,
            sink,
            self.fingerprint.clone(),
            self.suppression.clone(),
        ))
    }
    pub async fn open(&self, source: OverlaySource) -> DesktopResult<()> {
        let Ok(_operation) = self.begin(false) else {
            return Ok(());
        };
        self.coordinator.open(source).await
    }
    pub async fn paste(&self, id: &str, source: OverlaySource) -> PasteResult {
        self.run(&[id.to_owned()], source, "newline", Action::Paste, false)
            .await
    }
    pub async fn copy(&self, id: &str, source: OverlaySource) -> PasteResult {
        self.run(&[id.to_owned()], source, "newline", Action::Copy, false)
            .await
    }
    pub async fn paste_foreground(&self, id: &str) -> PasteResult {
        self.run(
            &[id.to_owned()],
            OverlaySource::Tooltip,
            "newline",
            Action::Foreground,
            false,
        )
        .await
    }
    pub async fn paste_items(
        &self,
        ids: &[String],
        source: OverlaySource,
        separator: &str,
    ) -> PasteResult {
        self.run(ids, source, separator, Action::Paste, true).await
    }
    pub async fn copy_items(
        &self,
        ids: &[String],
        source: OverlaySource,
        separator: &str,
    ) -> PasteResult {
        self.run(ids, source, separator, Action::Copy, true).await
    }
    async fn run(
        &self,
        ids: &[String],
        source: OverlaySource,
        separator: &str,
        action: Action,
        multiple: bool,
    ) -> PasteResult {
        let stored_lease = self.coordinator.lease_for(source);
        let adapter_id = stored_lease
            .as_ref()
            .map_or("window-keystroke", |lease| lease.adapter.as_str());
        let unsupported =
            |status: &str, code: &str| result(adapter_id, status, false, false, Some(code));
        let _operation = match self.begin(true) {
            Ok(operation) => operation,
            Err(code) => return unsupported("unsupported", code),
        };
        let learning_epoch = if !multiple && !matches!(action, Action::Copy) {
            self.repository.learning_epoch()
        } else {
            None
        };
        let settings = match self.repository.settings().await {
            Ok(settings) => settings,
            Err(_) => return unsupported("unsupported", "settings.read-failed"),
        };
        let mut payloads = Vec::with_capacity(ids.len());
        for id in ids {
            match self.repository.payload(id).await {
                Ok(Some(payload)) if payload.id == *id => payloads.push(payload),
                Ok(_) => return unsupported("unsupported", "payload.missing"),
                Err(_) => return unsupported("permission-denied", "payload.unavailable"),
            }
        }
        let Some(first) = payloads.first() else {
            return unsupported("unsupported", "payload.missing");
        };
        let payload = if multiple {
            let joined = HistoryPayload {
                id: first.id.clone(),
                clip_type: ClipboardType::Text,
                content: desktop_contracts::paste::join_multi_paste_payloads(&payloads, separator),
                files: None,
            };
            if joined.content.is_empty() {
                return unsupported("unsupported", "payload.missing");
            }
            joined
        } else {
            payloads.pop().expect("single payload")
        };
        if matches!(action, Action::Copy) {
            return self
                .transaction
                .copy_only(&payload, source, adapter_id, "copy.requested")
                .await;
        }
        let lease = if matches!(action, Action::Foreground) {
            self.capture.capture_at(self.time.now_ms() as f64).await
        } else {
            stored_lease
        };
        if lease.is_none() || !settings.auto_paste {
            return self
                .transaction
                .copy_only(
                    &payload,
                    source,
                    lease
                        .as_ref()
                        .map_or("window-keystroke", |lease| lease.adapter.as_str()),
                    if lease.is_none() {
                        "target.missing"
                    } else {
                        "paste.auto-paste-disabled"
                    },
                )
                .await;
        }
        let request = PasteTransactionRequest {
            payload,
            lease: lease.expect("checked target"),
            source,
            retain_confirmed_item: source != OverlaySource::QuickArmory
                || settings.retain_armory_item,
            delay_ms: settings.delay_ms,
        };
        self.transaction
            .paste_with_observer(&request, || {
                if let Some(epoch) = learning_epoch {
                    self.repository
                        .record_injected(epoch, &request.lease, &request.payload.id);
                }
            })
            .await
    }
    pub async fn restore_focus(&self, source: OverlaySource) -> bool {
        if self
            .lifecycle
            .state
            .lock()
            .expect("runtime mutex")
            .paste_active
        {
            return false;
        }
        let Ok(_operation) = self.begin(false) else {
            return false;
        };
        let Some(lease) = self.coordinator.lease_for(source) else {
            return false;
        };
        self.adapter.reactivate(&lease).await.unwrap_or(false)
    }
    pub async fn stop(&self) {
        {
            let mut state = self.lifecycle.state.lock().expect("runtime mutex");
            state.stopped = true;
            self.lifecycle.cancelled.send_replace(true);
        }
        self.coordinator.close();
        // Dispose first: native shutdown must unblock pending capture before
        // waiting for the operation set, never the reverse order.
        self.adapter.dispose().await;
        let mut operations = self.lifecycle.operations.subscribe();
        while *operations.borrow_and_update() != 0 {
            if operations.changed().await.is_err() {
                break;
            }
        }
    }
}
