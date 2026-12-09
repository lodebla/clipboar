#![allow(dead_code)]
//! Fixtures shared by the history, capture and OCR test binaries: the real
//! `FileHistoryStore` over a temporary directory, a recording event sink and fakes for the
//! platform services, the shell and the OCR engine.
use async_trait::async_trait;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use desktop_contracts::{
    ClipboardItem, ClipboardType, DesktopError, DesktopEvent, DesktopResult,
    DesktopSurfaceSettings, HistoryPayload, HistoryQuery, HistoryThumbnail, SharedSettings,
    link_preview::LinkPreview,
    ports::{
        Clock, CryptoEntropy, EventSink, HistoryStore, IdSource, KeyStore, OcrEngine,
        ThumbnailGenerator,
    },
};
use desktop_crypto::ProfileCrypto;
use desktop_services::{
    capture::{CaptureDeps, CaptureService},
    deps::SettingsView,
    diagnostics::DiagnosticsService,
    history::{AppIcons, HistoryDeps, HistoryService, ImageDrag, LinkPreviews},
    hub::Hub,
    ocr_queue::{OcrQueue, OcrQueueDeps, StoreOcrHost},
    ports::{Callback, SystemShell},
};
use desktop_store::{
    FileHistoryStore, StoreOptions, ThumbnailOptions, load_crypto_profile_metadata_from_manifest,
};
use serde_json::Value;
use std::{
    collections::HashMap,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tempfile::TempDir;
use tokio::sync::{oneshot, watch};

pub const NOW: f64 = 1_700_000_000_000.0;
pub const PROFILE: &str = "history-test-profile";
pub const PASSPHRASE: &str = "correct horse battery staple";
/// A 1x1 PNG the fixture thumbnail generator answers with for every image.
pub const THUMBNAIL: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

pub fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// A `data:image/png` URL for arbitrary fixture bytes (never decoded as a picture).
pub fn image_url(bytes: &[u8]) -> String {
    format!("data:image/png;base64,{}", STANDARD.encode(bytes))
}

pub fn clip(id: &str, clip_type: ClipboardType, content: &str, timestamp: f64) -> ClipboardItem {
    ClipboardItem {
        id: id.into(),
        position_id: None,
        timestamp,
        clip_type,
        content: content.into(),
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
    }
}

pub fn text(id: &str, content: &str, timestamp: f64) -> ClipboardItem {
    clip(id, ClipboardType::Text, content, timestamp)
}

pub fn query() -> HistoryQuery {
    HistoryQuery::default()
}

pub struct FixedClock(AtomicU64);

impl FixedClock {
    pub fn new(now: f64) -> Self {
        Self(AtomicU64::new(now.to_bits()))
    }
    pub fn set(&self, now: f64) {
        self.0.store(now.to_bits(), Ordering::SeqCst);
    }
}

impl Clock for FixedClock {
    fn now_ms(&self) -> f64 {
        f64::from_bits(self.0.load(Ordering::SeqCst))
    }
}

pub struct Ids;

impl IdSource for Ids {
    fn create_id(&self) -> String {
        uuid::Uuid::new_v4().to_string()
    }
}

pub struct Entropy(AtomicU64);

impl Entropy {
    pub fn new(start: u64) -> Self {
        Self(AtomicU64::new(start))
    }
}

impl CryptoEntropy for Entropy {
    fn fill_bytes(&self, bytes: &mut [u8]) -> DesktopResult<()> {
        bytes.fill((self.0.fetch_add(1, Ordering::SeqCst) % 255) as u8);
        Ok(())
    }
}

/// Reversible stand-in for the Windows key store: wraps with a purpose-bound prefix.
pub struct FixtureKeyStore;

#[async_trait]
impl KeyStore for FixtureKeyStore {
    fn available(&self) -> bool {
        true
    }
    async fn protect(&self, purpose: &str, plaintext: &[u8]) -> DesktopResult<Vec<u8>> {
        let mut blob = purpose.as_bytes().to_vec();
        blob.push(0);
        blob.extend_from_slice(plaintext);
        Ok(blob)
    }
    async fn unprotect(&self, purpose: &str, blob: &[u8]) -> DesktopResult<Vec<u8>> {
        let mut prefix = purpose.as_bytes().to_vec();
        prefix.push(0);
        blob.strip_prefix(prefix.as_slice())
            .map(<[u8]>::to_vec)
            .ok_or_else(|| DesktopError::new("CORRUPT_WINDOWS_KEY_BLOB", "fixture blob mismatch"))
    }
}

pub struct FixtureThumbnail;

#[async_trait]
impl ThumbnailGenerator for FixtureThumbnail {
    async fn generate(
        &self,
        payload: &HistoryPayload,
        media_revision: u64,
    ) -> DesktopResult<HistoryThumbnail> {
        Ok(HistoryThumbnail {
            id: payload.id.clone(),
            data_url: THUMBNAIL.into(),
            width: 1,
            height: 1,
            format: "image/png".into(),
            byte_length: THUMBNAIL.len(),
            media_revision: media_revision as f64,
        })
    }
}

pub fn plain_crypto() -> Arc<ProfileCrypto> {
    Arc::new(ProfileCrypto::create_plain(PROFILE).unwrap())
}

pub async fn encrypted_crypto() -> Arc<ProfileCrypto> {
    Arc::new(
        ProfileCrypto::create_encrypted(
            PROFILE,
            PASSPHRASE,
            "",
            Arc::new(FixtureKeyStore),
            Arc::new(Entropy::new(7)),
        )
        .await
        .unwrap(),
    )
}

/// The crypto profile a restart would load from the repository manifest: locked when encrypted.
pub fn reloaded_crypto(root: &Path) -> Arc<ProfileCrypto> {
    let manifest =
        clipboard_manager_host::json::parse(&std::fs::read(root.join("manifest.json")).unwrap())
            .unwrap();
    let metadata = load_crypto_profile_metadata_from_manifest(&manifest).unwrap();
    Arc::new(
        ProfileCrypto::load(
            metadata,
            Arc::new(FixtureKeyStore),
            Arc::new(Entropy::new(7)),
        )
        .unwrap(),
    )
}

pub fn open_store(
    root: &Path,
    crypto: Arc<ProfileCrypto>,
    clock: Arc<dyn Clock>,
    deduplicate_content: bool,
) -> FileHistoryStore {
    open_store_as("desktop-actor", root, crypto, clock, deduplicate_content)
}

/// The same store opened by another device (`actor`).
pub fn open_store_as(
    actor: &str,
    root: &Path,
    crypto: Arc<ProfileCrypto>,
    clock: Arc<dyn Clock>,
    deduplicate_content: bool,
) -> FileHistoryStore {
    FileHistoryStore::new(
        StoreOptions::new(
            root.into(),
            actor.into(),
            crypto,
            Some(ThumbnailOptions {
                generator: Arc::new(FixtureThumbnail),
                max_width: 240,
                max_height: 160,
                max_bytes: 128 * 1024,
            }),
            clock,
            Arc::new(Ids),
        )
        .with_deduplicate_content(deduplicate_content),
    )
    .unwrap()
}

/// Every event the hub emitted, in order.
#[derive(Default)]
pub struct RecordingEvents(Mutex<Vec<DesktopEvent>>);

impl RecordingEvents {
    pub fn drain(&self) -> Vec<DesktopEvent> {
        std::mem::take(&mut *lock(&self.0))
    }
}

impl EventSink for RecordingEvents {
    fn emit(&self, event: DesktopEvent) -> DesktopResult<()> {
        lock(&self.0).push(event);
        Ok(())
    }
}

pub fn invalidated(revision: f64) -> DesktopEvent {
    DesktopEvent::HistoryInvalidated { revision }
}

/// Settings seen by the services: shared settings live in the real store, surface-local
/// settings in memory (the settings slice owns the real file).
pub struct TestSettings {
    store: FileHistoryStore,
    desktop: Mutex<DesktopSurfaceSettings>,
    patches: Mutex<Vec<Value>>,
    fail_desktop: AtomicBool,
}

impl TestSettings {
    pub fn new(store: FileHistoryStore) -> Self {
        Self {
            store,
            desktop: Mutex::new(DesktopSurfaceSettings::default()),
            patches: Mutex::new(Vec::new()),
            fail_desktop: AtomicBool::new(false),
        }
    }
    pub fn set_desktop(&self, patch: Value) {
        let mut desktop = lock(&self.desktop);
        *desktop = desktop.merge(&patch);
    }
    pub fn desktop_now(&self) -> DesktopSurfaceSettings {
        lock(&self.desktop).clone()
    }
    pub fn patches(&self) -> Vec<Value> {
        lock(&self.patches).clone()
    }
    pub fn fail_desktop_updates(&self, fail: bool) {
        self.fail_desktop.store(fail, Ordering::SeqCst);
    }
}

#[async_trait]
impl SettingsView for TestSettings {
    async fn shared(&self) -> DesktopResult<SharedSettings> {
        self.store.get_shared_settings().await
    }
    async fn desktop(&self) -> DesktopResult<DesktopSurfaceSettings> {
        Ok(lock(&self.desktop).clone())
    }
    async fn update_desktop(&self, patch: Value) -> DesktopResult<DesktopSurfaceSettings> {
        if self.fail_desktop.load(Ordering::SeqCst) {
            return Err(DesktopError::new("SETTINGS_WRITE_FAILED", "disk full"));
        }
        lock(&self.patches).push(patch.clone());
        let mut desktop = lock(&self.desktop);
        *desktop = desktop.merge(&patch);
        Ok(desktop.clone())
    }
}

pub struct FakeLinkPreviews {
    previews: Mutex<HashMap<String, LinkPreview>>,
    prefetched: Mutex<Vec<String>>,
    prefetch_count: watch::Sender<usize>,
    cleared: AtomicUsize,
}

impl FakeLinkPreviews {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            previews: Mutex::new(HashMap::new()),
            prefetched: Mutex::new(Vec::new()),
            prefetch_count: watch::Sender::new(0),
            cleared: AtomicUsize::new(0),
        })
    }
    pub fn insert(&self, id: &str, preview: LinkPreview) {
        lock(&self.previews).insert(id.into(), preview);
    }
    pub fn prefetched(&self) -> Vec<String> {
        lock(&self.prefetched).clone()
    }
    pub fn cleared(&self) -> usize {
        self.cleared.load(Ordering::SeqCst)
    }
    /// The ids prefetched once at least `count` prefetches ran (they run detached).
    pub async fn wait_for_prefetches(&self, count: usize) -> Vec<String> {
        let mut receiver = self.prefetch_count.subscribe();
        tokio::time::timeout(Duration::from_secs(5), async {
            let _ = receiver.wait_for(|seen| *seen >= count).await;
        })
        .await
        .expect("the prefetches ran");
        self.prefetched()
    }
}

#[async_trait]
impl LinkPreviews for FakeLinkPreviews {
    async fn get_preview(&self, item_id: &str) -> Option<LinkPreview> {
        lock(&self.previews).get(item_id).cloned()
    }
    async fn prefetch(&self, item_id: &str) {
        lock(&self.prefetched).push(item_id.into());
        self.prefetch_count.send_modify(|count| *count += 1);
    }
    fn clear_cache(&self) {
        self.cleared.fetch_add(1, Ordering::SeqCst);
    }
}

pub struct FakeAppIcons {
    icons: Mutex<HashMap<String, String>>,
    cleared: AtomicUsize,
}

impl FakeAppIcons {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            icons: Mutex::new(HashMap::new()),
            cleared: AtomicUsize::new(0),
        })
    }
    pub fn insert(&self, executable: &str, icon: &str) {
        lock(&self.icons).insert(executable.into(), icon.into());
    }
    pub fn cleared(&self) -> usize {
        self.cleared.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl AppIcons for FakeAppIcons {
    async fn icon(&self, executable: &str) -> DesktopResult<Option<String>> {
        if executable == "locked.exe" {
            return Err(DesktopError::locked());
        }
        Ok(lock(&self.icons).get(executable).cloned())
    }
    fn clear(&self) {
        self.cleared.fetch_add(1, Ordering::SeqCst);
    }
}

pub struct FakeImageDrag {
    started: Mutex<Vec<String>>,
    failure: Mutex<Option<&'static str>>,
}

impl FakeImageDrag {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            started: Mutex::new(Vec::new()),
            failure: Mutex::new(None),
        })
    }
    pub fn started(&self) -> Vec<String> {
        lock(&self.started).clone()
    }
    pub fn fail_with(&self, code: &'static str) {
        *lock(&self.failure) = Some(code);
    }
}

#[async_trait]
impl ImageDrag for FakeImageDrag {
    async fn start_image_drag(&self, id: &str) -> DesktopResult<()> {
        lock(&self.started).push(id.into());
        match *lock(&self.failure) {
            Some(code) => Err(DesktopError::new(code, "drag refused")),
            None => Ok(()),
        }
    }
}

/// Recording OS shell for `open_link`.
pub struct FakeShell {
    opened: Mutex<Vec<String>>,
    failure: AtomicBool,
}

impl FakeShell {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            opened: Mutex::new(Vec::new()),
            failure: AtomicBool::new(false),
        })
    }
    pub fn opened(&self) -> Vec<String> {
        lock(&self.opened).clone()
    }
    pub fn fail(&self) {
        self.failure.store(true, Ordering::SeqCst);
    }
}

#[async_trait]
impl SystemShell for FakeShell {
    async fn pick_executable(&self) -> DesktopResult<Option<String>> {
        Ok(None)
    }
    fn open_external(&self, url: &str) -> DesktopResult<()> {
        if self.failure.load(Ordering::SeqCst) {
            return Err(DesktopError::new("OPEN_EXTERNAL_FAILED", "no browser"));
        }
        lock(&self.opened).push(url.into());
        Ok(())
    }
    fn set_launch_at_login(&self, _: bool) -> DesktopResult<()> {
        Ok(())
    }
    fn launch_at_login_supported(&self) -> bool {
        false
    }
    fn on_app_focus(&self, _: Callback) {}
    fn notify(&self, _: &str) -> DesktopResult<()> {
        Ok(())
    }
    fn quit(&self) {}
}

/// OCR engine whose recognitions stay pending until the test resolves them.
pub struct FakeOcrEngine {
    calls: Mutex<Vec<(Vec<u8>, String)>>,
    pending: Mutex<Vec<Option<oneshot::Sender<DesktopResult<String>>>>>,
    cancelled: AtomicUsize,
    started: watch::Sender<usize>,
}

struct InFlight<'a> {
    cancelled: &'a AtomicUsize,
    done: bool,
}

impl Drop for InFlight<'_> {
    fn drop(&mut self) {
        if !self.done {
            self.cancelled.fetch_add(1, Ordering::SeqCst);
        }
    }
}

impl FakeOcrEngine {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            calls: Mutex::new(Vec::new()),
            pending: Mutex::new(Vec::new()),
            cancelled: AtomicUsize::new(0),
            started: watch::Sender::new(0),
        })
    }
    pub fn call_count(&self) -> usize {
        lock(&self.calls).len()
    }
    pub fn call(&self, index: usize) -> (Vec<u8>, String) {
        lock(&self.calls)[index].clone()
    }
    /// Recognitions whose future was dropped before they were answered.
    pub fn cancelled(&self) -> usize {
        self.cancelled.load(Ordering::SeqCst)
    }
    pub fn resolve(&self, index: usize, text: &str) {
        self.answer(index, Ok(text.into()));
    }
    pub fn fail(&self, index: usize, code: &'static str) {
        self.answer(index, Err(DesktopError::new(code, "engine failure")));
    }
    fn answer(&self, index: usize, reply: DesktopResult<String>) {
        if let Some(sender) = lock(&self.pending)[index].take() {
            // A dropped (cancelled) recognition has no receiver any more.
            let _ = sender.send(reply);
        }
    }
    /// Resolves once `count` recognitions started (in real or paused time).
    pub async fn wait_for_calls(&self, count: usize) {
        let mut receiver = self.started.subscribe();
        tokio::time::timeout(Duration::from_secs(600), async {
            let _ = receiver.wait_for(|started| *started >= count).await;
        })
        .await
        .expect("the recognitions started");
    }
}

#[async_trait]
impl OcrEngine for FakeOcrEngine {
    async fn recognize(&self, image: &[u8], language: &str) -> DesktopResult<String> {
        let (sender, receiver) = oneshot::channel();
        lock(&self.calls).push((image.to_vec(), language.into()));
        lock(&self.pending).push(Some(sender));
        self.started.send_modify(|started| *started += 1);
        let mut in_flight = InFlight {
            cancelled: &self.cancelled,
            done: false,
        };
        let reply = receiver.await;
        in_flight.done = true;
        reply.unwrap_or_else(|_| Err(DesktopError::new("OCR_STOPPED", "engine dropped the job")))
    }
}

/// The services of one app session over a real store in a temporary directory.
pub struct Harness {
    pub dir: TempDir,
    pub crypto: Arc<ProfileCrypto>,
    pub store: FileHistoryStore,
    pub clock: Arc<FixedClock>,
    pub events: Arc<RecordingEvents>,
    pub hub: Arc<Hub>,
    pub previews: Arc<FakeLinkPreviews>,
    pub icons: Arc<FakeAppIcons>,
    pub drag: Arc<FakeImageDrag>,
    pub engine: Arc<FakeOcrEngine>,
    pub ocr: OcrQueue,
    pub settings: Arc<TestSettings>,
    pub history: HistoryService,
    pub capture: Arc<CaptureService>,
}

impl Harness {
    /// A plain profile without content deduplication.
    pub async fn plain() -> Self {
        Self::over(TempDir::new().unwrap(), plain_crypto(), false)
    }

    /// A plain profile that deduplicates content across ids (`deduplicate_content`).
    pub async fn deduplicating() -> Self {
        Self::over(TempDir::new().unwrap(), plain_crypto(), true)
    }

    /// A new app session over an existing profile directory and crypto profile.
    pub fn over(dir: TempDir, crypto: Arc<ProfileCrypto>, deduplicate_content: bool) -> Self {
        let clock = Arc::new(FixedClock::new(NOW));
        let store = open_store(
            dir.path(),
            crypto.clone(),
            clock.clone(),
            deduplicate_content,
        );
        let events = Arc::new(RecordingEvents::default());
        let hub = Hub::new(
            events.clone(),
            DiagnosticsService::new("test", "linux", "x64", Arc::new(|| NOW)),
        );
        let previews = FakeLinkPreviews::new();
        let icons = FakeAppIcons::new();
        let drag = FakeImageDrag::new();
        let engine = FakeOcrEngine::new();
        let ocr = OcrQueue::new(OcrQueueDeps {
            host: Arc::new(StoreOcrHost::new(store.clone(), hub.clone())),
            engine: engine.clone(),
            runtime: tokio::runtime::Handle::current(),
        });
        let settings = Arc::new(TestSettings::new(store.clone()));
        let history = HistoryService::new(HistoryDeps {
            store: store.clone(),
            hub: hub.clone(),
            clock: clock.clone(),
            ocr: ocr.clone(),
            link_previews: previews.clone(),
            app_icons: icons.clone(),
            image_drag: drag.clone(),
        });
        let capture = Arc::new(CaptureService::new(CaptureDeps {
            store: store.clone(),
            hub: hub.clone(),
            settings: settings.clone(),
            link_previews: previews.clone(),
            ocr: ocr.clone(),
        }));
        Self {
            dir,
            crypto,
            store,
            clock,
            events,
            hub,
            previews,
            icons,
            drag,
            engine,
            ocr,
            settings,
            history,
            capture,
        }
    }

    /// Ends this session (closing the store) and starts the next one over the same profile.
    pub async fn reopen(self, deduplicate_content: bool) -> Self {
        self.ocr.stop();
        self.store.close().await.unwrap();
        let Self { dir, crypto, .. } = self;
        Self::over(dir, crypto, deduplicate_content)
    }

    /// Commits `items` as one transaction, the way a capture or sync fixture would.
    pub async fn seed(&self, items: Vec<ClipboardItem>) -> desktop_contracts::Commit {
        self.store
            .transact(
                items
                    .into_iter()
                    .map(desktop_contracts::HistoryCommand::Put)
                    .collect(),
            )
            .await
            .unwrap()
    }

    /// Ids of the catalog entries, newest first.
    pub async fn catalog_ids(&self) -> Vec<String> {
        self.store
            .get_catalog()
            .await
            .unwrap()
            .entries
            .into_iter()
            .map(|entry| entry.id)
            .collect()
    }
}
