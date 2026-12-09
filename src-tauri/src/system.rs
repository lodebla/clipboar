//! SystemShell over tauri-plugin-dialog, the opener, launch-at-login and quit.
//!
//! * `pick_executable`: the native open dialog through the dialog plugin's callback API. The
//!   future waits on a channel, so no thread is blocked and no parent window is needed. The
//!   dialog plugin must be registered on the app (otherwise the call fails with
//!   `DIALOG_UNAVAILABLE` instead of panicking). The picker is titled like the Electron one and
//!   filters to `.exe` on Windows; the native dialog has no custom confirm-button label.
//! * `open_external`: the URL is re-validated (parseable `http`/`https` only) and handed to the OS
//!   in its normalized form by [`crate::effects::open_url`]; nothing goes through a shell.
//! * `set_launch_at_login`: a `HKCU\...\Run` value on packaged Windows builds, a no-op elsewhere.
//! * `on_app_focus`: the application-wide focus signal the window factory feeds.
//! * `notify`: a system notification ([`crate::effects::show_notification`]).
//! * `quit`: `AppHandle::exit(0)`; the integrator owns the orderly shutdown behind it.
//!
//! [`ShellParts`] builds all four shell adapters over one app, sharing the window registry and
//! the focus signal.
use crate::effects::{EffectError, open_url, show_notification};
use crate::registry::WindowRegistry;
use crate::shortcuts::TauriShortcutPort;
use crate::tray::TauriTrayFactory;
use crate::windows::{AppFocusHub, DragProbe, TauriWindowFactory, WindowFactoryOptions};
use async_trait::async_trait;
use desktop_contracts::{DesktopError, DesktopResult};
use desktop_services::ports::{Callback, SystemShell};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{AppHandle, Manager, Runtime, Url};
use tauri_plugin_dialog::Dialog;

/// Title of the executable picker.
const PICK_TITLE: &str = "Scegli eseguibile da ignorare";

/// Name of the picker's executable filter (Windows).
const EXECUTABLE_FILTER_NAME: &str = "Applicazioni";

/// Fixed name of the Run value: the installer removes exactly this value on uninstall.
pub const RUN_VALUE_NAME: &str = "ClipBoard Manager";

/// Opens a validated URL in the default browser.
trait UrlOpener: Send + Sync {
    fn open(&self, url: &str) -> Result<(), EffectError>;
}

/// The real opener: the operating system's default handler.
struct DefaultBrowser;

impl UrlOpener for DefaultBrowser {
    fn open(&self, url: &str) -> Result<(), EffectError> {
        open_url(url)
    }
}

/// The per-user "run at login" registration: one named value holding the command line.
trait RunKeyStore: Send + Sync {
    /// Creates or replaces the value.
    fn set(&self, command: &str) -> DesktopResult<()>;
    /// Removes the value; removing a missing value succeeds.
    fn remove(&self) -> DesktopResult<()>;
}

fn launch_error() -> DesktopError {
    DesktopError::new(
        "LAUNCH_AT_LOGIN_FAILED",
        "The run-at-login registration could not be updated.",
    )
}

/// The Windows registry store.
#[cfg(windows)]
mod windows_run_key {
    use super::{RUN_VALUE_NAME, RunKeyStore, launch_error};
    use desktop_contracts::DesktopResult;
    use windows_registry::{CURRENT_USER, Type};

    const RUN_PATH: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
    const APPROVED_PATH: &str =
        r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
    /// The "enabled" marker Task Manager's Startup tab reads.
    const APPROVED_ENABLED: [u8; 12] = [0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    /// `HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND)`.
    const VALUE_NOT_FOUND: u32 = 0x8007_0002;

    pub(super) struct WindowsRunKey;

    impl RunKeyStore for WindowsRunKey {
        fn set(&self, command: &str) -> DesktopResult<()> {
            let run = CURRENT_USER.create(RUN_PATH).map_err(|_| launch_error())?;
            run.set_string(RUN_VALUE_NAME, command)
                .map_err(|_| launch_error())?;
            // Like Electron's `setLoginItemSettings`: re-enable an entry the user turned off in
            // Task Manager. Best effort; the Run value above is what registers the launch.
            if let Ok(approved) = CURRENT_USER.create(APPROVED_PATH) {
                let _ = approved.set_bytes(RUN_VALUE_NAME, Type::Bytes, &APPROVED_ENABLED);
            }
            Ok(())
        }

        fn remove(&self) -> DesktopResult<()> {
            let run = CURRENT_USER.create(RUN_PATH).map_err(|_| launch_error())?;
            match run.remove_value(RUN_VALUE_NAME) {
                Ok(()) => {}
                Err(error) if error.code().0 as u32 == VALUE_NOT_FOUND => {}
                Err(_) => return Err(launch_error()),
            }
            if let Ok(approved) = CURRENT_USER.create(APPROVED_PATH) {
                let _ = approved.remove_value(RUN_VALUE_NAME);
            }
            Ok(())
        }
    }
}

/// Where the store comes from on this platform.
#[cfg(windows)]
fn platform_run_key() -> Arc<dyn RunKeyStore> {
    Arc::new(windows_run_key::WindowsRunKey)
}

/// There is no run-at-login store outside Windows; `launch_at_login_supported` is false there, so
/// this is never asked to write anything.
#[cfg(not(windows))]
struct UnavailableRunKey;

#[cfg(not(windows))]
impl RunKeyStore for UnavailableRunKey {
    fn set(&self, _command: &str) -> DesktopResult<()> {
        Err(launch_error())
    }

    fn remove(&self) -> DesktopResult<()> {
        Err(launch_error())
    }
}

#[cfg(not(windows))]
fn platform_run_key() -> Arc<dyn RunKeyStore> {
    Arc::new(UnavailableRunKey)
}

/// Whether run-at-login is meaningful: a packaged Windows build.
fn launch_supported(packaged: bool) -> bool {
    packaged && cfg!(windows)
}

/// The command line registered for launch: the executable path, quoted.
fn run_command(executable: &Path) -> String {
    format!("\"{}\"", executable.display())
}

fn current_executable() -> Option<PathBuf> {
    std::env::current_exe().ok()
}

struct LaunchAtLogin {
    supported: bool,
    store: Arc<dyn RunKeyStore>,
    executable: fn() -> Option<PathBuf>,
}

impl LaunchAtLogin {
    fn apply(&self, enabled: bool) -> DesktopResult<()> {
        if !self.supported {
            return Ok(());
        }
        if !enabled {
            return self.store.remove();
        }
        let executable = (self.executable)().ok_or_else(launch_error)?;
        self.store.set(&run_command(&executable))
    }
}

/// The system shell adapter.
pub struct TauriSystemShell<R: Runtime> {
    app: AppHandle<R>,
    focus: Arc<AppFocusHub>,
    launch: LaunchAtLogin,
    opener: Arc<dyn UrlOpener>,
}

impl<R: Runtime> TauriSystemShell<R> {
    /// Creates the shell. `focus` is the signal the window factory feeds (see [`ShellParts`]);
    /// `packaged` is true for an installed build, the only kind that registers run-at-login.
    pub fn new(app: AppHandle<R>, focus: Arc<AppFocusHub>, packaged: bool) -> Self {
        Self::with_seams(
            app,
            focus,
            LaunchAtLogin {
                supported: launch_supported(packaged),
                store: platform_run_key(),
                executable: current_executable,
            },
            Arc::new(DefaultBrowser),
        )
    }

    fn with_seams(
        app: AppHandle<R>,
        focus: Arc<AppFocusHub>,
        launch: LaunchAtLogin,
        opener: Arc<dyn UrlOpener>,
    ) -> Self {
        Self {
            app,
            focus,
            launch,
            opener,
        }
    }
}

#[async_trait]
impl<R: Runtime> SystemShell for TauriSystemShell<R> {
    /// Shows the native picker and returns the chosen file path, or `None` when cancelled.
    async fn pick_executable(&self) -> DesktopResult<Option<String>> {
        let (sender, receiver) = tokio::sync::oneshot::channel();
        {
            let dialog = self.app.try_state::<Dialog<R>>().ok_or_else(|| {
                DesktopError::new("DIALOG_UNAVAILABLE", "The file dialog is not available.")
            })?;
            let mut picker = dialog.file().set_title(PICK_TITLE);
            if cfg!(windows) {
                picker = picker.add_filter(EXECUTABLE_FILTER_NAME, &["exe"]);
            }
            picker.pick_file(move |picked| {
                let path = picked
                    .and_then(|file| file.into_path().ok())
                    .map(|path| path.to_string_lossy().into_owned());
                let _ = sender.send(path);
            });
        }
        receiver.await.map_err(|_| {
            DesktopError::new("DIALOG_FAILED", "The file dialog closed without an answer.")
        })
    }

    /// Opens an `http`/`https` link. Anything else (other schemes, relative or malformed text) is
    /// refused, even though the caller validated it already: this is the last line before the OS.
    fn open_external(&self, url: &str) -> DesktopResult<()> {
        let url = validate_external_url(url)?;
        self.opener.open(&url).map_err(|_| {
            DesktopError::new("OPEN_EXTERNAL_FAILED", "The link could not be opened.")
        })
    }


    fn set_launch_at_login(&self, enabled: bool) -> DesktopResult<()> {
        self.launch.apply(enabled)
    }

    fn launch_at_login_supported(&self) -> bool {
        self.launch.supported
    }

    fn on_app_focus(&self, listener: Callback) {
        self.focus.subscribe(listener);
    }

    /// A toast under the bundle identifier, the AppUserModelID the installer puts on the Start
    /// menu shortcut. Other platforms have no implementation: the error says so.
    fn notify(&self, message: &str) -> DesktopResult<()> {
        show_notification(&self.app.config().identifier, message).map_err(|error| {
            let code = match error {
                EffectError::Unsupported => "NOTIFICATION_UNSUPPORTED",
                EffectError::Invalid | EffectError::Failed => "NOTIFICATION_FAILED",
            };
            eprintln!("{code}");
            DesktopError::new(code, "The notification could not be shown.")
        })
    }

    /// Asks the app to exit. Tauri answers with `RunEvent::ExitRequested { code: Some(0) }`; the
    /// integrator prevents that exit, runs the asynchronous shutdown and exits again.
    fn quit(&self) {
        self.app.exit(0);
    }
}
/// Parses and normalizes a URL accepted by the system shell.
///
/// The E2E recorder uses the same validation without launching a real browser.
pub fn validate_external_url(url: &str) -> DesktopResult<String> {
    let parsed = Url::parse(url)
        .map_err(|_| DesktopError::new("LINK_INVALID", "The link is not a valid URL."))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(DesktopError::new(
            "LINK_PROTOCOL_UNSUPPORTED",
            "Only http and https links can be opened.",
        ));
    }
    Ok(parsed.to_string())
}

/// Integration settings of the shell adapters.
#[derive(Clone, Default)]
pub struct ShellOptions {
    /// Whether the native image drag adapter works on this platform.
    pub image_drag_supported: bool,
    /// True while a native drag started from the Tooltip is running (see
    /// [`WindowFactoryOptions::native_drag_active`]).
    pub native_drag_active: Option<DragProbe>,
    /// True for an installed build (enables run-at-login on Windows).
    pub packaged: bool,
}

/// The four shell adapters over one app, wired to each other: the windows feed the focus signal
/// the system shell exposes, and every created window registers in the shared registry.
pub struct ShellParts<R: Runtime> {
    /// Window factory (`WindowFactory`).
    pub windows: Arc<TauriWindowFactory<R>>,
    /// Tray factory (`TrayFactory`).
    pub tray: Arc<TauriTrayFactory<R>>,
    /// Global shortcut port (`GlobalShortcutPort`).
    pub shortcuts: Arc<TauriShortcutPort<R>>,
    /// System shell (`SystemShell`).
    pub system: Arc<TauriSystemShell<R>>,
}

impl<R: Runtime> ShellParts<R> {
    /// Builds the adapters. The global-shortcut and dialog plugins must be registered on the app
    /// before the shortcut port and the picker are used.
    pub fn new(app: AppHandle<R>, registry: Arc<WindowRegistry>, options: ShellOptions) -> Self {
        let focus = Arc::new(AppFocusHub::default());
        let windows = TauriWindowFactory::new(
            app.clone(),
            registry,
            Arc::clone(&focus),
            WindowFactoryOptions {
                image_drag_supported: options.image_drag_supported,
                native_drag_active: options.native_drag_active,
            },
        );
        Self {
            windows: Arc::new(windows),
            tray: Arc::new(TauriTrayFactory::new(app.clone())),
            shortcuts: Arc::new(TauriShortcutPort::new(app.clone())),
            system: Arc::new(TauriSystemShell::new(app, focus, options.packaged)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use desktop_services::ports::WindowFactory;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tauri::test::{MockRuntime, mock_builder, mock_context, noop_assets};

    struct RecordingOpener {
        opened: Mutex<Vec<String>>,
        result: Result<(), EffectError>,
    }

    impl RecordingOpener {
        fn new(result: Result<(), EffectError>) -> Arc<Self> {
            Arc::new(Self {
                opened: Mutex::new(Vec::new()),
                result,
            })
        }

        fn opened(&self) -> Vec<String> {
            self.opened.lock().expect("opened").clone()
        }
    }

    impl UrlOpener for RecordingOpener {
        fn open(&self, url: &str) -> Result<(), EffectError> {
            self.opened.lock().expect("opened").push(url.to_owned());
            self.result
        }
    }

    #[derive(Default)]
    struct FakeRunKey {
        value: Mutex<Option<String>>,
        writes: AtomicUsize,
        fail: bool,
    }

    impl FakeRunKey {
        fn value(&self) -> Option<String> {
            self.value.lock().expect("value").clone()
        }
    }

    impl RunKeyStore for FakeRunKey {
        fn set(&self, command: &str) -> DesktopResult<()> {
            self.writes.fetch_add(1, Ordering::SeqCst);
            if self.fail {
                return Err(launch_error());
            }
            *self.value.lock().expect("value") = Some(command.to_owned());
            Ok(())
        }

        fn remove(&self) -> DesktopResult<()> {
            self.writes.fetch_add(1, Ordering::SeqCst);
            if self.fail {
                return Err(launch_error());
            }
            *self.value.lock().expect("value") = None;
            Ok(())
        }
    }

    fn fixed_executable() -> Option<PathBuf> {
        Some(PathBuf::from("/opt/ClipBoard Manager/ClipBoard Manager"))
    }

    fn no_executable() -> Option<PathBuf> {
        None
    }

    struct Fixture {
        // Keeps the mock runtime alive for the shell's lifetime.
        _app: tauri::App<MockRuntime>,
        focus: Arc<AppFocusHub>,
        store: Arc<FakeRunKey>,
        opener: Arc<RecordingOpener>,
        shell: TauriSystemShell<MockRuntime>,
    }

    fn fixture(
        supported: bool,
        executable: fn() -> Option<PathBuf>,
        store: FakeRunKey,
        open_result: Result<(), EffectError>,
    ) -> Fixture {
        let app = mock_builder()
            .build(mock_context(noop_assets()))
            .expect("mock app");
        let focus = Arc::new(AppFocusHub::default());
        let store = Arc::new(store);
        let opener = RecordingOpener::new(open_result);
        let shell = TauriSystemShell::with_seams(
            app.handle().clone(),
            Arc::clone(&focus),
            LaunchAtLogin {
                supported,
                store: Arc::clone(&store) as Arc<dyn RunKeyStore>,
                executable,
            },
            Arc::clone(&opener) as Arc<dyn UrlOpener>,
        );
        Fixture {
            _app: app,
            focus,
            store,
            opener,
            shell,
        }
    }

    fn default_fixture() -> Fixture {
        fixture(true, fixed_executable, FakeRunKey::default(), Ok(()))
    }

    fn code(result: DesktopResult<()>) -> &'static str {
        result.expect_err("an error").code
    }

    // Port of the shell.openExternal handler (app-runtime.ts 1478-1489).
    #[test]
    fn http_and_https_links_are_opened_in_normalized_form() {
        let fixture = default_fixture();
        fixture
            .shell
            .open_external("https://example.com/a b?q=1#frag")
            .expect("https");
        fixture
            .shell
            .open_external("HTTP://EXAMPLE.com")
            .expect("http");
        assert_eq!(
            fixture.opener.opened(),
            ["https://example.com/a%20b?q=1#frag", "http://example.com/"]
        );
    }

    #[test]
    fn other_schemes_are_refused_without_opening_anything() {
        let fixture = default_fixture();
        for url in [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "ms-settings:privacy",
            "mailto:someone@example.com",
            "ftp://example.com/file",
            "data:text/html,hi",
            "tauri://localhost/",
        ] {
            assert_eq!(
                code(fixture.shell.open_external(url)),
                "LINK_PROTOCOL_UNSUPPORTED",
                "{url}"
            );
        }
        assert!(fixture.opener.opened().is_empty());
    }

    #[test]
    fn malformed_links_are_invalid_without_opening_anything() {
        let fixture = default_fixture();
        for url in ["", "not a url", "//example.com/path", "/relative", "http://"] {
            assert_eq!(
                code(fixture.shell.open_external(url)),
                "LINK_INVALID",
                "{url:?}"
            );
        }
        assert!(fixture.opener.opened().is_empty());
    }

    #[test]
    fn an_opener_failure_is_reported() {
        let fixture = fixture(
            true,
            fixed_executable,
            FakeRunKey::default(),
            Err(EffectError::Failed),
        );
        assert_eq!(
            code(fixture.shell.open_external("https://example.com/")),
            "OPEN_EXTERNAL_FAILED"
        );
    }

    #[test]
    fn launch_at_login_needs_a_packaged_windows_build() {
        assert!(!launch_supported(false));
        assert_eq!(launch_supported(true), cfg!(windows));
    }

    #[test]
    fn launch_at_login_is_a_no_op_where_unsupported() {
        let fixture = fixture(false, fixed_executable, FakeRunKey::default(), Ok(()));
        assert!(!fixture.shell.launch_at_login_supported());
        fixture.shell.set_launch_at_login(true).expect("enable");
        fixture.shell.set_launch_at_login(false).expect("disable");
        assert_eq!(fixture.store.writes.load(Ordering::SeqCst), 0);
        assert_eq!(fixture.store.value(), None);
    }

    #[test]
    fn enabling_registers_the_quoted_executable_and_disabling_removes_it() {
        let fixture = default_fixture();
        assert!(fixture.shell.launch_at_login_supported());
        fixture.shell.set_launch_at_login(true).expect("enable");
        assert_eq!(
            fixture.store.value().as_deref(),
            Some("\"/opt/ClipBoard Manager/ClipBoard Manager\"")
        );
        fixture.shell.set_launch_at_login(false).expect("disable");
        assert_eq!(fixture.store.value(), None);
        // Disabling twice stays fine.
        fixture.shell.set_launch_at_login(false).expect("disable");
    }

    #[test]
    fn an_unknown_executable_is_an_error_and_writes_nothing() {
        let fixture = fixture(true, no_executable, FakeRunKey::default(), Ok(()));
        assert_eq!(
            code(fixture.shell.set_launch_at_login(true)),
            "LAUNCH_AT_LOGIN_FAILED"
        );
        assert_eq!(fixture.store.writes.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn registry_failures_surface_as_errors() {
        let failing = FakeRunKey {
            fail: true,
            ..FakeRunKey::default()
        };
        let fixture = fixture(true, fixed_executable, failing, Ok(()));
        assert_eq!(
            code(fixture.shell.set_launch_at_login(true)),
            "LAUNCH_AT_LOGIN_FAILED"
        );
        assert_eq!(
            code(fixture.shell.set_launch_at_login(false)),
            "LAUNCH_AT_LOGIN_FAILED"
        );
    }

    #[test]
    fn the_run_value_is_the_fixed_installer_name_and_the_command_is_quoted() {
        assert_eq!(RUN_VALUE_NAME, "ClipBoard Manager");
        assert_eq!(
            run_command(Path::new(
                r"C:\Users\me\AppData\Local\Programs\ClipBoard Manager\ClipBoard Manager.exe"
            )),
            r#""C:\Users\me\AppData\Local\Programs\ClipBoard Manager\ClipBoard Manager.exe""#
        );
    }

    #[test]
    fn app_focus_listeners_hear_every_focus_notification() {
        let fixture = default_fixture();
        let heard = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&heard);
        fixture.shell.on_app_focus(Arc::new(move || {
            counter.fetch_add(1, Ordering::SeqCst);
        }));
        fixture.focus.notify();
        fixture.focus.notify();
        assert_eq!(heard.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn the_picker_reports_a_missing_dialog_plugin_instead_of_panicking() {
        let fixture = default_fixture();
        let error = fixture
            .shell
            .pick_executable()
            .await
            .expect_err("no dialog plugin on the mock app");
        assert_eq!(error.code, "DIALOG_UNAVAILABLE");
    }

    #[test]
    fn the_shell_parts_share_one_registry_and_report_run_at_login_support() {
        let app = mock_builder()
            .build(mock_context(noop_assets()))
            .expect("mock app");
        let registry = Arc::new(WindowRegistry::new());
        let parts = ShellParts::new(
            app.handle().clone(),
            Arc::clone(&registry),
            ShellOptions::default(),
        );
        assert!(!parts.system.launch_at_login_supported());
        parts.windows.create_tooltip().expect("tooltip");
        assert!(registry.identity("tooltip").is_some());
    }
}
