//! Behavioral ports of the 16 named Electron link-preview service tests and
//! the six shared metadata-extractor tests. Extra tests exercise real HTTP pins,
//! redirect rejection, privacy, body boundaries, cache eviction and rendering.

use async_trait::async_trait;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use desktop_contracts::{
    ClipboardType, DesktopError, DesktopResult, HistoryPayload, SharedSettings,
    link_preview::LinkPreview,
    ports::{Clock, LinkPreviewFetcher},
};
use desktop_platform::{
    images::{PreviewImageFormat, read_image_dimensions},
    link_preview::{
        HostResolver, LinkMetadata, LinkPreviewRepository, LinkPreviewService,
        LinkPreviewServiceOptions, LinkPreviewSettings, PinnedHttpNetwork, PreviewBody,
        PreviewImageRenderer, PreviewNetwork, PreviewRequest, PreviewResponse, RasterImageRenderer,
        RenditionBounds, extract_link_metadata, is_safe_image_dimensions, limits,
    },
};
use futures_util::{FutureExt, future::BoxFuture};
use std::{
    collections::{HashMap, VecDeque},
    net::{IpAddr, Ipv4Addr},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::{Notify, Semaphore},
};
use url::Url;

const PAGE_URL: &str = "https://example.com/story";
const PAGE: &str = include_str!("../fixtures/link-preview/desktop-story.html");

fn network_error() -> DesktopError {
    DesktopError::new("NETWORK_TEST", "Simulated transport failure")
}
fn public_ip() -> IpAddr {
    IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34))
}
fn png_header(width: u32, height: u32) -> Vec<u8> {
    let mut bytes = vec![0; 24];
    bytes[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
    bytes[12..16].copy_from_slice(b"IHDR");
    bytes[16..20].copy_from_slice(&width.to_be_bytes());
    bytes[20..24].copy_from_slice(&height.to_be_bytes());
    bytes
}

#[derive(Default)]
struct BodyObservation {
    cancelled: AtomicBool,
    reads: AtomicUsize,
}
struct Body {
    chunks: VecDeque<Vec<u8>>,
    observation: Arc<BodyObservation>,
    complete: bool,
}
impl Drop for Body {
    fn drop(&mut self) {
        if !self.complete {
            self.observation.cancelled.store(true, Ordering::SeqCst);
        }
    }
}
#[async_trait]
impl PreviewBody for Body {
    async fn read_chunk(
        &mut self,
        output: &mut Vec<u8>,
        remaining: usize,
    ) -> DesktopResult<Option<usize>> {
        self.observation.reads.fetch_add(1, Ordering::SeqCst);
        if let Some(chunk) = self.chunks.pop_front() {
            output.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
            Ok(Some(chunk.len()))
        } else {
            self.complete = true;
            Ok(None)
        }
    }
}
fn response_chunks(
    chunks: Vec<Vec<u8>>,
    kind: &str,
    status: u16,
    observation: Arc<BodyObservation>,
) -> PreviewResponse {
    PreviewResponse {
        status,
        content_type: Some(kind.into()),
        final_url: None,
        body: Some(Box::new(Body {
            chunks: chunks.into(),
            observation,
            complete: false,
        })),
    }
}
fn response(bytes: impl Into<Vec<u8>>, kind: &str, status: u16) -> PreviewResponse {
    response_chunks(
        vec![bytes.into()],
        kind,
        status,
        Arc::new(BodyObservation::default()),
    )
}
fn html(html: &str) -> PreviewResponse {
    response(html.as_bytes(), "text/html; charset=utf-8", 200)
}
fn image() -> PreviewResponse {
    response(png_header(320, 200), "image/png", 200)
}
fn missing() -> PreviewResponse {
    response(Vec::new(), "image/png", 404)
}
fn default_response(request: &PreviewRequest) -> PreviewResponse {
    if request.url.as_str() == PAGE_URL {
        html(PAGE)
    } else if matches!(request.url.path(), "/cover.png" | "/favicon.png") {
        image()
    } else {
        missing()
    }
}

type Handler =
    dyn Fn(PreviewRequest) -> BoxFuture<'static, DesktopResult<PreviewResponse>> + Send + Sync;
struct Network {
    handler: Box<Handler>,
    calls: Mutex<Vec<PreviewRequest>>,
    clears: AtomicUsize,
}
impl Network {
    fn new<F, Fut>(handler: F) -> Self
    where
        F: Fn(PreviewRequest) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = DesktopResult<PreviewResponse>> + Send + 'static,
    {
        Self {
            handler: Box::new(move |request| handler(request).boxed()),
            calls: Mutex::new(Vec::new()),
            clears: AtomicUsize::new(0),
        }
    }
    fn len(&self) -> usize {
        self.calls.lock().unwrap().len()
    }
}
#[async_trait]
impl PreviewNetwork for Network {
    async fn get(&self, request: PreviewRequest) -> DesktopResult<PreviewResponse> {
        self.calls.lock().unwrap().push(request.clone());
        (self.handler)(request).await
    }
    fn clear_session(&self) -> DesktopResult<()> {
        self.clears.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

struct Repository {
    content: Mutex<String>,
    kind: Mutex<ClipboardType>,
    saved: Mutex<HashMap<String, LinkPreview>>,
    payloads: Mutex<HashMap<String, HistoryPayload>>,
    saves: Mutex<Vec<(String, LinkPreview)>>,
    saved_reads: AtomicUsize,
    payload_reads: AtomicUsize,
    accept_save: AtomicBool,
    fail: AtomicBool,
}
impl Default for Repository {
    fn default() -> Self {
        Self {
            content: Mutex::new(PAGE_URL.into()),
            kind: Mutex::new(ClipboardType::Link),
            saved: Mutex::new(HashMap::new()),
            payloads: Mutex::new(HashMap::new()),
            saves: Mutex::new(Vec::new()),
            saved_reads: AtomicUsize::new(0),
            payload_reads: AtomicUsize::new(0),
            accept_save: AtomicBool::new(true),
            fail: AtomicBool::new(false),
        }
    }
}
#[async_trait]
impl LinkPreviewRepository for Repository {
    async fn get_payload(&self, id: &str) -> DesktopResult<Option<HistoryPayload>> {
        self.payload_reads.fetch_add(1, Ordering::SeqCst);
        if self.fail.load(Ordering::SeqCst) {
            return Err(DesktopError::locked());
        }
        if let Some(payload) = self.payloads.lock().unwrap().get(id) {
            return Ok(Some(payload.clone()));
        }
        Ok(Some(HistoryPayload {
            id: id.into(),
            clip_type: *self.kind.lock().unwrap(),
            content: self.content.lock().unwrap().clone(),
            files: None,
        }))
    }
    async fn get_link_preview(&self, id: &str) -> DesktopResult<Option<LinkPreview>> {
        self.saved_reads.fetch_add(1, Ordering::SeqCst);
        if self.fail.load(Ordering::SeqCst) {
            return Err(DesktopError::locked());
        }
        Ok(self.saved.lock().unwrap().get(id).cloned())
    }
    async fn save_link_preview(&self, id: &str, preview: &LinkPreview) -> DesktopResult<bool> {
        self.saves
            .lock()
            .unwrap()
            .push((id.into(), preview.clone()));
        if self.fail.load(Ordering::SeqCst) {
            return Err(DesktopError::locked());
        }
        if !self.accept_save.load(Ordering::SeqCst) {
            return Ok(false);
        }
        self.saved
            .lock()
            .unwrap()
            .insert(id.into(), preview.clone());
        Ok(true)
    }
}
struct Settings {
    enabled: AtomicBool,
    fail: AtomicBool,
    reads: AtomicUsize,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            enabled: AtomicBool::new(true),
            fail: AtomicBool::new(false),
            reads: AtomicUsize::new(0),
        }
    }
}
#[async_trait]
impl LinkPreviewSettings for Settings {
    async fn get_shared_settings(&self) -> DesktopResult<SharedSettings> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        if self.fail.load(Ordering::SeqCst) {
            return Err(DesktopError::locked());
        }
        Ok(SharedSettings {
            link_previews: self.enabled.load(Ordering::SeqCst),
            ..SharedSettings::default()
        })
    }
}
struct Gate {
    started: Notify,
    release: Semaphore,
}
impl Gate {
    fn new() -> Self {
        Self {
            started: Notify::new(),
            release: Semaphore::new(0),
        }
    }
    async fn enter(&self) {
        self.started.notify_one();
        self.release.acquire().await.unwrap().forget();
    }
    async fn started(&self) {
        self.started.notified().await;
    }
    fn open(&self) {
        self.release.add_permits(1);
    }
}
struct Resolver {
    addresses: Mutex<Vec<IpAddr>>,
    calls: Mutex<Vec<String>>,
    gate: Option<Arc<Gate>>,
    fail: AtomicBool,
}
impl Default for Resolver {
    fn default() -> Self {
        Self {
            addresses: Mutex::new(vec![public_ip()]),
            calls: Mutex::new(Vec::new()),
            gate: None,
            fail: AtomicBool::new(false),
        }
    }
}
#[async_trait]
impl HostResolver for Resolver {
    async fn resolve(&self, host: &str) -> DesktopResult<Vec<IpAddr>> {
        self.calls.lock().unwrap().push(host.into());
        if let Some(gate) = &self.gate {
            gate.enter().await;
        }
        if self.fail.load(Ordering::SeqCst) {
            return Err(network_error());
        }
        Ok(self.addresses.lock().unwrap().clone())
    }
}
struct TestClock(AtomicU64);
impl Clock for TestClock {
    fn now_ms(&self) -> f64 {
        self.0.load(Ordering::SeqCst) as f64
    }
}
impl TestClock {
    fn advance(&self, milliseconds: u64) {
        self.0.fetch_add(milliseconds, Ordering::SeqCst);
    }
}
#[derive(Default)]
struct Renderer {
    calls: Mutex<Vec<RenditionBounds>>,
}
impl PreviewImageRenderer for Renderer {
    fn render(&self, _bytes: &[u8], bounds: RenditionBounds) -> DesktopResult<Option<String>> {
        self.calls.lock().unwrap().push(bounds);
        Ok(Some(format!(
            "data:image/jpeg;base64,{}",
            STANDARD.encode([b'J'; 128])
        )))
    }
}
struct Harness {
    service: LinkPreviewService,
    repository: Arc<Repository>,
    settings: Arc<Settings>,
    resolver: Arc<Resolver>,
    network: Arc<Network>,
    renderer: Arc<Renderer>,
    clock: Arc<TestClock>,
}
impl Harness {
    fn new() -> Self {
        Self::network(Network::new(|request| async move {
            Ok(default_response(&request))
        }))
    }
    fn network(network: Network) -> Self {
        Self::ports(
            network,
            Resolver::default(),
            Duration::from_millis(limits::TIMEOUT_MS),
        )
    }
    fn ports(network: Network, resolver: Resolver, timeout: Duration) -> Self {
        let (repository, settings, resolver, network, renderer, clock) = (
            Arc::new(Repository::default()),
            Arc::new(Settings::default()),
            Arc::new(resolver),
            Arc::new(network),
            Arc::new(Renderer::default()),
            Arc::new(TestClock(AtomicU64::new(1000))),
        );
        let service = LinkPreviewService::new(LinkPreviewServiceOptions {
            repository: repository.clone(),
            settings: settings.clone(),
            resolver: resolver.clone(),
            network: network.clone(),
            renderer: renderer.clone(),
            clock: clock.clone(),
            timeout,
        });
        Self {
            service,
            repository,
            settings,
            resolver,
            network,
            renderer,
            clock,
        }
    }
    async fn fetch(&self, value: &str) -> Option<LinkPreview> {
        self.service
            .fetch(&Url::parse(value).unwrap())
            .await
            .unwrap()
    }
}

// TS: returns a saved preview before checking the opt-in setting.
#[tokio::test]
async fn returns_a_saved_preview_before_checking_the_opt_in_setting() {
    let h = Harness::new();
    let saved = LinkPreview {
        url: PAGE_URL.into(),
        title: Some("Saved title".into()),
        site_name: Some("Saved site".into()),
        image: None,
        icon: None,
    };
    h.repository
        .saved
        .lock()
        .unwrap()
        .insert("clip-1".into(), saved.clone());
    h.settings.enabled.store(false, Ordering::SeqCst);
    assert_eq!(h.service.get_preview("clip-1").await, Some(saved));
    assert_eq!(h.repository.saved_reads.load(Ordering::SeqCst), 1);
    assert_eq!(h.settings.reads.load(Ordering::SeqCst), 0);
    assert_eq!(h.network.len(), 0);
}

// TS: persists a fetched preview and serves it without another request.
#[tokio::test]
async fn persists_a_fetched_preview_and_serves_it_without_another_request() {
    let h = Harness::new();
    let preview = h.service.get_preview("clip-1").await.unwrap();
    assert_eq!(preview.url, PAGE_URL);
    assert_eq!(preview.title.as_deref(), Some("Desktop story"));
    assert_eq!(
        *h.repository.saves.lock().unwrap(),
        vec![("clip-1".into(), preview.clone())]
    );
    assert_eq!(h.service.get_preview("clip-1").await, Some(preview));
    assert_eq!(h.network.len(), 3);
    assert_eq!(h.repository.saves.lock().unwrap().len(), 1);
}

// TS: does not persist a network result after the preview generation is cleared.
#[tokio::test]
async fn does_not_persist_a_network_result_after_the_preview_generation_is_cleared() {
    let gate = Arc::new(Gate::new());
    let handler_gate = gate.clone();
    let h = Harness::network(Network::new(move |request| {
        let gate = handler_gate.clone();
        async move {
            if request.url.as_str() == PAGE_URL {
                gate.enter().await;
            }
            Ok(default_response(&request))
        }
    }));
    let service = h.service.clone();
    let pending = tokio::spawn(async move { service.get_preview("clip-1").await });
    gate.started().await;
    h.service.clear_cache();
    gate.open();
    assert!(pending.await.unwrap().is_none());
    assert!(h.repository.saves.lock().unwrap().is_empty());
    assert_eq!(h.network.clears.load(Ordering::SeqCst), 1);
}

// TS: does not fetch while disabled, locked, for non-links, or for private hosts.
#[tokio::test]
async fn does_not_fetch_while_disabled_locked_for_non_links_or_for_private_hosts() {
    for case in 0..4 {
        let h = Harness::new();
        match case {
            0 => h.settings.enabled.store(false, Ordering::SeqCst),
            1 => h.settings.fail.store(true, Ordering::SeqCst),
            2 => *h.repository.kind.lock().unwrap() = ClipboardType::Text,
            _ => *h.repository.content.lock().unwrap() = "http://[::1]/secret".into(),
        }
        assert!(
            h.service.get_preview("clip-1").await.is_none(),
            "case {case}"
        );
        assert_eq!(h.network.len(), 0, "case {case}");
    }
}

// TS: fetches enabled public URLs and creates a bounded JPEG rendition.
#[tokio::test]
async fn fetches_enabled_public_urls_and_creates_a_bounded_jpeg_rendition() {
    // The real decoder validates the actual JPEG outputs as well as their bounds.
    let source = Arc::new(real_png(1200, 600));
    let source_copy = source.clone();
    let h = Harness::network(Network::new(move |request| {
        let bytes = source_copy.clone();
        async move {
            Ok(if request.url.as_str() == PAGE_URL {
                html(PAGE)
            } else {
                response(bytes.as_ref().clone(), "image/png", 200)
            })
        }
    }));
    let service = LinkPreviewService::new(LinkPreviewServiceOptions {
        repository: h.repository.clone(),
        settings: h.settings.clone(),
        resolver: h.resolver.clone(),
        network: h.network.clone(),
        renderer: Arc::new(RasterImageRenderer),
        clock: h.clock.clone(),
        timeout: Duration::from_secs(6),
    });
    let preview = service.get_preview("clip-1").await.unwrap();
    assert_eq!(preview.url, PAGE_URL);
    assert_eq!(preview.title.as_deref(), Some("Desktop story"));
    for (url, width, height, cap) in [
        (preview.image.as_deref().unwrap(), 640, 320, 64 * 1024),
        (preview.icon.as_deref().unwrap(), 64, 32, 8 * 1024),
    ] {
        assert!(url.starts_with("data:image/jpeg;base64,"));
        assert!(url.len() <= cap);
        let bytes = STANDARD.decode(url.split_once(',').unwrap().1).unwrap();
        let decoded = image::load_from_memory(&bytes).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (width, height));
    }
    let calls = h.network.calls.lock().unwrap();
    assert_eq!(calls[0].url.as_str(), PAGE_URL);
    assert_eq!(calls[0].accept, "text/html");
    assert_eq!(calls[0].timeout, Duration::from_secs(6));
    assert!(
        calls
            .iter()
            .all(|request| request.addresses == vec![public_ip()])
    );
    assert_eq!(
        h.resolver.calls.lock().unwrap().as_slice(),
        &["example.com", "example.com", "example.com"]
    );
}

// TS: discards non-HTML response bodies before returning.
#[tokio::test]
async fn discards_non_html_response_bodies_before_returning() {
    let observation = Arc::new(BodyObservation::default());
    let copy = observation.clone();
    let h = Harness::network(Network::new(move |_| {
        let observation = copy.clone();
        async move {
            Ok(response_chunks(
                vec![vec![0]],
                "application/json",
                200,
                observation,
            ))
        }
    }));
    assert!(h.service.get_preview("clip-1").await.is_none());
    assert!(observation.cancelled.load(Ordering::SeqCst));
    assert_eq!(observation.reads.load(Ordering::SeqCst), 0);
}

// TS: deduplicates concurrent URL fetches and reuses its cache across clips.
#[tokio::test]
async fn deduplicates_concurrent_url_fetches_and_reuses_its_cache_across_clips() {
    let gate = Arc::new(Gate::new());
    let copy = gate.clone();
    let h = Harness::network(Network::new(move |request| {
        let gate = copy.clone();
        async move {
            if request.url.as_str() == PAGE_URL {
                gate.enter().await;
            }
            Ok(default_response(&request))
        }
    }));
    let (first, second, _) = tokio::join!(
        h.service.get_preview("clip-1"),
        h.service.get_preview("clip-1"),
        async {
            gate.started().await;
            gate.open();
        }
    );
    assert!(first.is_some());
    assert_eq!(first, second);
    assert_eq!(h.network.len(), 3);
    assert_eq!(h.service.get_preview("clip-2").await, first);
    assert_eq!(h.network.len(), 3);
}

// TS: rejects image bodies over the shared byte cap before native decoding.
#[tokio::test]
async fn rejects_image_bodies_over_the_shared_byte_cap_before_native_decoding() {
    let observation = Arc::new(BodyObservation::default());
    let copy = observation.clone();
    let h = Harness::network(Network::new(move |request| {
        let observation = copy.clone();
        async move {
            Ok(if request.url.as_str() == PAGE_URL {
                html(PAGE)
            } else if request.url.path() == "/cover.png" {
                response_chunks(
                    vec![vec![0; 4 * 1024 * 1024], vec![0]],
                    "image/png",
                    200,
                    observation,
                )
            } else {
                missing()
            })
        }
    }));
    let preview = h.service.get_preview("clip-1").await.unwrap();
    assert_eq!(preview.title.as_deref(), Some("Desktop story"));
    assert!(preview.image.is_none());
    assert!(h.renderer.calls.lock().unwrap().is_empty());
    assert!(observation.cancelled.load(Ordering::SeqCst));
}

// TS: rejects DNS answers containing any private address.
#[tokio::test]
async fn rejects_dns_answers_containing_any_private_address() {
    let h = Harness::new();
    h.resolver
        .addresses
        .lock()
        .unwrap()
        .push("10.0.0.1".parse().unwrap());
    assert!(h.service.get_preview("clip-1").await.is_none());
    assert_eq!(
        h.resolver.calls.lock().unwrap().as_slice(),
        &["example.com"]
    );
    assert_eq!(h.network.len(), 0);
}

// TS: rejects oversized image dimensions before native decoding.
#[tokio::test]
async fn rejects_oversized_image_dimensions_before_native_decoding() {
    let h = Harness::network(Network::new(|request| async move {
        Ok(if request.url.as_str() == PAGE_URL {
            html("<meta property=\"og:image\" content=\"/huge.png\">")
        } else if request.url.path() == "/huge.png" {
            response(png_header(4097, 1), "image/png", 200)
        } else {
            missing()
        })
    }));
    assert!(h.service.get_preview("clip-1").await.is_none());
    assert!(h.renderer.calls.lock().unwrap().is_empty());
}

// TS: rejects SVG bodies before reading them on desktop.
#[tokio::test]
async fn rejects_svg_bodies_before_reading_them_on_desktop() {
    let observation = Arc::new(BodyObservation::default());
    let copy = observation.clone();
    let h = Harness::network(Network::new(move |request| {
        let observation = copy.clone();
        async move {
            Ok(if request.url.as_str() == PAGE_URL {
                html("<meta property=\"og:image\" content=\"/logo.svg\">")
            } else if request.url.path() == "/logo.svg" {
                response_chunks(vec![b"<svg>".to_vec()], "image/svg+xml", 200, observation)
            } else {
                missing()
            })
        }
    }));
    assert!(h.service.get_preview("clip-1").await.is_none());
    let calls = h.network.calls.lock().unwrap();
    assert_eq!(calls[1].url.as_str(), "https://example.com/logo.svg");
    assert_eq!(calls[1].accept, "image/png,image/jpeg");
    assert!(observation.cancelled.load(Ordering::SeqCst));
    assert_eq!(observation.reads.load(Ordering::SeqCst), 0);
    assert!(h.renderer.calls.lock().unwrap().is_empty());
}

// TS: uses only the origin root for sensitive URLs.
#[tokio::test]
async fn uses_only_the_origin_root_for_sensitive_urls() {
    let h = Harness::network(Network::new(|request| async move {
        Ok(if request.url.as_str() == "https://example.com/" {
            html("<meta property=\"og:title\" content=\"Root page\">")
        } else {
            missing()
        })
    }));
    *h.repository.content.lock().unwrap() =
        "https://example.com/reset/abc12345678901234567890abc".into();
    let preview = h.service.get_preview("clip-1").await.unwrap();
    assert_eq!(preview.url, "https://example.com/");
    assert_eq!(preview.title.as_deref(), Some("Root page"));
    assert!(
        h.network
            .calls
            .lock()
            .unwrap()
            .iter()
            .all(|request| !request.url.as_str().contains("reset/"))
    );
}

// TS: caches deterministic failures for six hours and clears the isolated session.
#[tokio::test]
async fn caches_deterministic_failures_for_six_hours_and_clears_the_isolated_session() {
    let h = Harness::network(Network::new(|_| async {
        Ok(response(Vec::new(), "text/html", 404))
    }));
    assert!(h.service.get_preview("clip-1").await.is_none());
    assert!(h.service.get_preview("clip-1").await.is_none());
    assert_eq!(h.network.len(), 1);
    h.clock.advance(6 * 60 * 60 * 1000 + 1);
    assert!(h.service.get_preview("clip-1").await.is_none());
    assert_eq!(h.network.len(), 2);
    h.service.clear_cache();
    assert_eq!(h.network.clears.load(Ordering::SeqCst), 1);
    h.service.clear_cache();
    assert_eq!(h.network.clears.load(Ordering::SeqCst), 1);
}

// TS: retries transient network failures after thirty seconds.
#[tokio::test]
async fn retries_transient_network_failures_after_thirty_seconds() {
    let fail = Arc::new(AtomicBool::new(true));
    let h = Harness::network(Network::new(move |_| {
        let fail = fail.clone();
        async move {
            if fail.swap(false, Ordering::SeqCst) {
                Err(network_error())
            } else {
                Ok(html("<meta property=\"og:title\" content=\"Recovered\">"))
            }
        }
    }));
    assert!(h.service.get_preview("clip-1").await.is_none());
    assert!(h.service.get_preview("clip-1").await.is_none());
    assert_eq!(h.network.len(), 1);
    h.clock.advance(30_001);
    assert_eq!(
        h.service
            .get_preview("clip-1")
            .await
            .unwrap()
            .title
            .as_deref(),
        Some("Recovered")
    );
    assert_eq!(h.network.len(), 2);
}

// TS: rechecks the setting after DNS resolution and before fetching.
#[tokio::test]
async fn rechecks_the_setting_after_dns_resolution_and_before_fetching() {
    let gate = Arc::new(Gate::new());
    let resolver = Resolver {
        gate: Some(gate.clone()),
        ..Resolver::default()
    };
    let h = Harness::ports(
        Network::new(|request| async move { Ok(default_response(&request)) }),
        resolver,
        Duration::from_secs(6),
    );
    let service = h.service.clone();
    let pending = tokio::spawn(async move { service.get_preview("clip-1").await });
    gate.started().await;
    h.settings.enabled.store(false, Ordering::SeqCst);
    gate.open();
    assert!(pending.await.unwrap().is_none());
    assert_eq!(h.network.len(), 0);
}

// TS: caps desktop icon bodies at 256 KiB before native decoding.
#[tokio::test]
async fn caps_desktop_icon_bodies_at_256_kib_before_native_decoding() {
    let observation = Arc::new(BodyObservation::default());
    let copy = observation.clone();
    let h = Harness::network(Network::new(move |request| {
        let observation = copy.clone();
        async move {
            Ok(if request.url.as_str() == PAGE_URL {
                html("<link rel=\"icon\" href=\"/huge.png\">")
            } else if request.url.path() == "/huge.png" {
                response_chunks(vec![vec![0; 256 * 1024 + 1]], "image/png", 200, observation)
            } else {
                missing()
            })
        }
    }));
    assert!(h.service.get_preview("clip-1").await.is_none());
    assert!(observation.cancelled.load(Ordering::SeqCst));
    assert!(h.renderer.calls.lock().unwrap().is_empty());
}

// TS shared extractor case 1.
#[test]
fn handles_reordered_attributes_entities_and_relative_image_and_icon_urls() {
    let metadata = extract_link_metadata(
        concat!(
            "<meta content=\"  A &amp; B   story  \" property=\"og:title\">",
            "<meta name=\"twitter:title\" content=\"ignored\">",
            "<meta content=\"Example &amp; Co\" property=\"og:site_name\">",
            "<meta content=\"../images/hero.png?size=1&amp;x=2\" property=\"og:image\">",
            "<link sizes=\"32x32\" href=\"/small.png\" rel=\"icon\">",
            "<link rel=\"apple-touch-icon\" href=\"/touch.png\" sizes=\"180x180\">",
            "<link href=\"/large.png\" sizes=\"256x256\" rel=\"icon\">",
        ),
        &Url::parse("https://example.com/articles/start").unwrap(),
    );
    assert_eq!(
        metadata,
        LinkMetadata {
            title: Some("A & B story".into()),
            site_name: Some("Example & Co".into()),
            image_url: Some("https://example.com/images/hero.png?size=1&x=2".into()),
            icon_urls: vec![
                "https://example.com/touch.png".into(),
                "https://example.com/small.png".into(),
                "https://example.com/large.png".into(),
                "https://example.com/favicon.ico".into()
            ]
        }
    );
}

// TS shared extractor case 2.
#[test]
fn falls_back_from_social_titles_to_title_and_then_to_the_safe_page_favicon() {
    let page = Url::parse("https://example.com/articles/start").unwrap();
    let fallback = LinkMetadata {
        icon_urls: vec!["https://example.com/favicon.ico".into()],
        ..LinkMetadata::default()
    };
    assert_eq!(
        extract_link_metadata("<title>  Plain &quot;Title&quot; </title>", &page),
        LinkMetadata {
            title: Some("Plain \"Title\"".into()),
            ..fallback.clone()
        }
    );
    assert_eq!(
        extract_link_metadata("<html><body>none</body></html>", &page),
        fallback
    );
}

// TS shared extractor case 3.
#[test]
fn ignores_unsafe_image_and_icon_origins_and_bounds_extracted_text() {
    let metadata = extract_link_metadata(
        &format!(
            "<meta property=\"og:title\" content=\"{}\"><meta property=\"og:image\" content=\"http://127.0.0.1/image.png\"><link rel=\"icon\" href=\"http://localhost/icon.png\">",
            "x".repeat(400)
        ),
        &Url::parse(PAGE_URL).unwrap(),
    );
    assert_eq!(
        metadata,
        LinkMetadata {
            title: Some("x".repeat(300)),
            icon_urls: vec!["https://example.com/favicon.ico".into()],
            ..LinkMetadata::default()
        }
    );
}

// TS shared extractor case 4.
#[test]
fn prefers_open_graph_image_metadata_and_twitter_image_src_as_a_fallback() {
    let page = Url::parse("https://example.com/articles/start").unwrap();
    assert_eq!(
        extract_link_metadata(
            "<meta name=\"twitter:image:src\" content=\"/twitter.png\">",
            &page
        )
        .image_url
        .as_deref(),
        Some("https://example.com/twitter.png")
    );
    assert_eq!(extract_link_metadata("<meta property=\"og:image:secure_url\" content=\"/secure.jpg\"><meta property=\"og:image\" content=\"/plain.jpg\">", &page).image_url.as_deref(), Some("https://example.com/secure.jpg"));
}

// TS shared extractor case 5.
#[test]
fn skips_svg_icons_and_keeps_an_ordered_raster_fallback_list() {
    let metadata = extract_link_metadata(
        concat!(
            "<link rel=\"icon\" type=\"image/svg+xml\" href=\"/vector.svg\">",
            "<link rel=\"icon\" href=\"/small.png\" sizes=\"32x32\">",
            "<link rel=\"icon\" href=\"/large.jpg\" sizes=\"180x180\">",
            "<link rel=\"icon\" href=\"/other.svg?size=32\" sizes=\"64x64\">",
        ),
        &Url::parse(PAGE_URL).unwrap(),
    );
    assert_eq!(
        metadata.icon_urls,
        vec![
            "https://example.com/large.jpg",
            "https://example.com/small.png",
            "https://example.com/favicon.ico"
        ]
    );
}

// TS shared extractor case 6.
#[test]
fn ignores_metadata_after_the_head_and_stays_linear_on_malformed_tag_runs() {
    let page = Url::parse(PAGE_URL).unwrap();
    let metadata = extract_link_metadata(
        "<head><meta property=\"og:title\" content=\"Head\"></head><body><meta property=\"og:title\" content=\"Body\"></body>",
        &page,
    );
    assert_eq!(metadata.title.as_deref(), Some("Head"));
    let pathological = "<meta".repeat(100_000);
    let start = std::time::Instant::now();
    let parsed = extract_link_metadata(&pathological, &page);
    assert!(start.elapsed() < Duration::from_millis(200));
    assert_eq!(
        parsed,
        LinkMetadata {
            icon_urls: vec!["https://example.com/favicon.ico".into()],
            ..LinkMetadata::default()
        }
    );
}

fn real_png(width: u32, height: u32) -> Vec<u8> {
    let image = image::DynamicImage::ImageRgb8(image::RgbImage::from_pixel(
        width,
        height,
        image::Rgb([30, 100, 180]),
    ));
    let mut encoded = std::io::Cursor::new(Vec::new());
    image
        .write_to(&mut encoded, image::ImageFormat::Png)
        .unwrap();
    encoded.into_inner()
}

#[test]
fn publishes_the_resource_bounds_used_by_both_fetchers() {
    assert_eq!(
        (
            limits::HTML_BYTES,
            limits::HTML_SCAN_CHARS,
            limits::IMAGE_BYTES,
            limits::ICON_BYTES
        ),
        (512 * 1024, 64 * 1024, 4 * 1024 * 1024, 256 * 1024)
    );
    assert_eq!(
        (
            limits::TIMEOUT_MS,
            limits::TITLE_CHARS,
            limits::SITE_NAME_CHARS
        ),
        (6000, 300, 120)
    );
    assert_eq!(
        (
            limits::IMAGE_DATA_URL_CHARS,
            limits::IMAGE_WIDTH,
            limits::IMAGE_HEIGHT
        ),
        (64 * 1024, 640, 360)
    );
    assert_eq!(
        (
            limits::ICON_DATA_URL_CHARS,
            limits::ICON_WIDTH,
            limits::ICON_HEIGHT
        ),
        (8 * 1024, 64, 64)
    );
    assert_eq!(
        (limits::SOURCE_IMAGE_DIMENSION, limits::SOURCE_IMAGE_PIXELS),
        (4096, 16_000_000)
    );
    assert_eq!(
        (
            limits::SESSION_CACHE_BYTES,
            limits::SAVED_PREVIEW_BYTES,
            limits::CACHE_ENTRIES
        ),
        (4 * 1024 * 1024, 3 * 1024 * 1024, 200)
    );
}

#[test]
fn metadata_scanner_handles_comments_quotes_duplicates_and_numeric_entities() {
    let page = Url::parse(PAGE_URL).unwrap();
    let metadata = extract_link_metadata(
        concat!(
            "<!-- <meta property='og:title' content='Wrong'> -->",
            "<META PROPERTY='og:title' CONTENT='A &amp; B > C &#x1F600; &#0; &#xD800; &#1114112; &unknown;' content='Wrong'>",
            "<meta property=og:title content=Later>",
            "<meta property=og:site_name content='One\u{FEFF}\u{00A0}\tTwo'>",
            "<link rel=ICON sizes='16X16 64x64' href='/same.png'>",
            "<link rel=icon sizes='64x64' href='/same.png'>",
            "<link rel=icon sizes='192x192' href='/bigger.png'>",
            "<link rel=icon href='/unsized.png'>",
            "<link rel=icon sizes='256x256' href='/oversized.png'>",
        ),
        &page,
    );
    assert_eq!(
        metadata.title.as_deref(),
        Some("A & B > C 😀 � � � &unknown;")
    );
    assert_eq!(metadata.site_name.as_deref(), Some("One Two"));
    assert_eq!(
        metadata.icon_urls,
        vec![
            "https://example.com/bigger.png",
            "https://example.com/same.png",
            "https://example.com/unsized.png",
            "https://example.com/oversized.png",
            "https://example.com/favicon.ico"
        ]
    );
    assert_eq!(
        extract_link_metadata(
            "<title> A <b>B</b> &COPY; </title><title>ignored</title>",
            &page
        )
        .title
        .as_deref(),
        Some("A B ©")
    );
    assert!(
        extract_link_metadata(
            "<!-- never closes <meta property=og:title content=Wrong>",
            &page
        )
        .title
        .is_none()
    );
    assert!(
        extract_link_metadata("<meta property='og:title' content='unterminated >", &page)
            .title
            .is_none()
    );
}

#[test]
fn metadata_limits_count_utf16_units_without_splitting_surrogate_pairs() {
    let page = Url::parse(PAGE_URL).unwrap();
    let title = format!("{}😀discard", "x".repeat(299));
    let metadata = extract_link_metadata(
        &format!("<meta property=og:title content='{title}'>"),
        &page,
    );
    assert_eq!(metadata.title, Some("x".repeat(299)));
    let prefix = "😀".repeat(32_768);
    assert!(
        extract_link_metadata(
            &format!("{prefix}<meta property=og:title content=Outside>"),
            &page
        )
        .title
        .is_none()
    );
    let prefix = "x".repeat(65_536);
    assert!(
        extract_link_metadata(
            &format!("{prefix}<meta property=og:title content=Outside>"),
            &page
        )
        .title
        .is_none()
    );
}

#[tokio::test]
async fn rejects_invalid_item_ids_and_repository_failures_without_network_access() {
    let h = Harness::new();
    for id in ["", " \t\u{FEFF}", &"x".repeat(513), &"😀".repeat(257)] {
        assert!(h.service.get_preview(id).await.is_none());
    }
    assert_eq!(h.repository.saved_reads.load(Ordering::SeqCst), 0);
    h.repository.fail.store(true, Ordering::SeqCst);
    assert!(h.service.get_preview("clip-1").await.is_none());
    assert_eq!(h.network.len(), 0);
}

#[tokio::test]
async fn returns_no_preview_when_repository_declines_persistence() {
    let h = Harness::new();
    h.repository.accept_save.store(false, Ordering::SeqCst);
    assert!(h.service.get_preview("clip-1").await.is_none());
    assert_eq!(h.network.len(), 3);
    assert!(h.repository.saved.lock().unwrap().is_empty());
}

#[tokio::test]
async fn url_fetcher_requires_opt_in_and_shares_the_positive_cache_for_twenty_four_hours() {
    let h = Harness::network(Network::new(|_| async {
        Ok(html("<title>Cached</title>"))
    }));
    assert_eq!(
        h.fetch(PAGE_URL).await.unwrap().title.as_deref(),
        Some("Cached")
    );
    h.clock.advance(24 * 60 * 60 * 1000 - 1);
    assert!(h.fetch(PAGE_URL).await.is_some());
    assert_eq!(h.network.len(), 1);
    h.clock.advance(1);
    assert!(h.fetch(PAGE_URL).await.is_some());
    assert_eq!(h.network.len(), 2);
    h.settings.enabled.store(false, Ordering::SeqCst);
    assert!(h.fetch(PAGE_URL).await.is_none());
    h.settings.enabled.store(true, Ordering::SeqCst);
    assert!(h.fetch(PAGE_URL).await.is_some());
    assert_eq!(h.network.len(), 3);
}

#[tokio::test]
async fn lru_cache_evicts_the_oldest_of_two_hundred_entries_and_refreshes_hits() {
    let h = Harness::network(Network::new(|request| async move {
        Ok(html(&format!("<title>{}</title>", request.url.path())))
    }));
    for index in 0..200 {
        assert!(
            h.fetch(&format!("https://example.com/{index}"))
                .await
                .is_some()
        );
    }
    assert_eq!(h.network.len(), 200);
    assert!(h.fetch("https://example.com/0").await.is_some());
    assert!(h.fetch("https://example.com/200").await.is_some());
    assert_eq!(h.network.len(), 201);
    assert!(h.fetch("https://example.com/0").await.is_some());
    assert_eq!(h.network.len(), 201);
    assert!(h.fetch("https://example.com/1").await.is_some());
    assert_eq!(h.network.len(), 202);
}

#[tokio::test]
async fn redirects_are_never_followed_and_use_the_transient_retry_window() {
    let h = Harness::network(Network::new(|_| async {
        Ok(response(Vec::new(), "text/html", 302))
    }));
    assert!(h.fetch(PAGE_URL).await.is_none());
    assert!(h.fetch(PAGE_URL).await.is_none());
    assert_eq!(h.network.len(), 1);
    h.clock.advance(30_000);
    assert!(h.fetch(PAGE_URL).await.is_none());
    assert_eq!(h.network.len(), 2);
}

#[tokio::test]
async fn http_status_and_final_url_failures_keep_their_cache_classification() {
    for (status, final_url, ttl) in [
        (503, None, 30_000),
        (429, None, 6 * 60 * 60 * 1000),
        (200, Some("https://other.example/"), 6 * 60 * 60 * 1000),
        (
            200,
            Some("https://example.com/different"),
            6 * 60 * 60 * 1000,
        ),
        (200, Some("http://127.0.0.1/private"), 6 * 60 * 60 * 1000),
    ] {
        let h = Harness::network(Network::new(move |_| async move {
            let mut response = html("<title>Must not leak</title>");
            response.status = status;
            response.final_url = final_url.map(str::to_owned);
            Ok(response)
        }));
        assert!(h.fetch(PAGE_URL).await.is_none());
        h.clock.advance(ttl - 1);
        assert!(h.fetch(PAGE_URL).await.is_none());
        assert_eq!(h.network.len(), 1);
        h.clock.advance(1);
        assert!(h.fetch(PAGE_URL).await.is_none());
        assert_eq!(h.network.len(), 2);
    }
}

#[tokio::test]
async fn empty_and_failed_dns_answers_are_transient_and_public_ipv6_is_pinned() {
    for failed in [false, true] {
        let h = Harness::new();
        h.resolver.addresses.lock().unwrap().clear();
        h.resolver.fail.store(failed, Ordering::SeqCst);
        assert!(h.fetch(PAGE_URL).await.is_none());
        assert!(h.fetch(PAGE_URL).await.is_none());
        assert_eq!(h.resolver.calls.lock().unwrap().len(), 1);
        assert_eq!(h.network.len(), 0);
        h.clock.advance(30_000);
        assert!(h.fetch(PAGE_URL).await.is_none());
        assert_eq!(h.resolver.calls.lock().unwrap().len(), 2);
    }
    let h = Harness::network(Network::new(|_| async { Ok(html("<title>IPv6</title>")) }));
    let address: IpAddr = "2606:4700:4700::1111".parse().unwrap();
    *h.resolver.addresses.lock().unwrap() = vec![address];
    assert!(h.fetch("https://[2606:4700:4700::1111]/").await.is_some());
    assert_eq!(
        h.resolver.calls.lock().unwrap().as_slice(),
        &["2606:4700:4700::1111"]
    );
    assert_eq!(h.network.calls.lock().unwrap()[0].addresses, vec![address]);
}

#[tokio::test]
async fn mixed_public_and_private_ipv6_dns_answers_are_rejected_before_network_access() {
    for address in [
        "::1",
        "::ffff:10.0.0.1",
        "fc00::123",
        "fe80::1",
        "::ffff:127.0.0.1",
    ] {
        let h = Harness::new();
        h.resolver
            .addresses
            .lock()
            .unwrap()
            .push(address.parse().unwrap());
        assert!(h.fetch(PAGE_URL).await.is_none(), "{address}");
        assert_eq!(h.network.len(), 0);
    }
}

#[tokio::test]
async fn truncates_html_at_the_byte_cap_and_cancels_the_body() {
    let observation = Arc::new(BodyObservation::default());
    let copy = observation.clone();
    let h = Harness::network(Network::new(move |_| {
        let observation = copy.clone();
        async move {
            let mut chunk = b"\xef\xbb\xbf<title>Bounded</title>".to_vec();
            chunk.resize(512 * 1024 + 1, b'x');
            Ok(response_chunks(
                vec![chunk, vec![b'x'; 1024]],
                "TEXT/HTML ; charset=UTF-8",
                200,
                observation,
            ))
        }
    }));
    assert_eq!(
        h.fetch(PAGE_URL).await.unwrap().title.as_deref(),
        Some("Bounded")
    );
    assert_eq!(observation.reads.load(Ordering::SeqCst), 1);
    assert!(observation.cancelled.load(Ordering::SeqCst));
}

#[tokio::test]
async fn accepts_an_image_at_the_exact_byte_cap_only_after_eof() {
    let observation = Arc::new(BodyObservation::default());
    let copy = observation.clone();
    let h = Harness::network(Network::new(move |request| {
        let observation = copy.clone();
        async move {
            Ok(if request.url.as_str() == PAGE_URL {
                html("<meta property=og:image content=/cover.png>")
            } else {
                let mut chunk = png_header(320, 200);
                chunk.resize(4 * 1024 * 1024, 0);
                response_chunks(
                    vec![Vec::new(), chunk, Vec::new()],
                    "image/png",
                    200,
                    observation,
                )
            })
        }
    }));
    assert!(
        h.service
            .get_preview("clip-1")
            .await
            .unwrap()
            .image
            .is_some()
    );
    assert_eq!(h.renderer.calls.lock().unwrap().len(), 1);
    assert_eq!(observation.reads.load(Ordering::SeqCst), 4);
    assert!(!observation.cancelled.load(Ordering::SeqCst));
}

#[tokio::test]
async fn icon_selection_skips_svg_and_ico_and_attempts_only_three_rasters() {
    let h = Harness::network(Network::new(|request| async move {
        Ok(if request.url.as_str() == PAGE_URL {
            html(
                "<title>Icons</title><link rel=icon href=/skip.svg><link rel=icon href=/skip.ico><link rel=icon href=/a.png><link rel=icon href=/b.jpg><link rel=icon href=/c.png><link rel=icon href=/d.png>",
            )
        } else {
            missing()
        })
    }));
    assert!(
        h.service
            .get_preview("clip-1")
            .await
            .unwrap()
            .icon
            .is_none()
    );
    assert_eq!(
        h.network
            .calls
            .lock()
            .unwrap()
            .iter()
            .map(|request| request.url.path().to_owned())
            .collect::<Vec<_>>(),
        vec!["/story", "/a.png", "/b.jpg", "/c.png"]
    );
}

#[tokio::test]
async fn a_transient_icon_failure_stops_further_icon_attempts() {
    let h = Harness::network(Network::new(|request| async move {
        if request.url.as_str() == PAGE_URL {
            Ok(html(
                "<title>Icons</title><link rel=icon href=/a.png><link rel=icon href=/b.png>",
            ))
        } else {
            Err(network_error())
        }
    }));
    assert!(
        h.service
            .get_preview("clip-1")
            .await
            .unwrap()
            .icon
            .is_none()
    );
    assert_eq!(h.network.len(), 2);
}

#[tokio::test]
async fn times_out_hanging_transports_and_negatively_caches_the_failure() {
    let h = Harness::ports(
        Network::new(|_| async { std::future::pending().await }),
        Resolver::default(),
        Duration::from_millis(20),
    );
    assert!(
        tokio::time::timeout(Duration::from_secs(1), h.fetch(PAGE_URL))
            .await
            .unwrap()
            .is_none()
    );
    assert!(h.fetch(PAGE_URL).await.is_none());
    assert_eq!(h.network.len(), 1);
}

#[tokio::test]
async fn request_budget_also_bounds_dns_resolution_before_any_network_access() {
    let h = Harness::ports(
        Network::new(|request| async move { Ok(default_response(&request)) }),
        Resolver {
            gate: Some(Arc::new(Gate::new())),
            ..Resolver::default()
        },
        Duration::from_millis(20),
    );
    let result = tokio::time::timeout(Duration::from_secs(1), h.fetch(PAGE_URL)).await;
    if result.is_err() {
        h.service.clear_cache();
    }
    assert!(
        result
            .expect("the request budget must include DNS resolution")
            .is_none()
    );
    assert!(h.fetch(PAGE_URL).await.is_none());
    assert_eq!(h.resolver.calls.lock().unwrap().len(), 1);
    assert_eq!(h.network.len(), 0);
}

#[test]
fn source_image_dimension_and_pixel_limits_are_checked_without_decoding() {
    assert!(is_safe_image_dimensions(4096, 1));
    assert!(is_safe_image_dimensions(4000, 4000));
    for (width, height) in [
        (0, 1),
        (1, 0),
        (4097, 1),
        (1, 4097),
        (4096, 4096),
        (u32::MAX, u32::MAX),
    ] {
        assert!(!is_safe_image_dimensions(width, height), "{width}x{height}");
    }
}

#[test]
fn real_renderer_rejects_corrupt_unsupported_and_oversized_sources() {
    let bounds = RenditionBounds {
        width: 640,
        height: 360,
        data_url_chars: 64 * 1024,
    };
    assert!(
        RasterImageRenderer
            .render(&png_header(640, 360), bounds)
            .is_err()
    );
    assert!(
        RasterImageRenderer
            .render(&png_header(4097, 1), bounds)
            .unwrap()
            .is_none()
    );
    assert!(
        RasterImageRenderer
            .render(b"GIF89a\x01\x00\x01\x00", bounds)
            .unwrap()
            .is_none()
    );
    assert!(
        RasterImageRenderer
            .render(b"<svg/>", bounds)
            .unwrap()
            .is_none()
    );
}

#[test]
fn real_renderer_never_upscales_and_returns_none_for_an_impossible_output_cap() {
    let bytes = real_png(1, 1);
    let bounds = RenditionBounds {
        width: 640,
        height: 360,
        data_url_chars: 64 * 1024,
    };
    let output = RasterImageRenderer.render(&bytes, bounds).unwrap().unwrap();
    let encoded = STANDARD.decode(output.split_once(',').unwrap().1).unwrap();
    let dimensions = read_image_dimensions(&encoded).unwrap();
    assert_eq!((dimensions.width, dimensions.height), (1, 1));
    assert_eq!(dimensions.format, PreviewImageFormat::Jpeg);
    assert!(
        RasterImageRenderer
            .render(
                &bytes,
                RenditionBounds {
                    data_url_chars: 1,
                    ..bounds
                }
            )
            .unwrap()
            .is_none()
    );
}

struct HttpServer {
    port: u16,
    requests: Arc<Mutex<Vec<String>>>,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for HttpServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}
impl HttpServer {
    async fn new(handler: impl Fn(&str) -> Vec<u8> + Send + Sync + 'static) -> Self {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let recorded = requests.clone();
        let handler = Arc::new(handler);
        let task = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let handler = handler.clone();
                let recorded = recorded.clone();
                tokio::spawn(async move {
                    let mut request = Vec::new();
                    let mut bytes = [0; 1024];
                    loop {
                        let length = stream.read(&mut bytes).await.unwrap();
                        if length == 0 {
                            return;
                        }
                        request.extend_from_slice(&bytes[..length]);
                        assert!(request.len() < 16 * 1024);
                        if request.windows(4).any(|window| window == b"\r\n\r\n") {
                            break;
                        }
                    }
                    let request = String::from_utf8(request).unwrap();
                    recorded.lock().unwrap().push(request.clone());
                    let reply = handler(&request);
                    let _ = stream.write_all(&reply).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        Self {
            port,
            requests,
            task,
        }
    }
    fn request(&self, path: &str) -> PreviewRequest {
        PreviewRequest {
            url: Url::parse(&format!("http://pinned-host.invalid:{}{path}", self.port)).unwrap(),
            accept: "text/html",
            addresses: vec![IpAddr::V4(Ipv4Addr::LOCALHOST)],
            timeout: Duration::from_secs(2),
        }
    }
}
fn http_reply(status: &str, headers: &str, body: &[u8]) -> Vec<u8> {
    let mut reply = format!(
        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n{headers}\r\n",
        body.len()
    )
    .into_bytes();
    reply.extend_from_slice(body);
    reply
}
async fn read_response(mut response: PreviewResponse) -> Vec<u8> {
    let mut output = Vec::new();
    if let Some(body) = response.body.as_mut() {
        while body
            .read_chunk(&mut output, 8 * 1024 * 1024)
            .await
            .unwrap()
            .is_some()
        {}
    }
    output
}

#[tokio::test]
async fn real_http_uses_the_pinned_address_without_a_second_dns_lookup() {
    let server = HttpServer::new(|_| {
        http_reply(
            "200 OK",
            "Content-Type: text/html\r\n",
            b"<title>Pinned</title>",
        )
    })
    .await;
    let response = PinnedHttpNetwork
        .get(server.request("/story"))
        .await
        .unwrap();
    assert_eq!(response.status, 200);
    assert_eq!(read_response(response).await, b"<title>Pinned</title>");
    assert_eq!(server.requests.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn real_http_never_follows_a_redirect_even_to_another_local_server() {
    let target = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = target.local_addr().unwrap().port();
    let server = HttpServer::new(move |_| {
        http_reply(
            "302 Found",
            &format!("Location: http://127.0.0.1:{port}/leak\r\nContent-Type: text/html\r\n"),
            b"redirect",
        )
    })
    .await;
    let response = PinnedHttpNetwork
        .get(server.request("/start"))
        .await
        .unwrap();
    assert_eq!(response.status, 302);
    drop(response);
    assert!(
        tokio::time::timeout(Duration::from_millis(50), target.accept())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn real_http_omits_cookies_credentials_referrer_and_cached_state() {
    let server = HttpServer::new(|_| {
        http_reply(
            "200 OK",
            "Content-Type: text/html\r\nSet-Cookie: secret=must-not-return; Path=/\r\n",
            b"page",
        )
    })
    .await;
    for path in ["/first", "/second"] {
        assert_eq!(
            read_response(PinnedHttpNetwork.get(server.request(path)).await.unwrap()).await,
            b"page"
        );
    }
    {
        let requests = server.requests.lock().unwrap();
        assert_eq!(requests.len(), 2);
        for request in requests.iter() {
            let lower = request.to_ascii_lowercase();
            assert!(lower.contains("\r\naccept: text/html\r\n"));
            assert!(lower.contains("\r\ncache-control: no-store\r\n"));
            for forbidden in [
                "\r\ncookie:",
                "\r\nreferer:",
                "\r\nauthorization:",
                "\r\nproxy-authorization:",
            ] {
                assert!(!lower.contains(forbidden), "{forbidden}");
            }
        }
    }
    let mut credentialed = server.request("/third");
    credentialed.url.set_username("secret").unwrap();
    assert!(PinnedHttpNetwork.get(credentialed).await.is_err());
    assert_eq!(server.requests.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn real_http_fails_closed_for_missing_or_mismatched_pins() {
    let server =
        HttpServer::new(|_| http_reply("200 OK", "Content-Type: text/html\r\n", b"page")).await;
    let mut request = server.request("/no-pin");
    request.addresses.clear();
    assert!(PinnedHttpNetwork.get(request).await.is_err());
    let mut request = server.request("/wrong-ip");
    request.url = Url::parse(&format!("http://127.0.0.1:{}/wrong-ip", server.port)).unwrap();
    request.addresses = vec![public_ip()];
    assert!(PinnedHttpNetwork.get(request).await.is_err());
    assert!(server.requests.lock().unwrap().is_empty());
}

struct LoopbackNetwork {
    port: u16,
}
#[async_trait]
impl PreviewNetwork for LoopbackNetwork {
    async fn get(&self, mut request: PreviewRequest) -> DesktopResult<PreviewResponse> {
        // Only this test boundary maps a service-approved public host to the
        // loopback test server. Production always uses the exact approved pins.
        let original = request.url.clone();
        request.url.set_scheme("http").unwrap();
        request.url.set_port(Some(self.port)).unwrap();
        request.addresses = vec![IpAddr::V4(Ipv4Addr::LOCALHOST)];
        let mut response = PinnedHttpNetwork.get(request).await?;
        response.final_url = Some(original.to_string());
        Ok(response)
    }
    fn clear_session(&self) -> DesktopResult<()> {
        Ok(())
    }
}

#[tokio::test]
async fn real_socket_pipeline_fetches_html_image_and_icon_into_bounded_jpegs() {
    let png = real_png(1200, 600);
    let server = HttpServer::new(move |request| {
        if request.starts_with("GET /story ") {
            http_reply("200 OK", "Content-Type: text/html\r\n", PAGE.as_bytes())
        } else {
            http_reply("200 OK", "Content-Type: image/png\r\n", &png)
        }
    })
    .await;
    let h = Harness::new();
    let service = LinkPreviewService::new(LinkPreviewServiceOptions {
        repository: h.repository.clone(),
        settings: h.settings.clone(),
        resolver: h.resolver.clone(),
        network: Arc::new(LoopbackNetwork { port: server.port }),
        renderer: Arc::new(RasterImageRenderer),
        clock: h.clock.clone(),
        timeout: Duration::from_secs(6),
    });
    let preview = service.get_preview("clip-1").await.unwrap();
    assert_eq!(preview.title.as_deref(), Some("Desktop story"));
    assert!(
        preview
            .image
            .unwrap()
            .starts_with("data:image/jpeg;base64,")
    );
    assert!(preview.icon.unwrap().starts_with("data:image/jpeg;base64,"));
    assert_eq!(server.requests.lock().unwrap().len(), 3);
    assert_eq!(h.resolver.calls.lock().unwrap().len(), 3);
}

#[test]
fn real_renderer_uses_png_fallback_then_smaller_renditions_to_meet_the_cap() {
    let tiny = RasterImageRenderer
        .render(
            &real_png(1, 1),
            RenditionBounds {
                width: 64,
                height: 64,
                data_url_chars: 200,
            },
        )
        .unwrap()
        .unwrap();
    assert!(tiny.starts_with("data:image/png;base64,"));
    let mut state = 0x1234_5678u32;
    let noise = image::RgbImage::from_fn(128, 128, |_, _| {
        let mut pixel = [0; 3];
        for channel in &mut pixel {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            *channel = state as u8;
        }
        image::Rgb(pixel)
    });
    let mut encoded = std::io::Cursor::new(Vec::new());
    image::DynamicImage::ImageRgb8(noise)
        .write_to(&mut encoded, image::ImageFormat::Png)
        .unwrap();
    let output = RasterImageRenderer
        .render(
            encoded.get_ref(),
            RenditionBounds {
                width: 128,
                height: 128,
                data_url_chars: 900,
            },
        )
        .unwrap()
        .unwrap();
    assert!(output.len() <= 900);
    let bytes = STANDARD.decode(output.split_once(',').unwrap().1).unwrap();
    let dimensions = read_image_dimensions(&bytes).unwrap();
    assert!(dimensions.width < 128 && dimensions.height < 128);
}

#[tokio::test]
async fn real_http_request_timeout_stops_an_unresponsive_server() {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let (_stream, _) = listener.accept().await.unwrap();
        std::future::pending::<()>().await;
    });
    let request = PreviewRequest {
        url: Url::parse(&format!("http://pinned-host.invalid:{port}/")).unwrap(),
        accept: "text/html",
        addresses: vec![IpAddr::V4(Ipv4Addr::LOCALHOST)],
        timeout: Duration::from_millis(30),
    };
    let result = tokio::time::timeout(Duration::from_secs(1), PinnedHttpNetwork.get(request))
        .await
        .unwrap();
    server.abort();
    assert!(result.is_err());
}

#[tokio::test]
async fn clearing_a_live_body_cancels_its_read_without_persisting() {
    struct HangingBody {
        gate: Arc<Gate>,
        dropped: Arc<AtomicBool>,
    }
    impl Drop for HangingBody {
        fn drop(&mut self) {
            self.dropped.store(true, Ordering::SeqCst);
        }
    }
    #[async_trait]
    impl PreviewBody for HangingBody {
        async fn read_chunk(&mut self, _: &mut Vec<u8>, _: usize) -> DesktopResult<Option<usize>> {
            self.gate.enter().await;
            std::future::pending().await
        }
    }
    let gate = Arc::new(Gate::new());
    let dropped = Arc::new(AtomicBool::new(false));
    let (handler_gate, handler_dropped) = (gate.clone(), dropped.clone());
    let h = Harness::network(Network::new(move |_| {
        let (gate, dropped) = (handler_gate.clone(), handler_dropped.clone());
        async move {
            Ok(PreviewResponse {
                status: 200,
                content_type: Some("text/html".into()),
                final_url: None,
                body: Some(Box::new(HangingBody { gate, dropped })),
            })
        }
    }));
    let service = h.service.clone();
    let pending = tokio::spawn(async move { service.get_preview("clip-1").await });
    gate.started().await;
    h.service.clear_cache();
    assert!(pending.await.unwrap().is_none());
    assert!(dropped.load(Ordering::SeqCst));
    assert!(h.repository.saves.lock().unwrap().is_empty());
}
