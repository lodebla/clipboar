use super::{InjectionResult, OverlaySource, OverlayUi, TargetAdapter};
use crate::clipboard::{
    Fingerprint, WRITE_SUPPRESSION_WINDOW_MS, WriteSuppression, clipboard_item,
};
use async_trait::async_trait;
use desktop_contracts::ports::ClipboardPort;
use desktop_contracts::{
    ClipboardItem, ClipboardSnapshot, ClipboardType, DesktopResult, HistoryPayload, PasteResult,
    TargetLease,
};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

pub trait PasteClipboard: ClipboardPort {
    fn supports_native_files(&self) -> bool {
        false
    }
    fn snapshot_complete(&self, snapshot: &ClipboardSnapshot) -> bool {
        snapshot.items.len() == 1 && snapshot.items[0].clip_type != ClipboardType::File
    }
    /// Returns the actual physical representation written, for watcher HMACs.
    fn stage_item(&self, item: &ClipboardItem) -> DesktopResult<ClipboardItem> {
        self.write_items(std::slice::from_ref(item))?;
        Ok(item.clone())
    }
}
impl PasteClipboard for crate::clipboard::SystemClipboard {
    fn supports_native_files(&self) -> bool {
        self.supports_native_files()
    }
    fn snapshot_complete(&self, snapshot: &ClipboardSnapshot) -> bool {
        self.snapshot_is_complete(snapshot)
    }
    fn stage_item(&self, item: &ClipboardItem) -> DesktopResult<ClipboardItem> {
        self.stage_physical_item(item)
    }
}
#[async_trait]
pub trait PasteTime: Send + Sync {
    fn now_ms(&self) -> u64;
    async fn sleep(&self, milliseconds: u64) -> DesktopResult<()>;
}
pub struct SystemPasteTime;
#[async_trait]
impl PasteTime for SystemPasteTime {
    fn now_ms(&self) -> u64 {
        crate::clipboard::now_ms()
    }
    async fn sleep(&self, milliseconds: u64) -> DesktopResult<()> {
        tokio::time::sleep(std::time::Duration::from_millis(milliseconds)).await;
        Ok(())
    }
}

pub struct PasteTransactionRequest {
    pub payload: HistoryPayload,
    pub lease: TargetLease,
    pub source: OverlaySource,
    pub retain_confirmed_item: bool,
    pub delay_ms: u64,
}

pub fn result(
    adapter: &str,
    status: &str,
    copied: bool,
    injected: bool,
    diagnostic: Option<&str>,
) -> PasteResult {
    PasteResult {
        status: status.into(),
        copied,
        injected,
        adapter: adapter.into(),
        diagnostic_code: diagnostic.map(str::to_owned),
    }
}
struct Staged {
    item: ClipboardItem,
    fingerprint: String,
}
struct Restore {
    item: ClipboardItem,
    complete: bool,
}
fn snapshot_item(mut snapshot: ClipboardSnapshot) -> Option<ClipboardItem> {
    if snapshot.items.is_empty() {
        return None;
    }
    let index = snapshot
        .items
        .iter()
        .position(|item| item.clip_type == ClipboardType::File)
        .or_else(|| {
            snapshot
                .items
                .iter()
                .position(|item| item.clip_type == ClipboardType::Image)
        })
        .unwrap_or(0);
    Some(snapshot.items.swap_remove(index))
}
fn physical_kind(item: &ClipboardItem) -> &'static str {
    match item.clip_type {
        ClipboardType::Image => "image",
        ClipboardType::File => "file",
        _ => "text",
    }
}

pub struct PasteTransactionService {
    clipboard: Arc<dyn PasteClipboard>,
    adapter: Arc<dyn TargetAdapter>,
    overlays: Arc<dyn OverlayUi>,
    fingerprint: Fingerprint,
    suppression: Arc<WriteSuppression>,
    time: Arc<dyn PasteTime>,
    logger: Option<Arc<dyn Fn(&'static str) + Send + Sync>>,
    active: AtomicBool,
}
impl PasteTransactionService {
    pub fn new(
        clipboard: Arc<dyn PasteClipboard>,
        adapter: Arc<dyn TargetAdapter>,
        overlays: Arc<dyn OverlayUi>,
        fingerprint: Fingerprint,
        suppression: Arc<WriteSuppression>,
    ) -> Self {
        Self {
            clipboard,
            adapter,
            overlays,
            fingerprint,
            suppression,
            time: Arc::new(SystemPasteTime),
            logger: None,
            active: AtomicBool::new(false),
        }
    }
    pub fn with_time(mut self, time: Arc<dyn PasteTime>) -> Self {
        self.time = time;
        self
    }
    pub fn with_logger(mut self, logger: Arc<dyn Fn(&'static str) + Send + Sync>) -> Self {
        self.logger = Some(logger);
        self
    }
    pub fn is_active(&self) -> bool {
        self.active.load(Ordering::SeqCst)
    }
    fn report(&self, code: &'static str) {
        if let Some(logger) = &self.logger {
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| logger(code)));
        }
    }
    fn failure(
        &self,
        adapter: &str,
        status: &str,
        copied: bool,
        code: &'static str,
    ) -> PasteResult {
        self.report(code);
        result(adapter, status, copied, false, Some(code))
    }
    fn arm(&self, item: &ClipboardItem) -> String {
        let fingerprint = self
            .fingerprint
            .digest(&crate::images::native_text(&item.content));
        self.suppression.arm(
            physical_kind(item),
            fingerprint.clone(),
            self.time
                .now_ms()
                .saturating_add(WRITE_SUPPRESSION_WINDOW_MS),
        );
        fingerprint
    }
    async fn stage(
        &self,
        payload: &HistoryPayload,
        source: OverlaySource,
        adapter: &str,
        hide: bool,
    ) -> Result<Staged, PasteResult> {
        let available = payload.clip_type != ClipboardType::File
            || payload
                .files
                .as_deref()
                .is_some_and(|files| self.clipboard.file_availability(files).unwrap_or(false));
        let native_files = payload.clip_type == ClipboardType::File
            && available
            && self.clipboard.supports_native_files();
        let kind = if native_files {
            ClipboardType::File
        } else if payload.clip_type == ClipboardType::Image {
            ClipboardType::Image
        } else {
            ClipboardType::Text
        };
        let item = clipboard_item(
            kind,
            payload.content.clone(),
            native_files.then(|| payload.files.clone().unwrap_or_default()),
        );
        let staged = match self.clipboard.stage_item(&item) {
            Ok(item) => item,
            Err(_) => {
                return Err(self.failure(
                    adapter,
                    "permission-denied",
                    false,
                    "clipboard.stage-failed",
                ));
            }
        };
        let fingerprint = self.arm(&staged);
        if !available {
            return Err(self.failure(adapter, "copied-only", true, "file.unavailable"));
        }
        if hide && self.overlays.hide(source).await.is_err() {
            return Err(self.failure(adapter, "copied-only", true, "overlay.hide-failed"));
        }
        Ok(Staged {
            item: staged,
            fingerprint,
        })
    }
    pub async fn copy_only(
        &self,
        payload: &HistoryPayload,
        source: OverlaySource,
        adapter: &str,
        diagnostic: &'static str,
    ) -> PasteResult {
        if self.active.swap(true, Ordering::SeqCst) {
            return self.failure(adapter, "unsupported", false, "paste.busy");
        }
        struct Guard<'a>(&'a AtomicBool);
        impl Drop for Guard<'_> {
            fn drop(&mut self) {
                self.0.store(false, Ordering::SeqCst);
            }
        }
        let _guard = Guard(&self.active);
        match self.stage(payload, source, adapter, false).await {
            Ok(_) => self.failure(adapter, "copied-only", true, diagnostic),
            Err(result) => result,
        }
    }
    pub async fn paste(&self, request: &PasteTransactionRequest) -> PasteResult {
        self.paste_with_observer(request, || {}).await
    }

    pub(super) async fn paste_with_observer(
        &self,
        request: &PasteTransactionRequest,
        on_injected: impl FnOnce(),
    ) -> PasteResult {
        if self.active.swap(true, Ordering::SeqCst) {
            return self.failure(&request.lease.adapter, "unsupported", false, "paste.busy");
        }
        struct Guard<'a>(&'a AtomicBool);
        impl Drop for Guard<'_> {
            fn drop(&mut self) {
                self.0.store(false, Ordering::SeqCst);
            }
        }
        let _guard = Guard(&self.active);
        let adapter = &request.lease.adapter;
        let restore =
            if request.source == OverlaySource::QuickArmory && !request.retain_confirmed_item {
                match self.clipboard.read_snapshot() {
                    Ok(snapshot) => {
                        let complete = self.clipboard.snapshot_complete(&snapshot);
                        Some(Restore {
                            item: snapshot_item(snapshot).unwrap_or_else(|| {
                                clipboard_item(ClipboardType::Text, String::new(), None)
                            }),
                            complete,
                        })
                    }
                    Err(_) => {
                        return self.failure(
                            adapter,
                            "permission-denied",
                            false,
                            "clipboard.snapshot-failed",
                        );
                    }
                }
            } else {
                None
            };
        let staged = match self
            .stage(&request.payload, request.source, adapter, true)
            .await
        {
            Ok(staged) => staged,
            Err(result) => return result,
        };
        match self.adapter.is_valid(&request.lease).await {
            Ok(true) => {}
            Ok(false) => return self.failure(adapter, "target-stale", true, "target.stale"),
            Err(_) => {
                return self.failure(
                    adapter,
                    "permission-denied",
                    true,
                    "target.validation-failed",
                );
            }
        }
        if !self
            .adapter
            .reactivate(&request.lease)
            .await
            .unwrap_or(false)
        {
            return self.failure(
                adapter,
                "permission-denied",
                true,
                "target.reactivation-failed",
            );
        }
        if self.time.sleep(request.delay_ms).await.is_err() {
            return self.failure(adapter, "copied-only", true, "paste.delay-failed");
        }
        let injection = match self.adapter.inject_paste(&request.lease).await {
            Ok(InjectionResult::Failed) => {
                return self.failure(adapter, "copied-only", true, "paste.injection-rejected");
            }
            Err(_) => return self.failure(adapter, "copied-only", true, "paste.injection-failed"),
            Ok(injection) => injection,
        };
        // A new overlay can open while the previous clipboard is being restored.
        on_injected();
        let mut diagnostic = None;
        if let Some(restore) = restore {
            if !restore.complete || restore.item.content.is_empty() {
                diagnostic = Some("clipboard.restore-skipped");
            } else {
                let restored = async {
                    self.time.sleep(250).await?;
                    let current = self.clipboard.read_snapshot()?;
                    if let Some(current) = snapshot_item(current)
                        && physical_kind(&current) == physical_kind(&staged.item)
                        && self
                            .fingerprint
                            .digest(&crate::images::native_text(&current.content))
                            == staged.fingerprint
                    {
                        let item = self.clipboard.stage_item(&restore.item)?;
                        self.arm(&item);
                    }
                    DesktopResult::Ok(())
                }
                .await;
                if restored.is_err() {
                    diagnostic = Some("clipboard.restore-failed");
                }
            }
        }
        if let Some(code) = diagnostic {
            self.report(code);
        }
        result(
            adapter,
            if injection == InjectionResult::Confirmed {
                "confirmed"
            } else {
                "injected-unverified"
            },
            true,
            true,
            diagnostic,
        )
    }
}
