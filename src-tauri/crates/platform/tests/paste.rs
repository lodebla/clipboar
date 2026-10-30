use async_trait::async_trait;
use desktop_contracts::ports::ClipboardPort;
use desktop_contracts::{
    ClipboardItem, ClipboardSnapshot, ClipboardType, DesktopError, DesktopResult, FileEntry,
    HistoryPayload, TargetLease,
};
use desktop_platform::clipboard::{Fingerprint, WriteSuppression, clipboard_item};
use desktop_platform::paste::*;
use std::collections::HashMap;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicU8, AtomicU64, AtomicUsize, Ordering},
};

fn error() -> DesktopError {
    DesktopError::new("PRIVATE_ERROR", "private payload, title and path")
}
fn lease() -> TargetLease {
    TargetLease {
        id: "lease".into(),
        generation: 1.0,
        captured_at: 100.0,
        platform: "win32".into(),
        window_id: "0x123".into(),
        process_id: 1234.0,
        executable_name: Some("notepad.exe".into()),
        display_id: "display".into(),
        adapter: "window-keystroke".into(),
        caret_bounds: Some(desktop_contracts::DesktopRectangle {
            x: 10.0,
            y: 20.0,
            width: 1.0,
            height: 12.0,
        }),
        display_bounds: None,
    }
}
fn payload(kind: ClipboardType, content: &str) -> HistoryPayload {
    HistoryPayload {
        id: "clip".into(),
        clip_type: kind,
        content: content.into(),
        files: None,
    }
}
fn file(path: &str) -> FileEntry {
    FileEntry {
        path: path.into(),
        name: path.into(),
        size: 1.0,
        extension: "txt".into(),
        modified_at: None,
        preview: None,
    }
}
struct Gate {
    entered: tokio::sync::Notify,
    count: AtomicUsize,
    release: tokio::sync::Semaphore,
}
impl Gate {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            entered: tokio::sync::Notify::new(),
            count: AtomicUsize::new(0),
            release: tokio::sync::Semaphore::new(0),
        })
    }
    async fn block(&self) {
        self.count.fetch_add(1, Ordering::SeqCst);
        self.entered.notify_one();
        self.release.acquire().await.unwrap().forget();
    }
    async fn entered(&self) {
        if self.count.load(Ordering::SeqCst) == 0 {
            self.entered.notified().await;
        }
    }
}
type Events = Arc<Mutex<Vec<String>>>;
struct Clipboard {
    current: Mutex<Vec<ClipboardItem>>,
    native_files: AtomicBool,
    available: AtomicBool,
    complete: AtomicBool,
    fail_write: AtomicBool,
    fail_snapshot: AtomicBool,
    canonical_image: AtomicBool,
    writes: Mutex<Vec<ClipboardItem>>,
    events: Events,
}
impl Clipboard {
    fn new(events: Events) -> Self {
        Self {
            current: Mutex::new(vec![clipboard_item(
                ClipboardType::Text,
                "before".into(),
                None,
            )]),
            native_files: AtomicBool::new(true),
            available: AtomicBool::new(true),
            complete: AtomicBool::new(true),
            fail_write: AtomicBool::new(false),
            fail_snapshot: AtomicBool::new(false),
            canonical_image: AtomicBool::new(false),
            writes: Mutex::new(Vec::new()),
            events,
        }
    }
    fn content(&self) -> String {
        self.current.lock().unwrap()[0].content.clone()
    }
    fn replace(&self, kind: ClipboardType, content: &str) {
        *self.current.lock().unwrap() = vec![clipboard_item(kind, content.into(), None)];
    }
}
impl ClipboardPort for Clipboard {
    fn read_snapshot(&self) -> DesktopResult<ClipboardSnapshot> {
        self.events.lock().unwrap().push("snapshot".into());
        if self.fail_snapshot.load(Ordering::SeqCst) {
            Err(error())
        } else {
            Ok(ClipboardSnapshot {
                items: self.current.lock().unwrap().clone(),
            })
        }
    }
    fn write_items(&self, items: &[ClipboardItem]) -> DesktopResult<()> {
        if self.fail_write.load(Ordering::SeqCst) {
            return Err(error());
        }
        self.events.lock().unwrap().push(format!(
            "write:{}",
            match items[0].clip_type {
                ClipboardType::Image => "image",
                ClipboardType::File => "file",
                _ => "text",
            }
        ));
        self.writes.lock().unwrap().extend_from_slice(items);
        *self.current.lock().unwrap() = items.to_vec();
        Ok(())
    }
    fn file_availability(&self, _: &[FileEntry]) -> DesktopResult<bool> {
        Ok(self.available.load(Ordering::SeqCst))
    }
}
impl PasteClipboard for Clipboard {
    fn supports_native_files(&self) -> bool {
        self.native_files.load(Ordering::SeqCst)
    }
    fn snapshot_complete(&self, _: &ClipboardSnapshot) -> bool {
        self.complete.load(Ordering::SeqCst)
    }
    fn stage_item(&self, item: &ClipboardItem) -> DesktopResult<ClipboardItem> {
        let mut item = item.clone();
        if item.clip_type == ClipboardType::Image && self.canonical_image.load(Ordering::SeqCst) {
            item.content = format!("physical:{}", item.content);
        }
        self.write_items(std::slice::from_ref(&item))?;
        Ok(item)
    }
}
struct Adapter {
    captured: Mutex<Option<TargetLease>>,
    valid: AtomicU8,
    reactivation: AtomicU8,
    injection: Mutex<Result<InjectionResult, ()>>,
    readiness: tokio::sync::watch::Sender<AdapterReadiness>,
    gate: Mutex<Option<Arc<Gate>>>,
    inflight: Mutex<Option<Arc<Gate>>>,
    warm: AtomicUsize,
    disposed: AtomicBool,
    events: Events,
}
impl Adapter {
    fn new(events: Events) -> Self {
        let (readiness, _) = tokio::sync::watch::channel(AdapterReadiness::Ready);
        Self {
            captured: Mutex::new(Some(lease())),
            valid: AtomicU8::new(1),
            reactivation: AtomicU8::new(1),
            injection: Mutex::new(Ok(InjectionResult::Confirmed)),
            readiness,
            gate: Mutex::new(None),
            inflight: Mutex::new(None),
            warm: AtomicUsize::new(0),
            disposed: AtomicBool::new(false),
            events,
        }
    }
}
#[async_trait]
impl TargetAdapter for Adapter {
    fn readiness(&self) -> AdapterReadiness {
        *self.readiness.borrow()
    }
    fn readiness_changes(&self) -> Option<tokio::sync::watch::Receiver<AdapterReadiness>> {
        Some(self.readiness.subscribe())
    }
    async fn warm(&self) -> DesktopResult<()> {
        self.warm.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
    async fn dispose(&self) {
        self.disposed.store(true, Ordering::SeqCst);
        if let Some(gate) = self.inflight.lock().unwrap().as_ref() {
            gate.release.add_permits(1);
        }
    }
    async fn capture(&self) -> DesktopResult<Option<TargetLease>> {
        self.events.lock().unwrap().push("capture".into());
        let gate = self.gate.lock().unwrap().take();
        if let Some(gate) = gate {
            *self.inflight.lock().unwrap() = Some(gate.clone());
            gate.block().await;
            self.inflight.lock().unwrap().take();
        }
        if self.disposed.load(Ordering::SeqCst) || self.readiness() != AdapterReadiness::Ready {
            return Ok(None);
        }
        Ok(self.captured.lock().unwrap().clone())
    }
    async fn is_valid(&self, _: &TargetLease) -> DesktopResult<bool> {
        self.events.lock().unwrap().push("validate".into());
        match self.valid.load(Ordering::SeqCst) {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(error()),
        }
    }
    async fn reactivate(&self, _: &TargetLease) -> DesktopResult<bool> {
        self.events.lock().unwrap().push("reactivate".into());
        match self.reactivation.load(Ordering::SeqCst) {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(error()),
        }
    }
    async fn inject_paste(&self, _: &TargetLease) -> DesktopResult<InjectionResult> {
        self.events.lock().unwrap().push("inject".into());
        self.injection.lock().unwrap().map_err(|_| error())
    }
}
struct Ui {
    visible: Mutex<[bool; 2]>,
    inherit: AtomicBool,
    hide_fail: AtomicBool,
    events: Events,
    show_gate: Mutex<Option<Arc<Gate>>>,
}
impl Ui {
    fn new(events: Events) -> Self {
        Self {
            visible: Mutex::new([false, false]),
            inherit: AtomicBool::new(false),
            hide_fail: AtomicBool::new(false),
            events,
            show_gate: Mutex::new(None),
        }
    }
}
fn index(source: OverlaySource) -> usize {
    if source == OverlaySource::Tooltip {
        0
    } else {
        1
    }
}
#[async_trait]
impl OverlayUi for Ui {
    async fn show(&self, source: OverlaySource) -> DesktopResult<()> {
        self.events
            .lock()
            .unwrap()
            .push(format!("show:{}", source.as_str()));
        self.visible.lock().unwrap()[index(source)] = true;
        let gate = self.show_gate.lock().unwrap().take();
        if let Some(gate) = gate {
            gate.block().await;
        }
        Ok(())
    }
    async fn hide(&self, source: OverlaySource) -> DesktopResult<()> {
        if self.hide_fail.load(Ordering::SeqCst) {
            return Err(error());
        }
        self.events
            .lock()
            .unwrap()
            .push(format!("hide:{}", source.as_str()));
        self.visible.lock().unwrap()[index(source)] = false;
        Ok(())
    }
    fn is_visible(&self, source: OverlaySource) -> bool {
        self.visible.lock().unwrap()[index(source)]
    }
    fn inherit_from(&self, source: OverlaySource) -> Option<OverlaySource> {
        let other = if source == OverlaySource::Tooltip {
            OverlaySource::QuickArmory
        } else {
            OverlaySource::Tooltip
        };
        (self.inherit.load(Ordering::SeqCst) && self.is_visible(other)).then_some(other)
    }
}
type SleepCallback = Arc<dyn Fn(u64) + Send + Sync>;
struct Time {
    now: AtomicU64,
    gate: Mutex<Option<(u64, Arc<Gate>)>>,
    on_sleep: Mutex<Option<SleepCallback>>,
    fail: AtomicBool,
    events: Events,
}
#[async_trait]
impl PasteTime for Time {
    fn now_ms(&self) -> u64 {
        self.now.load(Ordering::SeqCst)
    }
    async fn sleep(&self, ms: u64) -> DesktopResult<()> {
        self.events.lock().unwrap().push(format!("sleep:{ms}"));
        if self.fail.swap(false, Ordering::SeqCst) {
            return Err(error());
        }
        let hook = self.on_sleep.lock().unwrap().clone();
        if let Some(hook) = hook {
            hook(ms);
        }
        let gate = {
            let mut gate = self.gate.lock().unwrap();
            if gate.as_ref().is_some_and(|(delay, _)| *delay == ms) {
                gate.take().map(|(_, gate)| gate)
            } else {
                None
            }
        };
        if let Some(gate) = gate {
            gate.block().await;
        }
        self.now.fetch_add(ms, Ordering::SeqCst);
        Ok(())
    }
}
struct Fixture {
    clipboard: Arc<Clipboard>,
    adapter: Arc<Adapter>,
    ui: Arc<Ui>,
    time: Arc<Time>,
    events: Events,
    suppression: Arc<WriteSuppression>,
}
impl Fixture {
    fn new() -> Self {
        let events = Arc::new(Mutex::new(Vec::new()));
        Self {
            clipboard: Arc::new(Clipboard::new(events.clone())),
            adapter: Arc::new(Adapter::new(events.clone())),
            ui: Arc::new(Ui::new(events.clone())),
            time: Arc::new(Time {
                now: AtomicU64::new(0),
                gate: Mutex::new(None),
                on_sleep: Mutex::new(None),
                fail: AtomicBool::new(false),
                events: events.clone(),
            }),
            events,
            suppression: Arc::new(WriteSuppression::default()),
        }
    }
    fn transaction(&self) -> PasteTransactionService {
        PasteTransactionService::new(
            self.clipboard.clone(),
            self.adapter.clone(),
            self.ui.clone(),
            Fingerprint::new(b"fixture").unwrap(),
            self.suppression.clone(),
        )
        .with_time(self.time.clone())
    }
    fn request(
        &self,
        kind: ClipboardType,
        source: OverlaySource,
        retained: bool,
    ) -> PasteTransactionRequest {
        PasteTransactionRequest {
            payload: payload(kind, "confirmed-value"),
            lease: lease(),
            source,
            retain_confirmed_item: retained,
            delay_ms: 30,
        }
    }
    fn coordinator(&self) -> Arc<OverlayLeaseCoordinator> {
        Arc::new(OverlayLeaseCoordinator::new(
            Arc::new(TargetCaptureService::new(self.adapter.clone(), vec![999])),
            self.ui.clone(),
        ))
    }
    fn runtime(&self, repository: Arc<Repository>) -> Arc<PasteRuntime> {
        PasteRuntime::new(PasteRuntimeOptions {
            clipboard: self.clipboard.clone(),
            adapter: self.adapter.clone(),
            overlays: self.ui.clone(),
            repository,
            fingerprint: Fingerprint::new(b"fixture").unwrap(),
            suppression: self.suppression.clone(),
            excluded_processes: vec![999],
            time: self.time.clone(),
        })
    }
}

#[tokio::test]
async fn physical_types_stage_before_target_work_hide_only_source_and_suppress_actual_representation()
 {
    for kind in [
        ClipboardType::Text,
        ClipboardType::Link,
        ClipboardType::Code,
        ClipboardType::Image,
    ] {
        let f = Fixture::new();
        f.clipboard.canonical_image.store(true, Ordering::SeqCst);
        let request = f.request(kind, OverlaySource::Tooltip, true);
        let result = f.transaction().paste(&request).await;
        assert!(result.injected);
        let expected = if kind == ClipboardType::Image {
            "image"
        } else {
            "text"
        };
        assert_eq!(
            &f.events.lock().unwrap()[..4],
            &[
                format!("write:{expected}"),
                "hide:tooltip".into(),
                "validate".into(),
                "reactivate".into()
            ]
        );
        let physical = f.clipboard.content();
        let hash = Fingerprint::new(b"fixture").unwrap().digest(&physical);
        assert!(f.suppression.should_suppress(expected, &hash, 2001));
        assert!(!f.suppression.should_suppress(expected, &hash, 2001));
    }
}
#[tokio::test]
async fn duplicate_confirmations_are_rejected_during_settle_until_250ms_then_new_confirmation_is_allowed()
 {
    let f = Fixture::new();
    let gate = Gate::new();
    *f.time.gate.lock().unwrap() = Some((250, gate.clone()));
    let service = Arc::new(f.transaction());
    let request = Arc::new(f.request(ClipboardType::Text, OverlaySource::QuickArmory, false));
    let pending = {
        let service = service.clone();
        let request = request.clone();
        tokio::spawn(async move { service.paste(&request).await })
    };
    gate.entered().await;
    assert!(service.is_active());
    assert_eq!(
        service.paste(&request).await.diagnostic_code.as_deref(),
        Some("paste.busy")
    );
    f.time.now.store(249, Ordering::SeqCst);
    assert_eq!(service.paste(&request).await.status, "unsupported");
    assert_eq!(f.clipboard.writes.lock().unwrap().len(), 1);
    gate.release.add_permits(1);
    assert!(pending.await.unwrap().injected);
    assert!(service.paste(&request).await.injected);
}
#[tokio::test]
async fn stale_validation_reactivation_and_injection_failures_keep_staged_payloads() {
    for mode in 0..6 {
        let f = Fixture::new();
        match mode {
            0 => f.adapter.valid.store(0, Ordering::SeqCst),
            1 => f.adapter.valid.store(2, Ordering::SeqCst),
            2 => f.adapter.reactivation.store(0, Ordering::SeqCst),
            3 => f.adapter.reactivation.store(2, Ordering::SeqCst),
            4 => *f.adapter.injection.lock().unwrap() = Ok(InjectionResult::Failed),
            _ => *f.adapter.injection.lock().unwrap() = Err(()),
        }
        let result = f
            .transaction()
            .paste(&f.request(ClipboardType::Text, OverlaySource::QuickArmory, false))
            .await;
        assert!(result.copied);
        assert!(!result.injected);
        assert_eq!(f.clipboard.content(), "confirmed-value");
        assert_eq!(f.clipboard.writes.lock().unwrap().len(), 1);
        if mode == 0 {
            assert_eq!(result.status, "target-stale");
        }
    }
}
#[tokio::test]
async fn stage_snapshot_overlay_and_delay_failures_normalize_diagnostics_without_target_work() {
    for mode in 0..4 {
        let f = Fixture::new();
        match mode {
            0 => f.clipboard.fail_write.store(true, Ordering::SeqCst),
            1 => f.clipboard.fail_snapshot.store(true, Ordering::SeqCst),
            2 => f.ui.hide_fail.store(true, Ordering::SeqCst),
            _ => f.time.fail.store(true, Ordering::SeqCst),
        }
        let logs = Arc::new(Mutex::new(Vec::new()));
        let logger = logs.clone();
        let service = f
            .transaction()
            .with_logger(Arc::new(move |code| logger.lock().unwrap().push(code)));
        let result = service
            .paste(&f.request(ClipboardType::Text, OverlaySource::QuickArmory, false))
            .await;
        assert!(!result.injected);
        assert!(
            !f.events
                .lock()
                .unwrap()
                .iter()
                .any(|event| event == "inject")
        );
        let code = result.diagnostic_code.unwrap();
        assert!(!code.contains("private"));
        assert_eq!(logs.lock().unwrap()[0], code);
        if mode < 3 {
            assert!(
                !f.events
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|event| event == "validate")
            );
        }
    }
}
#[tokio::test]
async fn retained_armory_and_all_tooltip_confirmations_never_snapshot_or_restore() {
    for source in [OverlaySource::Tooltip, OverlaySource::QuickArmory] {
        let f = Fixture::new();
        f.clipboard.fail_snapshot.store(true, Ordering::SeqCst);
        let retained = source == OverlaySource::QuickArmory;
        assert!(
            f.transaction()
                .paste(&f.request(ClipboardType::Text, source, retained))
                .await
                .injected
        );
        assert_eq!(f.clipboard.content(), "confirmed-value");
        assert!(
            !f.events
                .lock()
                .unwrap()
                .iter()
                .any(|event| event == "snapshot")
        );
    }
}
#[tokio::test]
async fn restore_after_injection_and_settle_suppresses_restored_value() {
    let f = Fixture::new();
    assert!(
        f.transaction()
            .paste(&f.request(ClipboardType::Text, OverlaySource::QuickArmory, false))
            .await
            .injected
    );
    assert_eq!(f.clipboard.content(), "before");
    let events = f.events.lock().unwrap();
    let inject = events.iter().position(|event| event == "inject").unwrap();
    let settle = events
        .iter()
        .position(|event| event == "sleep:250")
        .unwrap();
    assert!(inject < settle);
    assert!(f.suppression.should_suppress(
        "text",
        &Fingerprint::new(b"fixture").unwrap().digest("before"),
        2280
    ));
}
#[tokio::test]
async fn restoration_preserves_external_text_image_and_file_replacements_including_empty_staged_text()
 {
    for kind in [
        ClipboardType::Text,
        ClipboardType::Image,
        ClipboardType::File,
    ] {
        let f = Fixture::new();
        let clipboard = f.clipboard.clone();
        *f.time.on_sleep.lock().unwrap() = Some(Arc::new(move |ms| {
            if ms == 250 {
                clipboard.replace(kind, "external");
            }
        }));
        let mut request = f.request(ClipboardType::Text, OverlaySource::QuickArmory, false);
        request.payload.content.clear();
        assert!(f.transaction().paste(&request).await.injected);
        assert_eq!(f.clipboard.content(), "external");
    }
}
#[tokio::test]
async fn partial_or_empty_snapshot_keeps_fallback_with_restore_skipped_diagnostic() {
    for incomplete in [true, false] {
        let f = Fixture::new();
        if incomplete {
            f.clipboard.complete.store(false, Ordering::SeqCst);
        } else {
            f.clipboard.replace(ClipboardType::Text, "");
        }
        let result = f
            .transaction()
            .paste(&f.request(ClipboardType::Text, OverlaySource::QuickArmory, false))
            .await;
        assert!(result.injected);
        assert_eq!(
            result.diagnostic_code.as_deref(),
            Some("clipboard.restore-skipped")
        );
        assert_eq!(f.clipboard.content(), "confirmed-value");
    }
}
#[tokio::test]
async fn restore_failures_do_not_change_injection_success_or_expose_secrets_and_logger_panics_are_ignored()
 {
    let f = Fixture::new();
    let clipboard = f.clipboard.clone();
    *f.time.on_sleep.lock().unwrap() = Some(Arc::new(move |ms| {
        if ms == 250 {
            clipboard.fail_write.store(true, Ordering::SeqCst);
        }
    }));
    let result = f
        .transaction()
        .with_logger(Arc::new(|_| panic!("logger failure")))
        .paste(&f.request(ClipboardType::Text, OverlaySource::QuickArmory, false))
        .await;
    assert!(result.injected);
    assert_eq!(
        result.diagnostic_code.as_deref(),
        Some("clipboard.restore-failed")
    );
    assert_eq!(f.clipboard.content(), "confirmed-value");
}
#[tokio::test]
async fn file_paste_stages_exact_references_restores_only_owned_list_and_uses_text_fallback() {
    for native in [true, false] {
        for external in [true, false] {
            let f = Fixture::new();
            f.clipboard.native_files.store(native, Ordering::SeqCst);
            let mut request = f.request(ClipboardType::File, OverlaySource::QuickArmory, false);
            request.payload.content = "C:\\日本語\\ a.txt \nC:\\b.png".into();
            request.payload.files = Some(vec![file("C:\\日本語\\ a.txt "), file("C:\\b.png")]);
            if external {
                let clipboard = f.clipboard.clone();
                *f.time.on_sleep.lock().unwrap() = Some(Arc::new(move |ms| {
                    if ms == 250 {
                        clipboard.replace(
                            if native {
                                ClipboardType::File
                            } else {
                                ClipboardType::Text
                            },
                            "externally-changed-list",
                        );
                    }
                }));
            }
            let result = f.transaction().paste(&request).await;
            assert!(result.injected);
            let staged = f.clipboard.writes.lock().unwrap()[0].clone();
            assert_eq!(staged.content, request.payload.content);
            if native {
                assert_eq!(staged.files, request.payload.files);
            } else {
                assert_eq!(staged.clip_type, ClipboardType::Text);
            }
            assert_eq!(
                f.clipboard.content(),
                if external {
                    "externally-changed-list"
                } else {
                    "before"
                }
            );
        }
    }
}
#[tokio::test]
async fn missing_files_copy_exact_paths_without_hiding_overlay_or_injecting() {
    let f = Fixture::new();
    f.ui.visible.lock().unwrap()[0] = true;
    f.clipboard.available.store(false, Ordering::SeqCst);
    let mut request = f.request(ClipboardType::File, OverlaySource::Tooltip, true);
    request.payload.files = Some(vec![file("C:\\missing.txt")]);
    let result = f.transaction().paste(&request).await;
    assert_eq!(result.diagnostic_code.as_deref(), Some("file.unavailable"));
    assert_eq!(
        f.clipboard.current.lock().unwrap()[0].clip_type,
        ClipboardType::Text
    );
    assert!(f.ui.is_visible(OverlaySource::Tooltip));
    assert!(
        !f.events
            .lock()
            .unwrap()
            .iter()
            .any(|event| event == "validate")
    );
}
#[tokio::test]
async fn overlay_batch_captures_before_show_and_preserves_source_specific_complete_leases() {
    let f = Fixture::new();
    let coordinator = f.coordinator();
    let (a, b) = tokio::join!(
        coordinator.open(OverlaySource::Tooltip),
        coordinator.open(OverlaySource::QuickArmory)
    );
    a.unwrap();
    b.unwrap();
    assert_eq!(&f.events.lock().unwrap()[..2], &["capture", "capture"]);
    let tooltip = coordinator.lease_for(OverlaySource::Tooltip).unwrap();
    let armory = coordinator.lease_for(OverlaySource::QuickArmory).unwrap();
    assert_ne!(tooltip.id, armory.id);
    assert_ne!(tooltip.generation, armory.generation);
    assert_eq!(tooltip.caret_bounds, lease().caret_bounds);
    let original = coordinator.lease_for(OverlaySource::Tooltip);
    f.adapter.capture().await.unwrap();
    assert_eq!(coordinator.lease_for(OverlaySource::Tooltip), original);
}
#[tokio::test]
async fn overlay_inherits_visible_donor_lease_but_opens_copy_only_without_a_donor() {
    let f = Fixture::new();
    let coordinator = f.coordinator();
    coordinator.open(OverlaySource::Tooltip).await.unwrap();
    let original = coordinator.lease_for(OverlaySource::Tooltip);
    f.adapter.captured.lock().unwrap().take();
    f.ui.inherit.store(true, Ordering::SeqCst);
    coordinator.open(OverlaySource::QuickArmory).await.unwrap();
    assert_eq!(coordinator.lease_for(OverlaySource::QuickArmory), original);
    let other = Fixture::new();
    other.adapter.captured.lock().unwrap().take();
    let coordinator = other.coordinator();
    coordinator.open(OverlaySource::Tooltip).await.unwrap();
    assert!(coordinator.lease_for(OverlaySource::Tooltip).is_none());
    assert!(other.ui.is_visible(OverlaySource::Tooltip));
}
#[tokio::test]
async fn showing_overlay_refuses_new_capture_and_double_press_cancels_only_within_500ms() {
    for elapsed in [500, 501] {
        let f = Fixture::new();
        let gate = Gate::new();
        *f.adapter.gate.lock().unwrap() = Some(gate.clone());
        let coordinator = f.coordinator();
        let toggle = Arc::new(OverlayToggle::new(
            OverlaySource::Tooltip,
            coordinator,
            f.ui.clone(),
        ));
        let opening = {
            let toggle = toggle.clone();
            tokio::spawn(async move { toggle.toggle_at(0).await })
        };
        gate.entered().await;
        toggle.toggle_at(elapsed).await.unwrap();
        gate.release.add_permits(1);
        opening.await.unwrap().unwrap();
        assert_eq!(f.ui.is_visible(OverlaySource::Tooltip), elapsed > 500);
        if elapsed > 500 {
            toggle.toggle_at(1000).await.unwrap();
            assert!(!f.ui.is_visible(OverlaySource::Tooltip));
        }
    }
    let f = Fixture::new();
    let gate = Gate::new();
    *f.ui.show_gate.lock().unwrap() = Some(gate.clone());
    let coordinator = f.coordinator();
    let showing = {
        let coordinator = coordinator.clone();
        tokio::spawn(async move { coordinator.open(OverlaySource::Tooltip).await })
    };
    gate.entered().await;
    coordinator.open(OverlaySource::QuickArmory).await.unwrap();
    assert!(coordinator.lease_for(OverlaySource::QuickArmory).is_none());
    gate.release.add_permits(1);
    showing.await.unwrap().unwrap();
}
#[tokio::test]
async fn target_capture_excludes_self_and_has_immutable_monotonic_identities() {
    let f = Fixture::new();
    let capture = TargetCaptureService::new(f.adapter.clone(), vec![999]);
    let first = capture.capture_at(100.0).await.unwrap();
    let second = capture.capture_at(99.0).await.unwrap();
    assert_ne!(first.id, second.id);
    assert_eq!(second.generation, first.generation + 1.0);
    assert_eq!(second.captured_at, first.captured_at + 1.0);
    f.adapter
        .captured
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .process_id = 999.0;
    assert!(capture.capture_at(200.0).await.is_none());
    f.adapter
        .captured
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .process_id = 1234.0;
    assert!(capture.capture_at(f64::NAN).await.is_none());
}

struct Repository {
    settings: Mutex<PasteSettings>,
    entries: Mutex<HashMap<String, HistoryPayload>>,
    failed: AtomicBool,
    settings_failed: AtomicBool,
    gate: Mutex<Option<Arc<Gate>>>,
}
impl Default for Repository {
    fn default() -> Self {
        Self {
            settings: Mutex::new(PasteSettings::default()),
            entries: Mutex::new(
                [
                    ("clip".into(), payload(ClipboardType::Text, "clip-content")),
                    (
                        "first".into(),
                        HistoryPayload {
                            id: "first".into(),
                            ..payload(ClipboardType::Text, "first")
                        },
                    ),
                    (
                        "second".into(),
                        HistoryPayload {
                            id: "second".into(),
                            ..payload(ClipboardType::Text, "second")
                        },
                    ),
                    (
                        "image".into(),
                        HistoryPayload {
                            id: "image".into(),
                            ..payload(ClipboardType::Image, "image")
                        },
                    ),
                ]
                .into_iter()
                .collect(),
            ),
            failed: AtomicBool::new(false),
            settings_failed: AtomicBool::new(false),
            gate: Mutex::new(None),
        }
    }
}
#[async_trait]
impl PasteRepository for Repository {
    async fn settings(&self) -> DesktopResult<PasteSettings> {
        if self.settings_failed.load(Ordering::SeqCst) {
            Err(error())
        } else {
            Ok(*self.settings.lock().unwrap())
        }
    }
    async fn payload(&self, id: &str) -> DesktopResult<Option<HistoryPayload>> {
        let gate = self.gate.lock().unwrap().take();
        if let Some(gate) = gate {
            gate.block().await;
        }
        if self.failed.load(Ordering::SeqCst) {
            Err(error())
        } else {
            Ok(self.entries.lock().unwrap().get(id).cloned())
        }
    }
}
#[tokio::test]
async fn runtime_missing_target_self_foreground_and_disabled_auto_paste_copy_only_without_target_work()
 {
    for mode in 0..4 {
        for source in [OverlaySource::Tooltip, OverlaySource::QuickArmory] {
            let f = Fixture::new();
            let repository = Arc::new(Repository::default());
            match mode {
                0 => {
                    f.adapter.captured.lock().unwrap().take();
                }
                1 => {
                    f.adapter
                        .captured
                        .lock()
                        .unwrap()
                        .as_mut()
                        .unwrap()
                        .process_id = 999.0
                }
                2 => repository.settings.lock().unwrap().auto_paste = false,
                _ => {
                    f.adapter
                        .readiness
                        .send_replace(AdapterReadiness::Unavailable);
                }
            }
            let runtime = f.runtime(repository);
            runtime.open(source).await.unwrap();
            f.events.lock().unwrap().clear();
            let result = runtime.paste("clip", source).await;
            assert!(result.copied);
            assert!(!result.injected);
            assert_eq!(f.clipboard.content(), "clip-content");
            assert!(f.ui.is_visible(source));
            assert!(
                !f.events
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|event| event == "validate")
            );
            runtime.stop().await;
        }
    }
}
#[tokio::test]
async fn runtime_multi_paste_preserves_order_separators_skips_images_and_can_copy_without_injection()
 {
    for (separator, expected) in [
        ("newline", "second\nfirst"),
        ("space", "second first"),
        ("none", "secondfirst"),
    ] {
        let f = Fixture::new();
        let runtime = f.runtime(Arc::new(Repository::default()));
        runtime.open(OverlaySource::Tooltip).await.unwrap();
        let ids = ["second", "image", "first"].map(str::to_owned);
        assert!(
            runtime
                .paste_items(&ids, OverlaySource::Tooltip, separator)
                .await
                .injected
        );
        assert_eq!(f.clipboard.content(), expected);
        f.events.lock().unwrap().clear();
        assert!(
            !runtime
                .copy_items(&ids, OverlaySource::Tooltip, separator)
                .await
                .injected
        );
        assert!(
            !f.events
                .lock()
                .unwrap()
                .iter()
                .any(|event| event == "inject")
        );
        runtime.stop().await;
    }
}
#[tokio::test]
async fn runtime_bulk_missing_or_empty_selections_never_replace_clipboard_and_missing_targets_copy_only()
 {
    let f = Fixture::new();
    f.adapter.captured.lock().unwrap().take();
    let runtime = f.runtime(Arc::new(Repository::default()));
    let result = runtime
        .paste_items(
            &["second".into(), "first".into()],
            OverlaySource::Tooltip,
            "newline",
        )
        .await;
    assert_eq!(result.status, "copied-only");
    let before = f.clipboard.content();
    assert!(
        !runtime
            .paste_items(&["missing".into()], OverlaySource::Tooltip, "newline")
            .await
            .copied
    );
    assert!(
        !runtime
            .paste_items(&["image".into()], OverlaySource::Tooltip, "newline")
            .await
            .copied
    );
    assert_eq!(f.clipboard.content(), before);
    runtime.stop().await;
}
#[tokio::test]
async fn foreground_shortcuts_use_fresh_target_without_showing_overlays_or_degrade_to_copy_only() {
    for available in [true, false] {
        let f = Fixture::new();
        if !available {
            f.adapter.captured.lock().unwrap().take();
        }
        let runtime = f.runtime(Arc::new(Repository::default()));
        assert_eq!(runtime.paste_foreground("clip").await.injected, available);
        assert!(
            !f.events
                .lock()
                .unwrap()
                .iter()
                .any(|event| event.starts_with("show:"))
        );
        runtime.stop().await;
    }
}
#[tokio::test]
async fn runtime_payload_lock_missing_wrong_identity_or_settings_failure_never_touches_clipboard_or_target()
 {
    for mode in 0..4 {
        let f = Fixture::new();
        let repository = Arc::new(Repository::default());
        match mode {
            0 => repository.failed.store(true, Ordering::SeqCst),
            1 => {
                repository.entries.lock().unwrap().remove("clip");
            }
            2 => {
                repository
                    .entries
                    .lock()
                    .unwrap()
                    .get_mut("clip")
                    .unwrap()
                    .id = "other".into()
            }
            _ => repository.settings_failed.store(true, Ordering::SeqCst),
        }
        let runtime = f.runtime(repository);
        runtime.open(OverlaySource::Tooltip).await.unwrap();
        f.events.lock().unwrap().clear();
        assert!(!runtime.paste("clip", OverlaySource::Tooltip).await.copied);
        assert_eq!(f.clipboard.content(), "before");
        assert!(f.events.lock().unwrap().is_empty());
        runtime.stop().await;
    }
}
#[tokio::test]
async fn dismissal_restores_only_its_own_target_and_not_while_payload_resolution_is_active() {
    let f = Fixture::new();
    let repository = Arc::new(Repository::default());
    let runtime = f.runtime(repository.clone());
    runtime.open(OverlaySource::QuickArmory).await.unwrap();
    assert!(runtime.restore_focus(OverlaySource::QuickArmory).await);
    assert!(!runtime.restore_focus(OverlaySource::Tooltip).await);
    let gate = Gate::new();
    *repository.gate.lock().unwrap() = Some(gate.clone());
    let pasting = {
        let runtime = runtime.clone();
        tokio::spawn(async move { runtime.paste("clip", OverlaySource::QuickArmory).await })
    };
    gate.entered().await;
    f.events.lock().unwrap().clear();
    assert!(!runtime.restore_focus(OverlaySource::QuickArmory).await);
    assert!(f.events.lock().unwrap().is_empty());
    assert_eq!(
        runtime
            .paste("clip", OverlaySource::QuickArmory)
            .await
            .diagnostic_code
            .as_deref(),
        Some("paste.busy")
    );
    gate.release.add_permits(1);
    pasting.await.unwrap();
    runtime.stop().await;
}
#[tokio::test]
async fn readiness_warmup_is_copy_only_for_current_open_and_ready_only_on_next_open() {
    let f = Fixture::new();
    f.adapter.readiness.send_replace(AdapterReadiness::Starting);
    let runtime = f.runtime(Arc::new(Repository::default()));
    runtime.open(OverlaySource::Tooltip).await.unwrap();
    assert_eq!(
        runtime.coordinator.paste_warmup_for(OverlaySource::Tooltip),
        Some(PasteWarmup::Starting)
    );
    f.adapter.readiness.send_replace(AdapterReadiness::Ready);
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        runtime.coordinator.paste_warmup_for(OverlaySource::Tooltip),
        Some(PasteWarmup::ReadyNextOpen)
    );
    assert!(
        runtime
            .coordinator
            .lease_for(OverlaySource::Tooltip)
            .is_none()
    );
    runtime.open(OverlaySource::Tooltip).await.unwrap();
    assert!(
        runtime
            .coordinator
            .lease_for(OverlaySource::Tooltip)
            .is_some()
    );
    assert_eq!(
        runtime.coordinator.paste_warmup_for(OverlaySource::Tooltip),
        None
    );
    assert_eq!(f.adapter.warm.load(Ordering::SeqCst), 1);
    runtime.stop().await;
    assert!(f.adapter.disposed.load(Ordering::SeqCst));
}
#[tokio::test]
async fn runtime_stop_disposes_adapter_before_waiting_for_capture_and_never_shows_after_stop() {
    let f = Fixture::new();
    let gate = Gate::new();
    *f.adapter.gate.lock().unwrap() = Some(gate.clone());
    let runtime = f.runtime(Arc::new(Repository::default()));
    let opening = {
        let runtime = runtime.clone();
        tokio::spawn(async move { runtime.open(OverlaySource::Tooltip).await })
    };
    gate.entered().await;
    runtime.stop().await;
    opening.await.unwrap().unwrap();
    assert!(f.adapter.disposed.load(Ordering::SeqCst));
    assert!(!f.ui.is_visible(OverlaySource::Tooltip));
    assert_eq!(
        runtime
            .paste("clip", OverlaySource::Tooltip)
            .await
            .diagnostic_code
            .as_deref(),
        Some("paste.runtime-stopped")
    );
}
#[tokio::test]
async fn suppression_outlives_idle_watcher_cadence_and_copy_only_injection_rejection() {
    let f = Fixture::new();
    *f.adapter.injection.lock().unwrap() = Ok(InjectionResult::Failed);
    let runtime = f.runtime(Arc::new(Repository::default()));
    runtime.open(OverlaySource::Tooltip).await.unwrap();
    let result = runtime.paste("clip", OverlaySource::Tooltip).await;
    assert!(result.copied);
    assert!(!result.injected);
    assert!(runtime.suppression.should_suppress(
        "text",
        &Fingerprint::new(b"fixture").unwrap().digest("clip-content"),
        2001
    ));
    runtime.stop().await;
}

impl desktop_platform::clipboard::ClipboardObserver for Clipboard {
    fn observe(&self) -> DesktopResult<desktop_platform::clipboard::ClipboardObservation> {
        let current = self.current.lock().unwrap();
        Ok(desktop_platform::clipboard::ClipboardObservation {
            text: Some(
                current
                    .iter()
                    .find(|item| item.clip_type == ClipboardType::Text)
                    .map_or_else(String::new, |item| {
                        desktop_platform::images::native_text(&item.content)
                    }),
            ),
            image: Some(
                current
                    .iter()
                    .find(|item| item.clip_type == ClipboardType::Image)
                    .map_or_else(String::new, |item| item.content.clone()),
            ),
            ..Default::default()
        })
    }
}
#[derive(Default)]
struct RuntimeSink(Mutex<Vec<ClipboardItem>>);
#[async_trait]
impl desktop_platform::clipboard::CaptureSink for RuntimeSink {
    async fn settings(&self) -> DesktopResult<desktop_platform::clipboard::WatcherSettings> {
        Ok(Default::default())
    }
    async fn persist_paused(&self, _: bool) -> DesktopResult<()> {
        Ok(())
    }
    async fn capture(&self, item: ClipboardItem) -> DesktopResult<()> {
        self.0.lock().unwrap().push(item);
        Ok(())
    }
}
#[tokio::test]
async fn composed_runtime_watcher_and_paste_share_one_private_suppression_registry() {
    let f = Fixture::new();
    let runtime = f.runtime(Arc::new(Repository::default()));
    let sink = Arc::new(RuntimeSink::default());
    let watcher = runtime.create_watcher(f.clipboard.clone(), sink.clone());
    watcher.start_at(0);
    runtime.open(OverlaySource::Tooltip).await.unwrap();
    assert!(runtime.paste("clip", OverlaySource::Tooltip).await.injected);
    watcher.poll_at(2001).await;
    assert!(sink.0.lock().unwrap().is_empty());
    f.clipboard.replace(ClipboardType::Text, "external capture");
    watcher.poll_at(2251).await;
    assert_eq!(sink.0.lock().unwrap()[0].content, "external capture");
    watcher.stop();
    runtime.stop().await;
}
