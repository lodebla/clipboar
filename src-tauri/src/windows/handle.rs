//! `WindowHandle` over a Tauri webview window.
//!
//! Threading: every Tauri window call marshals to the main thread by itself and may be made from
//! any thread. Getters block the caller for that round trip (microseconds when the event loop is
//! idle). That is safe here because nothing the main thread runs ever waits on the Tokio runtime
//! or on a lock these methods hold: native callbacks only copy listener lists and spawn tasks.
//! The adapter holds no lock across a Tauri call and never uses `block_on`. Shutdown code must
//! not park the main thread waiting for tasks that call these methods.
use crate::effects::NativeWindowEffects;
use crate::registry::WindowRegistry;
use crate::windows::events::{AppFocusHub, EventHub};
use desktop_contracts::DesktopRectangle;
use desktop_services::ports::{Callback, WindowEvent, WindowHandle};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{PhysicalPosition, PhysicalSize, Runtime, WebviewWindow};

/// What a native window event means for the application.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum NativeSignal {
    /// A port-level window event.
    Window(WindowEvent),
    /// The window gained focus (the application-wide focus signal).
    AppFocused,
    /// The native window is gone.
    Destroyed,
    /// Not interesting to the services.
    Ignored,
}

/// Maps a Tauri window event onto the port's vocabulary. Blur is "focus lost"; focus gained only
/// feeds the application-wide signal because the port has no per-window focus event.
pub(crate) fn translate(event: &tauri::WindowEvent) -> NativeSignal {
    match event {
        tauri::WindowEvent::Focused(false) => NativeSignal::Window(WindowEvent::Blur),
        tauri::WindowEvent::Focused(true) => NativeSignal::AppFocused,
        tauri::WindowEvent::Moved(_) => NativeSignal::Window(WindowEvent::Moved),
        tauri::WindowEvent::Resized(_) => NativeSignal::Window(WindowEvent::Resized),
        tauri::WindowEvent::Destroyed => NativeSignal::Destroyed,
        _ => NativeSignal::Ignored,
    }
}

/// State shared between the handle and the callbacks installed on the native window.
pub(crate) struct WindowShared {
    label: &'static str,
    generation: u64,
    registry: Arc<WindowRegistry>,
    hub: EventHub,
    destroyed: AtomicBool,
}

impl WindowShared {
    pub(crate) fn new(
        label: &'static str,
        generation: u64,
        registry: Arc<WindowRegistry>,
    ) -> Self {
        Self {
            label,
            generation,
            registry,
            hub: EventHub::default(),
            destroyed: AtomicBool::new(false),
        }
    }

    pub(crate) fn is_destroyed(&self) -> bool {
        self.destroyed.load(Ordering::Acquire)
    }

    /// The window is gone: stop authorizing it and fire `Closed`, exactly once however many
    /// paths (the native event, `destroy`) report it.
    pub(crate) fn mark_destroyed(&self) {
        if self.destroyed.swap(true, Ordering::AcqRel) {
            return;
        }
        self.registry.unregister(self.label, self.generation);
        self.hub.emit(WindowEvent::Closed);
    }

    /// The first page of the window finished loading (one-shot `ReadyToShow`).
    pub(crate) fn page_ready(&self) {
        self.hub.emit(WindowEvent::ReadyToShow);
    }

    /// Routes a native window event.
    pub(crate) fn handle_event(&self, event: &tauri::WindowEvent, focus: &AppFocusHub) {
        match translate(event) {
            NativeSignal::Window(event) => self.hub.emit(event),
            NativeSignal::AppFocused => focus.notify(),
            NativeSignal::Destroyed => self.mark_destroyed(),
            NativeSignal::Ignored => {}
        }
    }

    pub(crate) fn subscribe(&self, event: WindowEvent, listener: Callback) {
        self.hub.subscribe(event, listener);
    }
}

/// Where an outer rectangle (the port's bounds) lands on the native window: the outer position
/// and the *inner* size that yields that outer size once the frame is added back.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Placement {
    pub(crate) x: i32,
    pub(crate) y: i32,
    pub(crate) inner_width: u32,
    pub(crate) inner_height: u32,
}

fn round_i32(value: f64) -> i32 {
    value.round().clamp(f64::from(i32::MIN), f64::from(i32::MAX)) as i32
}

fn round_extent(value: f64) -> u32 {
    value.round().clamp(1.0, f64::from(u32::MAX)) as u32
}

/// Converts requested outer bounds into a [`Placement`] given the frame thickness (outer minus
/// inner size). Invalid bounds (non-finite or empty) are refused.
pub(crate) fn placement(bounds: &DesktopRectangle, frame: (u32, u32)) -> Option<Placement> {
    if !bounds.valid() {
        return None;
    }
    Some(Placement {
        x: round_i32(bounds.x),
        y: round_i32(bounds.y),
        inner_width: round_extent(bounds.width).saturating_sub(frame.0).max(1),
        inner_height: round_extent(bounds.height).saturating_sub(frame.1).max(1),
    })
}

/// A live application window.
pub struct TauriWindowHandle<R: Runtime> {
    window: WebviewWindow<R>,
    shared: Arc<WindowShared>,
}

impl<R: Runtime> TauriWindowHandle<R> {
    pub(crate) fn new(window: WebviewWindow<R>, shared: Arc<WindowShared>) -> Self {
        Self { window, shared }
    }

    /// The native window, for the few operations the port does not cover.
    pub(crate) fn window(&self) -> &WebviewWindow<R> {
        &self.window
    }

    /// Outer minus inner size: the frame the native size calls do not count.
    fn frame(&self) -> (u32, u32) {
        match (self.window.outer_size(), self.window.inner_size()) {
            (Ok(outer), Ok(inner)) => (
                outer.width.saturating_sub(inner.width),
                outer.height.saturating_sub(inner.height),
            ),
            _ => (0, 0),
        }
    }
}

// Actions on a window that is already gone fail inside Tauri; the controllers treat a destroyed
// window as inert (`is_destroyed`), so those failures are intentionally ignored.
impl<R: Runtime> WindowHandle for TauriWindowHandle<R> {
    /// Moves and resizes so the *outer* rectangle equals `bounds` (physical pixels); ignored for
    /// invalid rectangles. Position first, then size, so a move across monitors with different DPI
    /// cannot leave the DPI-suggested size behind.
    fn set_bounds(&self, bounds: DesktopRectangle) {
        let Some(target) = placement(&bounds, self.frame()) else {
            return;
        };
        let _ = self
            .window
            .set_position(PhysicalPosition::new(target.x, target.y));
        let _ = self
            .window
            .set_size(PhysicalSize::new(target.inner_width, target.inner_height));
    }

    /// The outer rectangle in physical pixels; an empty (invalid) rectangle if the window is gone.
    fn bounds(&self) -> DesktopRectangle {
        match (self.window.outer_position(), self.window.outer_size()) {
            (Ok(position), Ok(size)) => DesktopRectangle {
                x: f64::from(position.x),
                y: f64::from(position.y),
                width: f64::from(size.width),
                height: f64::from(size.height),
            },
            _ => DesktopRectangle {
                x: 0.0,
                y: 0.0,
                width: 0.0,
                height: 0.0,
            },
        }
    }

    fn set_opacity(&self, opacity: f64) {
        if NativeWindowEffects::set_opacity(&self.window, opacity).is_err() && !self.is_destroyed()
        {
            eprintln!("WINDOW_OPACITY_FAILED");
        }
    }

    fn show(&self) {
        let _ = self.window.show();
    }

    fn focus(&self) {
        let _ = self.window.set_focus();
    }

    fn hide(&self) {
        let _ = self.window.hide();
    }

    fn minimize(&self) {
        let _ = self.window.minimize();
    }

    fn restore(&self) {
        let _ = self.window.unminimize();
    }

    fn is_minimized(&self) -> bool {
        self.window.is_minimized().unwrap_or(false)
    }

    fn is_visible(&self) -> bool {
        self.window.is_visible().unwrap_or(false)
    }

    /// Focused means the native window reports focus *and* it is shown and not minimized: some
    /// platforms keep a stale focus flag on a window that was just hidden or minimized.
    fn is_focused(&self) -> bool {
        self.window.is_focused().unwrap_or(false)
            && self.window.is_visible().unwrap_or(false)
            && !self.window.is_minimized().unwrap_or(false)
    }

    fn is_destroyed(&self) -> bool {
        self.shared.is_destroyed()
    }

    /// Force-closes the window. It is marked destroyed (and unregistered) immediately instead of
    /// waiting for the native event, so shutdown works even if the event loop is already gone.
    fn destroy(&self) {
        let _ = self.window.destroy();
        self.shared.mark_destroyed();
    }

    fn on(&self, event: WindowEvent, listener: Callback) {
        self.shared.subscribe(event, listener);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    fn rectangle(x: f64, y: f64, width: f64, height: f64) -> DesktopRectangle {
        DesktopRectangle {
            x,
            y,
            width,
            height,
        }
    }

    fn shared(label: &'static str) -> (Arc<WindowRegistry>, u64, WindowShared) {
        let registry = Arc::new(WindowRegistry::new());
        let generation = registry.register(label, "tooltip.html#/tooltip");
        let shared = WindowShared::new(label, generation, Arc::clone(&registry));
        (registry, generation, shared)
    }

    fn counter() -> (Arc<AtomicUsize>, Callback) {
        let count = Arc::new(AtomicUsize::new(0));
        let inner = Arc::clone(&count);
        (
            count,
            Arc::new(move || {
                inner.fetch_add(1, Ordering::SeqCst);
            }),
        )
    }

    // Port of the BrowserWindow event mapping: blur, moved, resized, closed.
    #[test]
    fn native_events_translate_to_port_events() {
        assert_eq!(
            translate(&tauri::WindowEvent::Focused(false)),
            NativeSignal::Window(WindowEvent::Blur)
        );
        assert_eq!(
            translate(&tauri::WindowEvent::Focused(true)),
            NativeSignal::AppFocused
        );
        assert_eq!(
            translate(&tauri::WindowEvent::Moved(PhysicalPosition::new(1, 2))),
            NativeSignal::Window(WindowEvent::Moved)
        );
        assert_eq!(
            translate(&tauri::WindowEvent::Resized(PhysicalSize::new(3, 4))),
            NativeSignal::Window(WindowEvent::Resized)
        );
        assert_eq!(
            translate(&tauri::WindowEvent::Destroyed),
            NativeSignal::Destroyed
        );
        assert_eq!(
            translate(&tauri::WindowEvent::ThemeChanged(tauri::Theme::Dark)),
            NativeSignal::Ignored
        );
    }

    #[test]
    fn destroying_unregisters_once_and_fires_closed_once() {
        let (registry, _, shared) = shared("tooltip");
        let (closed, listener) = counter();
        shared.subscribe(WindowEvent::Closed, listener);
        assert!(!shared.is_destroyed());
        shared.mark_destroyed();
        shared.mark_destroyed();
        assert!(shared.is_destroyed());
        assert_eq!(closed.load(Ordering::SeqCst), 1);
        assert_eq!(registry.identity("tooltip"), None);
    }

    #[test]
    fn closed_listeners_added_after_destruction_are_told_immediately() {
        let (_, _, shared) = shared("tooltip");
        shared.mark_destroyed();
        let (closed, listener) = counter();
        shared.subscribe(WindowEvent::Closed, listener);
        assert_eq!(closed.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_stale_window_cannot_unregister_its_replacement() {
        let (registry, old_generation, old) = shared("tooltip");
        let replacement = registry.register("tooltip", "tooltip.html#/tooltip");
        assert_ne!(replacement, old_generation);
        old.mark_destroyed();
        assert_eq!(
            registry.identity("tooltip").map(|identity| identity.generation),
            Some(replacement)
        );
    }

    #[test]
    fn page_ready_is_one_shot_and_replays_for_late_listeners() {
        let (_, _, shared) = shared("settings");
        let (early, early_listener) = counter();
        shared.subscribe(WindowEvent::ReadyToShow, early_listener);
        shared.page_ready();
        shared.page_ready();
        let (late, late_listener) = counter();
        shared.subscribe(WindowEvent::ReadyToShow, late_listener);
        assert_eq!(early.load(Ordering::SeqCst), 1);
        assert_eq!(late.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn focus_and_blur_events_route_to_the_right_place() {
        let (_, _, shared) = shared("tooltip");
        let focus = AppFocusHub::default();
        let (blurred, blur_listener) = counter();
        let (focused, focus_listener) = counter();
        shared.subscribe(WindowEvent::Blur, blur_listener);
        focus.subscribe(focus_listener);
        shared.handle_event(&tauri::WindowEvent::Focused(true), &focus);
        assert_eq!(focused.load(Ordering::SeqCst), 1);
        assert_eq!(blurred.load(Ordering::SeqCst), 0);
        shared.handle_event(&tauri::WindowEvent::Focused(false), &focus);
        assert_eq!(focused.load(Ordering::SeqCst), 1);
        assert_eq!(blurred.load(Ordering::SeqCst), 1);
        shared.handle_event(&tauri::WindowEvent::Destroyed, &focus);
        assert!(shared.is_destroyed());
    }

    #[test]
    fn placement_rounds_and_subtracts_the_frame() {
        assert_eq!(
            placement(&rectangle(10.4, -20.6, 800.0, 360.0), (0, 0)),
            Some(Placement {
                x: 10,
                y: -21,
                inner_width: 800,
                inner_height: 360
            })
        );
        // A decorated window: the requested outer size includes 16x39 of frame.
        assert_eq!(
            placement(&rectangle(0.0, 0.0, 916.0, 799.0), (16, 39)),
            Some(Placement {
                x: 0,
                y: 0,
                inner_width: 900,
                inner_height: 760
            })
        );
    }

    #[test]
    fn placement_never_produces_an_empty_inner_size_and_saturates_huge_values() {
        assert_eq!(
            placement(&rectangle(0.0, 0.0, 10.0, 10.0), (50, 50)),
            Some(Placement {
                x: 0,
                y: 0,
                inner_width: 1,
                inner_height: 1
            })
        );
        let huge = placement(&rectangle(1.0e20, -1.0e20, 1.0e20, 1.0e20), (0, 0));
        assert_eq!(
            huge,
            Some(Placement {
                x: i32::MAX,
                y: i32::MIN,
                inner_width: u32::MAX,
                inner_height: u32::MAX
            })
        );
    }

    #[test]
    fn invalid_bounds_are_refused() {
        assert_eq!(placement(&rectangle(0.0, 0.0, 0.0, 100.0), (0, 0)), None);
        assert_eq!(placement(&rectangle(0.0, 0.0, 100.0, -1.0), (0, 0)), None);
        assert_eq!(placement(&rectangle(f64::NAN, 0.0, 100.0, 100.0), (0, 0)), None);
        assert_eq!(
            placement(&rectangle(0.0, 0.0, f64::INFINITY, 100.0), (0, 0)),
            None
        );
    }
}
