//! The Tauri side of the OCR window seam: builds the hidden `ocr-runtime` webview window.
//!
//! This is the only OCR code that talks to a native webview, so it is kept thin and everything
//! decidable without one (page lifecycle, navigation policy) is a pure function with unit tests.
//!
//! **Needs runtime verification** on every target (no webview runs in this repo's CI): the page
//! reports `Finished` through `on_page_load`, `eval` reaches a hidden page, the worker, wasm core
//! and models load from the app protocol on WebView2/WebKitGTK/WKWebView, hidden-page timer
//! throttling keeps the 20 s heartbeat inside the 120 s watchdog, `on_navigation` is consulted for
//! the initial document, and a destroyed window's label is free again once `Destroyed` was
//! observed (which [`TauriOcrHost::open`] waits for before re-creating the window).
use super::window::{LostCallback, OcrWindow, OcrWindowHost, WindowError};
use crate::registry::{LABEL_OCR_RUNTIME, WindowRegistry};
use crate::windows::NavigationPolicy;
use async_trait::async_trait;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tokio::sync::{oneshot, watch};
use tokio::time::timeout;

/// The document the hidden window loads: the `ocr` entry of the desktop UI build (`ocr.html`).
pub const OCR_ROUTE: &str = "ocr.html";

/// The URL path of [`OCR_ROUTE`] inside the app origin.
const RUNTIME_PATH: &str = "/ocr.html";

/// Longest wait for the previous window's `Destroyed` event before building the next one anyway.
const PREVIOUS_WINDOW_TIMEOUT: Duration = Duration::from_secs(5);

/// How far the page got, written by the Tauri hooks and read by [`TauriOcrWindow::loaded`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PageState {
    Loading,
    Loaded,
    Destroyed,
}

/// `Loading -> Loaded`; a destroyed window never becomes loaded.
fn mark_loaded(state: &watch::Sender<PageState>) {
    state.send_if_modified(|current| {
        let loading = *current == PageState::Loading;
        if loading {
            *current = PageState::Loaded;
        }
        loading
    });
}

fn mark_destroyed(state: &watch::Sender<PageState>) {
    state.send_replace(PageState::Destroyed);
}

/// Whether `url` is the OCR document on an app origin or the explicitly configured dev-server
/// origin. The shared window policy restricts each origin to this document; credentials are
/// refused as well.
fn is_runtime_url(url: &Url, policy: &NavigationPolicy) -> bool {
    url.path() == RUNTIME_PATH
        && url.username().is_empty()
        && url.password().is_none()
        && policy.allows(url)
}

fn runtime_navigation_policy(dev_url: Option<&Url>) -> NavigationPolicy {
    NavigationPolicy::for_document(OCR_ROUTE, dev_url)
}

/// Creates the hidden `ocr-runtime` window through Tauri.
pub struct TauriOcrHost {
    inner: Arc<HostInner>,
}

struct HostInner {
    app: AppHandle,
    registry: Arc<WindowRegistry>,
    /// Lifecycle of the most recently created window, so the next window is built only after the
    /// previous one is really gone (its label is reusable only then).
    previous: Mutex<Option<watch::Receiver<PageState>>>,
}

impl TauriOcrHost {
    /// A host that registers its windows in `registry` and builds them on `app`.
    pub fn new(app: AppHandle, registry: Arc<WindowRegistry>) -> Self {
        Self {
            inner: Arc::new(HostInner {
                app,
                registry,
                previous: Mutex::new(None),
            }),
        }
    }

    async fn wait_for_previous_window(&self) {
        let previous = self.inner.previous.lock().unwrap_or_else(PoisonError::into_inner).clone();
        if let Some(mut state) = previous {
            let _ = timeout(PREVIOUS_WINDOW_TIMEOUT, state.wait_for(|state| *state == PageState::Destroyed)).await;
        }
    }
}

#[async_trait]
impl OcrWindowHost for TauriOcrHost {
    async fn open(&self, lost: LostCallback) -> Result<Arc<dyn OcrWindow>, WindowError> {
        self.wait_for_previous_window().await;
        let inner = self.inner.clone();
        let (created, receiver) = oneshot::channel();
        // Building blocks until the main thread has made the window, so it runs off the async
        // workers. The blocking task owns the window until the caller has taken it: if this future
        // is dropped first, the task destroys the window itself instead of orphaning it under the
        // fixed label.
        tokio::task::spawn_blocking(move || {
            let outcome = inner.create(lost);
            if let Err(Ok(orphan)) = created.send(outcome) {
                orphan.destroy();
            }
        });
        match receiver.await {
            Ok(Ok(window)) => Ok(Arc::new(window)),
            Ok(Err(error)) => Err(error),
            Err(_) => Err(WindowError("The OCR runtime window could not be created")),
        }
    }
}

impl HostInner {
    fn create(&self, lost: LostCallback) -> Result<TauriOcrWindow, WindowError> {
        let generation = self.registry.register(LABEL_OCR_RUNTIME, OCR_ROUTE);
        let (sender, state) = watch::channel(PageState::Loading);
        let sender = Arc::new(sender);
        let window = match build_window(&self.app, sender.clone()) {
            Ok(window) => window,
            Err(_) => {
                self.registry.unregister(LABEL_OCR_RUNTIME, generation);
                return Err(WindowError("The OCR runtime window could not be created"));
            }
        };
        let registry = self.registry.clone();
        window.on_window_event(move |event| {
            if matches!(event, WindowEvent::Destroyed) {
                registry.unregister(LABEL_OCR_RUNTIME, generation);
                mark_destroyed(&sender);
                lost(generation);
            }
        });
        *self.previous.lock().unwrap_or_else(PoisonError::into_inner) = Some(state.clone());
        Ok(TauriOcrWindow {
            generation,
            window,
            state,
            registry: self.registry.clone(),
        })
    }
}

/// A hidden, unfocusable window with no chrome. It never shows: the page is a worker host, not UI.
fn build_window(app: &AppHandle, state: Arc<watch::Sender<PageState>>) -> tauri::Result<WebviewWindow> {
    let dev_url = if tauri::is_dev() {
        app.config().build.dev_url.clone()
    } else {
        None
    };
    let navigation_policy = runtime_navigation_policy(dev_url.as_ref());
    let page_load_policy = navigation_policy.clone();
    WebviewWindowBuilder::new(app, LABEL_OCR_RUNTIME, WebviewUrl::App(OCR_ROUTE.into()))
        .title("ClipBoard Manager OCR")
        .visible(false)
        .decorations(false)
        .shadow(false)
        .skip_taskbar(true)
        .focusable(false)
        .focused(false)
        .resizable(false)
        .minimizable(false)
        .maximizable(false)
        .on_navigation(move |url| is_runtime_url(url, &navigation_policy))
        .on_page_load(move |_window, payload| {
            if payload.event() == PageLoadEvent::Finished
                && is_runtime_url(payload.url(), &page_load_policy)
            {
                mark_loaded(&state);
            }
        })
        .build()
}

struct TauriOcrWindow {
    generation: u64,
    window: WebviewWindow,
    state: watch::Receiver<PageState>,
    registry: Arc<WindowRegistry>,
}

#[async_trait]
impl OcrWindow for TauriOcrWindow {
    fn generation(&self) -> u64 {
        self.generation
    }

    async fn loaded(&self) -> Result<(), WindowError> {
        let mut state = self.state.clone();
        match state.wait_for(|state| *state != PageState::Loading).await.map(|state| *state) {
            Ok(PageState::Loaded) => Ok(()),
            _ => Err(WindowError("The OCR runtime window closed before it loaded")),
        }
    }

    fn eval(&self, script: String) -> Result<(), WindowError> {
        self.window
            .eval(script)
            .map_err(|_| WindowError("The OCR runtime page rejected the script"))
    }

    fn destroy(&self) {
        // Drop the identity first: from here on the old page's `ocr_complete` calls are refused
        // even while the native window is still closing.
        self.registry.unregister(LABEL_OCR_RUNTIME, self.generation);
        // Fails only when the window is already gone, which is the goal.
        let _ = self.window.destroy();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(text: &str) -> Url {
        Url::parse(text).expect("test URL")
    }

    // Navigation policy: only the app's OCR document, or that same document on the
    // configured dev origin.
    #[test]
    fn accepts_the_ocr_document_on_every_app_origin() {
        let policy = runtime_navigation_policy(None);
        assert!(is_runtime_url(
            &url("tauri://localhost/ocr.html"),
            &policy
        ));
        assert!(is_runtime_url(
            &url("http://tauri.localhost/ocr.html"),
            &policy
        ));
        assert!(is_runtime_url(
            &url("https://tauri.localhost/ocr.html"),
            &policy
        ));
        assert!(is_runtime_url(
            &url("tauri://localhost/ocr.html?x=1#frag"),
            &policy
        ));
    }

    #[test]
    fn accepts_the_ocr_document_on_the_configured_dev_origin() {
        let dev_url = url("http://127.0.0.1:9000");
        let policy = runtime_navigation_policy(Some(&dev_url));
        assert!(is_runtime_url(
            &url("http://127.0.0.1:9000/ocr.html"),
            &policy
        ));
        assert!(is_runtime_url(
            &url("http://127.0.0.1:9000/ocr.html?x=1#frag"),
            &policy
        ));
    }

    #[test]
    fn refuses_other_documents_and_origins() {
        let policy = runtime_navigation_policy(None);
        for refused in [
            "tauri://localhost/index.html",
            "tauri://localhost/ocr.html/extra",
            "tauri://localhost/ocr/worker.min.js",
            "tauri://localhost/",
            "https://example.com/ocr.html",
            "http://localhost/ocr.html",
            "http://127.0.0.1:9000/ocr.html",
            "http://tauri.localhost:8080/ocr.html",
            "https://tauri.localhost.evil.example/ocr.html",
            "https://user:pw@tauri.localhost/ocr.html",
            "ftp://tauri.localhost/ocr.html",
            "file:///ocr.html",
            "about:blank",
            "data:text/html,<script>alert(1)</script>",
            "blob:tauri://localhost/00000000-0000-0000-0000-000000000000",
        ] {
            assert!(!is_runtime_url(&url(refused), &policy), "{refused}");
        }
    }

    #[test]
    fn configured_dev_origin_allows_only_its_ocr_document_without_credentials() {
        let dev_url = url("http://127.0.0.1:9000");
        let policy = runtime_navigation_policy(Some(&dev_url));
        for refused in [
            "http://127.0.0.1:9000/index.html",
            "http://127.0.0.1:9000/ocr.html/extra",
            "http://127.0.0.1:9000/ocr/worker.min.js",
            "http://127.0.0.1:9001/ocr.html",
            "http://localhost:9000/ocr.html",
            "https://127.0.0.1:9000/ocr.html",
            "http://user:pw@127.0.0.1:9000/ocr.html",
        ] {
            assert!(!is_runtime_url(&url(refused), &policy), "{refused}");
        }
    }

    #[test]
    fn route_and_path_name_the_same_document() {
        assert_eq!(RUNTIME_PATH, format!("/{OCR_ROUTE}"));
    }

    // Page lifecycle: loading -> loaded, and destruction is final.
    #[test]
    fn page_state_moves_from_loading_to_loaded_once() {
        let (sender, receiver) = watch::channel(PageState::Loading);
        mark_loaded(&sender);
        assert_eq!(*receiver.borrow(), PageState::Loaded);
        mark_loaded(&sender);
        assert_eq!(*receiver.borrow(), PageState::Loaded);
    }

    #[test]
    fn a_destroyed_page_never_becomes_loaded() {
        let (sender, receiver) = watch::channel(PageState::Loading);
        mark_destroyed(&sender);
        mark_loaded(&sender);
        assert_eq!(*receiver.borrow(), PageState::Destroyed);
    }

    #[test]
    fn destroying_works_without_any_receiver() {
        let (sender, receiver) = watch::channel(PageState::Loaded);
        drop(receiver);
        mark_destroyed(&sender);
        assert_eq!(*sender.borrow(), PageState::Destroyed);
    }

    #[tokio::test(start_paused = true)]
    async fn waiters_resolve_on_load_or_destruction() {
        let (sender, receiver) = watch::channel(PageState::Loading);
        let mut loaded = receiver.clone();
        let waiter = tokio::spawn(async move {
            loaded
                .wait_for(|state| *state != PageState::Loading)
                .await
                .map(|state| *state)
                .ok()
        });
        tokio::task::yield_now().await;
        mark_loaded(&sender);
        assert_eq!(waiter.await.expect("waiter task"), Some(PageState::Loaded));

        let mut destroyed = receiver.clone();
        let waiter = tokio::spawn(async move {
            destroyed
                .wait_for(|state| *state == PageState::Destroyed)
                .await
                .map(|state| *state)
                .ok()
        });
        tokio::task::yield_now().await;
        mark_destroyed(&sender);
        assert_eq!(waiter.await.expect("waiter task"), Some(PageState::Destroyed));
    }
}
