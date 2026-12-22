//! Fake native windows and window factory.
use crate::overlays::lock;
use crate::ports::{
    Callback, DisplayLayout, OverlayDisplay, WindowEvent, WindowFactory, WindowHandle,
};
use async_trait::async_trait;
use desktop_contracts::{DesktopError, DesktopRectangle, DesktopResult, TargetLease};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// An ordered log shared by several fakes, for tests that assert cross-object call order
/// (a window `hide` before the paste adapter's `reactivate`).
#[derive(Clone, Default)]
pub struct EventLog(Arc<Mutex<Vec<String>>>);

impl EventLog {
    /// An empty log.
    pub fn new() -> Self {
        Self::default()
    }

    /// Appends one entry.
    pub fn push(&self, entry: impl Into<String>) {
        lock(&self.0).push(entry.into());
    }

    /// Every entry so far, oldest first.
    pub fn entries(&self) -> Vec<String> {
        lock(&self.0).clone()
    }

    /// Removes and returns every entry so far.
    pub fn take(&self) -> Vec<String> {
        std::mem::take(&mut *lock(&self.0))
    }
}

/// One call a controller made on a [`FakeWindow`].
#[derive(Clone, Debug, PartialEq)]
pub enum WindowCall {
    /// `set_bounds(rectangle)`.
    SetBounds(DesktopRectangle),
    /// `set_opacity(value)`.
    SetOpacity(f64),
    /// `show()`.
    Show,
    /// `focus()`.
    Focus,
    /// `hide()`.
    Hide,
    /// `minimize()`.
    Minimize,
    /// `restore()`.
    Restore,
    /// `destroy()`.
    Destroy,
}

impl WindowCall {
    /// The call's name as it appears in an [`EventLog`].
    pub fn name(&self) -> &'static str {
        match self {
            Self::SetBounds(_) => "set-bounds",
            Self::SetOpacity(_) => "set-opacity",
            Self::Show => "show",
            Self::Focus => "focus",
            Self::Hide => "hide",
            Self::Minimize => "minimize",
            Self::Restore => "restore",
            Self::Destroy => "destroy",
        }
    }
}

struct WindowState {
    bounds: DesktopRectangle,
    opacity: f64,
    visible: bool,
    focused: bool,
    minimized: bool,
    destroyed: bool,
    calls: Vec<WindowCall>,
}

type BoundsHook = Arc<dyn Fn(&FakeWindow) + Send + Sync>;

/// A window with Electron `BrowserWindow` semantics: `show` makes it visible, `hide` also
/// drops focus, `minimize` drops focus, `restore` shows and focuses, `destroy` fires
/// `Closed`. Simulated user actions use the `set_*` and `emit` helpers; they record no call.
pub struct FakeWindow {
    state: Mutex<WindowState>,
    listeners: Mutex<Vec<(WindowEvent, Callback)>>,
    log: Option<EventLog>,
    on_set_bounds: Mutex<Option<BoundsHook>>,
}

impl FakeWindow {
    fn build(log: Option<EventLog>) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(WindowState {
                bounds: DesktopRectangle {
                    x: 0.0,
                    y: 0.0,
                    width: 720.0,
                    height: 560.0,
                },
                opacity: 1.0,
                visible: false,
                focused: false,
                minimized: false,
                destroyed: false,
                calls: Vec::new(),
            }),
            listeners: Mutex::new(Vec::new()),
            log,
            on_set_bounds: Mutex::new(None),
        })
    }

    /// A hidden, unfocused window.
    pub fn new() -> Arc<Self> {
        Self::build(None)
    }

    /// A window that appends every call's [`name`](WindowCall::name) to `log`.
    pub fn logged(log: EventLog) -> Arc<Self> {
        Self::build(Some(log))
    }

    fn record(&self, call: WindowCall, change: impl FnOnce(&mut WindowState)) {
        {
            let mut state = lock(&self.state);
            change(&mut state);
            state.calls.push(call.clone());
        }
        if let Some(log) = &self.log {
            log.push(call.name());
        }
    }

    /// Every recorded call, oldest first.
    pub fn calls(&self) -> Vec<WindowCall> {
        lock(&self.state).calls.clone()
    }

    /// The names of every recorded call, oldest first.
    pub fn call_names(&self) -> Vec<&'static str> {
        lock(&self.state).calls.iter().map(WindowCall::name).collect()
    }

    /// How many times a call with this name was made.
    pub fn count(&self, name: &str) -> usize {
        lock(&self.state)
            .calls
            .iter()
            .filter(|call| call.name() == name)
            .count()
    }

    /// Forgets the recorded calls.
    pub fn clear_calls(&self) {
        lock(&self.state).calls.clear();
    }

    /// The bounds of every `set_bounds` call, oldest first.
    pub fn applied_bounds(&self) -> Vec<DesktopRectangle> {
        lock(&self.state)
            .calls
            .iter()
            .filter_map(|call| match call {
                WindowCall::SetBounds(bounds) => Some(bounds.clone()),
                _ => None,
            })
            .collect()
    }

    /// The opacity of every `set_opacity` call, oldest first.
    pub fn applied_opacities(&self) -> Vec<f64> {
        lock(&self.state)
            .calls
            .iter()
            .filter_map(|call| match call {
                WindowCall::SetOpacity(opacity) => Some(*opacity),
                _ => None,
            })
            .collect()
    }

    /// Current whole-window opacity.
    pub fn opacity(&self) -> f64 {
        lock(&self.state).opacity
    }

    /// Simulates the user moving or resizing the window (no call recorded, no event fired).
    pub fn set_user_bounds(&self, bounds: DesktopRectangle) {
        lock(&self.state).bounds = bounds;
    }

    /// Sets the focus flag without recording a call.
    pub fn set_focused(&self, focused: bool) {
        lock(&self.state).focused = focused;
    }

    /// Sets the visible flag without recording a call.
    pub fn set_visible(&self, visible: bool) {
        lock(&self.state).visible = visible;
    }

    /// Sets the minimized flag without recording a call.
    pub fn set_minimized(&self, minimized: bool) {
        lock(&self.state).minimized = minimized;
    }

    /// Sets the destroyed flag without recording a call or firing `Closed`.
    pub fn set_destroyed(&self, destroyed: bool) {
        lock(&self.state).destroyed = destroyed;
    }

    /// Runs `hook` after every `set_bounds` (a resize that triggers a native blur).
    pub fn on_set_bounds(&self, hook: impl Fn(&FakeWindow) + Send + Sync + 'static) {
        *lock(&self.on_set_bounds) = Some(Arc::new(hook));
    }

    /// How many listeners are registered for `event`.
    pub fn listener_count(&self, event: WindowEvent) -> usize {
        lock(&self.listeners)
            .iter()
            .filter(|(registered, _)| *registered == event)
            .count()
    }

    /// Fires `event` to its listeners on the calling thread (outside every fake lock).
    /// `ReadyToShow` and `Closed` are one-shot: their listeners are dropped after firing.
    pub fn emit(&self, event: WindowEvent) {
        let firing: Vec<Callback> = {
            let mut listeners = lock(&self.listeners);
            let firing = listeners
                .iter()
                .filter(|(registered, _)| *registered == event)
                .map(|(_, listener)| listener.clone())
                .collect();
            if matches!(event, WindowEvent::ReadyToShow | WindowEvent::Closed) {
                listeners.retain(|(registered, _)| *registered != event);
            }
            firing
        };
        for listener in firing {
            listener();
        }
    }

    /// Simulates the user dismissing the window with its close button.
    pub fn close(&self) {
        {
            let mut state = lock(&self.state);
            state.destroyed = true;
            state.visible = false;
            state.focused = false;
        }
        self.emit(WindowEvent::Closed);
    }
}

impl WindowHandle for FakeWindow {
    fn set_bounds(&self, bounds: DesktopRectangle) {
        self.record(WindowCall::SetBounds(bounds.clone()), |state| {
            state.bounds = bounds;
        });
        let hook = lock(&self.on_set_bounds).clone();
        if let Some(hook) = hook {
            hook(self);
        }
    }

    fn bounds(&self) -> DesktopRectangle {
        lock(&self.state).bounds.clone()
    }

    fn set_opacity(&self, opacity: f64) {
        self.record(WindowCall::SetOpacity(opacity), |state| {
            state.opacity = opacity;
        });
    }

    fn show(&self) {
        self.record(WindowCall::Show, |state| state.visible = true);
    }

    fn focus(&self) {
        self.record(WindowCall::Focus, |state| state.focused = true);
    }

    fn hide(&self) {
        self.record(WindowCall::Hide, |state| {
            state.visible = false;
            state.focused = false;
        });
    }

    fn minimize(&self) {
        self.record(WindowCall::Minimize, |state| {
            state.minimized = true;
            state.focused = false;
        });
    }

    fn restore(&self) {
        self.record(WindowCall::Restore, |state| {
            state.minimized = false;
            state.visible = true;
            state.focused = true;
        });
    }

    fn is_minimized(&self) -> bool {
        lock(&self.state).minimized
    }

    fn is_visible(&self) -> bool {
        lock(&self.state).visible
    }

    fn is_focused(&self) -> bool {
        lock(&self.state).focused
    }

    fn is_destroyed(&self) -> bool {
        lock(&self.state).destroyed
    }

    fn destroy(&self) {
        self.record(WindowCall::Destroy, |state| {
            state.destroyed = true;
            state.visible = false;
            state.focused = false;
        });
        self.emit(WindowEvent::Closed);
    }

    fn on(&self, event: WindowEvent, listener: Callback) {
        lock(&self.listeners).push((event, listener));
    }
}

/// Which window a [`FakeWindowFactory`] creates.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum WindowKind {
    /// The Tooltip overlay.
    Tooltip,
    /// The Quick Armory HUD.
    Armory,
    /// The Settings window.
    Settings,
}

enum Scripted {
    Window(Arc<FakeWindow>),
    Failure(DesktopError),
}

type DisplaysHook = Arc<dyn Fn(Option<&TargetLease>) -> DisplayLayout + Send + Sync>;

#[derive(Default)]
struct FactoryState {
    scripted: HashMap<WindowKind, VecDeque<Scripted>>,
    created: HashMap<WindowKind, Vec<Arc<FakeWindow>>>,
    attempts: HashMap<WindowKind, usize>,
    layout: Option<DisplayLayout>,
    hook: Option<DisplaysHook>,
    display_requests: Vec<Option<TargetLease>>,
}

/// A window factory that hands out scripted windows first and fresh [`FakeWindow`]s after.
pub struct FakeWindowFactory {
    state: Mutex<FactoryState>,
    drag_active: AtomicBool,
    log: Option<EventLog>,
}

impl FakeWindowFactory {
    /// A factory over [`two_display_layout`] whose fresh windows are plain.
    pub fn new() -> Arc<Self> {
        Self::build(None)
    }

    /// A factory whose fresh windows append their calls to `log`.
    pub fn logged(log: EventLog) -> Arc<Self> {
        Self::build(Some(log))
    }

    fn build(log: Option<EventLog>) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(FactoryState::default()),
            drag_active: AtomicBool::new(false),
            log,
        })
    }

    /// The next window of `kind` is `window` instead of a fresh one.
    pub fn script_window(&self, kind: WindowKind, window: &Arc<FakeWindow>) {
        lock(&self.state)
            .scripted
            .entry(kind)
            .or_default()
            .push_back(Scripted::Window(window.clone()));
    }

    /// The next creation of `kind` fails with `error`.
    pub fn script_failure(&self, kind: WindowKind, error: DesktopError) {
        lock(&self.state)
            .scripted
            .entry(kind)
            .or_default()
            .push_back(Scripted::Failure(error));
    }

    /// Every window of `kind` created so far, oldest first.
    pub fn created(&self, kind: WindowKind) -> Vec<Arc<FakeWindow>> {
        lock(&self.state)
            .created
            .get(&kind)
            .cloned()
            .unwrap_or_default()
    }

    /// The most recently created window of `kind`.
    pub fn latest(&self, kind: WindowKind) -> Option<Arc<FakeWindow>> {
        self.created(kind).last().cloned()
    }

    /// How many creations of `kind` were attempted (failed ones included).
    pub fn attempts(&self, kind: WindowKind) -> usize {
        lock(&self.state).attempts.get(&kind).copied().unwrap_or(0)
    }

    /// Fixes the displays every placement sees.
    pub fn set_layout(&self, layout: DisplayLayout) {
        lock(&self.state).layout = Some(layout);
    }

    /// Computes the displays per request (to observe the window while placement reads them).
    pub fn set_displays_hook(
        &self,
        hook: impl Fn(Option<&TargetLease>) -> DisplayLayout + Send + Sync + 'static,
    ) {
        lock(&self.state).hook = Some(Arc::new(hook));
    }

    /// The lease of every placement request, oldest first.
    pub fn display_requests(&self) -> Vec<Option<TargetLease>> {
        lock(&self.state).display_requests.clone()
    }

    /// Sets the "Tooltip item drag in progress" gesture flag.
    pub fn set_drag_active(&self, active: bool) {
        self.drag_active.store(active, Ordering::SeqCst);
    }

    fn create(&self, kind: WindowKind) -> DesktopResult<Arc<dyn WindowHandle>> {
        let mut state = lock(&self.state);
        *state.attempts.entry(kind).or_insert(0) += 1;
        let scripted = state
            .scripted
            .get_mut(&kind)
            .and_then(VecDeque::pop_front);
        let window = match scripted {
            Some(Scripted::Failure(error)) => return Err(error),
            Some(Scripted::Window(window)) => window,
            None => match &self.log {
                Some(log) => FakeWindow::logged(log.clone()),
                None => FakeWindow::new(),
            },
        };
        state.created.entry(kind).or_default().push(window.clone());
        Ok(window)
    }
}

#[async_trait]
impl WindowFactory for FakeWindowFactory {
    fn create_tooltip(&self) -> DesktopResult<Arc<dyn WindowHandle>> {
        self.create(WindowKind::Tooltip)
    }

    fn create_armory(&self) -> DesktopResult<Arc<dyn WindowHandle>> {
        self.create(WindowKind::Armory)
    }

    fn create_settings(&self) -> DesktopResult<Arc<dyn WindowHandle>> {
        self.create(WindowKind::Settings)
    }

    fn displays(&self, lease: Option<&TargetLease>) -> DisplayLayout {
        let (hook, layout) = {
            let mut state = lock(&self.state);
            state.display_requests.push(lease.cloned());
            (state.hook.clone(), state.layout.clone())
        };
        match (hook, layout) {
            (Some(hook), _) => hook(lease),
            (None, Some(layout)) => layout,
            (None, None) => two_display_layout(),
        }
    }

    async fn tooltip_drag_active(&self) -> bool {
        self.drag_active.load(Ordering::SeqCst)
    }
}

/// A 1.0-scale display with the given id and work area.
pub fn display(id: &str, x: f64, y: f64, width: f64, height: f64) -> OverlayDisplay {
    OverlayDisplay {
        id: id.to_owned(),
        work_area: DesktopRectangle {
            x,
            y,
            width,
            height,
        },
        scale_factor: 1.0,
    }
}

/// A layout whose fallback is the first display.
pub fn layout(displays: Vec<OverlayDisplay>) -> DisplayLayout {
    let fallback_display_id = displays.first().map(|display| display.id.clone());
    DisplayLayout {
        displays,
        fallback_display_id,
    }
}

/// The layout every placement test starts from: `\\.\DISPLAY1` left of the origin
/// (1920x1040 work area) and `\\.\DISPLAY2` at the origin (3120x1080), both at scale 1.0.
pub fn two_display_layout() -> DisplayLayout {
    layout(vec![
        display("\\\\.\\DISPLAY1", -1920.0, 0.0, 1920.0, 1040.0),
        display("\\\\.\\DISPLAY2", 0.0, 0.0, 3120.0, 1080.0),
    ])
}
