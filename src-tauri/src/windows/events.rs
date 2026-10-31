//! Listener registries: per-window events and the application-wide "one of our windows gained
//! focus" signal.
use desktop_services::ports::{Callback, WindowEvent};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

/// Poison-tolerant lock: the guarded data is only ever edited by whole-value operations that
/// cannot leave it half-updated.
pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Events that happen at most once in a window's life. Late subscribers are told immediately.
const fn is_one_shot(event: WindowEvent) -> bool {
    matches!(event, WindowEvent::ReadyToShow | WindowEvent::Closed)
}

#[derive(Default)]
struct Listeners {
    recurring: HashMap<WindowEvent, Vec<Callback>>,
    pending: HashMap<WindowEvent, Vec<Callback>>,
    fired: Vec<WindowEvent>,
}

/// The listeners of one window.
///
/// `Blur`, `Moved` and `Resized` fire every time. `ReadyToShow` and `Closed` fire once: a
/// listener registered after the event already happened is invoked immediately, so a controller
/// that subscribes right after `create_*` returns can never miss a page that finished loading in
/// between. Listeners are copied out of the lock before they run, so a listener may subscribe or
/// emit again.
#[derive(Default)]
pub(crate) struct EventHub {
    state: Mutex<Listeners>,
}

impl EventHub {
    /// Registers a listener for the lifetime of the window.
    pub(crate) fn subscribe(&self, event: WindowEvent, listener: Callback) {
        let replay = {
            let mut state = lock(&self.state);
            if !is_one_shot(event) {
                state
                    .recurring
                    .entry(event)
                    .or_default()
                    .push(Arc::clone(&listener));
                false
            } else if state.fired.contains(&event) {
                true
            } else {
                state
                    .pending
                    .entry(event)
                    .or_default()
                    .push(Arc::clone(&listener));
                false
            }
        };
        if replay {
            listener();
        }
    }

    /// Notifies the listeners of an event. A one-shot event that already fired is ignored.
    pub(crate) fn emit(&self, event: WindowEvent) {
        let listeners = {
            let mut state = lock(&self.state);
            if !is_one_shot(event) {
                state.recurring.get(&event).cloned().unwrap_or_default()
            } else if state.fired.contains(&event) {
                return;
            } else {
                state.fired.push(event);
                state.pending.remove(&event).unwrap_or_default()
            }
        };
        for listener in listeners {
            listener();
        }
    }
}

/// "An application window of ours gained focus": the watcher-activation signal that replaces
/// Electron's `browser-window-focus`. The window factory feeds it from every window's focus
/// event; the system shell exposes it as `SystemShell::on_app_focus`.
#[derive(Default)]
pub struct AppFocusHub {
    listeners: Mutex<Vec<Callback>>,
}

impl AppFocusHub {
    /// Registers a listener for the lifetime of the app.
    pub fn subscribe(&self, listener: Callback) {
        lock(&self.listeners).push(listener);
    }

    /// Tells every listener that one of the application's windows gained focus.
    pub(crate) fn notify(&self) {
        let listeners = lock(&self.listeners).clone();
        for listener in listeners {
            listener();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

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

    // Port of the BrowserWindow event semantics the controllers rely on.
    #[test]
    fn recurring_events_fire_every_time_for_every_listener() {
        let hub = EventHub::default();
        let (first, first_listener) = counter();
        let (second, second_listener) = counter();
        hub.subscribe(WindowEvent::Blur, first_listener);
        hub.subscribe(WindowEvent::Blur, second_listener);
        hub.emit(WindowEvent::Blur);
        hub.emit(WindowEvent::Blur);
        hub.emit(WindowEvent::Moved);
        assert_eq!(first.load(Ordering::SeqCst), 2);
        assert_eq!(second.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn listeners_only_hear_their_own_event() {
        let hub = EventHub::default();
        let (moved, listener) = counter();
        hub.subscribe(WindowEvent::Moved, listener);
        hub.emit(WindowEvent::Resized);
        hub.emit(WindowEvent::Blur);
        assert_eq!(moved.load(Ordering::SeqCst), 0);
        hub.emit(WindowEvent::Moved);
        assert_eq!(moved.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn one_shot_events_fire_once() {
        let hub = EventHub::default();
        let (ready, listener) = counter();
        hub.subscribe(WindowEvent::ReadyToShow, listener);
        hub.emit(WindowEvent::ReadyToShow);
        hub.emit(WindowEvent::ReadyToShow);
        assert_eq!(ready.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn late_subscribers_to_a_fired_one_shot_event_are_called_immediately() {
        let hub = EventHub::default();
        hub.emit(WindowEvent::ReadyToShow);
        hub.emit(WindowEvent::Closed);
        let (ready, ready_listener) = counter();
        let (closed, closed_listener) = counter();
        hub.subscribe(WindowEvent::ReadyToShow, ready_listener);
        hub.subscribe(WindowEvent::Closed, closed_listener);
        assert_eq!(ready.load(Ordering::SeqCst), 1);
        assert_eq!(closed.load(Ordering::SeqCst), 1);
        // The replay does not re-arm the event.
        hub.emit(WindowEvent::Closed);
        assert_eq!(closed.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn one_shot_replay_is_independent_per_event() {
        let hub = EventHub::default();
        hub.emit(WindowEvent::Closed);
        let (ready, listener) = counter();
        hub.subscribe(WindowEvent::ReadyToShow, listener);
        assert_eq!(ready.load(Ordering::SeqCst), 0);
        hub.emit(WindowEvent::ReadyToShow);
        assert_eq!(ready.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_listener_may_subscribe_while_an_event_is_being_delivered() {
        let hub = Arc::new(EventHub::default());
        let (late, late_listener) = counter();
        let inner = Arc::clone(&hub);
        hub.subscribe(
            WindowEvent::Blur,
            Arc::new(move || inner.subscribe(WindowEvent::Moved, Arc::clone(&late_listener))),
        );
        hub.emit(WindowEvent::Blur);
        hub.emit(WindowEvent::Moved);
        assert_eq!(late.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn app_focus_notifies_every_listener_each_time() {
        let hub = AppFocusHub::default();
        let (first, first_listener) = counter();
        let (second, second_listener) = counter();
        hub.subscribe(first_listener);
        hub.subscribe(second_listener);
        hub.notify();
        hub.notify();
        assert_eq!(first.load(Ordering::SeqCst), 2);
        assert_eq!(second.load(Ordering::SeqCst), 2);
    }
}
