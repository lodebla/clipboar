//! In-memory surface settings with the update semantics of the real settings service.
use crate::deps::{
    SettingsChangeListener, SettingsHooks, SettingsView, Subscription, WatcherPauseListener,
};
use crate::overlays::lock;
use async_trait::async_trait;
use desktop_contracts::{DesktopError, DesktopResult, DesktopSurfaceSettings, SharedSettings};
use desktop_store::settings::ShortcutGate;
use serde_json::Value;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

type Listeners = Arc<Mutex<Vec<(u64, SettingsChangeListener)>>>;
type PauseListeners = Arc<Mutex<Vec<(u64, Arc<dyn WatcherPauseListener>)>>>;

struct State {
    desktop: DesktopSurfaceSettings,
    shared: SharedSettings,
    patches: Vec<Value>,
    next_listener: u64,
}

/// `SettingsView` + `SettingsHooks` over memory. `update_desktop` follows
/// `DesktopSettingsStore::update`: the shortcut gate (when installed) sees a changed
/// shortcut set before anything is stored, and a refused set leaves the settings untouched.
pub struct FakeSettings {
    state: Mutex<State>,
    gate: Mutex<Option<Arc<dyn ShortcutGate>>>,
    listeners: Listeners,
    pause_listeners: PauseListeners,
    fail_reads: AtomicBool,
    fail_updates: AtomicBool,
}

impl FakeSettings {
    /// Default settings (`DesktopSurfaceSettings::default()`).
    pub fn new() -> Arc<Self> {
        Self::with(DesktopSurfaceSettings::default())
    }

    /// Starts from `desktop`.
    pub fn with(desktop: DesktopSurfaceSettings) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(State {
                desktop,
                shared: SharedSettings::default(),
                patches: Vec::new(),
                next_listener: 0,
            }),
            gate: Mutex::new(None),
            listeners: Arc::new(Mutex::new(Vec::new())),
            pause_listeners: Arc::new(Mutex::new(Vec::new())),
            fail_reads: AtomicBool::new(false),
            fail_updates: AtomicBool::new(false),
        })
    }

    /// Current surface settings.
    pub fn current(&self) -> DesktopSurfaceSettings {
        lock(&self.state).desktop.clone()
    }

    /// Edits the stored settings directly (no gate, no listeners, no recorded patch).
    pub fn edit(&self, change: impl FnOnce(&mut DesktopSurfaceSettings)) {
        change(&mut lock(&self.state).desktop);
    }

    /// Every patch `update_desktop` received, accepted or not, oldest first.
    pub fn patches(&self) -> Vec<Value> {
        lock(&self.state).patches.clone()
    }

    /// Makes `desktop()` fail (or succeed again).
    pub fn set_fail_reads(&self, fail: bool) {
        self.fail_reads.store(fail, Ordering::SeqCst);
    }

    /// Makes `update_desktop` fail before storing (or succeed again).
    pub fn set_fail_updates(&self, fail: bool) {
        self.fail_updates.store(fail, Ordering::SeqCst);
    }

    /// Whether a shortcut gate is installed.
    pub fn has_gate(&self) -> bool {
        lock(&self.gate).is_some()
    }

    /// The installed shortcut gate.
    pub fn gate(&self) -> Option<Arc<dyn ShortcutGate>> {
        lock(&self.gate).clone()
    }

    /// How many change listeners are subscribed.
    pub fn change_listener_count(&self) -> usize {
        lock(&self.listeners).len()
    }

    fn next_listener_id(&self) -> u64 {
        let mut state = lock(&self.state);
        state.next_listener += 1;
        state.next_listener
    }
}

/// Merges `patch` like `DesktopSettingsStore::update`: shortcuts merge key by key.
fn merged(current: &DesktopSurfaceSettings, patch: &Value) -> DesktopResult<DesktopSurfaceSettings> {
    let mut document = serde_json::to_value(current)?;
    if let Some(fields) = patch.as_object() {
        for (field, value) in fields {
            if field == "shortcuts"
                && let (Some(next), Some(old)) = (
                    value.as_object(),
                    document
                        .get_mut("shortcuts")
                        .and_then(Value::as_object_mut),
                )
            {
                for (key, value) in next {
                    old.insert(key.clone(), value.clone());
                }
            } else if let Some(object) = document.as_object_mut() {
                object.insert(field.clone(), value.clone());
            }
        }
    }
    Ok(DesktopSurfaceSettings::default().merge(&document))
}

#[async_trait]
impl SettingsView for FakeSettings {
    async fn shared(&self) -> DesktopResult<SharedSettings> {
        Ok(lock(&self.state).shared.clone())
    }

    async fn desktop(&self) -> DesktopResult<DesktopSurfaceSettings> {
        if self.fail_reads.load(Ordering::SeqCst) {
            return Err(DesktopError::new("SETTINGS_READ_FAILED", "settings unavailable"));
        }
        Ok(self.current())
    }

    async fn update_desktop(&self, patch: Value) -> DesktopResult<DesktopSurfaceSettings> {
        lock(&self.state).patches.push(patch.clone());
        if self.fail_updates.load(Ordering::SeqCst) {
            return Err(DesktopError::new("SETTINGS_WRITE_FAILED", "settings unavailable"));
        }
        let previous = self.current();
        let next = merged(&previous, &patch)?;
        if next.shortcuts != previous.shortcuts {
            let gate = lock(&self.gate).clone();
            if let Some(gate) = gate {
                gate.apply(&next.shortcuts)?;
            }
        }
        lock(&self.state).desktop = next.clone();
        if next != previous {
            let listeners: Vec<SettingsChangeListener> = lock(&self.listeners)
                .iter()
                .map(|(_, listener)| listener.clone())
                .collect();
            for listener in listeners {
                listener(&next, &previous);
            }
        }
        if next.watcher_paused != previous.watcher_paused {
            let listeners: Vec<Arc<dyn WatcherPauseListener>> = lock(&self.pause_listeners)
                .iter()
                .map(|(_, listener)| listener.clone())
                .collect();
            for listener in listeners {
                listener.watcher_pause_changed(next.watcher_paused).await;
            }
        }
        Ok(next)
    }
}

impl SettingsHooks for FakeSettings {
    fn subscribe_watcher_paused(&self, listener: Arc<dyn WatcherPauseListener>) -> Subscription {
        let id = self.next_listener_id();
        lock(&self.pause_listeners).push((id, listener));
        let listeners = self.pause_listeners.clone();
        Subscription::new(move || lock(&listeners).retain(|(registered, _)| *registered != id))
    }

    fn subscribe_changes(&self, listener: SettingsChangeListener) -> Subscription {
        let id = self.next_listener_id();
        lock(&self.listeners).push((id, listener));
        let listeners = self.listeners.clone();
        Subscription::new(move || lock(&listeners).retain(|(registered, _)| *registered != id))
    }

    fn set_shortcut_gate(&self, gate: Option<Arc<dyn ShortcutGate>>) {
        *lock(&self.gate) = gate;
    }
}
