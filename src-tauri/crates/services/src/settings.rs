//! Shared (synced) and surface-local desktop settings.
//!
//! Ports `DesktopSettingsService` and `createSettingsController` from
//! `src-electron/runtime/app-runtime.ts`.
//!
//! * Shared settings stay owned by the profile: an update is the store's
//!   `UpdateSettings` command (a `shared-settings` sync operation) and is
//!   published to connected browsers. Edits are serialized because each
//!   operation's clock derives from the snapshot it reads.
//! * Surface-local settings persist in `<userData>/settings/desktop.json` through
//!   [`DesktopSettingsStore`]; the shortcut gate registers new accelerators before
//!   they are persisted and restores the saved set when persistence fails.
//! * Observers (tray, capture watcher) never block persistence.
use crate::controllers::{ControllerResult, SettingsController};
use crate::deps::{
    SettingsChangeListener, SettingsHooks, SettingsView, Subscription, WatcherPauseListener,
};
use crate::hub::Hub;
use crate::ports::{Callback, SystemShell};
use async_trait::async_trait;
use desktop_contracts::{
    DesktopResult, DesktopSurfaceSettings, HistoryCommand, SharedSettings, normalize_executable,
    ports::HistoryStore, string_len, trim_js,
};
use desktop_platform::app_icons::{
    AppIconLookup, AppIconService, MAX_APP_ICON_DATA_URL_CHARS, ReferencedExecutables,
};
use desktop_store::settings::{DesktopSettingsStore, ShortcutGate};
use indexmap::IndexMap;
use serde_json::Value;
use std::{
    collections::HashSet,
    path::PathBuf,
    sync::{Arc, Mutex, RwLock},
};

pub mod diagnostics_sources;

/// Constructor dependencies of [`SettingsService`].
pub struct SettingsDeps {
    /// The user-data root (`<userData>`); `settings/desktop.json` lives below it.
    pub user_data_root: PathBuf,
    /// The profile store that owns the shared settings.
    pub store: Arc<dyn HistoryStore>,
    /// Settings announcements and live sync publication.
    pub hub: Arc<Hub>,
    /// Native file picker and run-at-login registration.
    pub shell: Arc<dyn SystemShell>,
    /// Blocking OS icon lookup behind `get_ignored_app_icon`.
    pub icon_lookup: Arc<dyn AppIconLookup>,
    /// Drops cached link previews when link previews are switched off.
    pub clear_link_preview_cache: Callback,
    /// Stops the OCR queue when OCR is switched off (fire-and-forget).
    pub clear_ocr_queue: Callback,
}

/// Forwards to whichever gate the shortcuts component installed; accepts every
/// set while none is installed (before the component starts or after it stops).
struct GateSlot {
    gate: RwLock<Option<Arc<dyn ShortcutGate>>>,
}

impl ShortcutGate for GateSlot {
    fn apply(&self, shortcuts: &IndexMap<String, String>) -> DesktopResult<()> {
        let gate = self
            .gate
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        match gate {
            Some(gate) => gate.apply(shortcuts),
            None => Ok(()),
        }
    }
}

struct ObserverList<T> {
    next_id: u64,
    entries: Vec<(u64, T)>,
}

/// Ordered observers whose registration is removed when its [`Subscription`] drops.
struct Observers<T> {
    list: Arc<Mutex<ObserverList<T>>>,
}

fn locked<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl<T: Clone + Send + 'static> Observers<T> {
    fn new() -> Self {
        Self {
            list: Arc::new(Mutex::new(ObserverList {
                next_id: 0,
                entries: Vec::new(),
            })),
        }
    }

    fn add(&self, observer: T) -> Subscription {
        let id = {
            let mut list = locked(&self.list);
            list.next_id += 1;
            let id = list.next_id;
            list.entries.push((id, observer));
            id
        };
        let list = self.list.clone();
        Subscription::new(move || locked(&list).entries.retain(|(entry, _)| *entry != id))
    }

    fn snapshot(&self) -> Vec<T> {
        locked(&self.list)
            .entries
            .iter()
            .map(|(_, observer)| observer.clone())
            .collect()
    }
}

/// The referenced set is exactly the current ignore list, so a removed entry
/// loses icon access immediately.
struct IgnoredExecutables(HashSet<String>);

#[async_trait]
impl ReferencedExecutables for IgnoredExecutables {
    async fn referenced_executables(&self) -> DesktopResult<HashSet<String>> {
        Ok(self.0.clone())
    }
}

/// `normalizeIgnoredApps([executable])?.[0]`: a bounded, non-blank identity without NUL.
fn normalize_ignored_app(executable: &str) -> Option<String> {
    if trim_js(executable).is_empty() || string_len(executable) > 4096 || executable.contains('\0')
    {
        return None;
    }
    Some(normalize_executable(executable))
}

/// Node's `path.isAbsolute` for the host platform.
fn is_absolute_executable(path: &str) -> bool {
    if cfg!(windows) {
        let bytes = path.as_bytes();
        path.starts_with('/')
            || path.starts_with('\\')
            || (bytes.len() >= 3
                && bytes[0].is_ascii_alphabetic()
                && bytes[1] == b':'
                && matches!(bytes[2], b'/' | b'\\'))
    } else {
        path.starts_with('/')
    }
}

/// Implements [`SettingsController`], [`SettingsView`] and [`SettingsHooks`].
pub struct SettingsService {
    desktop: DesktopSettingsStore,
    gate: Arc<GateSlot>,
    store: Arc<dyn HistoryStore>,
    hub: Arc<Hub>,
    shell: Arc<dyn SystemShell>,
    icon_lookup: Arc<dyn AppIconLookup>,
    clear_link_preview_cache: Callback,
    clear_ocr_queue: Callback,
    desktop_queue: tokio::sync::Mutex<()>,
    shared_queue: tokio::sync::Mutex<()>,
    watcher_listeners: Observers<Arc<dyn WatcherPauseListener>>,
    change_listeners: Observers<SettingsChangeListener>,
}

impl SettingsService {
    /// Builds the service. No file is touched until the first read or update.
    pub fn new(deps: SettingsDeps) -> Arc<Self> {
        let gate = Arc::new(GateSlot {
            gate: RwLock::new(None),
        });
        Arc::new(Self {
            desktop: DesktopSettingsStore::new(&deps.user_data_root)
                .with_shortcut_gate(gate.clone()),
            gate,
            store: deps.store,
            hub: deps.hub,
            shell: deps.shell,
            icon_lookup: deps.icon_lookup,
            clear_link_preview_cache: deps.clear_link_preview_cache,
            clear_ocr_queue: deps.clear_ocr_queue,
            desktop_queue: tokio::sync::Mutex::new(()),
            shared_queue: tokio::sync::Mutex::new(()),
            watcher_listeners: Observers::new(),
            change_listeners: Observers::new(),
        })
    }

    /// Path of the surface-local settings document.
    pub fn desktop_settings_path(&self) -> &std::path::Path {
        self.desktop.path()
    }

    /// Registers the Windows login item from the persisted `launchAtLogin`
    /// setting (default on). Call once at startup; later changes are applied
    /// when they are persisted. Does nothing outside a packaged Windows build.
    pub async fn apply_startup_launch_at_login(&self) -> DesktopResult<()> {
        let current = self.desktop.get().await?;
        self.apply_launch_at_login(current.launch_at_login)
    }

    /// Windows login item: only the packaged Windows build registers it,
    /// development builds never register the bare binary.
    pub fn apply_launch_at_login(&self, enabled: bool) -> DesktopResult<()> {
        if !self.shell.launch_at_login_supported() {
            return Ok(());
        }
        self.shell.set_launch_at_login(enabled)
    }

    async fn update_shared(&self, patch: Value) -> DesktopResult<SharedSettings> {
        let _queue = self.shared_queue.lock().await;
        if patch.as_object().is_some_and(|fields| !fields.is_empty()) {
            let commit = self
                .store
                .transact(vec![HistoryCommand::UpdateSettings(patch)])
                .await?;
            if let Some(sync) = self.hub.sync() {
                sync.publish_operations(&commit.operations);
            }
            self.hub.settings_changed("shared");
        }
        let shared = self.store.get_shared_settings().await?;
        if !shared.link_previews {
            (self.clear_link_preview_cache)();
        }
        if !shared.ocr_enabled {
            (self.clear_ocr_queue)();
        }
        Ok(shared)
    }

    async fn update_desktop_inner(&self, patch: Value) -> DesktopResult<DesktopSurfaceSettings> {
        let _queue = self.desktop_queue.lock().await;
        let current = self.desktop.get().await?;
        let next = self.desktop.update(patch).await?;
        self.after_persist(&next, &current).await;
        Ok(next)
    }

    async fn reset_desktop(&self) -> DesktopResult<DesktopSurfaceSettings> {
        let _queue = self.desktop_queue.lock().await;
        let current = self.desktop.get().await?;
        let next = self.desktop.reset().await?;
        self.after_persist(&next, &current).await;
        Ok(next)
    }

    /// Runs after a durable change; nothing here can fail the update, the settings
    /// file stays authoritative.
    async fn after_persist(&self, next: &DesktopSurfaceSettings, current: &DesktopSurfaceSettings) {
        if next.watcher_paused != current.watcher_paused {
            for listener in self.watcher_listeners.snapshot() {
                listener.watcher_pause_changed(next.watcher_paused).await;
            }
        }
        if next.launch_at_login != current.launch_at_login {
            let _ = self.apply_launch_at_login(next.launch_at_login);
        }
        for listener in self.change_listeners.snapshot() {
            listener(next, current);
        }
        self.hub.settings_changed("surface");
    }
}

#[async_trait]
impl SettingsController for SettingsService {
    async fn get_shared_settings(&self) -> ControllerResult<SharedSettings> {
        self.store.get_shared_settings().await
    }

    async fn update_shared_settings(&self, patch: Value) -> ControllerResult<SharedSettings> {
        self.update_shared(patch).await
    }

    async fn get_desktop_settings(&self) -> ControllerResult<DesktopSurfaceSettings> {
        self.desktop.get().await
    }

    async fn update_desktop_settings(
        &self,
        patch: Value,
    ) -> ControllerResult<DesktopSurfaceSettings> {
        self.update_desktop_inner(patch).await
    }

    async fn pick_ignored_app_executable(&self) -> ControllerResult<Option<String>> {
        self.shell.pick_executable().await
    }

    async fn get_ignored_app_icon(&self, executable: &str) -> ControllerResult<Option<String>> {
        let Some(normalized) = normalize_ignored_app(executable) else {
            return Ok(None);
        };
        let ignored = self.desktop.get().await?.ignored_apps;
        if !ignored.contains(&normalized) || !is_absolute_executable(&normalized) {
            return Ok(None);
        }
        // No retained Settings icon cache: removal immediately revokes access and releases media.
        AppIconService::new(
            Arc::new(IgnoredExecutables(ignored.into_iter().collect())),
            self.icon_lookup.clone(),
            MAX_APP_ICON_DATA_URL_CHARS,
        )
        .get_icon(&normalized)
        .await
    }

    async fn reset_settings(&self) -> ControllerResult<()> {
        self.update_shared(serde_json::to_value(SharedSettings::default())?)
            .await?;
        self.reset_desktop().await?;
        Ok(())
    }
}

#[async_trait]
impl SettingsView for SettingsService {
    async fn shared(&self) -> DesktopResult<SharedSettings> {
        self.store.get_shared_settings().await
    }

    async fn desktop(&self) -> DesktopResult<DesktopSurfaceSettings> {
        self.desktop.get().await
    }

    async fn update_desktop(&self, patch: Value) -> DesktopResult<DesktopSurfaceSettings> {
        self.update_desktop_inner(patch).await
    }
}

impl SettingsHooks for SettingsService {
    fn subscribe_watcher_paused(&self, listener: Arc<dyn WatcherPauseListener>) -> Subscription {
        self.watcher_listeners.add(listener)
    }

    fn subscribe_changes(&self, listener: SettingsChangeListener) -> Subscription {
        self.change_listeners.add(listener)
    }

    fn set_shortcut_gate(&self, gate: Option<Arc<dyn ShortcutGate>>) {
        *self
            .gate
            .gate
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = gate;
    }
}
