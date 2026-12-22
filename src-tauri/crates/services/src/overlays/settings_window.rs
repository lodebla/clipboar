//! Settings window lifecycle (port of `createSettingsWindowController` in
//! `src-electron/windows/settings-window.ts`).
//!
//! The window is prepared hidden at startup and again shortly after it is closed, so
//! opening Settings only has to reveal an already loaded renderer. A renderer that
//! never reports ready is destroyed after [`READY_TIMEOUT`] and rebuilt on the next
//! open. Settings also reports focus transitions so the global shortcuts can be
//! suspended while the user edits them.
//!
//! Locking discipline: the state lock is never held across a call into the window or
//! the factory (native events can arrive synchronously from inside those calls).
use super::lock;
use crate::ports::{Callback, WindowEvent, WindowFactory, WindowHandle};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tokio::runtime::Handle;
use tokio::task::JoinHandle;

/// Idle time between a closed Settings window and its replacement being prepared.
pub const REPREPARE_DELAY: Duration = Duration::from_millis(300);
/// How long a prepared renderer may take to report ready before it is discarded.
pub const READY_TIMEOUT: Duration = Duration::from_secs(15);

/// Focus transition of the Settings window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SettingsFocus {
    /// Settings owns keyboard focus: global shortcuts must be released.
    Gained,
    /// Settings lost focus or was closed: global shortcuts resume.
    Lost,
}

/// Receives [`SettingsFocus`] transitions. Invoked from native threads: must not block.
pub type FocusListener = Arc<dyn Fn(SettingsFocus) + Send + Sync>;

/// Collaborators of [`SettingsWindowController`].
pub struct SettingsWindowDeps {
    /// Creates the native window.
    pub windows: Arc<dyn WindowFactory>,
    /// Runtime the readiness watchdog and the re-prepare timer run on.
    pub runtime: Handle,
    /// Receives focus transitions of the current Settings window.
    pub on_focus: Option<FocusListener>,
}

#[derive(Clone)]
struct Tracked {
    id: u64,
    handle: Arc<dyn WindowHandle>,
}

#[derive(Default)]
struct State {
    window: Option<Tracked>,
    /// Id of the window whose renderer reported ready.
    ready: Option<u64>,
    open_requested: bool,
    disposed: bool,
    next_id: u64,
    reprepare_timer: Option<JoinHandle<()>>,
    readiness_timer: Option<JoinHandle<()>>,
}

impl State {
    fn clear_reprepare(&mut self) {
        if let Some(timer) = self.reprepare_timer.take() {
            timer.abort();
        }
    }

    fn clear_readiness(&mut self) {
        if let Some(timer) = self.readiness_timer.take() {
            timer.abort();
        }
    }

    fn is_current(&self, id: u64) -> bool {
        self.window.as_ref().is_some_and(|window| window.id == id)
    }
}

struct Inner {
    me: Weak<Inner>,
    windows: Arc<dyn WindowFactory>,
    runtime: Handle,
    on_focus: Option<FocusListener>,
    /// Serializes native window creation. Native listeners never take it.
    creation: Mutex<()>,
    state: Mutex<State>,
}

/// Keeps one prepared, hidden Settings window ready and reveals it on demand.
pub struct SettingsWindowController {
    inner: Arc<Inner>,
}

/// Reveals a prepared window: restore when minimized, then show and focus.
fn reveal(window: &Arc<dyn WindowHandle>) {
    if window.is_minimized() {
        window.restore();
    }
    window.show();
    window.focus();
}

impl SettingsWindowController {
    /// A controller without a window; [`prepare`](Self::prepare) creates it.
    pub fn new(deps: SettingsWindowDeps) -> Self {
        let inner = Arc::new_cyclic(|me| Inner {
            me: me.clone(),
            windows: deps.windows,
            runtime: deps.runtime,
            on_focus: deps.on_focus,
            creation: Mutex::new(()),
            state: Mutex::new(State::default()),
        });
        Self { inner }
    }

    /// Creates the hidden window ahead of time. A failure is retried by the next open.
    pub fn prepare(&self) {
        self.inner.prepare();
    }

    /// Reveals Settings: immediately when the renderer is ready, otherwise as soon as it is.
    pub fn open(&self) {
        self.inner.open();
    }

    /// True while an opened Settings window exists.
    pub fn is_open(&self) -> bool {
        let requested = lock(&self.inner.state).open_requested;
        requested && self.inner.live().is_some()
    }

    /// True while the current Settings window owns keyboard focus.
    pub fn is_focused(&self) -> bool {
        self.inner.live().is_some_and(|tracked| tracked.handle.is_focused())
    }

    /// Reports [`SettingsFocus::Gained`] when the current window already owns focus.
    /// Called when an application window gained focus and when an observer attaches.
    pub fn check_focus(&self) {
        self.inner.check_focus();
    }

    /// Cancels the timers and destroys the window; the controller never recreates it.
    pub fn dispose(&self) {
        self.inner.dispose();
    }
}

impl Inner {
    fn live(&self) -> Option<Tracked> {
        let tracked = lock(&self.state).window.clone()?;
        (!tracked.handle.is_destroyed()).then_some(tracked)
    }

    fn notify(&self, focus: SettingsFocus) {
        if let Some(listener) = &self.on_focus {
            listener(focus);
        }
    }

    fn prepare(&self) {
        {
            let mut state = lock(&self.state);
            if state.disposed {
                return;
            }
            state.clear_reprepare();
        }
        self.create_prepared_window();
    }

    fn open(&self) {
        {
            let mut state = lock(&self.state);
            if state.disposed {
                return;
            }
            state.clear_reprepare();
        }
        let Some(current) = self.create_prepared_window() else {
            return;
        };
        let reveal_now = {
            let mut state = lock(&self.state);
            state.open_requested = true;
            state.ready == Some(current.id)
        };
        if reveal_now {
            reveal(&current.handle);
        }
    }

    /// The live window, or a freshly created hidden one. `None` after dispose or when
    /// the factory failed (the failure stays retryable).
    fn create_prepared_window(&self) -> Option<Tracked> {
        let _creating = lock(&self.creation);
        if lock(&self.state).disposed {
            return None;
        }
        if let Some(existing) = self.live() {
            return Some(existing);
        }
        let created = self.windows.create_settings().ok()?;
        let tracked = {
            let mut state = lock(&self.state);
            if state.disposed {
                drop(state);
                created.destroy();
                return None;
            }
            state.next_id += 1;
            let tracked = Tracked {
                id: state.next_id,
                handle: created,
            };
            state.window = Some(tracked.clone());
            state.ready = None;
            state.clear_readiness();
            state.readiness_timer = Some(self.spawn_watchdog(&tracked));
            tracked
        };
        self.attach(&tracked);
        Some(tracked)
    }

    fn spawn_watchdog(&self, tracked: &Tracked) -> JoinHandle<()> {
        let me = self.me.clone();
        let id = tracked.id;
        let handle = tracked.handle.clone();
        self.runtime.spawn(async move {
            tokio::time::sleep(READY_TIMEOUT).await;
            if let Some(inner) = me.upgrade() {
                inner.readiness_expired(id, &handle);
            }
        })
    }

    fn readiness_expired(&self, id: u64, handle: &Arc<dyn WindowHandle>) {
        {
            let mut state = lock(&self.state);
            // The firing timer is the stored handle: dropping it only detaches the task.
            state.readiness_timer = None;
            if state.disposed || !state.is_current(id) || state.ready == Some(id) {
                return;
            }
            state.window = None;
            state.ready = None;
            state.open_requested = false;
        }
        if !handle.is_destroyed() {
            handle.destroy();
        }
    }

    fn attach(&self, tracked: &Tracked) {
        let id = tracked.id;
        let listener = |me: &Weak<Inner>, action: fn(&Inner, u64)| -> Callback {
            let me = me.clone();
            Arc::new(move || {
                if let Some(inner) = me.upgrade() {
                    action(&inner, id);
                }
            })
        };
        tracked
            .handle
            .on(WindowEvent::ReadyToShow, listener(&self.me, Inner::on_ready));
        tracked
            .handle
            .on(WindowEvent::Closed, listener(&self.me, Inner::on_closed));
        tracked
            .handle
            .on(WindowEvent::Blur, listener(&self.me, Inner::on_blur));
    }

    fn on_ready(&self, id: u64) {
        let current = {
            let state = lock(&self.state);
            if state.disposed {
                return;
            }
            state.window.clone().filter(|window| window.id == id)
        };
        let Some(current) = current else {
            return;
        };
        if current.handle.is_destroyed() {
            return;
        }
        let reveal_now = {
            let mut state = lock(&self.state);
            if state.disposed || !state.is_current(id) {
                return;
            }
            state.clear_readiness();
            state.ready = Some(id);
            state.open_requested
        };
        if reveal_now {
            reveal(&current.handle);
        }
    }

    fn on_closed(&self, id: u64) {
        {
            let mut state = lock(&self.state);
            if !state.is_current(id) {
                return;
            }
            state.clear_readiness();
            state.window = None;
            state.ready = None;
            state.open_requested = false;
            if state.disposed {
                return;
            }
            state.clear_reprepare();
            state.reprepare_timer = Some(self.spawn_reprepare());
        }
        // Settings no longer owns focus: the global shortcuts resume.
        self.notify(SettingsFocus::Lost);
    }

    fn spawn_reprepare(&self) -> JoinHandle<()> {
        let me = self.me.clone();
        self.runtime.spawn(async move {
            tokio::time::sleep(REPREPARE_DELAY).await;
            if let Some(inner) = me.upgrade() {
                {
                    let mut state = lock(&inner.state);
                    state.reprepare_timer = None;
                    if state.disposed {
                        return;
                    }
                }
                inner.create_prepared_window();
            }
        })
    }

    fn on_blur(&self, id: u64) {
        let Some(current) = self.live().filter(|window| window.id == id) else {
            return;
        };
        if current.handle.is_focused() {
            return;
        }
        self.notify(SettingsFocus::Lost);
    }

    fn check_focus(&self) {
        if self.live().is_some_and(|tracked| tracked.handle.is_focused()) {
            self.notify(SettingsFocus::Gained);
        }
    }

    fn dispose(&self) {
        let current = {
            let mut state = lock(&self.state);
            if state.disposed {
                return;
            }
            state.disposed = true;
            state.clear_reprepare();
            state.clear_readiness();
            state.open_requested = false;
            state.ready = None;
            state.window.take()
        };
        if let Some(current) = current
            && !current.handle.is_destroyed()
        {
            current.handle.destroy();
        }
    }
}
