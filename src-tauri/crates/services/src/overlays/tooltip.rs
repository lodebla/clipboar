//! Desktop Tooltip window controller (port of `createTooltipWindowController` in
//! `src-electron/windows/tooltip-window.ts`).
//!
//! The controller owns exactly one hidden, frameless overlay window: it is created
//! once, positioned before every show, hidden on blur unless pinned, and user
//! move/resize geometry is persisted per display (physical pixels).
//!
//! Locking discipline: the state lock is never held across a call into the window or
//! the factory, because native events can be delivered synchronously from inside
//! those calls and the listeners take the same lock.
use super::lock;
use super::placement::{
    display_for_bounds, preview_bounds, resolve_tooltip_bounds, select_lease_display,
};
use crate::deps::SettingsView;
use crate::ports::{Callback, WindowEvent, WindowFactory, WindowHandle};
use desktop_contracts::{DesktopRectangle, DesktopResult, TargetLease};
use serde_json::json;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tokio::runtime::Handle;

/// Quiet period after the last move/resize before the geometry is persisted.
pub const DEFAULT_BOUNDS_SAVE_DELAY: Duration = Duration::from_millis(250);

/// Collaborators of [`TooltipWindowController`].
pub struct TooltipWindowDeps {
    /// Creates the native window and reports the displays.
    pub windows: Arc<dyn WindowFactory>,
    /// Reads the placement settings and persists user geometry.
    pub settings: Arc<dyn SettingsView>,
    /// Runtime the blur check and the debounced save run on (native callbacks only spawn).
    pub runtime: Handle,
    /// Runs after the controller hid the window (overlay state announcement).
    pub on_hidden: Option<Callback>,
    /// Debounce of the geometry save ([`DEFAULT_BOUNDS_SAVE_DELAY`]).
    pub bounds_save_delay: Duration,
}

/// Geometry captured with its display when the user moved or resized the window, so a
/// later show on another display can neither lose nor misfile it.
struct PendingSave {
    display_id: String,
    bounds: DesktopRectangle,
}

#[derive(Default)]
struct State {
    window: Option<Arc<dyn WindowHandle>>,
    active_lease: Option<TargetLease>,
    applied_bounds: Option<DesktopRectangle>,
    pending_save: Option<PendingSave>,
    /// Bumped by every schedule and flush; a sleeping timer fires only if it is current.
    timer_generation: u64,
    preview_bounds: Option<DesktopRectangle>,
}

struct Inner {
    me: Weak<Inner>,
    windows: Arc<dyn WindowFactory>,
    settings: Arc<dyn SettingsView>,
    runtime: Handle,
    on_hidden: Option<Callback>,
    bounds_save_delay: Duration,
    /// Serializes native window creation. Native listeners never take it.
    creation: Mutex<()>,
    state: Mutex<State>,
    /// True while the controller itself resizes the window for a preview.
    applying_preview: AtomicBool,
    /// Serializes the read-modify-write of the stored per-display geometry.
    save_gate: Arc<tokio::sync::Mutex<()>>,
}

/// The Tooltip window: placement, blur handling, preview geometry and geometry persistence.
pub struct TooltipWindowController {
    inner: Arc<Inner>,
}

/// Sets `applying_preview` for its lifetime so the flag cannot leak.
struct PreviewGuard<'a>(&'a AtomicBool);

impl<'a> PreviewGuard<'a> {
    fn new(flag: &'a AtomicBool) -> Self {
        flag.store(true, Ordering::SeqCst);
        Self(flag)
    }
}

impl Drop for PreviewGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

fn same_bounds(left: &DesktopRectangle, right: &DesktopRectangle) -> bool {
    left.x == right.x
        && left.y == right.y
        && left.width == right.width
        && left.height == right.height
}

impl TooltipWindowController {
    /// A controller without a window; [`start`](Self::start) creates it.
    pub fn new(deps: TooltipWindowDeps) -> Self {
        let inner = Arc::new_cyclic(|me| Inner {
            me: me.clone(),
            windows: deps.windows,
            settings: deps.settings,
            runtime: deps.runtime,
            on_hidden: deps.on_hidden,
            bounds_save_delay: deps.bounds_save_delay,
            creation: Mutex::new(()),
            state: Mutex::new(State::default()),
            applying_preview: AtomicBool::new(false),
            save_gate: Arc::new(tokio::sync::Mutex::new(())),
        });
        Self { inner }
    }

    /// Creates the hidden singleton window (idempotent).
    pub fn start(&self) -> DesktopResult<()> {
        self.inner.ensure_window().map(|_| ())
    }

    /// Positions the window for `lease` and shows it focused.
    pub async fn show(&self, lease: Option<TargetLease>) -> DesktopResult<()> {
        self.inner.show(lease).await
    }

    /// Grows the window for a preview (`true`) or restores its exact previous bounds (`false`).
    pub fn set_preview_open(&self, open: bool) -> DesktopResult<()> {
        self.inner.set_preview_open(open)
    }

    /// Hides the window and reports it through `on_hidden`; no-op unless visible.
    pub fn hide(&self) {
        self.inner.hide();
    }

    /// Minimizes the window (used to hand focus back when no target was captured).
    pub fn minimize(&self) {
        if let Some(current) = self.inner.live() {
            current.minimize();
        }
    }

    /// Whether the window is currently visible.
    pub fn is_visible(&self) -> bool {
        self.inner.live().is_some_and(|window| window.is_visible())
    }

    /// True while the Tooltip owns keyboard focus (a dismissal hands it back).
    pub fn is_focused(&self) -> bool {
        self.inner.live().is_some_and(|window| window.is_focused())
    }

    /// Flushes pending geometry and destroys the window.
    pub fn dispose(&self) {
        self.inner.dispose();
    }
}

impl Inner {
    fn live(&self) -> Option<Arc<dyn WindowHandle>> {
        let window = lock(&self.state).window.clone()?;
        (!window.is_destroyed()).then_some(window)
    }

    fn ensure_window(&self) -> DesktopResult<Arc<dyn WindowHandle>> {
        let _creating = lock(&self.creation);
        if let Some(existing) = self.live() {
            return Ok(existing);
        }
        let created = self.windows.create_tooltip()?;
        self.attach(&created);
        lock(&self.state).window = Some(created.clone());
        Ok(created)
    }

    fn attach(&self, window: &Arc<dyn WindowHandle>) {
        let weak_window = Arc::downgrade(window);
        let me = self.me.clone();
        window.on(
            WindowEvent::Blur,
            Arc::new(move || {
                if let Some(inner) = me.upgrade() {
                    inner.on_blur(weak_window.clone());
                }
            }),
        );
        let me = self.me.clone();
        let schedule: Callback = Arc::new(move || {
            if let Some(inner) = me.upgrade() {
                inner.schedule_bounds_save();
            }
        });
        window.on(WindowEvent::Moved, schedule.clone());
        window.on(WindowEvent::Resized, schedule);
    }

    /// Blur hides the window unless pinned, dragging, or focus already came back.
    fn on_blur(&self, window: Weak<dyn WindowHandle>) {
        if self.applying_preview.load(Ordering::SeqCst) {
            return;
        }
        let Some(inner) = self.me.upgrade() else {
            return;
        };
        self.runtime.spawn(async move {
            let (settings, dragging) = tokio::join!(
                inner.settings.desktop(),
                inner.windows.tooltip_drag_active()
            );
            let Ok(settings) = settings else {
                return;
            };
            // Focus may have returned while settings and gesture state were read.
            let focused = window.upgrade().is_some_and(|window| window.is_focused());
            if !dragging && !settings.tooltip_pinned && !focused {
                inner.hide();
            }
        });
    }

    fn hide(&self) {
        let Some(current) = self.live() else {
            return;
        };
        if !current.is_visible() {
            return;
        }
        current.hide();
        if let Some(on_hidden) = &self.on_hidden {
            on_hidden();
        }
    }

    /// Persists the pending geometry now (cancelling the timer).
    fn flush_bounds_save(&self) {
        let save = {
            let mut state = lock(&self.state);
            state.timer_generation += 1;
            state.pending_save.take()
        };
        if let Some(save) = save {
            self.persist(save);
        }
    }

    fn persist(&self, save: PendingSave) {
        let settings = self.settings.clone();
        let gate = self.save_gate.clone();
        self.runtime.spawn(async move {
            let _serial = gate.lock().await;
            // A failed save keeps the previous geometry; the next move saves again.
            let _ = save_bounds(settings.as_ref(), save).await;
        });
    }

    /// Captures the bounds and their display when the user moves or resizes the window.
    fn schedule_bounds_save(&self) {
        let Some(current) = self.live() else {
            return;
        };
        if !current.is_visible() || self.applying_preview.load(Ordering::SeqCst) {
            return;
        }
        let bounds = current.bounds();
        let lease = {
            let state = lock(&self.state);
            if state.preview_bounds.is_some() {
                return;
            }
            if state
                .applied_bounds
                .as_ref()
                .is_some_and(|applied| same_bounds(&bounds, applied))
            {
                return;
            }
            state.active_lease.clone()
        };
        let layout = self.windows.displays(lease.as_ref());
        let Some(display) = display_for_bounds(&bounds, &layout.displays) else {
            return;
        };
        let generation = {
            let mut state = lock(&self.state);
            state.applied_bounds = Some(bounds.clone());
            state.pending_save = Some(PendingSave {
                display_id: display.id.clone(),
                bounds,
            });
            state.timer_generation += 1;
            state.timer_generation
        };
        let Some(inner) = self.me.upgrade() else {
            return;
        };
        let delay = self.bounds_save_delay;
        self.runtime.spawn(async move {
            tokio::time::sleep(delay).await;
            inner.save_timer_fired(generation);
        });
    }

    fn save_timer_fired(&self, generation: u64) {
        let save = {
            let mut state = lock(&self.state);
            if state.timer_generation != generation {
                return;
            }
            state.timer_generation += 1;
            state.pending_save.take()
        };
        if let Some(save) = save {
            self.persist(save);
        }
    }

    async fn show(&self, lease: Option<TargetLease>) -> DesktopResult<()> {
        self.flush_bounds_save();
        let settings = self.settings.desktop().await?;
        let current = self.ensure_window()?;
        // Windows restore() also shows the window, so wait until settings are ready
        // and keep restoration, placement and showing synchronous.
        if current.is_minimized() {
            current.restore();
        }
        let layout = self.windows.displays(lease.as_ref());
        let bounds = resolve_tooltip_bounds(lease.as_ref(), &settings, &layout)?;
        {
            let mut state = lock(&self.state);
            state.active_lease = lease;
            state.applied_bounds = Some(bounds.clone());
        }
        current.set_bounds(bounds);
        current.show();
        current.focus();
        lock(&self.state).preview_bounds = None;
        Ok(())
    }

    fn set_preview_open(&self, open: bool) -> DesktopResult<()> {
        let Some(current) = self.live() else {
            return Ok(());
        };
        if open && !current.is_visible() {
            return Ok(());
        }
        let (previewing, lease) = {
            let state = lock(&self.state);
            (state.preview_bounds.is_some(), state.active_lease.clone())
        };
        if open == previewing {
            return Ok(());
        }
        let bounds = if open {
            self.flush_bounds_save();
            let original = current.bounds();
            let layout = self.windows.displays(lease.as_ref());
            let display = match display_for_bounds(&original, &layout.displays) {
                Some(display) => display,
                None => select_lease_display(lease.as_ref(), &layout)?,
            };
            let bounds = preview_bounds(&original, display);
            lock(&self.state).preview_bounds = Some(original);
            bounds
        } else {
            match lock(&self.state).preview_bounds.take() {
                Some(original) => original,
                None => return Ok(()),
            }
        };
        let had_focus = current.is_focused();
        lock(&self.state).applied_bounds = Some(bounds.clone());
        let _applying = PreviewGuard::new(&self.applying_preview);
        current.set_bounds(bounds);
        if had_focus && current.is_visible() {
            current.focus();
        }
        Ok(())
    }

    fn dispose(&self) {
        self.flush_bounds_save();
        let window = lock(&self.state).window.take();
        if let Some(window) = window
            && !window.is_destroyed()
        {
            window.destroy();
        }
    }
}

/// Stores `save` in the per-display geometry map (`saveBounds` of the oracle wiring).
async fn save_bounds(settings: &dyn SettingsView, save: PendingSave) -> DesktopResult<()> {
    let mut bounds = settings.desktop().await?.tooltip_bounds_by_display;
    bounds.insert(save.display_id, save.bounds);
    settings
        .update_desktop(json!({ "tooltipBoundsByDisplay": bounds }))
        .await?;
    Ok(())
}
