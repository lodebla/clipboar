//! Tauri application composition, first-run lifecycle and test-only desktop control.
use crate::{
    ipc::{AppState, TauriEventSink},
    native_drag::TauriNativeDrag,
    ocr::OcrBroker,
    ocr_contract::OcrCompletionSink,
    registry::WindowRegistry,
    system::ShellParts,
};
#[cfg(feature = "e2e")]
use crate::registry::{LABEL_ARMORY, LABEL_OCR_RUNTIME, LABEL_PROFILE_SETUP, LABEL_SETTINGS, LABEL_TOOLTIP};
#[cfg(feature = "e2e")]
use crate::system::TauriSystemShell;
#[cfg(feature = "e2e")]
use desktop_contracts::{ClipboardType, DesktopResult, FileEntry};
use desktop_contracts::ports::{Clock, CryptoEntropy, IdSource, KeyStore, OcrEngine};
use desktop_crypto::OsEntropy;
use desktop_platform::{
    app_icons::{AppIconLookup, SystemAppIconLookup},
    clipboard::{ClipboardObserver, SystemClipboard},
    paste::{PasteClipboard, TargetAdapter},
};
#[cfg(feature = "e2e")]
use desktop_platform::{
    clipboard::clipboard_item,
    images::png_data_url,
    paste::AdapterReadiness,
    ClipboardPort,
};
#[cfg(windows)]
use desktop_platform::paste::WindowsTargetAdapter;
#[cfg(not(windows))]
use desktop_platform::paste::CopyOnlyTargetAdapter;
use desktop_services::{
    controllers::SetupController,
    invoke::SetupDispatcher,
    ports::SystemShell,
    runtime::{DesktopRuntime, RuntimeOptions, UnavailableKeyStore},
    setup::{SetupDeps, SetupOutcome, SetupService, profile_exists},
};
#[cfg(feature = "e2e")]
use desktop_services::ports::Callback;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, PoisonError},
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, Wry};
use tokio::sync::watch;
#[cfg(feature = "e2e")]
use tokio::task::JoinHandle as TokioJoinHandle;

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Default)]
struct LifecycleState {
    runtime: Option<Arc<DesktopRuntime>>,
    setup: Option<Arc<SetupService>>,
    pending_settings: bool,
    shutdown_started: bool,
    final_exit: bool,
    startup_task: Option<tauri::async_runtime::JoinHandle<()>>,
    #[cfg(windows)]
    profile_ownership: Option<crate::profile_ownership::ProfileOwnershipGuard>,
    #[cfg(feature = "e2e")]
    control_server: Option<ControlServer>,
}
struct ExitParts {
    runtime: Option<Arc<DesktopRuntime>>,
    setup: Option<Arc<SetupService>>,
    startup_task: Option<tauri::async_runtime::JoinHandle<()>>,
    #[cfg(windows)]
    profile_ownership: Option<crate::profile_ownership::ProfileOwnershipGuard>,
    #[cfg(feature = "e2e")]
    control_server: Option<ControlServer>,
}

/// Serializes second-instance activation and exit draining across native callbacks.
pub struct AppLifecycle {
    state: Mutex<LifecycleState>,
    shutdown: watch::Sender<bool>,
}
impl AppLifecycle {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(LifecycleState::default()),
            shutdown: watch::Sender::new(false),
        })
    }

    pub fn request_settings(&self) {
        let runtime = {
            let mut state = lock(&self.state);
            if state.shutdown_started { return; }
            match &state.runtime {
                Some(runtime) => Some(runtime.clone()),
                None => {
                    state.pending_settings = true;
                    None
                }
            }
        };
        if let Some(runtime) = runtime {
            // Native window APIs synchronously marshal to the main thread; invoke them only
            // from a worker, never from the single-instance plugin's main-thread callback.
            tauri::async_runtime::spawn(async move { runtime.overlays().request_settings(); });
        }
    }

    fn set_setup(&self, setup: Option<Arc<SetupService>>) {
        lock(&self.state).setup = setup;
    }

    fn set_startup_task(&self, task: tauri::async_runtime::JoinHandle<()>) {
        lock(&self.state).startup_task = Some(task);
    }

    fn install_runtime(
        &self,
        runtime: Arc<DesktopRuntime>,
    ) -> Result<bool, Arc<DesktopRuntime>> {
        let mut state = lock(&self.state);
        if state.shutdown_started { return Err(runtime); }
        state.runtime = Some(runtime);
        Ok(std::mem::take(&mut state.pending_settings))
    }

    #[cfg(feature = "e2e")]
    fn runtime(&self) -> Option<Arc<DesktopRuntime>> {
        lock(&self.state).runtime.clone()
    }

    fn is_shutting_down(&self) -> bool {
        lock(&self.state).shutdown_started
    }

    fn shutdown_receiver(&self) -> watch::Receiver<bool> {
        self.shutdown.subscribe()
    }

    #[cfg(feature = "e2e")]
    fn set_control_server(&self, server: ControlServer) -> Result<(), ControlServer> {
        let mut state = lock(&self.state);
        if state.shutdown_started { return Err(server); }
        state.control_server = Some(server);
        Ok(())
    }

    /// Prevents both normal OS exit requests (`None`) and explicit `app.exit(0)`, drains
    /// the profile on Tokio workers, then allows only the final forced exit.
    pub fn exit_requested(
        self: &Arc<Self>,
        app: AppHandle,
        app_state: Arc<AppState>,
        code: Option<i32>,
        prevent_exit: impl FnOnce(),
    ) {
        let Some(parts) = self.begin_exit(code, prevent_exit) else { return; };
        app_state.set_dispatcher(None);
        app_state.set_setup(None);
        app_state.set_ocr_sink(None);
        let lifecycle = self.clone();
        tauri::async_runtime::spawn(async move {
            #[cfg(feature = "e2e")]
            if let Some(server) = parts.control_server { server.stop().await; }
            if let Some(task) = parts.startup_task { let _ = task.await; }
            // Startup can finish constructing Phase A or the OCR broker while an exit
            // request is already draining; clear those slots again after it settles.
            app_state.set_dispatcher(None);
            app_state.set_setup(None);
            app_state.set_ocr_sink(None);
            if let Some(runtime) = parts.runtime
                && runtime.shutdown().await.is_err()
            {
                eprintln!("DESKTOP_SHUTDOWN_FAILED");
            }
            if let Some(setup) = parts.setup { let _ = setup.finish().await; }
            #[cfg(windows)]
            drop(parts.profile_ownership);
            lock(&lifecycle.state).final_exit = true;
            app.exit(0);
        });
    }

    fn begin_exit(&self, code: Option<i32>, prevent_exit: impl FnOnce()) -> Option<ExitParts> {
        if !matches!(code, None | Some(0)) { return None; }
        let mut state = lock(&self.state);
        if state.final_exit { return None; }
        prevent_exit();
        // Closing Phase A's last window is a handoff, not an explicit quit.
        // Startup checks durable creation before deciding whether to exit.
        if code.is_none() && state.runtime.is_none() && state.startup_task.is_some() {
            return None;
        }
        if state.shutdown_started { return None; }
        state.shutdown_started = true;
        self.shutdown.send_replace(true);
        Some(ExitParts {
            runtime: state.runtime.take(),
            setup: state.setup.take(),
            startup_task: state.startup_task.take(),
            #[cfg(windows)]
            profile_ownership: state.profile_ownership.take(),
            #[cfg(feature = "e2e")]
            control_server: state.control_server.take(),
        })
    }
}

/// Starts composition away from Tauri's UI thread. Tauri window/tray round trips must never
/// block the thread that owns the event loop.
pub fn launch(
    app: AppHandle,
    app_state: Arc<AppState>,
    lifecycle: Arc<AppLifecycle>,
    registry: Arc<WindowRegistry>,
    shell: ShellParts<Wry>,
    native_drag: Arc<TauriNativeDrag<Wry>>,
) {
    let task_lifecycle = lifecycle.clone();
    let task_state = app_state.clone();
    let task_app = app.clone();
    let task = tauri::async_runtime::spawn(async move {
        if let Err(code) = start_application(
            task_app.clone(), task_state.clone(), task_lifecycle.clone(), registry,
            shell, native_drag,
        ).await {
            eprintln!("DESKTOP_STARTUP_FAILED:{code}");
            #[cfg(feature = "e2e")]
            task_lifecycle.stop_control_server().await;
            task_state.set_setup(None);
            task_state.set_dispatcher(None);
            task_state.set_ocr_sink(None);
            if !task_lifecycle.is_shutting_down() { task_app.exit(1); }
        }
    });
    lifecycle.set_startup_task(task);
}

struct Paths {
    user_data: PathBuf,
    home: PathBuf,
    native_host_config: PathBuf,
}

pub(crate) fn is_packaged() -> bool {
    !tauri::is_dev() && !cfg!(feature = "e2e")
}

fn e2e_enabled() -> bool {
    #[cfg(feature = "e2e")]
    { std::env::var("CLIPBOARD_DESKTOP_E2E").as_deref() == Ok("1") }
    #[cfg(not(feature = "e2e"))]
    { false }
}

fn app_paths(app: &AppHandle) -> Result<Paths, &'static str> {
    let os_home = app.path().home_dir().map_err(|_| "HOME_UNAVAILABLE")?;
    let user_data = {
        #[cfg(feature = "e2e")]
        if e2e_enabled() {
            if let Some(path) = std::env::var_os("CLIPBOARD_DESKTOP_USER_DATA") {
                PathBuf::from(path)
            } else {
                default_user_data(&os_home)
            }
        } else {
            default_user_data(&os_home)
        }
        #[cfg(not(feature = "e2e"))]
        { default_user_data(&os_home) }
    };
    let home = if e2e_enabled() {
        #[cfg(feature = "e2e")]
        {
            std::env::var_os("CLIPBOARD_DESKTOP_E2E_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| user_data.clone())
        }
        #[cfg(not(feature = "e2e"))]
        { os_home.clone() }
    } else {
        os_home
    };
    let mut env = HashMap::new();
    if let Some(value) = std::env::var_os(desktop_sync::endpoint::NATIVE_HOST_CONFIG_ENV) {
        env.insert(
            desktop_sync::endpoint::NATIVE_HOST_CONFIG_ENV.to_owned(),
            value.to_string_lossy().into_owned(),
        );
    }
    if e2e_enabled() {
        env.insert("LOCALAPPDATA".to_owned(), home.join("AppData/Local").to_string_lossy().into_owned());
    } else if let Some(value) = std::env::var_os("LOCALAPPDATA") {
        env.insert("LOCALAPPDATA".to_owned(), value.to_string_lossy().into_owned());
    }
    let cwd = std::env::current_dir().unwrap_or_else(|_| home.clone());
    let native_host_config = desktop_sync::endpoint::native_host_config_dir(
        desktop_sync::endpoint::EndpointPlatform::current(),
        &env,
        &home,
        &cwd,
    );
    Ok(Paths { user_data, home, native_host_config })
}

fn default_user_data(home: &Path) -> PathBuf {
    #[cfg(windows)]
    let app_data = std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_else(|| home.join("AppData/Roaming"));
    #[cfg(target_os = "macos")]
    let app_data = home.join("Library/Application Support");
    #[cfg(target_os = "linux")]
    let app_data = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or_else(|| home.join(".config"));
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    let app_data = home.join(".config");
    app_data.join("ClipBoard Manager")
}

#[cfg(windows)]
#[allow(unsafe_code)]
fn locale() -> String {
    let mut buffer = [0_u16; 85];
    // Windows returns the user's BCP-47 locale, including the terminal NUL.
    let length = unsafe { windows::Win32::Globalization::GetUserDefaultLocaleName(&mut buffer) };
    if length > 1 { String::from_utf16_lossy(&buffer[..length as usize - 1]) }
    else { "en-US".to_owned() }
}

#[cfg(not(windows))]
fn locale() -> String {
    std::env::var("LC_ALL")
        .ok()
        .filter(|value| !value.is_empty())
        .or_else(|| std::env::var("LC_MESSAGES").ok().filter(|value| !value.is_empty()))
        .or_else(|| std::env::var("LANG").ok().filter(|value| !value.is_empty()))
        .map(|value| normalize_posix_locale(&value))
        .unwrap_or_else(|| "en-US".to_owned())
}

#[cfg(any(test, not(windows)))]
fn normalize_posix_locale(value: &str) -> String {
    let language = value.split(['.', '@']).next().unwrap_or(value);
    match language {
        "C" | "POSIX" => "en-US".to_owned(),
        _ => language.replace('_', "-"),
    }
}

#[derive(Clone, Copy)]
struct RuntimeClock;
impl Clock for RuntimeClock {
    fn now_ms(&self) -> f64 {
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as f64
    }
}
struct RuntimeIds;
impl IdSource for RuntimeIds {
    fn create_id(&self) -> String { uuid::Uuid::new_v4().to_string() }
}

fn profile_key_store(user_data: &Path, creating: bool) -> Result<Arc<dyn KeyStore>, &'static str> {
    #[cfg(feature = "e2e")]
    if e2e_enabled() {
        if let Some(key) = std::env::var_os("CLIPBOARD_DESKTOP_E2E_KEY") {
            let key = key.to_str().ok_or("E2E_KEY_INVALID")?;
            let store = desktop_e2e_tools::keystore::MemoryKeyStore::from_hex(key)
                .map_err(|_| "E2E_KEY_INVALID")?;
            return Ok(Arc::new(store));
        }
        return Ok(Arc::new(UnavailableKeyStore));
    }
    let result = if creating {
        desktop_platform::windows::LegacySafeStorageKeyStore::create_for_new_profile(user_data)
    } else {
        desktop_platform::windows::LegacySafeStorageKeyStore::open(user_data)
    };
    match result {
        Ok(store) => Ok(Arc::new(store)),
        Err(_) => Ok(Arc::new(UnavailableKeyStore)),
    }
}

async fn start_application(
    app: AppHandle,
    app_state: Arc<AppState>,
    lifecycle: Arc<AppLifecycle>,
    registry: Arc<WindowRegistry>,
    shell: ShellParts<Wry>,
    native_drag: Arc<TauriNativeDrag<Wry>>,
) -> Result<(), &'static str> {
    let paths = app_paths(&app)?;
    #[cfg(windows)]
    {
        use tauri_plugin_dialog::DialogExt;
        let guard = match crate::profile_ownership::acquire(&paths.user_data) {
            Ok(guard) => guard,
            Err(error) => {
                let message = match error {
                    crate::profile_ownership::ProfileOwnershipError::AlreadyInUse =>
                        "Un'altra installazione sta usando il profilo. Chiudila prima di aprire ClipBoard Manager.",
                    crate::profile_ownership::ProfileOwnershipError::Unavailable =>
                        "Impossibile aprire il profilo in sicurezza. Controlla i permessi della cartella e riprova.",
                };
                app.dialog().message(message).title("ClipBoard Manager").blocking_show();
                return Err(error.code());
            }
        };
        let mut state = lock(&lifecycle.state);
        if state.shutdown_started { return Ok(()); }
        state.profile_ownership = Some(guard);
    }
    let clipboard = Arc::new(SystemClipboard::new().map_err(|error| error.code)?);
    #[cfg(feature = "e2e")]
    let external_links = Arc::new(Mutex::new(Vec::<String>::new()));
    let e2e_active = e2e_enabled();
    #[cfg(feature = "e2e")]
    let mut fake_target = None;

    #[cfg(feature = "e2e")]
    if e2e_active {
        let clip = clipboard.clone();
        let clipboard_text: Arc<dyn Fn() -> String + Send + Sync> = Arc::new(move || {
            clip.read_snapshot().ok()
                .and_then(|snapshot| snapshot.items.into_iter().find(|item| item.clip_type == ClipboardType::Text).map(|item| item.content))
                .unwrap_or_default()
        });
        let focused_app = app.clone();
        let focused: Arc<dyn Fn() -> bool + Send + Sync> = Arc::new(move || {
            [LABEL_TOOLTIP, LABEL_ARMORY, LABEL_SETTINGS]
                .iter()
                .any(|label| focused_app.get_webview_window(label).is_some_and(|window| window.is_focused().unwrap_or(false)))
        });
        fake_target = Some(Arc::new(desktop_platform::paste::testing::FakeTargetAdapter::new(clipboard_text, focused)));
    }

    #[cfg(feature = "e2e")]
    if e2e_active && let Some(control_path) = std::env::var_os("CLIPBOARD_DESKTOP_E2E_CONTROL") {
        let control = Arc::new(TestControl {
            app: app.clone(),
            lifecycle: lifecycle.clone(),
            clipboard: clipboard.clone(),
            target: Mutex::new(fake_target.clone()),
            native_drag: native_drag.clone(),
            external_links: external_links.clone(),
        });
        let server = ControlServer::start(control, PathBuf::from(control_path))?;
        if let Err(server) = lifecycle.set_control_server(server) {
            server.stop().await;
            return Err("DESKTOP_SHUTTING_DOWN");
        }
    }
    if lifecycle.is_shutting_down() { return Ok(()); }

    register_packaged_host(&app, &paths).await;
    let entropy: Arc<dyn CryptoEntropy> = Arc::new(OsEntropy);
    let ids: Arc<dyn IdSource> = Arc::new(RuntimeIds);
    let clock: Arc<dyn Clock> = Arc::new(RuntimeClock);
    let existing_profile = profile_exists(&paths.user_data);
    let build = desktop_services::ports::BuildInfo {
        version: app.package_info().version.to_string(),
        platform: std::env::consts::OS.to_owned(),
        arch: std::env::consts::ARCH.to_owned(),
        packaged: is_packaged(),
    };
    let mut setup_handle: Option<Arc<dyn desktop_services::ports::WindowHandle>> = None;

    if !existing_profile && desktop_services::onboarding::first_run_enabled(&build, |name| std::env::var(name).ok()) {
        let key_store = profile_key_store(&paths.user_data, true)?;
        let setup = SetupService::new(SetupDeps {
            user_data_root: paths.user_data.clone(),
            key_store,
            entropy: entropy.clone(),
            clock: clock.clone(),
            ids: ids.clone(),
        });
        let setup_controller: Arc<dyn SetupController> = setup.clone();
        app_state.set_setup(Some(Arc::new(SetupDispatcher::new(setup_controller))));
        lifecycle.set_setup(Some(setup.clone()));
        let factory = shell.windows.clone();
        let setup_window = tauri::async_runtime::spawn_blocking(move || factory.create_profile_setup())
            .await.map_err(|_| "PROFILE_SETUP_WINDOW_FAILED")?
            .map_err(|error| error.code)?;
        setup_handle = Some(setup_window.handle);
        let mut closed = setup_window.closed;
        let mut shutdown = lifecycle.shutdown_receiver();
        tokio::select! {
            _ = setup.wait_for_creation() => {},
            _ = &mut closed => {},
            _ = wait_for_shutdown(&mut shutdown) => {},
        }
        let outcome = setup.finish().await;
        app_state.set_setup(None);
        lifecycle.set_setup(None);
        match outcome {
            SetupOutcome::Created => {
                if let Some(handle) = &setup_handle { handle.hide(); }
            }
            SetupOutcome::Cancelled => {
                if !lifecycle.is_shutting_down() { app.exit(0); }
                return Ok(());
            }
        }
    }
    if lifecycle.is_shutting_down() { return Ok(()); }

    let key_store = profile_key_store(&paths.user_data, false)?;
    let icon_lookup: Arc<dyn AppIconLookup> = Arc::new(SystemAppIconLookup::new().map_err(|error| error.code)?);
    let ocr = Arc::new(OcrBroker::new(app.clone(), registry.clone()));
    let ocr_engine: Arc<dyn OcrEngine> = ocr.clone();
    let ocr_sink: Arc<dyn OcrCompletionSink> = ocr.clone();
    app_state.set_ocr_sink(Some(ocr_sink));
    let clipboard_observer: Arc<dyn ClipboardObserver> = clipboard.clone();
    let paste_clipboard: Arc<dyn PasteClipboard> = clipboard.clone();
    let target_adapter: Arc<dyn TargetAdapter> = if e2e_active {
        #[cfg(feature = "e2e")]
        if let Some(target) = fake_target.clone() { target } else { production_target() }
        #[cfg(not(feature = "e2e"))]
        { production_target() }
    } else {
        production_target()
    };
    let direct_paste = e2e_active || cfg!(windows);
    let shell_port: Arc<dyn SystemShell> = {
        #[cfg(feature = "e2e")]
        if e2e_active {
            Arc::new(E2eSystemShell { inner: shell.system.clone(), external_links })
        } else {
            shell.system.clone()
        }
        #[cfg(not(feature = "e2e"))]
        { shell.system.clone() }
    };
    let events = Arc::new(TauriEventSink::new(app.clone(), registry.clone()));
    let onboarding_pending = desktop_services::onboarding::read_onboarding_state(&paths.user_data)
        .is_some_and(|state| state.completed_at.is_none());
    let publish_state = app_state.clone();
    let publish_lifecycle = lifecycle.clone();
    let options = RuntimeOptions {
        user_data_root: paths.user_data,
        home_dir: paths.home,
        native_host_config_dir: paths.native_host_config,
        locale: locale(),
        version: build.version,
        platform: build.platform,
        arch: build.arch,
        key_store,
        entropy,
        clock,
        ids,
        events,
        windows: shell.windows,
        tray_factory: shell.tray,
        shortcuts_port: shell.shortcuts,
        shell: shell_port,
        clipboard_observer,
        paste_clipboard,
        target_adapter,
        direct_paste,
        icon_lookup,
        native_drag,
        ocr_engine,
        shutdown_ocr: Arc::new(move || ocr.shutdown()),
        publish_dispatcher: Arc::new(move |dispatcher| {
            if dispatcher.is_some() && publish_lifecycle.is_shutting_down() {
                return Err(desktop_contracts::DesktopError::new("DESKTOP_SHUTTING_DOWN", "The application is shutting down"));
            }
            publish_state.set_dispatcher(dispatcher);
            Ok(())
        }),
    };
    let runtime = DesktopRuntime::start(options).await.map_err(|error| error.code)?;
    match lifecycle.install_runtime(runtime.clone()) {
        Ok(open_settings) => {
            if let Some(handle) = setup_handle { handle.destroy(); }
            if open_settings || onboarding_pending {
                let overlays = runtime.overlays().clone();
                tokio::spawn(async move { overlays.request_settings(); });
            }
            Ok(())
        }
        Err(runtime) => {
            runtime.shutdown().await.map_err(|error| error.code)?;
            Ok(())
        }
    }
}

async fn wait_for_shutdown(receiver: &mut watch::Receiver<bool>) {
    if *receiver.borrow() { return; }
    let _ = receiver.changed().await;
}

fn production_target() -> Arc<dyn TargetAdapter> {
    #[cfg(windows)]
    { Arc::new(WindowsTargetAdapter::new()) }
    #[cfg(not(windows))]
    { Arc::new(CopyOnlyTargetAdapter) }
}

async fn register_packaged_host(app: &AppHandle, paths: &Paths) {
    #[cfg(windows)]
    if is_packaged() {
        let Ok(resources) = app.path().resource_dir() else {
            eprintln!("NATIVE_HOST_RESOURCES_UNAVAILABLE");
            return;
        };
        let host = desktop_services::native_host::PackagedHost {
            resources_path: &resources,
            config_dir: &paths.native_host_config,
            home_dir: &paths.home,
        };
        let result = desktop_services::native_host::register_packaged_native_host(
            &host,
            &desktop_services::native_host::WindowsRegistry,
            &desktop_services::native_host::ProcessHostProbe::default(),
        ).await;
        match result {
            Ok(result) => eprintln!("{}", result.code.as_str()),
            Err(error) => eprintln!("NATIVE_HOST_REGISTRATION_FAILED:{}", error.code),
        }
    }
    #[cfg(not(windows))]
    { let _ = (app, paths); }
}

#[cfg(feature = "e2e")]
impl AppLifecycle {
    async fn stop_control_server(&self) {
        let server = lock(&self.state).control_server.take();
        if let Some(server) = server { server.stop().await; }
    }
}

#[cfg(feature = "e2e")]
struct E2eSystemShell {
    inner: Arc<TauriSystemShell<Wry>>,
    external_links: Arc<Mutex<Vec<String>>>,
}
#[cfg(feature = "e2e")]
#[async_trait::async_trait]
impl SystemShell for E2eSystemShell {
    fn open_external(&self, url: &str) -> DesktopResult<()> {
        let url = crate::system::validate_external_url(url)?;
        lock(&self.external_links).push(url);
        Ok(())
    }
    async fn pick_executable(&self) -> DesktopResult<Option<String>> { self.inner.pick_executable().await }
    fn set_launch_at_login(&self, enabled: bool) -> DesktopResult<()> { self.inner.set_launch_at_login(enabled) }
    fn launch_at_login_supported(&self) -> bool { self.inner.launch_at_login_supported() }
    fn on_app_focus(&self, listener: Callback) { self.inner.on_app_focus(listener); }
    fn notify(&self, message: &str) -> DesktopResult<()> { self.inner.notify(message) }
    fn quit(&self) { self.inner.quit(); }
}

#[cfg(feature = "e2e")]
struct TestControl {
    app: AppHandle,
    lifecycle: Arc<AppLifecycle>,
    clipboard: Arc<SystemClipboard>,
    target: Mutex<Option<Arc<desktop_platform::paste::testing::FakeTargetAdapter>>>,
    native_drag: Arc<TauriNativeDrag<Wry>>,
    external_links: Arc<Mutex<Vec<String>>>,
}

#[cfg(feature = "e2e")]
struct ControlResult {
    result: serde_json::Value,
    after_reply: Option<Callback>,
}

#[cfg(feature = "e2e")]
impl TestControl {
    fn runtime(&self) -> Result<Arc<DesktopRuntime>, &'static str> {
        self.lifecycle.runtime().ok_or("RUNTIME_NOT_READY")
    }

    async fn execute(&self, method: &str, params: serde_json::Value) -> Result<ControlResult, &'static str> {
        use serde_json::{Value, json};
        let success = |result| Ok(ControlResult { result, after_reply: None });
        match method {
            "openTooltip" => { self.runtime()?.overlays().open(desktop_platform::paste::OverlaySource::Tooltip).await; success(Value::Null) }
            "openArmory" => { self.runtime()?.overlays().open(desktop_platform::paste::OverlaySource::QuickArmory).await; success(Value::Null) }
            "openSettings" => { self.runtime()?.overlays().request_settings(); success(Value::Null) }
            "toggleOverlay" => {
                let surface = params.get("surface").and_then(Value::as_str).ok_or("INVALID_REQUEST")?;
                let source = match surface {
                    "tooltip" => desktop_platform::paste::OverlaySource::Tooltip,
                    "quick-armory" => desktop_platform::paste::OverlaySource::QuickArmory,
                    _ => return Err("INVALID_REQUEST"),
                };
                self.runtime()?.overlays().toggle(source).await;
                success(Value::Null)
            }
            "windowInfo" => success(self.window_info(required_string(&params, "label")?)),
            "setBounds" => { self.set_bounds(required_string(&params, "label")?, params.get("bounds").ok_or("INVALID_REQUEST")?)?; success(Value::Null) }
            "focus" => { self.focus_window(required_string(&params, "label")?)?; success(Value::Null) }
            "blur" => { self.blur_window(required_string(&params, "label")?)?; success(Value::Null) }
            "hide" => { self.window(required_string(&params, "label")?)?.hide().map_err(|_| "WINDOW_ACTION_FAILED")?; success(Value::Null) }
            "closeWindow" => {
                let window = self.window(required_string(&params, "label")?)?;
                Ok(ControlResult { result: Value::Null, after_reply: Some(Arc::new(move || {
                    if window.close().is_err() { eprintln!("DESKTOP_WINDOW_CLOSE_FAILED"); }
                })) })
            }
            "writeClipboardText" => {
                let text = params.get("text").and_then(Value::as_str).ok_or("INVALID_REQUEST")?;
                self.clipboard.write_items(&[clipboard_item(ClipboardType::Text, text.to_owned(), None)]).map_err(|_| "CLIPBOARD_UNAVAILABLE")?;
                success(Value::Null)
            }
            "readClipboardText" => {
                let text = self.clipboard.read_snapshot().map_err(|_| "CLIPBOARD_UNAVAILABLE")?
                    .items.into_iter().find(|item| item.clip_type != ClipboardType::Image).map_or_else(String::new, |item| item.content);
                success(json!(text))
            }
            "writeClipboardImage" => {
                let size = params.get("size").and_then(Value::as_u64).filter(|size| (1..=512).contains(size)).ok_or("INVALID_REQUEST")? as u32;
                let pixels = image::RgbaImage::from_pixel(size, size, image::Rgba([190, 55, 135, 255]));
                let data_url = png_data_url(&image::DynamicImage::ImageRgba8(pixels)).map_err(|_| "IMAGE_ENCODING_FAILED")?;
                self.clipboard.write_items(&[clipboard_item(ClipboardType::Image, data_url, None)]).map_err(|_| "CLIPBOARD_UNAVAILABLE")?;
                success(Value::Null)
            }
            "readClipboardImage" => {
                let data_url = self.clipboard.read_snapshot().map_err(|_| "CLIPBOARD_UNAVAILABLE")?
                    .items.into_iter().find(|item| item.clip_type == ClipboardType::Image).map(|item| item.content);
                success(json!({"dataUrl": data_url}))
            }
            "writeClipboardFiles" => {
                let paths = params.get("paths").and_then(Value::as_array).ok_or("INVALID_REQUEST")?;
                if paths.len() > desktop_platform::clipboard::files::MAX_FILES { return Err("INVALID_REQUEST"); }
                let files = paths.iter().map(|entry| {
                    let path = entry.as_str().ok_or("INVALID_REQUEST")?;
                    if !desktop_platform::clipboard::files::valid_path(path) || !Path::new(path).is_absolute() { return Err("INVALID_REQUEST"); }
                    let metadata = std::fs::metadata(path).map_err(|_| "FILE_UNAVAILABLE")?;
                    if !metadata.is_file() { return Err("FILE_UNAVAILABLE"); }
                    let file = Path::new(path);
                    let name = file.file_name().ok_or("INVALID_REQUEST")?.to_string_lossy().into_owned();
                    let extension = file.extension().map_or_else(String::new, |value| value.to_string_lossy().into_owned());
                    let modified_at = metadata.modified().ok().and_then(|time| time.duration_since(UNIX_EPOCH).ok()).map(|time| time.as_millis() as f64);
                    Ok(FileEntry { path: path.to_owned(), name, size: metadata.len() as f64, extension, modified_at, preview: None })
                }).collect::<Result<Vec<_>, &'static str>>()?;
                let content = files.iter().map(|file| file.path.as_str()).collect::<Vec<_>>().join("\n");
                self.clipboard.write_items(&[clipboard_item(ClipboardType::File, content, Some(files))]).map_err(|_| "CLIPBOARD_UNAVAILABLE")?;
                success(Value::Null)
            }
            "readClipboardFiles" => {
                let files = self.clipboard.read_snapshot().map_err(|_| "CLIPBOARD_UNAVAILABLE")?
                    .items.into_iter().find(|item| item.clip_type == ClipboardType::File)
                    .and_then(|item| item.files).unwrap_or_default();
                success(json!(files.into_iter().map(|file| json!({"path": file.path, "name": file.name})).collect::<Vec<_>>()))
            }
            "setTargetAvailable" => {
                let available = params.get("available").and_then(Value::as_bool).ok_or("INVALID_REQUEST")?;
                self.fake_target()?.set_target_available(available);
                success(Value::Null)
            }
            "setTargetReadiness" => {
                let state = required_string(&params, "state")?;
                let readiness = match state {
                    "starting" => AdapterReadiness::Starting,
                    "ready" => AdapterReadiness::Ready,
                    "unavailable" => AdapterReadiness::Unavailable,
                    _ => return Err("INVALID_REQUEST"),
                };
                self.fake_target()?.set_readiness(readiness);
                success(Value::Null)
            }
            "injections" => {
                let values = self.fake_target()?.injections.lock().map_err(|_| "TARGET_UNAVAILABLE")?
                    .iter().map(|(window_id, clipboard_text)| json!({"windowId": window_id, "clipboardText": clipboard_text})).collect::<Vec<_>>();
                success(json!(values))
            }
            "reactivations" => {
                let values = self.fake_target()?.reactivations.lock().map_err(|_| "TARGET_UNAVAILABLE")?.clone();
                success(json!(values))
            }
            "trayMenu" => {
                let entries = self.runtime()?.tray_menu().into_iter().filter(|item| !item.separator).map(|item| json!({
                    "id": item.id.unwrap_or_default(), "label": item.label.unwrap_or_default(), "enabled": item.enabled,
                })).collect::<Vec<_>>();
                success(json!(entries))
            }
            "clickTrayItem" => {
                let id = required_string(&params, "id")?;
                let item = self.runtime()?.tray_menu().into_iter().find(|item| !item.separator && item.id.as_deref() == Some(id)).ok_or("TRAY_ITEM_NOT_FOUND")?;
                if let Some(click) = item.click {
                    if id == "quit" { Ok(ControlResult { result: Value::Null, after_reply: Some(click) }) }
                    else { click(); success(Value::Null) }
                } else { Err("TRAY_ITEM_DISABLED") }
            }
            "externalLinks" => success(json!(lock(&self.external_links).clone())),
            "runtimeStatus" => {
                let runtime = self.lifecycle.runtime();
                let ready = runtime.is_some();
                // Runtime installation happens only after the native tray factory succeeds.
                let tray_ready = ready;
                let readiness = runtime.as_ref().map_or("starting", |runtime| match runtime.target_readiness() {
                    AdapterReadiness::Starting => "starting",
                    AdapterReadiness::Ready => "ready",
                    AdapterReadiness::Unavailable => "unavailable",
                });
                let drag_active = self.native_drag.is_active();
                success(json!({
                    "pid": std::process::id(), "ready": ready, "started": ready,
                    "trayReady": tray_ready, "targetReadiness": readiness,
                    "imageDragActive": drag_active, "privateExportActive": drag_active,
                }))
            }
            "quit" => {
                let app = self.app.clone();
                Ok(ControlResult { result: Value::Null, after_reply: Some(Arc::new(move || app.exit(0))) })
            }
            _ => Err("UNKNOWN_METHOD"),
        }
    }

    fn fake_target(&self) -> Result<Arc<desktop_platform::paste::testing::FakeTargetAdapter>, &'static str> {
        lock(&self.target).clone().ok_or("TARGET_UNAVAILABLE")
    }

    fn window(&self, label: &str) -> Result<tauri::WebviewWindow<Wry>, &'static str> {
        let native_label = match label {
            "tooltip" => LABEL_TOOLTIP,
            "armory" => LABEL_ARMORY,
            "settings" => LABEL_SETTINGS,
            "first-run" => LABEL_PROFILE_SETUP,
            "ocr-runtime" => LABEL_OCR_RUNTIME,
            _ => return Err("INVALID_REQUEST"),
        };
        self.app.get_webview_window(native_label).ok_or("WINDOW_NOT_FOUND")
    }

    fn window_info(&self, label: &str) -> serde_json::Value {
        use serde_json::json;
        if !matches!(label, "tooltip" | "armory" | "settings" | "first-run" | "ocr-runtime") {
            return json!({"label": label, "visible": false, "focused": false, "bounds": null, "workArea": null});
        }
        let Ok(window) = self.window(label) else {
            return json!({"label": label, "visible": false, "focused": false, "bounds": null, "workArea": null});
        };
        let bounds = match (window.outer_position(), window.outer_size()) {
            (Ok(position), Ok(size)) => Some(json!({"x": position.x, "y": position.y, "width": size.width, "height": size.height})),
            _ => None,
        };
        let work_area = window.current_monitor().ok().flatten().map(|monitor| {
            let area = monitor.work_area();
            json!({
                "x": area.position.x,
                "y": area.position.y,
                "width": area.size.width,
                "height": area.size.height,
            })
        });
        let url = window.url().ok().map(|url| url.to_string());
        json!({"label": label, "visible": window.is_visible().unwrap_or(false), "focused": window.is_focused().unwrap_or(false), "bounds": bounds, "workArea": work_area, "url": url})
    }

    fn set_bounds(&self, label: &str, bounds: &serde_json::Value) -> Result<(), &'static str> {
        let number = |key: &str| bounds.get(key).and_then(serde_json::Value::as_f64).filter(|value| value.is_finite()).ok_or("INVALID_REQUEST");
        let x = number("x")?;
        let y = number("y")?;
        let width = number("width")?;
        let height = number("height")?;
        if width < 1.0 || height < 1.0 || x < i32::MIN as f64 || x > i32::MAX as f64 || y < i32::MIN as f64 || y > i32::MAX as f64 || width > u32::MAX as f64 || height > u32::MAX as f64 {
            return Err("INVALID_REQUEST");
        }
        let window = self.window(label)?;
        window.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(x.round() as i32, y.round() as i32))).map_err(|_| "WINDOW_ACTION_FAILED")?;
        window.set_size(tauri::Size::Physical(tauri::PhysicalSize::new(width.round() as u32, height.round() as u32))).map_err(|_| "WINDOW_ACTION_FAILED")
    }

    fn focus_window(&self, label: &str) -> Result<(), &'static str> {
        let window = self.window(label)?;
        window.show().map_err(|_| "WINDOW_ACTION_FAILED")?;
        window.unminimize().map_err(|_| "WINDOW_ACTION_FAILED")?;
        window.set_focus().map_err(|_| "WINDOW_ACTION_FAILED")
    }

    fn blur_window(&self, label: &str) -> Result<(), &'static str> {
        self.window(label)?;
        let other = if label == "settings" { "tooltip" } else { "settings" };
        self.focus_window(other)
    }
}

#[cfg(feature = "e2e")]
fn required_string<'a>(value: &'a serde_json::Value, key: &str) -> Result<&'a str, &'static str> {
    value.get(key).and_then(serde_json::Value::as_str).ok_or("INVALID_REQUEST")
}

#[cfg(feature = "e2e")]
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ControlRequest {
    id: serde_json::Value,
    token: String,
    method: String,
    #[serde(default = "empty_params")]
    params: serde_json::Value,
}
#[cfg(feature = "e2e")]
fn empty_params() -> serde_json::Value { serde_json::json!({}) }

#[cfg(feature = "e2e")]
struct ControlServer {
    path: PathBuf,
    task: TokioJoinHandle<()>,
}
#[cfg(feature = "e2e")]
impl ControlServer {
    fn start(control: Arc<TestControl>, path: PathBuf) -> Result<Self, &'static str> {
        use desktop_contracts::ports::CryptoEntropy;
        use serde_json::json;
        let std_listener = std::net::TcpListener::bind(("127.0.0.1", 0)).map_err(|_| "CONTROL_BIND_FAILED")?;
        std_listener.set_nonblocking(true).map_err(|_| "CONTROL_BIND_FAILED")?;
        let listener = tokio::net::TcpListener::from_std(std_listener).map_err(|_| "CONTROL_BIND_FAILED")?;
        let port = listener.local_addr().map_err(|_| "CONTROL_BIND_FAILED")?.port();
        let mut random = [0_u8; 32];
        OsEntropy.fill_bytes(&mut random).map_err(|_| "CONTROL_TOKEN_FAILED")?;
        let mut token = String::with_capacity(64);
        for byte in random { use std::fmt::Write; let _ = write!(&mut token, "{byte:02x}"); }
        if let Some(parent) = path.parent() { std::fs::create_dir_all(parent).map_err(|_| "CONTROL_DISCOVERY_FAILED")?; }
        let discovery = json!({"port": port, "token": token});
        let bytes = serde_json::to_vec(&discovery).map_err(|_| "CONTROL_DISCOVERY_FAILED")?;
        let mut open = std::fs::OpenOptions::new();
        open.create(true).truncate(true).write(true);
        #[cfg(unix)]
        { use std::os::unix::fs::OpenOptionsExt; open.mode(0o600); }
        use std::io::Write as _;
        let mut file = open.open(&path).map_err(|_| "CONTROL_DISCOVERY_FAILED")?;
        #[cfg(unix)]
        { use std::os::unix::fs::PermissionsExt; std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).map_err(|_| "CONTROL_DISCOVERY_FAILED")?; }
        file.write_all(&bytes).and_then(|()| file.write_all(b"\n")).and_then(|()| file.sync_all()).map_err(|_| "CONTROL_DISCOVERY_FAILED")?;
        let task = tokio::spawn(async move { serve_control(listener, control, token).await; });
        Ok(Self { path, task })
    }
    async fn stop(self) {
        self.task.abort();
        let _ = self.task.await;
        let _ = std::fs::remove_file(self.path);
    }
}

#[cfg(feature = "e2e")]
async fn serve_control(listener: tokio::net::TcpListener, control: Arc<TestControl>, token: String) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    const MAX_LINE: usize = 1024 * 1024;
    loop {
        let (mut socket, _) = match listener.accept().await { Ok(value) => value, Err(_) => break };
        loop {
            let mut line = Vec::with_capacity(2048);
            let read_result = loop {
                match socket.read_u8().await {
                    Ok(b'\n') => break Ok(()),
                    Ok(byte) if line.len() < MAX_LINE => line.push(byte),
                    Ok(_) => break Err(()),
                    Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof && line.is_empty() => break Err(()),
                    Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => break Ok(()),
                    Err(_) => break Err(()),
                }
            };
            if read_result.is_err() { break; }
            if line.is_empty() { continue; }
            let response = match serde_json::from_slice::<ControlRequest>(&line) {
                Ok(request) if request.token == token => {
                    match control.execute(&request.method, request.params).await {
                        Ok(result) => (request.id, Some(result.result), None, result.after_reply),
                        Err(error) => (request.id, None, Some(error), None),
                    }
                }
                Ok(request) => (request.id, None, Some("UNAUTHORIZED"), None),
                Err(_) => (serde_json::Value::Null, None, Some("INVALID_REQUEST"), None),
            };
            let (id, result, error, after_reply) = response;
            let mut encoded = if let Some(error) = error { serde_json::to_vec(&serde_json::json!({"id": id, "error": error})) }
                else { serde_json::to_vec(&serde_json::json!({"id": id, "result": result.unwrap_or(serde_json::Value::Null)})) }
                .unwrap_or_else(|_| b"{\"id\":null,\"error\":\"ENCODING_FAILED\"}".to_vec());
            encoded.push(b'\n');
            if socket.write_all(&encoded).await.is_err() || socket.flush().await.is_err() { break; }
            if let Some(action) = after_reply { action(); }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn setup_window_closure_preserves_startup_but_explicit_quit_drains_once() {
        let lifecycle = AppLifecycle::new();
        lock(&lifecycle.state).startup_task = Some(tauri::async_runtime::spawn(async {}));
        let prevented = Cell::new(0);
        let prevent = || prevented.set(prevented.get() + 1);
        assert!(lifecycle.begin_exit(None, prevent).is_none());
        assert!(!lifecycle.is_shutting_down());
        let parts = lifecycle.begin_exit(Some(0), prevent).unwrap();
        assert!(parts.startup_task.is_some());
        assert!(lifecycle.is_shutting_down());
        assert!(lifecycle.begin_exit(Some(0), prevent).is_none());
        assert_eq!(prevented.get(), 3);
        lock(&lifecycle.state).final_exit = true;
        assert!(lifecycle.begin_exit(Some(0), prevent).is_none());
        assert_eq!(prevented.get(), 3);
    }

    #[test]
    fn implicit_exit_outside_startup_drains_and_failure_exits_remain_unblocked() {
        let lifecycle = AppLifecycle::new();
        let prevented = Cell::new(false);
        assert!(lifecycle.begin_exit(Some(1), || prevented.set(true)).is_none());
        assert!(!prevented.get());
        assert!(!lifecycle.is_shutting_down());
        assert!(lifecycle.begin_exit(None, || prevented.set(true)).is_some());
        assert!(prevented.get());
        assert!(lifecycle.is_shutting_down());
    }

    #[test]
    fn early_settings_activation_is_queued_but_ignored_during_shutdown() {
        let lifecycle = AppLifecycle::new();
        lifecycle.request_settings();
        assert!(std::mem::take(&mut lock(&lifecycle.state).pending_settings));
        lifecycle.begin_exit(Some(0), || {}).unwrap();
        lifecycle.request_settings();
        assert!(!lock(&lifecycle.state).pending_settings);
    }

    #[test]
    fn posix_locale_aliases_preserve_the_legacy_resolved_search_language() {
        for (platform, resolved) in [
            ("C.utf8", "en-US"), ("POSIX", "en-US"),
            ("it_IT.UTF-8", "it-IT"), ("tr_TR@latin", "tr-TR"),
        ] {
            assert_eq!(normalize_posix_locale(platform), resolved);
        }
    }
}
