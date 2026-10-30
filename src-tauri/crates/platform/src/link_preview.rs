//! Opt-in, SSRF-safe desktop link previews with an isolated HTTP transport.
//!
//! `LinkPreviewService` preserves the Electron saved-preview-first lookup,
//! generation cancellation, URL deduplication, LRU and negative-cache policy.
//! Repository adapters remain outside this crate; persisted-value validation is
//! owned by desktop-store, not duplicated here.

mod cache;
mod html;
mod net;
mod raster;

pub use html::{LinkMetadata, extract_link_metadata};
pub use net::{PinnedHttpNetwork, SystemResolver};
pub use raster::{PreviewImageRenderer, RasterImageRenderer, RenditionBounds};

use crate::images::{PreviewImageFormat, read_image_dimensions};
use async_trait::async_trait;
use cache::PreviewCache;
use desktop_contracts::{
    ClipboardType, DesktopResult, HistoryPayload, SharedSettings,
    link_preview::{
        LinkPreview, is_blocked_ip_address, parse_previewable_url, privacy_safe_preview_url,
    },
    native_string,
    ports::{Clock, LinkPreviewFetcher},
    string_len, trim_js,
};
use futures_util::{
    FutureExt,
    future::{BoxFuture, Shared},
};
use std::{
    collections::HashMap,
    net::IpAddr,
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::watch;
use url::Url;

/// Bounds shared with the TS preview loaders. HTTP session caching is disabled
/// entirely; SESSION_CACHE_BYTES and SAVED_PREVIEW_BYTES describe the legacy
/// extension storage budgets, not an additional desktop cache.
pub mod limits {
    pub const HTML_BYTES: usize = 512 * 1024;
    pub const HTML_SCAN_CHARS: usize = 64 * 1024;
    pub const IMAGE_BYTES: usize = 4 * 1024 * 1024;
    pub const ICON_BYTES: usize = 256 * 1024;
    pub const TIMEOUT_MS: u64 = 6000;
    pub const TITLE_CHARS: usize = 300;
    pub const SITE_NAME_CHARS: usize = 120;
    pub const IMAGE_DATA_URL_CHARS: usize = 64 * 1024;
    pub const IMAGE_WIDTH: u32 = 640;
    pub const IMAGE_HEIGHT: u32 = 360;
    pub const ICON_DATA_URL_CHARS: usize = 8 * 1024;
    pub const ICON_WIDTH: u32 = 64;
    pub const ICON_HEIGHT: u32 = 64;
    pub const SOURCE_IMAGE_DIMENSION: u32 = 4096;
    pub const SOURCE_IMAGE_PIXELS: u64 = 16_000_000;
    pub const SESSION_CACHE_BYTES: usize = 4 * 1024 * 1024;
    pub const SAVED_PREVIEW_BYTES: usize = 3 * 1024 * 1024;
    pub const CACHE_ENTRIES: usize = 200;
}

pub const POSITIVE_CACHE_TTL_MS: u64 = 24 * 60 * 60 * 1000;
pub const DETERMINISTIC_FAILURE_TTL_MS: u64 = 6 * 60 * 60 * 1000;
pub const TRANSIENT_FAILURE_TTL_MS: u64 = 30_000;

#[async_trait]
pub trait LinkPreviewRepository: Send + Sync {
    async fn get_payload(&self, id: &str) -> DesktopResult<Option<HistoryPayload>>;
    /// Saved previews have already passed the repository's persisted-value parser.
    async fn get_link_preview(&self, id: &str) -> DesktopResult<Option<LinkPreview>>;
    async fn save_link_preview(&self, id: &str, preview: &LinkPreview) -> DesktopResult<bool>;
}

#[async_trait]
pub trait LinkPreviewSettings: Send + Sync {
    async fn get_shared_settings(&self) -> DesktopResult<SharedSettings>;
}

#[async_trait]
pub trait HostResolver: Send + Sync {
    /// Return all answers. A single blocked answer rejects the whole request.
    async fn resolve(&self, host: &str) -> DesktopResult<Vec<IpAddr>>;
}

#[derive(Clone, Debug)]
pub struct PreviewRequest {
    pub url: Url,
    pub accept: &'static str,
    /// Complete, already-validated DNS result, pinned for this request only.
    pub addresses: Vec<IpAddr>,
    pub timeout: Duration,
}

/// Dropping a body cancels it. The implementation appends at most `remaining`
/// bytes, but returns the complete chunk length so an image overflow can be
/// rejected without allocating or copying the oversized tail.
#[async_trait]
pub trait PreviewBody: Send {
    async fn read_chunk(
        &mut self,
        output: &mut Vec<u8>,
        remaining: usize,
    ) -> DesktopResult<Option<usize>>;
}

pub struct PreviewResponse {
    pub status: u16,
    pub content_type: Option<String>,
    pub final_url: Option<String>,
    pub body: Option<Box<dyn PreviewBody>>,
}

#[async_trait]
pub trait PreviewNetwork: Send + Sync {
    async fn get(&self, request: PreviewRequest) -> DesktopResult<PreviewResponse>;
    fn clear_session(&self) -> DesktopResult<()>;
}

/// Injectable network, storage, settings, decoding and time boundaries.
pub struct LinkPreviewServiceOptions {
    pub repository: Arc<dyn LinkPreviewRepository>,
    pub settings: Arc<dyn LinkPreviewSettings>,
    pub resolver: Arc<dyn HostResolver>,
    pub network: Arc<dyn PreviewNetwork>,
    pub renderer: Arc<dyn PreviewImageRenderer>,
    pub clock: Arc<dyn Clock>,
    pub timeout: Duration,
}

impl LinkPreviewServiceOptions {
    pub fn production(
        repository: Arc<dyn LinkPreviewRepository>,
        settings: Arc<dyn LinkPreviewSettings>,
    ) -> Self {
        Self {
            repository,
            settings,
            resolver: Arc::new(SystemResolver),
            network: Arc::new(PinnedHttpNetwork),
            renderer: Arc::new(RasterImageRenderer),
            clock: Arc::new(SystemClock),
            timeout: Duration::from_millis(limits::TIMEOUT_MS),
        }
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct SystemClock;
impl Clock for SystemClock {
    fn now_ms(&self) -> f64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as f64
    }
}

type Preview = Option<Arc<LinkPreview>>;
type Operation = Shared<BoxFuture<'static, Preview>>;

#[derive(Default)]
struct State {
    generation: u64,
    next_operation: u64,
    cache: PreviewCache,
    in_flight: HashMap<String, (u64, Operation)>,
    session_used: bool,
}

struct Inner {
    options: LinkPreviewServiceOptions,
    state: Mutex<State>,
    abort: watch::Sender<u64>,
}

#[derive(Clone)]
pub struct LinkPreviewService {
    inner: Arc<Inner>,
}

impl LinkPreviewService {
    pub fn new(options: LinkPreviewServiceOptions) -> Self {
        Self {
            inner: Arc::new(Inner {
                options,
                state: Mutex::new(State::default()),
                abort: watch::Sender::new(0),
            }),
        }
    }

    pub async fn get_preview(&self, item_id: &str) -> Option<LinkPreview> {
        if trim_js(item_id).is_empty() || string_len(item_id) > 512 {
            return None;
        }
        let generation = self.inner.generation();
        let repository = &self.inner.options.repository;
        let saved = repository.get_link_preview(item_id).await.ok()?;
        if !self.inner.is_current(generation) {
            return None;
        }
        if saved.is_some() {
            return saved;
        }
        let payload = repository.get_payload(item_id).await.ok()??;
        if !self.inner.is_current(generation) || payload.clip_type != ClipboardType::Link {
            return None;
        }
        let url = parse_previewable_url(&crate::images::native_text(&payload.content))?;
        let preview = self.inner.preview_for_url(url, generation).await?;
        if !self.inner.is_current(generation) {
            return None;
        }
        let persisted = repository
            .save_link_preview(item_id, preview.as_ref())
            .await
            .ok()?;
        (persisted && self.inner.is_current(generation)).then(|| Arc::unwrap_or_clone(preview))
    }

    pub async fn prefetch(&self, item_id: &str) {
        let _ = self.get_preview(item_id).await;
    }

    /// Invalidates cached/in-flight work and immediately aborts network bodies.
    /// Saved repository previews are intentionally unaffected.
    pub fn clear_cache(&self) {
        self.inner.clear_cache(None);
    }
}

#[async_trait]
impl LinkPreviewFetcher for LinkPreviewService {
    async fn fetch(&self, url: &Url) -> DesktopResult<Option<LinkPreview>> {
        let Some(url) = parse_previewable_url(url.as_str()) else {
            return Ok(None);
        };
        let generation = self.inner.generation();
        Ok(self
            .inner
            .preview_for_url(url, generation)
            .await
            .map(Arc::unwrap_or_clone))
    }
}

impl Inner {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
    fn generation(&self) -> u64 {
        self.state().generation
    }
    fn is_current(&self, generation: u64) -> bool {
        self.generation() == generation
    }

    fn clear_cache(&self, expected: Option<u64>) {
        let used = {
            let mut state = self.state();
            if expected.is_some_and(|expected| expected != state.generation) {
                return;
            }
            state.generation += 1;
            state.cache.clear();
            state.in_flight.clear();
            self.abort.send_replace(state.generation);
            std::mem::take(&mut state.session_used)
        };
        if used {
            let _ = self.options.network.clear_session();
        }
    }

    async fn request_allowed(&self, generation: u64) -> bool {
        if !self.is_current(generation) {
            return false;
        }
        let Ok(settings) = self.options.settings.get_shared_settings().await else {
            return false;
        };
        if !settings.link_previews {
            self.clear_cache(Some(generation));
        }
        settings.link_previews && self.is_current(generation)
    }

    async fn preview_for_url(self: &Arc<Self>, url: Url, generation: u64) -> Preview {
        if !self.request_allowed(generation).await {
            return None;
        }
        let url = privacy_safe_preview_url(&url);
        let key = url.to_string();
        let operation = {
            let mut state = self.state();
            if state.generation != generation {
                return None;
            }
            if let Some((_, operation)) = state.in_flight.get(&key) {
                operation.clone()
            } else {
                state.next_operation += 1;
                let id = state.next_operation;
                let inner = self.clone();
                let task_key = key.clone();
                // A spawned task keeps work moving if one awaiting caller is
                // cancelled. The guard also removes entries on a task panic.
                let task = tokio::spawn(async move {
                    let _flight = FlightGuard {
                        inner: inner.clone(),
                        key: task_key.clone(),
                        id,
                    };
                    inner.cached_or_loaded(task_key, url, generation).await
                });
                let operation = async move { task.await.unwrap_or(None) }.boxed().shared();
                state.in_flight.insert(key, (id, operation.clone()));
                operation
            }
        };
        let preview = operation.await;
        if self.is_current(generation) {
            preview
        } else {
            None
        }
    }

    async fn cached_or_loaded(&self, key: String, url: Url, generation: u64) -> Preview {
        {
            let mut state = self.state();
            if state.generation != generation {
                return None;
            }
            if let Some(preview) = state.cache.read(&key, self.options.clock.now_ms()) {
                return preview;
            }
        }
        let loaded = self.load_preview(url, generation).await;
        let mut state = self.state();
        if state.generation == generation {
            let ttl = if loaded.preview.is_some() {
                POSITIVE_CACHE_TTL_MS
            } else if loaded.failure == Failure::Deterministic {
                DETERMINISTIC_FAILURE_TTL_MS
            } else {
                TRANSIENT_FAILURE_TTL_MS
            };
            state.cache.write(
                key,
                loaded.preview.clone(),
                self.options.clock.now_ms() + ttl as f64,
            );
        }
        loaded.preview
    }

    async fn resolve_public_host(
        &self,
        url: &Url,
        generation: u64,
    ) -> Result<Vec<IpAddr>, Failure> {
        let parsed = parse_previewable_url(url.as_str()).ok_or(Failure::Deterministic)?;
        if !self.request_allowed(generation).await {
            return Err(Failure::Transient);
        }
        let host = parsed
            .host_str()
            .ok_or(Failure::Deterministic)?
            .trim_matches(['[', ']']);
        let records = self
            .options
            .resolver
            .resolve(host)
            .await
            .map_err(|_| Failure::Transient)?;
        if !self.is_current(generation) || records.is_empty() {
            return Err(Failure::Transient);
        }
        if records
            .iter()
            .any(|address| is_blocked_ip_address(&address.to_string()))
        {
            return Err(Failure::Deterministic);
        }
        if !self.request_allowed(generation).await {
            return Err(Failure::Transient);
        }
        Ok(records)
    }

    async fn fetch_bytes(
        &self,
        url: Url,
        max_bytes: usize,
        mode: Mode,
        generation: u64,
    ) -> Result<Vec<u8>, Failure> {
        let mut abort = self.abort.subscribe();
        let work = async {
            let addresses = self.resolve_public_host(&url, generation).await?;
            {
                let mut state = self.state();
                if state.generation != generation {
                    return Err(Failure::Transient);
                }
                state.session_used = true;
            }
            let request = PreviewRequest {
                url,
                accept: mode.accept(),
                addresses,
                timeout: self.options.timeout,
            };
            self.download(request, max_bytes, mode).await
        };
        tokio::select! {
            biased;
            _ = async { let _ = abort.wait_for(|value| *value != generation).await; } => Err(Failure::Transient),
            result = tokio::time::timeout(self.options.timeout, work) => {
                result.unwrap_or(Err(Failure::Transient))
            },
        }
    }

    async fn download(
        &self,
        request: PreviewRequest,
        max_bytes: usize,
        mode: Mode,
    ) -> Result<Vec<u8>, Failure> {
        let requested = request.url.clone();
        let response = self
            .options
            .network
            .get(request)
            .await
            .map_err(|_| Failure::Transient)?;
        let ok = (200..300).contains(&response.status);
        // Electron's fetch rejects redirects; an exposed 3xx is likewise a
        // transient transport failure (status < 400 && !ok), never followed.
        if response.status >= 500 || (response.status < 400 && !ok) {
            return Err(Failure::Transient);
        }
        let accepts_type = response
            .content_type
            .as_deref()
            .is_some_and(|content_type| {
                let content_type = content_type.split(';').next().unwrap_or("").trim();
                match mode {
                    Mode::Html => content_type.eq_ignore_ascii_case("text/html"),
                    Mode::Image => {
                        content_type.eq_ignore_ascii_case("image/png")
                            || content_type.eq_ignore_ascii_case("image/jpeg")
                    }
                }
            });
        let invalid_url = response
            .final_url
            .as_deref()
            .filter(|value| !value.is_empty())
            .is_some_and(|value| {
                parse_previewable_url(value).is_none_or(|url| {
                    url.origin() != requested.origin() || url.as_str() != requested.as_str()
                })
            });
        if !ok || !accepts_type || invalid_url {
            return Err(Failure::Deterministic);
        }
        let mut body = response.body.ok_or(Failure::Deterministic)?;
        let mut bytes = Vec::new();
        loop {
            let remaining = max_bytes - bytes.len();
            let Some(length) = body
                .read_chunk(&mut bytes, remaining)
                .await
                .map_err(|_| Failure::Transient)?
            else {
                break;
            };
            if length > remaining && mode == Mode::Image {
                return Err(Failure::Deterministic);
            }
            if bytes.len() == max_bytes && mode == Mode::Html {
                break;
            }
            // Image bodies at exactly the cap must reach EOF; any subsequent
            // non-empty chunk is rejected without appending its bytes.
        }
        Ok(bytes)
    }

    async fn fetch_image(
        &self,
        url: Option<&str>,
        budget: ImageBudget,
        generation: u64,
    ) -> ImageOutcome {
        let Some(url) = url.filter(|value| !value.is_empty()) else {
            return ImageOutcome::Absent;
        };
        let Some(url) = parse_previewable_url(url) else {
            return ImageOutcome::Failed(Failure::Deterministic);
        };
        let bytes = match self
            .fetch_bytes(
                privacy_safe_preview_url(&url),
                budget.bytes,
                Mode::Image,
                generation,
            )
            .await
        {
            Ok(bytes) => bytes,
            Err(failure) => return ImageOutcome::Failed(failure),
        };
        let Some(dimensions) = read_image_dimensions(&bytes) else {
            return ImageOutcome::Failed(Failure::Deterministic);
        };
        if !matches!(
            dimensions.format,
            PreviewImageFormat::Png | PreviewImageFormat::Jpeg
        ) || !is_safe_image_dimensions(dimensions.width, dimensions.height)
        {
            return ImageOutcome::Failed(Failure::Deterministic);
        }
        let renderer = self.options.renderer.clone();
        let rendered =
            tokio::task::spawn_blocking(move || renderer.render(&bytes, budget.bounds)).await;
        match rendered {
            Ok(Ok(Some(data_url)))
                if !data_url.is_empty() && data_url.len() <= budget.bounds.data_url_chars =>
            {
                ImageOutcome::Image(data_url)
            }
            _ => ImageOutcome::Failed(Failure::Deterministic),
        }
    }

    async fn fetch_icon(&self, candidates: &[String], generation: u64) -> ImageOutcome {
        let mut attempts = 0;
        for candidate in candidates {
            let Ok(parsed) = Url::parse(candidate) else {
                continue;
            };
            let path = parsed.path().to_ascii_lowercase();
            if path.ends_with(".svg") || path.ends_with(".ico") {
                continue;
            }
            if attempts == 3 {
                break;
            }
            attempts += 1;
            let result = self
                .fetch_image(Some(candidate), ImageBudget::ICON, generation)
                .await;
            if matches!(
                result,
                ImageOutcome::Image(_) | ImageOutcome::Failed(Failure::Transient)
            ) {
                return result;
            }
        }
        if candidates.is_empty() {
            ImageOutcome::Absent
        } else {
            ImageOutcome::Failed(Failure::Deterministic)
        }
    }

    async fn load_preview(&self, url: Url, generation: u64) -> Loaded {
        let bytes = match self
            .fetch_bytes(url.clone(), limits::HTML_BYTES, Mode::Html, generation)
            .await
        {
            Ok(bytes) => bytes,
            Err(failure) => {
                return Loaded {
                    preview: None,
                    failure,
                };
            }
        };
        if !self.is_current(generation) {
            return Loaded::transient();
        }
        let metadata = {
            let decoded = String::from_utf8_lossy(&bytes);
            extract_link_metadata(
                decoded.strip_prefix('\u{FEFF}').unwrap_or(decoded.as_ref()),
                &url,
            )
        };
        drop(bytes);
        let (image, icon) = futures_util::future::join(
            self.fetch_image(
                metadata.image_url.as_deref(),
                ImageBudget::IMAGE,
                generation,
            ),
            self.fetch_icon(&metadata.icon_urls, generation),
        )
        .await;
        if !self.is_current(generation) {
            return Loaded::transient();
        }
        let failure = if image.transient() || icon.transient() {
            Failure::Transient
        } else {
            Failure::Deterministic
        };
        let preview = LinkPreview {
            url: url.into(),
            title: metadata.title.map(|text| native_string(&text)),
            site_name: metadata.site_name.map(|text| native_string(&text)),
            image: image.into_image(),
            icon: icon.into_image(),
        };
        let has_content = preview.title.is_some()
            || preview.site_name.is_some()
            || preview.image.is_some()
            || preview.icon.is_some();
        Loaded {
            preview: has_content.then(|| Arc::new(preview)),
            failure,
        }
    }
}

struct FlightGuard {
    inner: Arc<Inner>,
    key: String,
    id: u64,
}
impl Drop for FlightGuard {
    fn drop(&mut self) {
        let mut state = self.inner.state();
        if state
            .in_flight
            .get(&self.key)
            .is_some_and(|(id, _)| *id == self.id)
        {
            state.in_flight.remove(&self.key);
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Failure {
    Deterministic,
    Transient,
}
struct Loaded {
    preview: Preview,
    failure: Failure,
}
impl Loaded {
    fn transient() -> Self {
        Self {
            preview: None,
            failure: Failure::Transient,
        }
    }
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Html,
    Image,
}
impl Mode {
    fn accept(self) -> &'static str {
        match self {
            Self::Html => "text/html",
            Self::Image => "image/png,image/jpeg",
        }
    }
}
#[derive(Clone, Copy)]
struct ImageBudget {
    bytes: usize,
    bounds: RenditionBounds,
}
impl ImageBudget {
    const IMAGE: Self = Self {
        bytes: limits::IMAGE_BYTES,
        bounds: RenditionBounds {
            width: limits::IMAGE_WIDTH,
            height: limits::IMAGE_HEIGHT,
            data_url_chars: limits::IMAGE_DATA_URL_CHARS,
        },
    };
    const ICON: Self = Self {
        bytes: limits::ICON_BYTES,
        bounds: RenditionBounds {
            width: limits::ICON_WIDTH,
            height: limits::ICON_HEIGHT,
            data_url_chars: limits::ICON_DATA_URL_CHARS,
        },
    };
}
enum ImageOutcome {
    Absent,
    Image(String),
    Failed(Failure),
}
impl ImageOutcome {
    fn transient(&self) -> bool {
        matches!(self, Self::Failed(Failure::Transient))
    }
    fn into_image(self) -> Option<String> {
        if let Self::Image(data_url) = self {
            Some(data_url)
        } else {
            None
        }
    }
}

pub fn is_safe_image_dimensions(width: u32, height: u32) -> bool {
    width > 0
        && height > 0
        && width <= limits::SOURCE_IMAGE_DIMENSION
        && height <= limits::SOURCE_IMAGE_DIMENSION
        && u64::from(width) * u64::from(height) <= limits::SOURCE_IMAGE_PIXELS
}
