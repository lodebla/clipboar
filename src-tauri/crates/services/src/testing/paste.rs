//! Fakes of the paste target adapter, the system clipboard and the history reads.
//!
//! `desktop_platform::paste::testing::FakeTargetAdapter` exists only under the platform
//! crate's own `cfg(test)` or its `e2e` feature, so the services tests carry their own.
use super::windows::EventLog;
use crate::overlays::lock;
use crate::paste::{PasteHistory, QuickPasteCandidate, QuickPasteSnapshot};
use async_trait::async_trait;
use desktop_contracts::ports::ClipboardPort;
use desktop_contracts::{
    ClipboardItem, ClipboardSnapshot, ClipboardType, DesktopError, DesktopResult, FileEntry,
    HistoryPayload, QuickSlot, TargetLease,
};
use desktop_platform::paste::{AdapterReadiness, InjectionResult, PasteClipboard, TargetAdapter};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::watch;

/// A capture lease of a foreign application window (never this process).
pub fn scripted_lease() -> TargetLease {
    TargetLease {
        id: "lease-1".into(),
        generation: 1.0,
        captured_at: 10.0,
        platform: "win32".into(),
        window_id: "0x1".into(),
        process_id: 2_000_000_007.0,
        executable_name: Some("notepad.exe".into()),
        display_id: "\\\\.\\DISPLAY2".into(),
        adapter: "window-keystroke".into(),
        caret_bounds: None,
        display_bounds: None,
    }
}

struct AdapterState {
    lease: Option<TargetLease>,
    valid: bool,
    reactivation_succeeds: bool,
    injection: InjectionResult,
    reactivations: Vec<String>,
    injections: Vec<String>,
    warmups: usize,
}

/// A paste target adapter that captures a scripted lease and records every reactivation and
/// injection. Readiness starts `Ready` and can be changed; changes are published.
pub struct ScriptedTargetAdapter {
    state: Mutex<AdapterState>,
    readiness: watch::Sender<AdapterReadiness>,
    log: Option<EventLog>,
    captures: AtomicUsize,
}

impl ScriptedTargetAdapter {
    fn build(log: Option<EventLog>) -> Arc<Self> {
        let (readiness, _) = watch::channel(AdapterReadiness::Ready);
        Arc::new(Self {
            state: Mutex::new(AdapterState {
                lease: Some(scripted_lease()),
                valid: true,
                reactivation_succeeds: true,
                injection: InjectionResult::Confirmed,
                reactivations: Vec::new(),
                injections: Vec::new(),
                warmups: 0,
            }),
            readiness,
            log,
            captures: AtomicUsize::new(0),
        })
    }

    /// An adapter that captures [`scripted_lease`] and confirms every injection.
    pub fn new() -> Arc<Self> {
        Self::build(None)
    }

    /// Like [`new`](Self::new), appending `reactivate` to `log` for every reactivation.
    pub fn logged(log: EventLog) -> Arc<Self> {
        Self::build(Some(log))
    }

    /// The lease the next captures return (`None` = no foreground target).
    pub fn set_lease(&self, lease: Option<TargetLease>) {
        lock(&self.state).lease = lease;
    }

    /// Whether leases stay valid.
    pub fn set_valid(&self, valid: bool) {
        lock(&self.state).valid = valid;
    }

    /// Whether reactivation succeeds.
    pub fn set_reactivation_succeeds(&self, succeeds: bool) {
        lock(&self.state).reactivation_succeeds = succeeds;
    }

    /// The result of every injection.
    pub fn set_injection(&self, injection: InjectionResult) {
        lock(&self.state).injection = injection;
    }

    /// Changes and publishes the readiness.
    pub fn set_readiness(&self, readiness: AdapterReadiness) {
        self.readiness.send_replace(readiness);
    }

    /// The window ids of every reactivation, oldest first.
    pub fn reactivations(&self) -> Vec<String> {
        lock(&self.state).reactivations.clone()
    }

    /// The window ids of every injection, oldest first.
    pub fn injections(&self) -> Vec<String> {
        lock(&self.state).injections.clone()
    }

    /// How many times a target was captured.
    pub fn capture_count(&self) -> usize {
        self.captures.load(Ordering::SeqCst)
    }

    /// How many times the adapter was warmed up.
    pub fn warmup_count(&self) -> usize {
        lock(&self.state).warmups
    }
}

#[async_trait]
impl TargetAdapter for ScriptedTargetAdapter {
    fn readiness(&self) -> AdapterReadiness {
        *self.readiness.borrow()
    }

    fn readiness_changes(&self) -> Option<watch::Receiver<AdapterReadiness>> {
        Some(self.readiness.subscribe())
    }

    async fn warm(&self) -> DesktopResult<()> {
        lock(&self.state).warmups += 1;
        Ok(())
    }

    async fn capture(&self) -> DesktopResult<Option<TargetLease>> {
        self.captures.fetch_add(1, Ordering::SeqCst);
        Ok(lock(&self.state).lease.clone())
    }

    async fn is_valid(&self, _: &TargetLease) -> DesktopResult<bool> {
        Ok(lock(&self.state).valid)
    }

    async fn reactivate(&self, lease: &TargetLease) -> DesktopResult<bool> {
        let succeeds = {
            let mut state = lock(&self.state);
            state.reactivations.push(lease.window_id.clone());
            state.reactivation_succeeds
        };
        if let Some(log) = &self.log {
            log.push("reactivate");
        }
        Ok(succeeds)
    }

    async fn inject_paste(&self, lease: &TargetLease) -> DesktopResult<InjectionResult> {
        let mut state = lock(&self.state);
        state.injections.push(lease.window_id.clone());
        Ok(state.injection)
    }
}

#[derive(Default)]
struct ClipboardState {
    current: Vec<ClipboardItem>,
    writes: Vec<ClipboardItem>,
    failing: bool,
}

/// A clipboard that records writes and serves the last one back.
#[derive(Default)]
pub struct FakePasteClipboard {
    state: Mutex<ClipboardState>,
}

impl FakePasteClipboard {
    /// An empty clipboard.
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Makes every write fail (or succeed again).
    pub fn set_failing(&self, failing: bool) {
        lock(&self.state).failing = failing;
    }

    /// Every item written, oldest first.
    pub fn writes(&self) -> Vec<ClipboardItem> {
        lock(&self.state).writes.clone()
    }

    /// The content of every written item, oldest first.
    pub fn written_contents(&self) -> Vec<String> {
        lock(&self.state)
            .writes
            .iter()
            .map(|item| item.content.clone())
            .collect()
    }
}

impl ClipboardPort for FakePasteClipboard {
    fn read_snapshot(&self) -> DesktopResult<ClipboardSnapshot> {
        Ok(ClipboardSnapshot {
            items: lock(&self.state).current.clone(),
        })
    }

    fn write_items(&self, items: &[ClipboardItem]) -> DesktopResult<()> {
        let mut state = lock(&self.state);
        if state.failing {
            return Err(DesktopError::new(
                "CLIPBOARD_WRITE_FAILED",
                "clipboard unavailable",
            ));
        }
        state.writes.extend_from_slice(items);
        state.current = items.to_vec();
        Ok(())
    }

    fn file_availability(&self, _: &[FileEntry]) -> DesktopResult<bool> {
        Ok(true)
    }
}

impl PasteClipboard for FakePasteClipboard {}

#[derive(Default)]
struct HistoryState {
    payloads: HashMap<String, HistoryPayload>,
    candidates: Vec<QuickPasteCandidate>,
    slots: Vec<QuickSlot>,
    requests: Vec<String>,
}

/// History reads over memory; entries keep the order they were added in (display order).
#[derive(Default)]
pub struct FakePasteHistory {
    state: Mutex<HistoryState>,
    locked: AtomicBool,
}

impl FakePasteHistory {
    /// An empty history.
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Adds a text item captured at `timestamp`.
    pub fn add_text(&self, id: &str, content: &str, timestamp: f64) {
        let mut state = lock(&self.state);
        state.payloads.insert(
            id.to_owned(),
            HistoryPayload {
                id: id.to_owned(),
                clip_type: ClipboardType::Text,
                content: content.to_owned(),
                files: None,
            },
        );
        state.candidates.push(QuickPasteCandidate {
            id: id.to_owned(),
            timestamp,
        });
    }

    /// Replaces the Quick Slot assignments.
    pub fn set_slots(&self, slots: Vec<QuickSlot>) {
        lock(&self.state).slots = slots;
    }

    /// While locked, payload reads fail with `PROFILE_LOCKED`.
    pub fn set_locked(&self, locked: bool) {
        self.locked.store(locked, Ordering::SeqCst);
    }

    /// The ids of every payload read, oldest first.
    pub fn payload_requests(&self) -> Vec<String> {
        lock(&self.state).requests.clone()
    }
}

#[async_trait]
impl PasteHistory for FakePasteHistory {
    async fn payload(&self, id: &str) -> DesktopResult<Option<HistoryPayload>> {
        let mut state = lock(&self.state);
        state.requests.push(id.to_owned());
        if self.locked.load(Ordering::SeqCst) {
            return Err(DesktopError::new("PROFILE_LOCKED", "profile is locked"));
        }
        Ok(state.payloads.get(id).cloned())
    }

    async fn quick_paste_snapshot(&self) -> DesktopResult<QuickPasteSnapshot> {
        let state = lock(&self.state);
        Ok(QuickPasteSnapshot {
            candidates: state.candidates.clone(),
            slots: state.slots.clone(),
        })
    }
}
