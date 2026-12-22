//! The system tray: a menu and tooltip that are pure functions of runtime state, the
//! controller that keeps the native tray current, and the tray component (ports
//! `src-electron/tray/tray-controller.ts`, the tray component and
//! `toggleWatcherPause`/`readTrayState` of `src-electron/runtime/app-runtime.ts`).
use crate::controllers::{CryptoController, SyncController};
use crate::deps::{SettingsHooks, SettingsView, Subscription};
use crate::dto::CryptoMode;
use crate::hub::Hub;
use crate::overlays::{OverlayManager, lock};
use crate::ports::{Callback, SystemShell, TrayFactory, TrayHandle, TrayMenuItem};
use async_trait::async_trait;
use desktop_contracts::{DesktopResult, SurfaceSyncStatus};
use desktop_platform::paste::OverlaySource;
use serde_json::json;
use std::sync::{Arc, Mutex};
use tokio::runtime::Handle;

#[cfg(test)]
mod tests;

/// Crypto facts the tray shows.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TrayCrypto {
    /// Plain or encrypted profile.
    pub mode: CryptoMode,
    /// True while an encrypted profile is locked.
    pub locked: bool,
}

/// Everything the tray menu and tooltip depend on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TrayState {
    /// Capture is paused.
    pub watcher_paused: bool,
    /// Browser/mailbox sync state.
    pub sync: SurfaceSyncStatus,
    /// Profile crypto state.
    pub crypto: TrayCrypto,
}

/// What each tray menu entry does. Invoked from native threads: must not block.
#[derive(Clone)]
pub struct TrayActions {
    /// "Apri Tooltip".
    pub open_tooltip: Callback,
    /// "Apri Quick Armory".
    pub open_armory: Callback,
    /// Pause or resume capture.
    pub toggle_watcher: Callback,
    /// Lock the encrypted profile.
    pub lock: Callback,
    /// "Impostazioni…".
    pub open_settings: Callback,
    /// "Esci".
    pub quit: Callback,
}

fn sync_label(status: SurfaceSyncStatus) -> &'static str {
    match status {
        SurfaceSyncStatus::Offline => "Sync: offline",
        SurfaceSyncStatus::Connecting => "Sync: connessione in corso",
        SurfaceSyncStatus::Live => "Sync: attivo",
        SurfaceSyncStatus::Error => "Sync: errore",
    }
}

fn entry(id: &str, label: &str, enabled: bool, click: Option<&Callback>) -> TrayMenuItem {
    TrayMenuItem {
        id: Some(id.to_owned()),
        label: Some(label.to_owned()),
        separator: false,
        enabled,
        click: click.cloned(),
    }
}

fn separator() -> TrayMenuItem {
    TrayMenuItem {
        id: None,
        label: None,
        separator: true,
        enabled: true,
        click: None,
    }
}

/// The context menu for `state`, rebuilt whenever watcher, lock or sync state changes.
pub fn build_tray_menu(state: &TrayState, actions: &TrayActions) -> Vec<TrayMenuItem> {
    let encrypted = state.crypto.mode == CryptoMode::Encrypted;
    let watcher_label = if state.watcher_paused {
        "Riprendi cattura"
    } else {
        "Metti in pausa la cattura"
    };
    let mut menu = vec![
        entry("tooltip", "Apri Tooltip", true, Some(&actions.open_tooltip)),
        entry("armory", "Apri Quick Armory", true, Some(&actions.open_armory)),
        separator(),
        entry("watcher", watcher_label, true, Some(&actions.toggle_watcher)),
        entry("sync", sync_label(state.sync), false, None),
    ];
    if encrypted {
        let label = if state.crypto.locked {
            "Profilo bloccato"
        } else {
            "Blocca profilo"
        };
        menu.push(entry("lock", label, !state.crypto.locked, Some(&actions.lock)));
    }
    menu.push(separator());
    menu.push(entry("settings", "Impostazioni…", true, Some(&actions.open_settings)));
    menu.push(entry("quit", "Esci", true, Some(&actions.quit)));
    menu
}

/// The tray tooltip for `state`.
pub fn tray_tooltip(state: &TrayState) -> String {
    let watcher = if state.watcher_paused {
        "cattura in pausa"
    } else {
        "cattura attiva"
    };
    let lock = match (state.crypto.mode, state.crypto.locked) {
        (CryptoMode::Encrypted, true) => ", profilo bloccato",
        (CryptoMode::Encrypted, false) => ", profilo sbloccato",
        (CryptoMode::Plain, _) => "",
    };
    format!(
        "ClipBoard Manager — {watcher}, {}{lock}",
        sync_label(state.sync).to_lowercase()
    )
}

/// Where the tray reads its state from.
#[async_trait]
pub trait TrayStateSource: Send + Sync {
    /// The current tray state; a failure leaves the tray as it is.
    async fn tray_state(&self) -> DesktopResult<TrayState>;
}

/// The tray state read from the settings and the sync and crypto controllers.
pub struct ControllerTrayState {
    settings: Arc<dyn SettingsView>,
    sync: Arc<dyn SyncController>,
    crypto: Arc<dyn CryptoController>,
}

impl ControllerTrayState {
    /// A source over the three live services.
    pub fn new(
        settings: Arc<dyn SettingsView>,
        sync: Arc<dyn SyncController>,
        crypto: Arc<dyn CryptoController>,
    ) -> Self {
        Self {
            settings,
            sync,
            crypto,
        }
    }
}

#[async_trait]
impl TrayStateSource for ControllerTrayState {
    async fn tray_state(&self) -> DesktopResult<TrayState> {
        let (surface, sync, crypto) = tokio::try_join!(
            self.settings.desktop(),
            self.sync.get_status(),
            self.crypto.get_status()
        )?;
        Ok(TrayState {
            watcher_paused: surface.watcher_paused,
            sync,
            crypto: TrayCrypto {
                mode: crypto.mode,
                locked: crypto.locked,
            },
        })
    }
}

#[derive(Default)]
struct ControllerState {
    tray: Option<Arc<dyn TrayHandle>>,
    /// Bumped by every refresh and by stop: only the newest refresh may apply.
    refreshes: u64,
    menu: Vec<TrayMenuItem>,
}

/// Keeps the native tray's menu and tooltip equal to the latest state.
pub struct TrayController {
    factory: Arc<dyn TrayFactory>,
    source: Arc<dyn TrayStateSource>,
    actions: TrayActions,
    state: Mutex<ControllerState>,
}

impl TrayController {
    /// A controller without a tray; [`start`](Self::start) creates it.
    pub fn new(
        factory: Arc<dyn TrayFactory>,
        source: Arc<dyn TrayStateSource>,
        actions: TrayActions,
    ) -> Self {
        Self {
            factory,
            source,
            actions,
            state: Mutex::new(ControllerState::default()),
        }
    }

    /// Creates the tray (once) and fills it from the current state.
    pub async fn start(&self) -> DesktopResult<()> {
        let exists = lock(&self.state).tray.is_some();
        if !exists {
            let created = self.factory.create_tray()?;
            lock(&self.state).tray = Some(created);
        }
        self.refresh().await;
        Ok(())
    }

    /// Re-reads the state and rebuilds menu and tooltip. A refresh superseded by a newer
    /// one or by [`stop`](Self::stop) changes nothing.
    pub async fn refresh(&self) {
        let request = {
            let mut state = lock(&self.state);
            if state.tray.is_none() {
                return;
            }
            state.refreshes += 1;
            state.refreshes
        };
        let Ok(next) = self.source.tray_state().await else {
            return;
        };
        let menu = build_tray_menu(&next, &self.actions);
        let tooltip = tray_tooltip(&next);
        let mut state = lock(&self.state);
        if request != state.refreshes {
            return;
        }
        let Some(tray) = state.tray.clone() else {
            return;
        };
        state.menu = menu.clone();
        tray.set_menu(menu);
        tray.set_tooltip(&tooltip);
    }

    /// The menu currently installed on the tray (empty when stopped).
    pub fn current_menu(&self) -> Vec<TrayMenuItem> {
        lock(&self.state).menu.clone()
    }

    /// Destroys the tray and invalidates any refresh in flight.
    pub fn stop(&self) {
        let mut state = lock(&self.state);
        state.refreshes += 1;
        state.menu.clear();
        if let Some(tray) = state.tray.take() {
            tray.destroy();
        }
    }
}

/// Flips the persisted `watcherPaused` value (tray item and `pauseWatcher` shortcut).
/// A failure is a `WATCHER_TOGGLE_FAILED` diagnostic, never an error for the caller.
pub async fn toggle_watcher_pause(settings: &dyn SettingsView, hub: &Hub) {
    if flip_watcher_pause(settings).await.is_err() {
        hub.record(json!({ "code": "WATCHER_TOGGLE_FAILED" }));
    }
}

async fn flip_watcher_pause(settings: &dyn SettingsView) -> DesktopResult<()> {
    let latest = settings.desktop().await?;
    settings
        .update_desktop(json!({ "watcherPaused": !latest.watcher_paused }))
        .await?;
    Ok(())
}

/// Runs `action` on the runtime whenever the returned callback fires on a native thread.
fn spawn_action<F, Fut>(runtime: &Handle, action: F) -> Callback
where
    F: Fn() -> Fut + Send + Sync + 'static,
    Fut: Future<Output = ()> + Send + 'static,
{
    let runtime = runtime.clone();
    Arc::new(move || {
        runtime.spawn(action());
    })
}

/// Collaborators of [`TrayService`].
pub struct TrayServiceDeps {
    /// Creates the native tray.
    pub factory: Arc<dyn TrayFactory>,
    /// Watcher pause state and its toggle.
    pub settings: Arc<dyn SettingsView>,
    /// Tray refresh on every surface-settings change.
    pub hooks: Arc<dyn SettingsHooks>,
    /// Profile lock state and the Lock action.
    pub crypto: Arc<dyn CryptoController>,
    /// Sync state.
    pub sync: Arc<dyn SyncController>,
    /// Tooltip/Armory/Settings entry points.
    pub overlays: Arc<OverlayManager>,
    /// Quit.
    pub shell: Arc<dyn SystemShell>,
    /// Tray refresh on lock/sync changes and diagnostics.
    pub hub: Arc<Hub>,
    /// Runtime tray actions are spawned on (native callbacks never block).
    pub runtime: Handle,
}

/// The tray component.
pub struct TrayService {
    controller: Arc<TrayController>,
    hooks: Arc<dyn SettingsHooks>,
    hub: Arc<Hub>,
    runtime: Handle,
    subscription: Mutex<Option<Subscription>>,
}

impl TrayService {
    /// The component; [`start`](Self::start) creates the tray.
    pub fn new(deps: TrayServiceDeps) -> Arc<Self> {
        let TrayServiceDeps {
            factory,
            settings,
            hooks,
            crypto,
            sync,
            overlays,
            shell,
            hub,
            runtime,
        } = deps;
        let open = |source: OverlaySource| {
            let overlays = overlays.clone();
            spawn_action(&runtime, move || {
                let overlays = overlays.clone();
                async move { overlays.open(source).await }
            })
        };
        let toggle_watcher = {
            let settings = settings.clone();
            let hub = hub.clone();
            spawn_action(&runtime, move || {
                let settings = settings.clone();
                let hub = hub.clone();
                async move { toggle_watcher_pause(settings.as_ref(), &hub).await }
            })
        };
        let lock_profile = {
            let crypto = crypto.clone();
            spawn_action(&runtime, move || {
                let crypto = crypto.clone();
                async move {
                    // A failed lock leaves the profile as it was; the next refresh shows it.
                    let _ = crypto.lock().await;
                }
            })
        };
        let actions = TrayActions {
            open_tooltip: open(OverlaySource::Tooltip),
            open_armory: open(OverlaySource::QuickArmory),
            toggle_watcher,
            lock: lock_profile,
            open_settings: {
                let overlays = overlays.clone();
                Arc::new(move || overlays.request_settings())
            },
            quit: Arc::new(move || shell.quit()),
        };
        let source = Arc::new(ControllerTrayState::new(settings, sync, crypto));
        Arc::new(Self {
            controller: Arc::new(TrayController::new(factory, source, actions)),
            hooks,
            hub,
            runtime,
            subscription: Mutex::new(None),
        })
    }

    /// Creates the tray, and keeps it current: any surface-settings change and any
    /// lock/sync announcement through the hub refreshes it.
    pub async fn start(&self) -> DesktopResult<()> {
        let controller = self.controller.clone();
        let refresh = spawn_action(&self.runtime, move || {
            let controller = controller.clone();
            async move { controller.refresh().await }
        });
        let on_settings = refresh.clone();
        let subscription = self
            .hooks
            .subscribe_changes(Arc::new(move |_, _| on_settings()));
        *lock(&self.subscription) = Some(subscription);
        self.hub.set_tray_refresh(Some(refresh));
        self.controller.start().await
    }

    /// Re-reads the state and rebuilds menu and tooltip.
    pub async fn refresh(&self) {
        self.controller.refresh().await;
    }

    /// The menu currently installed on the tray (empty when stopped).
    pub fn current_menu(&self) -> Vec<TrayMenuItem> {
        self.controller.current_menu()
    }

    /// Unsubscribes, detaches the hub refresh and destroys the tray.
    pub fn stop(&self) {
        lock(&self.subscription).take();
        self.hub.set_tray_refresh(None);
        self.controller.stop();
    }
}
