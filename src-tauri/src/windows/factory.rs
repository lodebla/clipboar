//! `WindowFactory` over `WebviewWindowBuilder`: creation options, registry wiring, readiness,
//! display layout and the tooltip drag probe.
//!
//! Creation: every window is built hidden from its [`WindowSpec`] with the app document and hash
//! route, the frozen runtime global as an initialization script, HTML5 drag and drop left to the
//! page (Tauri's own drop handler would swallow it on Windows), background throttling disabled,
//! navigation pinned to the window's own document and `window.open` denied. The label and route
//! are registered with the IPC authorizer *before* the native window is built, so the page's
//! first command can never arrive before its identity exists; a failed build unregisters again.
//!
//! Readiness (`WindowEvent::ReadyToShow`): the first `PageLoadEvent::Finished` of the window's
//! own document. Unlike a `ready-to-show` style signal it also fires for a hidden window, which is
//! how the prepared Settings window reports readiness without being shown.
//!
//! `create_*` block for the native window creation. On Windows that must not be called from a
//! synchronous main-thread event handler (WebView2 would deadlock): call it from Tokio tasks.
use crate::registry::{LABEL_TOOLTIP, WindowRegistry};
use crate::windows::displays::{MonitorGeometry, display_layout};
use crate::windows::events::{AppFocusHub, lock};
use crate::windows::handle::{TauriWindowHandle, WindowShared};
use crate::windows::spec::{
    ARMORY, NavigationPolicy, PROFILE_SETUP, SETTINGS, TOOLTIP, WindowSpec,
    profile_setup_background, runtime_init_script,
};
use async_trait::async_trait;
use desktop_contracts::{DesktopError, DesktopResult, TargetLease};
use desktop_services::ports::{DisplayLayout, WindowEvent, WindowFactory, WindowHandle};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::utils::config::BackgroundThrottlingPolicy;
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::window::Color;
use tauri::{
    AppHandle, Manager, Runtime, Theme, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

/// The fixed boolean query the Tooltip drag probe evaluates: whether an item drag started in the
/// Tooltip is active. It reads no clipboard content and returns nothing but a boolean.
const DRAG_PROBE_SCRIPT: &str = r#"Boolean(document.getElementById("clipboard-manager-tooltip-host")?.shadowRoot?.querySelector("[data-clip-drag-active=\"true\"]"))"#;

/// How long the page gets to answer the drag probe before it counts as "no drag".
const DRAG_PROBE_TIMEOUT: Duration = Duration::from_secs(1);

/// A native gesture state supplied by the integrator (the image drag service).
pub type DragProbe = Arc<dyn Fn() -> bool + Send + Sync>;

/// Settings of the factory that are not derived from the app.
#[derive(Clone, Default)]
pub struct WindowFactoryOptions {
    /// Whether the native image drag adapter works on this platform; reported to every page
    /// through the runtime global (the setup window always gets `false`).
    pub image_drag_supported: bool,
    /// True while a native drag started from the Tooltip is running. Optional: the DOM probe
    /// alone covers the gesture's start.
    pub native_drag_active: Option<DragProbe>,
}

/// The first-run setup window and the notification that it closed.
pub struct ProfileSetupWindow {
    /// The visible setup window.
    pub handle: Arc<dyn WindowHandle>,
    /// Resolves when the window is closed or destroyed (immediately if it already was).
    pub closed: tokio::sync::oneshot::Receiver<()>,
}

/// Creates the application's own windows.
pub struct TauriWindowFactory<R: Runtime> {
    app: AppHandle<R>,
    registry: Arc<WindowRegistry>,
    focus: Arc<AppFocusHub>,
    options: WindowFactoryOptions,
}

impl<R: Runtime> TauriWindowFactory<R> {
    /// Creates the factory. `focus` receives the focus event of every window it creates.
    pub fn new(
        app: AppHandle<R>,
        registry: Arc<WindowRegistry>,
        focus: Arc<AppFocusHub>,
        options: WindowFactoryOptions,
    ) -> Self {
        Self {
            app,
            registry,
            focus,
            options,
        }
    }

    /// Creates and shows the first-run setup window (620x720, fixed, system-theme background).
    /// It is not part of the port: only the shell's first-run flow uses it. It is built hidden,
    /// given the theme background so it never flashes white, then shown and focused.
    pub fn create_profile_setup(&self) -> DesktopResult<ProfileSetupWindow> {
        let handle = self.create(&PROFILE_SETUP, false)?;
        let (sender, closed) = tokio::sync::oneshot::channel();
        let sender = Mutex::new(Some(sender));
        handle.on(
            WindowEvent::Closed,
            Arc::new(move || {
                if let Some(sender) = lock(&sender).take() {
                    let _ = sender.send(());
                }
            }),
        );
        let theme = handle.window().theme().unwrap_or(Theme::Light);
        let _ = handle
            .window()
            .set_background_color(Some(profile_setup_background(theme)));
        handle.show();
        handle.focus();
        Ok(ProfileSetupWindow {
            handle: Arc::new(handle),
            closed,
        })
    }

    fn surface(&self, spec: &WindowSpec) -> DesktopResult<Arc<dyn WindowHandle>> {
        Ok(Arc::new(
            self.create(spec, self.options.image_drag_supported)?,
        ))
    }

    /// The dev server the app is served from, in development builds only.
    fn dev_url(&self) -> Option<Url> {
        if tauri::is_dev() {
            self.app.config().build.dev_url.clone()
        } else {
            None
        }
    }

    fn create(
        &self,
        spec: &WindowSpec,
        image_drag_supported: bool,
    ) -> DesktopResult<TauriWindowHandle<R>> {
        // Registering over a live window would replace its identity and a failed build would then
        // remove it: refuse before touching the registry.
        if self.app.get_webview_window(spec.label).is_some() {
            return Err(DesktopError::new("WINDOW_ALREADY_EXISTS", spec.label));
        }
        let policy = NavigationPolicy::for_document(spec.document(), self.dev_url().as_ref());
        let generation = self.registry.register(spec.label, spec.route);
        let shared = Arc::new(WindowShared::new(
            spec.label,
            generation,
            Arc::clone(&self.registry),
        ));
        let built = self
            .builder(spec, image_drag_supported, policy, &shared)
            .build();
        let window = match built {
            Ok(window) => window,
            Err(error) => {
                self.registry.unregister(spec.label, generation);
                return Err(DesktopError::new(
                    "WINDOW_CREATE_FAILED",
                    error.to_string(),
                ));
            }
        };
        shared.start_event_worker(Arc::clone(&self.focus));
        let events = Arc::clone(&shared);
        window.on_window_event(move |event| events.queue_native_event(event));
        Ok(TauriWindowHandle::new(window, shared))
    }

    fn builder(
        &self,
        spec: &WindowSpec,
        image_drag_supported: bool,
        policy: NavigationPolicy,
        shared: &Arc<WindowShared>,
    ) -> WebviewWindowBuilder<'_, R, AppHandle<R>> {
        let page_policy = policy.clone();
        let page_shared = Arc::clone(shared);
        let mut builder = WebviewWindowBuilder::new(
            &self.app,
            spec.label,
            WebviewUrl::App(PathBuf::from(spec.route)),
        )
        .title(spec.title)
        .inner_size(spec.inner_size.0, spec.inner_size.1)
        .visible(false)
        .focused(spec.focused)
        .decorations(spec.decorations)
        .resizable(spec.resizable)
        .always_on_top(spec.always_on_top)
        .skip_taskbar(spec.skip_taskbar)
        .transparent(spec.transparent)
        .shadow(spec.shadow)
        .initialization_script(runtime_init_script(image_drag_supported))
        .disable_drag_drop_handler()
        .background_throttling(BackgroundThrottlingPolicy::Disabled)
        .on_navigation(move |url| policy.allows(url))
        .on_new_window(|_url, _features| NewWindowResponse::Deny)
        .on_page_load(move |_window, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) && page_policy.allows(payload.url())
            {
                page_shared.queue_page_ready();
            }
        });
        if let Some((width, height)) = spec.min_inner_size {
            builder = builder.min_inner_size(width, height);
        }
        if let Some(Color(red, green, blue, alpha)) = spec.background {
            builder = builder.background_color(Color(red, green, blue, alpha));
        }
        if spec.center {
            builder = builder.center();
        }
        builder
    }
}

/// Asks the Tooltip page whether an item drag is active. Any failure (no response in time, the
/// script cannot run, a non-boolean answer) counts as "no drag".
async fn dom_drag_active<R: Runtime>(window: &WebviewWindow<R>) -> bool {
    let (sender, receiver) = tokio::sync::oneshot::channel::<bool>();
    let sender = Mutex::new(Some(sender));
    let scheduled = window.eval_with_callback(DRAG_PROBE_SCRIPT, move |answer| {
        if let Some(sender) = lock(&sender).take() {
            let _ = sender.send(serde_json::from_str::<bool>(answer.trim()).unwrap_or(false));
        }
    });
    if scheduled.is_err() {
        return false;
    }
    matches!(
        tokio::time::timeout(DRAG_PROBE_TIMEOUT, receiver).await,
        Ok(Ok(true))
    )
}

#[async_trait]
impl<R: Runtime> WindowFactory for TauriWindowFactory<R> {
    fn create_tooltip(&self) -> DesktopResult<Arc<dyn WindowHandle>> {
        self.surface(&TOOLTIP)
    }

    fn create_armory(&self) -> DesktopResult<Arc<dyn WindowHandle>> {
        self.surface(&ARMORY)
    }

    fn create_settings(&self) -> DesktopResult<Arc<dyn WindowHandle>> {
        self.surface(&SETTINGS)
    }

    /// Monitors come straight from the OS each call (displays change while the app runs). If the
    /// monitor list cannot be read the layout is empty and the controllers fall back themselves.
    fn displays(&self, lease: Option<&TargetLease>) -> DisplayLayout {
        let monitors: Vec<MonitorGeometry> = self
            .app
            .available_monitors()
            .map(|monitors| monitors.iter().map(MonitorGeometry::from).collect())
            .unwrap_or_default();
        let cursor = self
            .app
            .cursor_position()
            .ok()
            .map(|position| (position.x, position.y));
        display_layout(&monitors, cursor, lease)
    }

    /// True while a native drag from the Tooltip runs, or while the Tooltip page reports an
    /// item drag gesture (the fixed `[data-clip-drag-active="true"]` probe). The page probe is
    /// asynchronous (callback plus a one second timeout), so no thread waits for the webview.
    async fn tooltip_drag_active(&self) -> bool {
        if self
            .options
            .native_drag_active
            .as_ref()
            .is_some_and(|probe| probe())
        {
            return true;
        }
        match self.app.get_webview_window(LABEL_TOOLTIP) {
            Some(window) => dom_drag_active(&window).await,
            None => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::registry::{LABEL_ARMORY, LABEL_PROFILE_SETUP, LABEL_SETTINGS};
    use desktop_contracts::Surface;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tauri::test::{MockRuntime, mock_builder, mock_context, noop_assets};

    struct Fixture {
        // Keeps the mock runtime alive for the handle's lifetime.
        _app: tauri::App<MockRuntime>,
        registry: Arc<WindowRegistry>,
        factory: TauriWindowFactory<MockRuntime>,
    }

    fn fixture(options: WindowFactoryOptions) -> Fixture {
        let app = mock_builder()
            .build(mock_context(noop_assets()))
            .expect("mock app");
        let registry = Arc::new(WindowRegistry::new());
        let factory = TauriWindowFactory::new(
            app.handle().clone(),
            Arc::clone(&registry),
            Arc::new(AppFocusHub::default()),
            options,
        );
        Fixture {
            _app: app,
            registry,
            factory,
        }
    }

    // Registration happens as part of creation: label, surface and route per window.
    #[test]
    fn each_window_is_registered_with_its_surface_and_route() {
        let fixture = fixture(WindowFactoryOptions::default());
        fixture.factory.create_tooltip().expect("tooltip");
        fixture.factory.create_armory().expect("armory");
        fixture.factory.create_settings().expect("settings");
        let expected = [
            (LABEL_TOOLTIP, Surface::Tooltip, "tooltip.html#/tooltip"),
            (LABEL_ARMORY, Surface::Armory, "armory.html#/armory"),
            (
                LABEL_SETTINGS,
                Surface::Settings,
                "settings.html#/desktop-settings",
            ),
        ];
        for (label, surface, route) in expected {
            let identity = fixture.registry.identity(label).expect(label);
            assert_eq!(identity.surface, surface, "{label}");
            assert_eq!(identity.route, route, "{label}");
            assert!(identity.generation > 0);
        }
        assert_eq!(
            fixture.registry.broadcast_labels(),
            ["armory", "settings", "tooltip"]
        );
    }

    #[test]
    fn the_native_windows_exist_under_the_fixed_labels_and_load_their_routes() {
        let fixture = fixture(WindowFactoryOptions::default());
        fixture.factory.create_tooltip().expect("tooltip");
        let window = fixture
            ._app
            .get_webview_window(LABEL_TOOLTIP)
            .expect("native tooltip window");
        assert!(window.url().expect("url").as_str().ends_with("/tooltip.html#/tooltip"));
    }

    #[test]
    fn a_live_label_is_never_replaced_or_unregistered_by_a_second_create() {
        let fixture = fixture(WindowFactoryOptions::default());
        let first = fixture.factory.create_settings().expect("settings");
        let generation = fixture
            .registry
            .identity(LABEL_SETTINGS)
            .expect("registered")
            .generation;
        let error = fixture
            .factory
            .create_settings()
            .err()
            .expect("second create is refused");
        assert_eq!(error.code, "WINDOW_ALREADY_EXISTS");
        assert_eq!(
            fixture
                .registry
                .identity(LABEL_SETTINGS)
                .map(|identity| identity.generation),
            Some(generation)
        );
        assert!(!first.is_destroyed());
    }

    #[test]
    fn destroying_a_window_unregisters_it_and_fires_closed_once() {
        let fixture = fixture(WindowFactoryOptions::default());
        let handle = fixture.factory.create_armory().expect("armory");
        let closed = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&closed);
        handle.on(
            WindowEvent::Closed,
            Arc::new(move || {
                counter.fetch_add(1, Ordering::SeqCst);
            }),
        );
        handle.destroy();
        handle.destroy();
        assert!(handle.is_destroyed());
        assert_eq!(closed.load(Ordering::SeqCst), 1);
        assert_eq!(fixture.registry.identity(LABEL_ARMORY), None);
    }

    #[test]
    fn the_setup_window_is_registered_shown_and_reports_its_close() {
        let fixture = fixture(WindowFactoryOptions::default());
        let mut setup = fixture.factory.create_profile_setup().expect("setup");
        let identity = fixture
            .registry
            .identity(LABEL_PROFILE_SETUP)
            .expect("registered");
        assert_eq!(identity.surface, Surface::ProfileSetup);
        assert_eq!(identity.route, "first-run.html#/first-run");
        assert!(setup.handle.is_visible());
        assert!(setup.closed.try_recv().is_err());
        setup.handle.destroy();
        assert!(setup.closed.try_recv().is_ok());
        assert_eq!(fixture.registry.identity(LABEL_PROFILE_SETUP), None);
    }

    #[test]
    fn the_drag_probe_is_a_fixed_boolean_query() {
        assert_eq!(
            DRAG_PROBE_SCRIPT,
            "Boolean(document.getElementById(\"clipboard-manager-tooltip-host\")?.shadowRoot?.querySelector(\"[data-clip-drag-active=\\\"true\\\"]\"))"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_native_drag_counts_without_asking_the_page() {
        let fixture = fixture(WindowFactoryOptions {
            image_drag_supported: true,
            native_drag_active: Some(Arc::new(|| true)),
        });
        assert!(fixture.factory.tooltip_drag_active().await);
    }

    #[tokio::test(start_paused = true)]
    async fn no_tooltip_window_and_no_native_drag_is_no_drag() {
        let fixture = fixture(WindowFactoryOptions {
            image_drag_supported: false,
            native_drag_active: Some(Arc::new(|| false)),
        });
        assert!(!fixture.factory.tooltip_drag_active().await);
    }

    #[tokio::test(start_paused = true)]
    async fn an_unanswered_page_probe_times_out_as_no_drag() {
        let fixture = fixture(WindowFactoryOptions::default());
        fixture.factory.create_tooltip().expect("tooltip");
        // The mock webview never calls the evaluation callback back.
        assert!(!fixture.factory.tooltip_drag_active().await);
    }
}
