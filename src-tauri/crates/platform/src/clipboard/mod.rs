pub mod files;
pub mod source;
mod system;
pub use system::{SystemClipboard, clipboard_item, parse_native_snapshot};

use async_trait::async_trait;
use desktop_contracts::ports::ClipboardPort;
use desktop_contracts::{CategoryRule, ClipboardItem, ClipboardType, DesktopError, DesktopResult};
use hmac::{Hmac, Mac};
use sha2::Sha256;
use source::{CaptureSource, SourceOutcome};
use std::collections::{HashMap, HashSet};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicU64, Ordering},
};
use std::time::Duration;

pub const POST_ACTIVITY_CADENCE_MS: u64 = 250;
pub const ACTIVE_CADENCE_MS: u64 = 750;
pub const IDLE_CADENCE_MS: u64 = 2000;
pub const WRITE_SUPPRESSION_WINDOW_MS: u64 = 5000;

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Clone)]
pub struct Fingerprint {
    key: Vec<u8>,
}
impl Fingerprint {
    pub fn new(key: &[u8]) -> DesktopResult<Self> {
        if key.is_empty() {
            return Err(DesktopError::new(
                "CLIPBOARD_FINGERPRINT_KEY_REQUIRED",
                "Clipboard fingerprint key is required",
            ));
        }
        Ok(Self { key: key.to_vec() })
    }
    pub fn digest(&self, value: &str) -> String {
        let mut mac =
            Hmac::<Sha256>::new_from_slice(&self.key).expect("HMAC accepts every key length");
        mac.update(value.as_bytes());
        let bytes = mac.finalize().into_bytes();
        let mut hex = String::with_capacity(64);
        use std::fmt::Write;
        for byte in bytes {
            write!(&mut hex, "{byte:02x}").expect("String write");
        }
        hex
    }
}

#[derive(Default)]
pub struct WriteSuppression {
    entries: Mutex<HashMap<(String, String), u64>>,
}
impl WriteSuppression {
    pub fn arm(&self, kind: &str, fingerprint: String, expires_at: u64) {
        if !fingerprint.is_empty() {
            self.entries
                .lock()
                .expect("suppression mutex")
                .insert((kind.into(), fingerprint), expires_at);
        }
    }
    pub fn should_suppress(&self, kind: &str, fingerprint: &str, now: u64) -> bool {
        self.entries
            .lock()
            .expect("suppression mutex")
            .remove(&(kind.into(), fingerprint.into()))
            .is_some_and(|expires| now < expires)
    }
    pub fn clear(&self) {
        self.entries.lock().expect("suppression mutex").clear();
    }
}

/// One revision-bound native observation. `None` in a physical format means its
/// read failed, not that the clipboard was empty. A failed warm baseline is
/// adopted on the first later successful read without producing a capture.
#[derive(Clone, Debug)]
pub struct ClipboardObservation {
    pub text: Option<String>,
    pub image: Option<String>,
    pub paths: Vec<String>,
    pub source: Result<CaptureSource, SourceOutcome>,
    pub sequence: Option<u32>,
    pub stale: bool,
}

impl Default for ClipboardObservation {
    fn default() -> Self {
        Self {
            text: None,
            image: None,
            paths: Vec::new(),
            source: Ok(CaptureSource::NoOwner),
            sequence: None,
            stale: false,
        }
    }
}
pub trait ClipboardObserver: ClipboardPort {
    fn warm(&self) -> DesktopResult<()> {
        Ok(())
    }
    fn observe(&self) -> DesktopResult<ClipboardObservation>;
    fn sequence(&self) -> DesktopResult<Option<u32>> {
        Ok(None)
    }
    fn dispose(&self) {}
}

#[derive(Clone, Default)]
pub struct WatcherSettings {
    pub paused: bool,
    pub ignored_apps: Vec<String>,
    pub category_rules: Vec<CategoryRule>,
}
#[async_trait]
pub trait CaptureSink: Send + Sync {
    async fn settings(&self) -> DesktopResult<WatcherSettings>;
    async fn persist_paused(&self, paused: bool) -> DesktopResult<()>;
    async fn capture(&self, item: ClipboardItem) -> DesktopResult<()>;
}

#[derive(Clone, Debug)]
pub struct WatcherStatus {
    pub running: bool,
    pub paused: bool,
    pub cadence_ms: u64,
    pub last_capture_at: Option<u64>,
    pub last_error_code: Option<&'static str>,
    pub source_lookups: [u64; 4],
}
struct WatcherState {
    status: WatcherStatus,
    seen: [HashSet<String>; 3],
    pending_seed: [bool; 2],
    ignored_sequences: HashMap<&'static str, (String, u32)>,
    last_activity: u64,
    baseline: Option<ClipboardObservation>,
}

pub struct ClipboardWatcher {
    clipboard: Arc<dyn ClipboardObserver>,
    sink: Arc<dyn CaptureSink>,
    files: Arc<dyn files::FileCapturePort>,
    fingerprint: Fingerprint,
    suppression: Arc<WriteSuppression>,
    state: Mutex<WatcherState>,
    generation: AtomicU64,
    pause_revision: AtomicU64,
    polling: AtomicBool,
    wake: tokio::sync::Notify,
}
impl ClipboardWatcher {
    pub fn new(
        clipboard: Arc<dyn ClipboardObserver>,
        sink: Arc<dyn CaptureSink>,
        fingerprint: Fingerprint,
        suppression: Arc<WriteSuppression>,
    ) -> Self {
        Self {
            clipboard,
            sink,
            files: Arc::new(files::NativeFileCapture),
            fingerprint,
            suppression,
            state: Mutex::new(WatcherState {
                status: WatcherStatus {
                    running: false,
                    paused: false,
                    cadence_ms: ACTIVE_CADENCE_MS,
                    last_capture_at: None,
                    last_error_code: None,
                    source_lookups: [0; 4],
                },
                seen: std::array::from_fn(|_| HashSet::new()),
                pending_seed: [false; 2],
                ignored_sequences: HashMap::new(),
                last_activity: 0,
                baseline: None,
            }),
            generation: AtomicU64::new(0),
            pause_revision: AtomicU64::new(0),
            polling: AtomicBool::new(false),
            wake: tokio::sync::Notify::new(),
        }
    }
    pub fn with_file_capture(mut self, port: Arc<dyn files::FileCapturePort>) -> Self {
        self.files = port;
        self
    }
    pub fn prepare(&self) {
        let baseline = self
            .clipboard
            .warm()
            .and_then(|()| self.clipboard.observe())
            .ok();
        self.state.lock().expect("watcher mutex").baseline = baseline;
    }
    pub fn start_at(&self, now: u64) -> bool {
        let mut state = self.state.lock().expect("watcher mutex");
        if state.status.running {
            return false;
        }
        self.generation.fetch_add(1, Ordering::SeqCst);
        state.status.running = true;
        state.last_activity = now;
        let observation = state
            .baseline
            .take()
            .or_else(|| self.clipboard.observe().ok());
        self.seed(&mut state, observation.as_ref());
        state.status.cadence_ms = POST_ACTIVITY_CADENCE_MS;
        true
    }
    /// Starts the polling task. Policy tests can use `start_at`/`poll_at` with
    /// an injected time instead of sleeping or requiring a desktop session.
    pub fn start(self: &Arc<Self>) {
        if !self.start_at(now_ms()) {
            return;
        }
        let watcher = self.clone();
        let generation = self.generation.load(Ordering::SeqCst);
        tokio::spawn(async move {
            while watcher.active(generation) {
                let cadence = watcher.status().cadence_ms;
                tokio::select! { _ = tokio::time::sleep(Duration::from_millis(cadence)) => {}, _ = watcher.wake.notified() => {} }
                if watcher.active(generation) {
                    watcher.poll_at(now_ms()).await;
                }
            }
        });
    }
    pub fn stop(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        let mut state = self.state.lock().expect("watcher mutex");
        state.status.running = false;
        state.baseline = None;
        state.ignored_sequences.clear();
        drop(state);
        self.clipboard.dispose();
        self.wake.notify_waiters();
    }
    fn active(&self, generation: u64) -> bool {
        generation == self.generation.load(Ordering::SeqCst)
            && self.state.lock().expect("watcher mutex").status.running
    }
    fn seed(&self, state: &mut WatcherState, observation: Option<&ClipboardObservation>) {
        for index in 0..2 {
            let value = observation.and_then(|value| {
                if index == 0 {
                    value.text.as_ref()
                } else {
                    value.image.as_ref()
                }
            });
            state.pending_seed[index] = value.is_none();
            if value.is_none() {
                state.status.last_error_code = Some(if index == 0 {
                    "CLIPBOARD_TEXT_READ_FAILED"
                } else {
                    "CLIPBOARD_IMAGE_READ_FAILED"
                });
            }
            if let Some(value) = value.filter(|v| !v.is_empty()) {
                state.seen[index].insert(self.fingerprint.digest(value));
            }
        }
        if let Some(value) = observation.filter(|value| !value.paths.is_empty() && !value.stale) {
            state.seen[2].insert(self.fingerprint.digest(&value.paths.join("\n")));
        }
    }
    pub fn activate_at(&self, now: u64) {
        let mut state = self.state.lock().expect("watcher mutex");
        if state.status.running && !state.status.paused {
            state.last_activity = now;
            state.status.cadence_ms = POST_ACTIVITY_CADENCE_MS;
            self.wake.notify_one();
        }
    }
    fn apply_pause(&self, paused: bool, now: u64) {
        let mut state = self.state.lock().expect("watcher mutex");
        if state.status.paused == paused {
            return;
        }
        if !paused {
            let observation = self.clipboard.observe().ok();
            self.seed(&mut state, observation.as_ref());
            state.last_activity = now;
        }
        state.status.paused = paused;
        state.status.cadence_ms = if paused {
            IDLE_CADENCE_MS
        } else {
            POST_ACTIVITY_CADENCE_MS
        };
    }
    pub fn notify_pause(&self, paused: bool, now: u64) {
        self.pause_revision.fetch_add(1, Ordering::SeqCst);
        self.apply_pause(paused, now);
        self.wake.notify_one();
    }
    pub async fn set_paused(&self, paused: bool, now: u64) -> DesktopResult<()> {
        let generation = self.generation.load(Ordering::SeqCst);
        if self.sink.persist_paused(paused).await.is_err() {
            self.state
                .lock()
                .expect("watcher mutex")
                .status
                .last_error_code = Some("CLIPBOARD_SETTINGS_WRITE_FAILED");
            return Err(DesktopError::new(
                "CLIPBOARD_SETTINGS_WRITE_FAILED",
                "Clipboard settings could not be saved",
            ));
        }
        if self.active(generation) {
            self.notify_pause(paused, now);
        }
        Ok(())
    }
    pub fn status(&self) -> WatcherStatus {
        self.state.lock().expect("watcher mutex").status.clone()
    }
    pub async fn poll_at(&self, now: u64) {
        if self.polling.swap(true, Ordering::SeqCst) {
            return;
        }
        struct PollGuard<'a>(&'a AtomicBool);
        impl Drop for PollGuard<'_> {
            fn drop(&mut self) {
                self.0.store(false, Ordering::SeqCst);
            }
        }
        let _guard = PollGuard(&self.polling);
        let generation = self.generation.load(Ordering::SeqCst);
        if !self.active(generation) {
            return;
        }
        let revision = self.pause_revision.load(Ordering::SeqCst);
        let settings = match self.sink.settings().await {
            Ok(settings) => settings,
            Err(_) => {
                self.state
                    .lock()
                    .expect("watcher mutex")
                    .status
                    .last_error_code = Some("CLIPBOARD_SETTINGS_READ_FAILED");
                self.update_cadence(now);
                return;
            }
        };
        if !self.active(generation) {
            return;
        }
        if revision == self.pause_revision.load(Ordering::SeqCst) {
            self.apply_pause(settings.paused, now);
        }
        let observation = match self.clipboard.observe() {
            Ok(value) if !value.stale => value,
            Ok(_) => {
                self.update_cadence(now);
                return;
            }
            Err(_) => {
                self.state
                    .lock()
                    .expect("watcher mutex")
                    .status
                    .last_error_code = Some("CLIPBOARD_POLL_FAILED");
                self.update_cadence(now);
                return;
            }
        };
        let source = source::classify_source(observation.source.clone(), &settings.ignored_apps);
        if observation.sequence.is_some()
            || !matches!(&observation.source, Ok(CaptureSource::NoOwner))
        {
            let outcome = match source.outcome {
                SourceOutcome::Ok => 0,
                SourceOutcome::Timeout => 1,
                SourceOutcome::Failed => 2,
                SourceOutcome::NoOwner => 3,
            };
            self.state
                .lock()
                .expect("watcher mutex")
                .status
                .source_lookups[outcome] += 1;
        }
        if self.status().paused {
            let mut state = self.state.lock().expect("watcher mutex");
            self.seed(&mut state, Some(&observation));
            drop(state);
            self.update_cadence(now);
            return;
        }
        let ignored_revision = observation.sequence.is_some_and(|sequence| {
            self.state
                .lock()
                .expect("watcher mutex")
                .ignored_sequences
                .values()
                .any(|(_, ignored)| *ignored == sequence)
        });
        if ignored_revision {
            self.update_cadence(now);
            return;
        }
        let file_content = (!observation.paths.is_empty()).then(|| observation.paths.join("\n"));
        let values = [
            (0, "text", observation.text.as_deref()),
            (1, "image", observation.image.as_deref()),
            (2, "file", file_content.as_deref()),
        ];
        for (index, kind, value) in values {
            if (file_content.is_some() && index != 2) || (file_content.is_none() && index == 2) {
                continue;
            }
            if !self.active(generation) || self.status().paused {
                break;
            }
            let Some(value) = value else {
                self.state
                    .lock()
                    .expect("watcher mutex")
                    .status
                    .last_error_code = Some(if index == 0 {
                    "CLIPBOARD_TEXT_READ_FAILED"
                } else {
                    "CLIPBOARD_IMAGE_READ_FAILED"
                });
                continue;
            };
            let fingerprint = self.fingerprint.digest(value);
            {
                let mut state = self.state.lock().expect("watcher mutex");
                if index < 2 && state.pending_seed[index] {
                    state.pending_seed[index] = false;
                    if !value.is_empty() {
                        state.seen[index].insert(fingerprint);
                    }
                    continue;
                }
                if value.is_empty() || state.seen[index].contains(&fingerprint) {
                    continue;
                }
            }
            if observation.sequence.is_some()
                && self.clipboard.sequence().ok().flatten() != observation.sequence
            {
                break;
            }
            {
                let mut state = self.state.lock().expect("watcher mutex");
                state.last_activity = now;
                if self.suppression.should_suppress(kind, &fingerprint, now) {
                    state.seen[index].insert(fingerprint);
                    continue;
                }
                if source.ignored {
                    if let Some(sequence) = observation.sequence {
                        state
                            .ignored_sequences
                            .insert(kind, (fingerprint, sequence));
                    }
                    continue;
                }
            }
            let category = if index == 0 {
                desktop_contracts::category::identify_category(
                    &desktop_contracts::native_string(value),
                    &settings.category_rules,
                )
            } else {
                desktop_contracts::category::Category {
                    clip_type: if index == 1 {
                        ClipboardType::Image
                    } else {
                        ClipboardType::File
                    },
                    language: None,
                    custom_category: None,
                    exclusive_category: None,
                }
            };
            let described = (index == 2)
                .then(|| files::describe_clipboard_files(&observation.paths, self.files.as_ref()));
            if described.as_ref().is_some_and(Vec::is_empty) {
                continue;
            }
            let content = if index == 2 {
                described
                    .as_ref()
                    .expect("file capture")
                    .iter()
                    .map(|file| crate::images::native_text(&file.path))
                    .collect::<Vec<_>>()
                    .join("\n")
            } else {
                value.to_owned()
            };
            let mut item = ClipboardItem::from_native(ClipboardItem {
                id: uuid::Uuid::new_v4().to_string(),
                position_id: None,
                timestamp: now as f64,
                clip_type: category.clip_type,
                content,
                language: None,
                is_pinned: false,
                source: "desktop".into(),
                searchable_text: None,
                ocr_text: None,
                files: None,
                source_app: None,
                snippet_tag: None,
                custom_category: None,
                exclusive_category: None,
                source_context: None,
            });
            item.language = category.language;
            item.custom_category = category.custom_category;
            item.exclusive_category = category.exclusive_category;
            item.files = described;
            item.source_app = source.app.clone();
            if !self.active(generation) || self.status().paused {
                break;
            }
            match self.sink.capture(item).await {
                Ok(()) if self.active(generation) => {
                    let mut state = self.state.lock().expect("watcher mutex");
                    state.seen[index].insert(fingerprint);
                    state.status.last_capture_at = Some(now);
                }
                Err(_) if self.active(generation) => {
                    self.state
                        .lock()
                        .expect("watcher mutex")
                        .status
                        .last_error_code = Some("CLIPBOARD_CAPTURE_FAILED")
                }
                _ => {}
            }
        }
        self.update_cadence(now);
    }
    fn update_cadence(&self, now: u64) {
        let mut state = self.state.lock().expect("watcher mutex");
        let elapsed = now.saturating_sub(state.last_activity);
        state.status.cadence_ms = if state.status.paused || elapsed >= 60_000 {
            IDLE_CADENCE_MS
        } else if elapsed < 3000 {
            POST_ACTIVITY_CADENCE_MS
        } else {
            ACTIVE_CADENCE_MS
        };
    }
}
