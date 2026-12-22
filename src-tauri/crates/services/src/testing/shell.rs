//! Fake system shell (dialogs, browser, login item, focus, quit).
use crate::overlays::lock;
use crate::ports::{Callback, SystemShell};
use async_trait::async_trait;
use desktop_contracts::DesktopResult;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

/// Records what the services ask the shell to do and fires focus notifications on demand.
#[derive(Default)]
pub struct FakeSystemShell {
    picked: Mutex<Option<String>>,
    opened: Mutex<Vec<String>>,
    launch_at_login: Mutex<Vec<bool>>,
    focus_listeners: Mutex<Vec<Callback>>,
    notices: Mutex<Vec<String>>,
    quits: AtomicUsize,
    launch_supported: AtomicBool,
}

impl FakeSystemShell {
    /// A shell without a pending file pick and without run-at-login support.
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// The executable the next `pick_executable` returns (`None` = cancelled).
    pub fn set_picked_executable(&self, executable: Option<&str>) {
        *lock(&self.picked) = executable.map(str::to_owned);
    }

    /// Whether run-at-login is meaningful.
    pub fn set_launch_at_login_supported(&self, supported: bool) {
        self.launch_supported.store(supported, Ordering::SeqCst);
    }

    /// An application window of ours gained focus: runs every registered listener on the
    /// calling thread.
    pub fn fire_app_focus(&self) {
        let listeners = lock(&self.focus_listeners).clone();
        for listener in listeners {
            listener();
        }
    }

    /// How many focus listeners registered.
    pub fn focus_listener_count(&self) -> usize {
        lock(&self.focus_listeners).len()
    }

    /// URLs passed to `open_external`, oldest first.
    pub fn opened_urls(&self) -> Vec<String> {
        lock(&self.opened).clone()
    }

    /// Values passed to `set_launch_at_login`, oldest first.
    pub fn launch_at_login_calls(&self) -> Vec<bool> {
        lock(&self.launch_at_login).clone()
    }

    /// How many times `quit` was requested.
    pub fn quit_count(&self) -> usize {
        self.quits.load(Ordering::SeqCst)
    }

    /// Messages passed to `notify`, oldest first.
    pub fn notices(&self) -> Vec<String> {
        lock(&self.notices).clone()
    }
}

#[async_trait]
impl SystemShell for FakeSystemShell {
    async fn pick_executable(&self) -> DesktopResult<Option<String>> {
        Ok(lock(&self.picked).take())
    }

    fn open_external(&self, url: &str) -> DesktopResult<()> {
        lock(&self.opened).push(url.to_owned());
        Ok(())
    }

    fn set_launch_at_login(&self, enabled: bool) -> DesktopResult<()> {
        lock(&self.launch_at_login).push(enabled);
        Ok(())
    }

    fn launch_at_login_supported(&self) -> bool {
        self.launch_supported.load(Ordering::SeqCst)
    }

    fn on_app_focus(&self, listener: Callback) {
        lock(&self.focus_listeners).push(listener);
    }

    fn notify(&self, message: &str) -> DesktopResult<()> {
        lock(&self.notices).push(message.to_owned());
        Ok(())
    }

    fn quit(&self) {
        self.quits.fetch_add(1, Ordering::SeqCst);
    }
}
