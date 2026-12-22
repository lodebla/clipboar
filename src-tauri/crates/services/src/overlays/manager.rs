//! The overlay component: owns the Tooltip, Armory and Settings window controllers
//! and is the application's [`OverlayUi`] (what the paste runtime drives) and
//! [`OverlayController`] (what the renderer drives).
//!
//! Ports the `overlays` component, `overlayController`, `dismissOverlay`,
//! `announceOverlay`, `openOverlay`, `overlayToggle` and the Settings request memory
//! of `src-electron/runtime/app-runtime.ts`.
//!
//! Wiring order: [`OverlayManager::new`], then the paste service attaches its runtime
//! ([`OverlayManager::attach_paste_runtime`]), then [`OverlayManager::start`] creates the
//! hidden Tooltip and Armory windows, and [`OverlayManager::prepare_settings`] prepares
//! Settings once every other component is up.
use super::armory::{ArmoryWindowController, ArmoryWindowDeps};
use super::lock;
use super::settings_window::{
    FocusListener, SettingsFocus, SettingsWindowController, SettingsWindowDeps,
};
use super::tooltip::{DEFAULT_BOUNDS_SAVE_DELAY, TooltipWindowController, TooltipWindowDeps};
use crate::controllers::{ControllerResult, OverlayController};
use crate::deps::{SettingsHooks, SettingsView, Subscription};
use crate::dto::OverlaySurface;
use crate::hub::Hub;
use crate::ports::{Callback, SystemShell, WindowFactory};
use async_trait::async_trait;
use desktop_contracts::validation::slice_utf16;
use desktop_contracts::{
    DesktopError, DesktopResult, OverlayState, OverlayTargetSummary, TargetLease,
};
use desktop_platform::clipboard::now_ms;
use desktop_platform::paste::{
    AdapterReadiness, OverlaySource, OverlayToggle, OverlayUi, PasteRuntime, PasteWarmup,
};
use serde_json::json;
use std::sync::{Arc, Mutex, Weak};
use tokio::runtime::Handle;

/// Longest target label announced to renderers (UTF-16 units).
const MAX_LABEL_LENGTH: usize = 80;
/// Label of a target whose executable name is unknown.
const UNNAMED_TARGET_LABEL: &str = "Finestra attiva";

/// Observer of the Settings window's focus (the global shortcuts are suspended while
/// the user edits them). Invoked from native threads: implementations must not block.
pub trait SettingsFocusObserver: Send + Sync {
    /// Settings gained or lost keyboard focus, or was closed ([`SettingsFocus::Lost`]).
    fn settings_focus_changed(&self, focus: SettingsFocus);
}

/// Collaborators of [`OverlayManager`].
pub struct OverlayManagerDeps {
    /// Creates the three windows and reports the displays.
    pub windows: Arc<dyn WindowFactory>,
    /// Placement settings and persisted Tooltip geometry.
    pub settings: Arc<dyn SettingsView>,
    /// Source of the "an application window gained focus" notification.
    pub shell: Arc<dyn SystemShell>,
    /// Overlay state announcements and diagnostics.
    pub hub: Arc<Hub>,
    /// Runtime native callbacks spawn their work on.
    pub runtime: Handle,
}

#[derive(Default)]
struct ManagerState {
    /// The controllers exist (between `start` and `stop`).
    running: bool,
    /// A Settings request arrived before the controllers existed.
    settings_requested: bool,
    app_focus_registered: bool,
}

/// The two overlay toggles, built once the paste runtime (and its coordinator) exists.
struct Toggles {
    tooltip: OverlayToggle,
    armory: OverlayToggle,
}

/// Tooltip, Quick Armory and Settings windows behind one lifecycle.
pub struct OverlayManager {
    me: Weak<OverlayManager>,
    tooltip: TooltipWindowController,
    armory: ArmoryWindowController,
    settings_window: SettingsWindowController,
    shell: Arc<dyn SystemShell>,
    hub: Arc<Hub>,
    state: Mutex<ManagerState>,
    paste: Mutex<Weak<PasteRuntime>>,
    toggles: Mutex<Option<Arc<Toggles>>>,
    focus_observer: Arc<Mutex<Option<Arc<dyn SettingsFocusObserver>>>>,
}

fn surface_of(source: OverlaySource) -> OverlaySurface {
    match source {
        OverlaySource::Tooltip => OverlaySurface::Tooltip,
        OverlaySource::QuickArmory => OverlaySurface::QuickArmory,
    }
}

fn source_of(surface: OverlaySurface) -> OverlaySource {
    match surface {
        OverlaySurface::Tooltip => OverlaySource::Tooltip,
        OverlaySurface::QuickArmory => OverlaySource::QuickArmory,
    }
}

/// What a renderer may learn about a captured target: a bounded label, never a title.
fn summarize_target(lease: &TargetLease, suggested_ids: Vec<String>) -> OverlayTargetSummary {
    let label = lease
        .executable_name
        .as_deref()
        .and_then(|executable| executable.rsplit(['/', '\\']).next())
        .filter(|label| !desktop_contracts::trim_js(label).is_empty())
        .unwrap_or(UNNAMED_TARGET_LABEL);
    OverlayTargetSummary {
        label: slice_utf16(label, MAX_LABEL_LENGTH),
        adapter: lease.adapter.clone(),
        captured_at: lease.captured_at,
        suggested_ids,
    }
}

fn warmup_label(warmup: PasteWarmup) -> &'static str {
    match warmup {
        PasteWarmup::Starting => "starting",
        PasteWarmup::ReadyNextOpen => "ready-next-open",
    }
}

impl OverlayManager {
    /// The component, with its controllers constructed but no window created yet.
    pub fn new(deps: OverlayManagerDeps) -> Arc<Self> {
        let OverlayManagerDeps {
            windows,
            settings,
            shell,
            hub,
            runtime,
        } = deps;
        let focus_observer: Arc<Mutex<Option<Arc<dyn SettingsFocusObserver>>>> =
            Arc::new(Mutex::new(None));
        Arc::new_cyclic(|me: &Weak<OverlayManager>| {
            let hidden = |source: OverlaySource| -> Callback {
                let me = me.clone();
                let runtime = runtime.clone();
                Arc::new(move || {
                    let me = me.clone();
                    runtime.spawn(async move {
                        if let Some(manager) = me.upgrade() {
                            manager.announce(source);
                        }
                    });
                })
            };
            let on_focus: FocusListener = {
                let slot = focus_observer.clone();
                Arc::new(move |focus| {
                    let observer = lock(&slot).clone();
                    if let Some(observer) = observer {
                        observer.settings_focus_changed(focus);
                    }
                })
            };
            Self {
                me: me.clone(),
                tooltip: TooltipWindowController::new(TooltipWindowDeps {
                    windows: windows.clone(),
                    settings: settings.clone(),
                    runtime: runtime.clone(),
                    on_hidden: Some(hidden(OverlaySource::Tooltip)),
                    bounds_save_delay: DEFAULT_BOUNDS_SAVE_DELAY,
                }),
                armory: ArmoryWindowController::new(ArmoryWindowDeps {
                    windows: windows.clone(),
                    settings,
                    on_hidden: Some(hidden(OverlaySource::QuickArmory)),
                }),
                settings_window: SettingsWindowController::new(SettingsWindowDeps {
                    windows,
                    runtime,
                    on_focus: Some(on_focus),
                }),
                shell,
                hub,
                state: Mutex::new(ManagerState::default()),
                paste: Mutex::new(Weak::new()),
                toggles: Mutex::new(None),
                focus_observer,
            }
        })
    }

    pub(crate) fn track_suggestions(&self, settings: &dyn SettingsHooks) -> Subscription {
        let me = self.me.clone();
        settings.subscribe_changes(Arc::new(move |next, previous| {
            if next.contextual_ranking == previous.contextual_ranking
                && (!next.contextual_ranking
                    || (next.watcher_paused == previous.watcher_paused
                        && next.auto_paste_enabled == previous.auto_paste_enabled
                        && next.ignored_apps == previous.ignored_apps))
            {
                return;
            }
            if let Some(manager) = me.upgrade() {
                manager.hub.ranking.configure(next);
                for source in [OverlaySource::Tooltip, OverlaySource::QuickArmory] {
                    if manager.visible(source) {
                        manager.announce(source);
                    }
                }
            }
        }))
    }

    /// Links the paste runtime: its coordinator supplies leases and warm-up state, its
    /// `restore_focus` hands focus back on dismissal, and the two shortcut toggles are
    /// built on its coordinator. The manager keeps only a weak reference.
    pub fn attach_paste_runtime(&self, runtime: &Arc<PasteRuntime>) {
        *lock(&self.paste) = Arc::downgrade(runtime);
        let dismissal: Arc<dyn OverlayUi> = Arc::new(DismissalUi {
            manager: self.me.clone(),
        });
        let toggle = |source| {
            OverlayToggle::new(source, runtime.coordinator.clone(), dismissal.clone())
        };
        *lock(&self.toggles) = Some(Arc::new(Toggles {
            tooltip: toggle(OverlaySource::Tooltip),
            armory: toggle(OverlaySource::QuickArmory),
        }));
    }

    /// Installs (or clears) the observer of Settings focus transitions. Attaching it
    /// while Settings already owns focus reports [`SettingsFocus::Gained`] immediately.
    pub fn set_settings_focus_observer(&self, observer: Option<Arc<dyn SettingsFocusObserver>>) {
        let attached = observer.is_some();
        *lock(&self.focus_observer) = observer;
        if attached {
            self.settings_window.check_focus();
        }
    }

    /// Creates the hidden Tooltip and Armory windows, starts listening for application
    /// focus (Settings focus detection) and opens Settings when a request was waiting.
    pub fn start(&self) -> DesktopResult<()> {
        self.tooltip.start()?;
        self.armory.start()?;
        let register_focus = {
            let mut state = lock(&self.state);
            !std::mem::replace(&mut state.app_focus_registered, true)
        };
        if register_focus {
            let me = self.me.clone();
            self.shell.on_app_focus(Arc::new(move || {
                if let Some(manager) = me.upgrade() {
                    manager.settings_window.check_focus();
                }
            }));
        }
        let open_settings = {
            let mut state = lock(&self.state);
            state.running = true;
            std::mem::take(&mut state.settings_requested)
        };
        if open_settings {
            self.settings_window.open();
        }
        Ok(())
    }

    /// Prepares the hidden Settings window once every other component is running, so the
    /// Settings renderer initializes without blocking visible startup UI.
    pub fn prepare_settings(&self) {
        if lock(&self.state).running {
            self.settings_window.prepare();
        }
    }

    /// Destroys the windows in reverse start order. Terminal: the manager is not restarted.
    pub fn stop(&self) {
        lock(&self.state).running = false;
        self.armory.dispose();
        self.tooltip.dispose();
        self.settings_window.dispose();
    }

    /// Opens Settings, or remembers the request until the controllers exist (a second
    /// launch during startup must not be dropped).
    pub fn request_settings(&self) {
        let open_now = {
            let mut state = lock(&self.state);
            if !state.running {
                state.settings_requested = true;
            }
            state.running
        };
        if open_now {
            self.settings_window.open();
        }
    }

    /// Shortcut/tray entry point: the coordinator captures the target before the overlay
    /// can take focus. Without a paste runtime the overlay still opens. A failure is a
    /// diagnostic, never an error for the caller.
    pub async fn open(&self, source: OverlaySource) {
        let result = match self.paste_runtime() {
            Some(runtime) => runtime.open(source).await,
            None => self.show_overlay(source).await,
        };
        if result.is_err() {
            self.record_open_failure(source);
        }
    }

    /// Shortcut entry point: opens a hidden overlay, dismisses a visible one, and treats a
    /// second press within 500 ms of an opening press as "cancel the open".
    pub async fn toggle(&self, source: OverlaySource) {
        if self.toggle_at(source, now_ms()).await.is_err() {
            self.record_open_failure(source);
        }
    }

    /// [`toggle`](Self::toggle) with an explicit clock reading (milliseconds).
    pub async fn toggle_at(&self, source: OverlaySource, now: u64) -> DesktopResult<()> {
        let toggles = lock(&self.toggles).clone().ok_or_else(|| {
            DesktopError::new("OVERLAY_UNAVAILABLE", "The paste runtime is not attached")
        })?;
        match source {
            OverlaySource::Tooltip => toggles.tooltip.toggle_at(now).await,
            OverlaySource::QuickArmory => toggles.armory.toggle_at(now).await,
        }
    }

    /// The state a renderer sees for `surface`: visibility, captured target, warm-up.
    pub fn overlay_state(&self, surface: OverlaySurface) -> OverlayState {
        let source = source_of(surface);
        let runtime = self.paste_runtime();
        let lease = runtime
            .as_ref()
            .and_then(|runtime| runtime.coordinator.lease_for(source));
        let warmup = runtime
            .as_ref()
            .and_then(|runtime| runtime.coordinator.paste_warmup_for(source));
        let visible = self.visible(source);
        let target = lease.as_ref().map(|lease| {
            let ready = runtime.as_ref().is_some_and(|runtime| {
                runtime.capture.adapter().readiness() == AdapterReadiness::Ready
            });
            let suggestions = if visible && ready {
                self.hub.ranking.suggestions(lease)
            } else {
                Vec::new()
            };
            summarize_target(lease, suggestions)
        });
        OverlayState {
            surface: surface.as_str().to_owned(),
            visible,
            target,
            paste_warmup: warmup.map(|warmup| warmup_label(warmup).to_owned()),
        }
    }

    fn paste_runtime(&self) -> Option<Arc<PasteRuntime>> {
        lock(&self.paste).upgrade()
    }

    fn visible(&self, source: OverlaySource) -> bool {
        match source {
            OverlaySource::Tooltip => self.tooltip.is_visible(),
            OverlaySource::QuickArmory => self.armory.is_visible(),
        }
    }

    fn focused(&self, source: OverlaySource) -> bool {
        match source {
            OverlaySource::Tooltip => self.tooltip.is_focused(),
            OverlaySource::QuickArmory => self.armory.is_focused(),
        }
    }

    fn hide_window(&self, source: OverlaySource) {
        match source {
            OverlaySource::Tooltip => self.tooltip.hide(),
            OverlaySource::QuickArmory => self.armory.hide(),
        }
    }

    fn minimize_window(&self, source: OverlaySource) {
        match source {
            OverlaySource::Tooltip => self.tooltip.minimize(),
            OverlaySource::QuickArmory => self.armory.minimize(),
        }
    }

    fn announce(&self, source: OverlaySource) {
        self.hub
            .overlay_state_changed(self.overlay_state(surface_of(source)));
    }

    fn record_open_failure(&self, source: OverlaySource) {
        let code = match source {
            OverlaySource::Tooltip => "OVERLAY_TOOLTIP_OPEN_FAILED",
            OverlaySource::QuickArmory => "OVERLAY_ARMORY_OPEN_FAILED",
        };
        self.hub.record(json!({ "code": code }));
    }

    /// Positions and shows `source` for the lease the coordinator captured.
    async fn show_overlay(&self, source: OverlaySource) -> DesktopResult<()> {
        if !lock(&self.state).running {
            return Ok(());
        }
        let runtime = self.paste_runtime();
        let lease = runtime
            .as_ref()
            .and_then(|runtime| runtime.coordinator.lease_for(source));
        match source {
            OverlaySource::Tooltip => self.tooltip.show(lease).await?,
            OverlaySource::QuickArmory => {
                // Opening Armory closes the Tooltip; the coordinator keeps each source's
                // lease, so the Tooltip's destination is not discarded.
                self.tooltip.hide();
                self.armory.show(lease.as_ref()).await?;
            }
        }
        self.announce(source);
        let starting = runtime
            .and_then(|runtime| runtime.coordinator.paste_warmup_for(source))
            == Some(PasteWarmup::Starting);
        if starting {
            self.hub.record(json!({
                "code": "OVERLAY_OPENED_WHILE_HELPER_STARTING",
                "surface": source.as_str(),
            }));
        }
        Ok(())
    }

    /// Renderer and shortcut-toggle hides are user dismissals. Windows does not give the
    /// foreground back to the previous app when a focused overlay hides, so a focused
    /// overlay hands it back to its captured target. Without a lease, minimizing first
    /// lets the OS activate the next window in Z-order. After a blur the user already
    /// chose another window, so nothing is restored.
    async fn dismiss(&self, source: OverlaySource) {
        let had_focus = self.focused(source);
        let runtime = self.paste_runtime();
        let has_lease = runtime
            .as_ref()
            .is_some_and(|runtime| runtime.coordinator.lease_for(source).is_some());
        let hand_back_without_lease = had_focus && !has_lease;
        // Keep the fallback minimized and hidden: restore() would show it again.
        if hand_back_without_lease {
            self.minimize_window(source);
        }
        self.hide_window(source);
        if had_focus
            && !hand_back_without_lease
            && let Some(runtime) = runtime
        {
            runtime.restore_focus(source).await;
        }
    }
}

/// The overlay surface the paste runtime drives: plain show/hide with no focus
/// hand-back (paste hides its overlay and reactivates the target itself).
#[async_trait]
impl OverlayUi for OverlayManager {
    async fn show(&self, source: OverlaySource) -> DesktopResult<()> {
        self.show_overlay(source).await
    }

    async fn hide(&self, source: OverlaySource) -> DesktopResult<()> {
        self.hide_window(source);
        Ok(())
    }

    fn is_visible(&self, source: OverlaySource) -> bool {
        self.visible(source)
    }

    /// A newly opened overlay inherits the lease of the overlay that is on screen.
    fn inherit_from(&self, source: OverlaySource) -> Option<OverlaySource> {
        let active = if self.tooltip.is_visible() {
            Some(OverlaySource::Tooltip)
        } else if self.armory.is_visible() {
            Some(OverlaySource::QuickArmory)
        } else {
            None
        };
        active.filter(|active| *active != source)
    }

    fn warmup_changed(&self, source: OverlaySource) {
        self.announce(source);
    }
}

#[async_trait]
impl OverlayController for OverlayManager {
    async fn hide_tooltip(&self) -> ControllerResult<()> {
        self.dismiss(OverlaySource::Tooltip).await;
        Ok(())
    }

    async fn set_preview_open(&self, open: bool) -> ControllerResult<()> {
        self.tooltip.set_preview_open(open)
    }

    async fn hide_armory(&self) -> ControllerResult<()> {
        self.dismiss(OverlaySource::QuickArmory).await;
        Ok(())
    }

    async fn get_state(&self, surface: OverlaySurface) -> ControllerResult<OverlayState> {
        Ok(self.overlay_state(surface))
    }

    async fn open_settings(&self) -> ControllerResult<()> {
        self.request_settings();
        Ok(())
    }
}

/// The view the shortcut toggles use: hiding is a user dismissal with focus hand-back.
struct DismissalUi {
    manager: Weak<OverlayManager>,
}

#[async_trait]
impl OverlayUi for DismissalUi {
    async fn show(&self, source: OverlaySource) -> DesktopResult<()> {
        match self.manager.upgrade() {
            Some(manager) => manager.show_overlay(source).await,
            None => Ok(()),
        }
    }

    async fn hide(&self, source: OverlaySource) -> DesktopResult<()> {
        if let Some(manager) = self.manager.upgrade() {
            manager.dismiss(source).await;
        }
        Ok(())
    }

    fn is_visible(&self, source: OverlaySource) -> bool {
        self.manager
            .upgrade()
            .is_some_and(|manager| manager.visible(source))
    }

    fn inherit_from(&self, source: OverlaySource) -> Option<OverlaySource> {
        self.manager
            .upgrade()
            .and_then(|manager| OverlayUi::inherit_from(manager.as_ref(), source))
    }

    fn warmup_changed(&self, source: OverlaySource) {
        if let Some(manager) = self.manager.upgrade() {
            manager.announce(source);
        }
    }
}
