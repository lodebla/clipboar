//! Fake OS-level global shortcut registration.
use crate::overlays::lock;
use crate::ports::{Callback, GlobalShortcutPort};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Mutex;

#[derive(Default)]
struct PortState {
    taken: BTreeSet<String>,
    registered: BTreeMap<String, Callback>,
    registrations: Vec<String>,
    unregistrations: Vec<String>,
}

/// A registration table that refuses an accelerator already registered, held by "another
/// application" (see [`take`](FakeGlobalShortcutPort::take)) or malformed (a leading,
/// trailing or doubled `+`, like Electron's `register` throwing a `TypeError`).
#[derive(Default)]
pub struct FakeGlobalShortcutPort {
    state: Mutex<PortState>,
}

impl FakeGlobalShortcutPort {
    /// An empty table.
    pub fn new() -> Self {
        Self::default()
    }

    /// Another application grabs `accelerator`: later registrations of it are refused.
    pub fn take(&self, accelerator: &str) {
        lock(&self.state).taken.insert(accelerator.to_owned());
    }

    /// Another application releases `accelerator`.
    pub fn release_key(&self, accelerator: &str) {
        lock(&self.state).taken.remove(accelerator);
    }

    /// Another application steals an accelerator we already registered: our registration
    /// disappears without an `unregister` call.
    pub fn steal(&self, accelerator: &str) {
        let mut state = lock(&self.state);
        state.registered.remove(accelerator);
        state.taken.insert(accelerator.to_owned());
    }

    /// Currently registered accelerators, sorted.
    pub fn registered(&self) -> Vec<String> {
        lock(&self.state).registered.keys().cloned().collect()
    }

    /// How many accelerators are registered.
    pub fn registered_count(&self) -> usize {
        lock(&self.state).registered.len()
    }

    /// Whether `accelerator` is currently registered.
    pub fn is_registered(&self, accelerator: &str) -> bool {
        lock(&self.state).registered.contains_key(accelerator)
    }

    /// Every `register` call, accepted or refused, oldest first.
    pub fn registrations(&self) -> Vec<String> {
        lock(&self.state).registrations.clone()
    }

    /// Every `unregister` call, oldest first.
    pub fn unregistrations(&self) -> Vec<String> {
        lock(&self.state).unregistrations.clone()
    }

    /// Forgets the recorded `register`/`unregister` calls (registrations stay).
    pub fn clear_calls(&self) {
        let mut state = lock(&self.state);
        state.registrations.clear();
        state.unregistrations.clear();
    }

    /// The OS delivers the shortcut: runs the registered callback on the calling thread
    /// (outside the table lock). Returns whether the accelerator was registered.
    pub fn fire(&self, accelerator: &str) -> bool {
        let callback = lock(&self.state).registered.get(accelerator).cloned();
        match callback {
            Some(callback) => {
                callback();
                true
            }
            None => false,
        }
    }

    /// A callback the OS had already queued when it was unregistered: grabs the handler
    /// of a registration so the test can fire it after the registration is gone.
    pub fn callback(&self, accelerator: &str) -> Option<Callback> {
        lock(&self.state).registered.get(accelerator).cloned()
    }
}

fn malformed(accelerator: &str) -> bool {
    accelerator.is_empty() || accelerator.split('+').any(str::is_empty)
}

impl GlobalShortcutPort for FakeGlobalShortcutPort {
    fn register(&self, accelerator: &str, handler: Callback) -> bool {
        let mut state = lock(&self.state);
        state.registrations.push(accelerator.to_owned());
        if malformed(accelerator)
            || state.taken.contains(accelerator)
            || state.registered.contains_key(accelerator)
        {
            return false;
        }
        state.registered.insert(accelerator.to_owned(), handler);
        true
    }

    fn unregister(&self, accelerator: &str) {
        let mut state = lock(&self.state);
        state.unregistrations.push(accelerator.to_owned());
        state.registered.remove(accelerator);
    }
}
