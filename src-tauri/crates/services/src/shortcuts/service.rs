//! The shortcuts component (port of `defaultShortcutsComponent` in
//! `src-electron/runtime/app-runtime.ts`): builds the manager with the real handlers,
//! applies the persisted bindings, installs the settings gate, and suspends the global
//! shortcuts while the Settings window owns keyboard focus.
use super::action::ShortcutAction;
use super::manager::{GlobalShortcutManager, ShortcutHandler};
use crate::deps::{SettingsHooks, SettingsView, ShortcutConflict, ShortcutStatus};
use crate::hub::Hub;
use crate::overlays::{OverlayManager, SettingsFocus, SettingsFocusObserver, lock};
use crate::paste::PasteService;
use crate::ports::GlobalShortcutPort;
use crate::tray::toggle_watcher_pause;
use super::action::ShortcutBindings;
use desktop_contracts::DesktopResult;
use desktop_platform::paste::OverlaySource;
use serde_json::json;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use tokio::runtime::Handle;
use tokio::sync::mpsc;

/// Collaborators of [`ShortcutService`].
pub struct ShortcutServiceDeps {
    /// The OS-level registration port.
    pub port: Arc<dyn GlobalShortcutPort>,
    /// Persisted shortcut bindings and the watcher pause toggle.
    pub settings: Arc<dyn SettingsView>,
    /// Installs and clears the settings shortcut gate.
    pub hooks: Arc<dyn SettingsHooks>,
    /// Conflict diagnostics.
    pub hub: Arc<Hub>,
    /// Tooltip/Armory toggles and Settings focus notifications.
    pub overlays: Arc<OverlayManager>,
    /// Quick paste target.
    pub paste: Arc<PasteService>,
    /// Runtime shortcut actions are spawned on (native callbacks never block).
    pub runtime: Handle,
}

/// Records a `SHORTCUT_CONFLICT` diagnostic when any registration was refused.
fn report_conflicts(hub: &Hub, conflicts: &[ShortcutConflict]) {
    if conflicts.is_empty() {
        return;
    }
    let conflicts: Vec<_> = conflicts
        .iter()
        .map(|conflict| json!({ "action": conflict.action, "accelerator": conflict.accelerator }))
        .collect();
    hub.record(json!({ "code": "SHORTCUT_CONFLICT", "conflicts": conflicts }));
}

/// Routes a fired shortcut to its action on the runtime.
struct Dispatcher {
    overlays: Arc<OverlayManager>,
    paste: Arc<PasteService>,
    settings: Arc<dyn SettingsView>,
    hub: Arc<Hub>,
    runtime: Handle,
}

impl Dispatcher {
    fn dispatch(&self, action: ShortcutAction) {
        match action {
            ShortcutAction::ToggleTooltip => self.toggle(OverlaySource::Tooltip),
            ShortcutAction::ToggleArmory => self.toggle(OverlaySource::QuickArmory),
            ShortcutAction::PauseWatcher => {
                let settings = self.settings.clone();
                let hub = self.hub.clone();
                self.runtime.spawn(async move {
                    toggle_watcher_pause(settings.as_ref(), &hub).await;
                });
            }
            quick => {
                if let Some(index) = quick.quick_paste_index() {
                    let paste = self.paste.clone();
                    self.runtime.spawn(async move {
                        // A missing item, a locked profile or a failed paste is silent.
                        let _ = paste.quick_paste(index).await;
                    });
                }
            }
        }
    }

    fn toggle(&self, source: OverlaySource) {
        let overlays = self.overlays.clone();
        self.runtime.spawn(async move {
            overlays.toggle(source).await;
        });
    }
}

/// The global shortcut component.
pub struct ShortcutService {
    me: Weak<ShortcutService>,
    manager: Arc<GlobalShortcutManager>,
    settings: Arc<dyn SettingsView>,
    hooks: Arc<dyn SettingsHooks>,
    hub: Arc<Hub>,
    overlays: Arc<OverlayManager>,
    runtime: Handle,
    stopped: AtomicBool,
    /// Ordered queue of Settings focus transitions (see [`ShortcutService::start`]).
    focus: Mutex<Option<mpsc::UnboundedSender<SettingsFocus>>>,
}

impl ShortcutService {
    /// The component with nothing registered; [`start`](Self::start) registers.
    pub fn new(deps: ShortcutServiceDeps) -> Arc<Self> {
        let ShortcutServiceDeps {
            port,
            settings,
            hooks,
            hub,
            overlays,
            paste,
            runtime,
        } = deps;
        let dispatcher = Dispatcher {
            overlays: overlays.clone(),
            paste,
            settings: settings.clone(),
            hub: hub.clone(),
            runtime: runtime.clone(),
        };
        let handler: ShortcutHandler = Arc::new(move |action| dispatcher.dispatch(action));
        Arc::new_cyclic(|me| Self {
            me: me.clone(),
            manager: Arc::new(GlobalShortcutManager::new(port, handler)),
            settings,
            hooks,
            hub,
            overlays,
            runtime,
            stopped: AtomicBool::new(false),
            focus: Mutex::new(None),
        })
    }

    /// The manager (also the settings gate), for diagnostics and tests.
    pub fn manager(&self) -> &Arc<GlobalShortcutManager> {
        &self.manager
    }

    /// Applies the persisted bindings, installs the settings gate, and starts following
    /// the Settings window's focus: while it owns focus the registrations are released,
    /// so the user can type a shortcut that is already registered; they resume on blur
    /// or close.
    pub async fn start(&self) -> DesktopResult<()> {
        self.stopped.store(false, Ordering::SeqCst);
        let current = self.settings.desktop().await?;
        let bindings = ShortcutBindings::from_settings(&current.shortcuts)?;

        // Focus transitions arrive on native threads in order; one worker applies them in
        // order so a quick focus/blur pair can never leave the shortcuts suspended.
        let (sender, receiver) = mpsc::unbounded_channel();
        *lock(&self.focus) = Some(sender);
        self.runtime.spawn(Self::follow_focus(
            self.manager.clone(),
            self.hub.clone(),
            receiver,
        ));
        if let Some(observer) = self.me.upgrade() {
            self.overlays.set_settings_focus_observer(Some(observer));
        }

        let initial = self.manager.apply_bindings(&bindings);
        report_conflicts(&self.hub, &initial.conflicts);
        self.hooks.set_shortcut_gate(Some(self.manager.clone()));
        Ok(())
    }

    /// Clears the gate, stops following focus and releases every registration for good.
    pub fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        self.overlays.set_settings_focus_observer(None);
        self.hooks.set_shortcut_gate(None);
        lock(&self.focus).take();
        self.manager.unregister_all();
    }

    async fn follow_focus(
        manager: Arc<GlobalShortcutManager>,
        hub: Arc<Hub>,
        mut transitions: mpsc::UnboundedReceiver<SettingsFocus>,
    ) {
        while let Some(focus) = transitions.recv().await {
            match focus {
                SettingsFocus::Gained => {
                    manager.set_suspended(true);
                }
                SettingsFocus::Lost => report_conflicts(&hub, &manager.set_suspended(false)),
            }
        }
    }
}

impl SettingsFocusObserver for ShortcutService {
    fn settings_focus_changed(&self, focus: SettingsFocus) {
        if self.stopped.load(Ordering::SeqCst) {
            return;
        }
        if let Some(sender) = lock(&self.focus).as_ref() {
            // The worker only ends when the service stops, which drops the sender.
            let _ = sender.send(focus);
        }
    }
}

impl ShortcutStatus for ShortcutService {
    fn conflicts(&self) -> Vec<ShortcutConflict> {
        self.manager.conflicts()
    }
}
