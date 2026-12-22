//! Global shortcut registration (port of `src-electron/global-shortcuts.ts`).
//!
//! Desktop core shortcuts are applied atomically. Quick-paste bindings are independent
//! best-effort registrations: one refusal cannot disable the core shortcuts or the other
//! numbered bindings. Settings and diagnostics expose every refusal.
//!
//! Registered callbacks run on native threads and read only atomics (`Flags`), never the
//! manager lock: a port `register` may wait for the main thread while another thread
//! holds the lock.
use super::action::{Conflict, ShortcutAction, ShortcutBindings};
use crate::deps::{ShortcutConflict, ShortcutStatus, shortcut_conflict_error};
use crate::overlays::lock;
use crate::ports::{Callback, GlobalShortcutPort};
use desktop_contracts::{DesktopResult, lowercase};
use desktop_store::settings::ShortcutGate;
use indexmap::IndexMap;
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

/// Runs the action behind a fired shortcut. Called from a native thread: must not block.
pub type ShortcutHandler = Arc<dyn Fn(ShortcutAction) + Send + Sync>;

/// Outcome of applying a binding set.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ShortcutApplyResult {
    /// True when the core shortcuts are registered (or were already) as requested.
    pub applied: bool,
    /// Every refused registration (core conflicts first, then quick-paste ones).
    pub conflicts: Vec<ShortcutConflict>,
}

/// State the registered callbacks consult without taking the manager lock.
struct Flags {
    terminal: AtomicBool,
    suspended: AtomicBool,
    /// Bumped whenever registrations are replaced, so a callback from an older
    /// registration that the OS had already queued becomes a no-op.
    version: AtomicU64,
}

impl Flags {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            terminal: AtomicBool::new(false),
            suspended: AtomicBool::new(false),
            version: AtomicU64::new(0),
        })
    }

    fn terminal(&self) -> bool {
        self.terminal.load(Ordering::SeqCst)
    }

    fn suspended(&self) -> bool {
        self.suspended.load(Ordering::SeqCst)
    }

    fn bump(&self) -> u64 {
        self.version.fetch_add(1, Ordering::SeqCst) + 1
    }

    fn version(&self) -> u64 {
        self.version.load(Ordering::SeqCst)
    }
}

fn exported(conflicts: &[Conflict]) -> Vec<ShortcutConflict> {
    conflicts.iter().map(Conflict::export).collect()
}

/// The atomic group of core shortcuts.
struct Core {
    port: Arc<dyn GlobalShortcutPort>,
    handler: ShortcutHandler,
    flags: Arc<Flags>,
    desired: Option<ShortcutBindings>,
    registered: Option<ShortcutBindings>,
    last_conflicts: Vec<Conflict>,
}

impl Core {
    fn new(port: Arc<dyn GlobalShortcutPort>, handler: ShortcutHandler) -> Self {
        Self {
            port,
            handler,
            flags: Flags::new(),
            desired: None,
            registered: None,
            last_conflicts: Vec::new(),
        }
    }

    fn safe_register(&self, accelerator: &str, action: ShortcutAction, version: u64) -> bool {
        let flags = self.flags.clone();
        let handler = self.handler.clone();
        let callback: Callback = Arc::new(move || {
            if flags.terminal() || flags.suspended() || flags.version() != version {
                return;
            }
            handler(action);
        });
        self.port.register(accelerator, callback)
    }

    fn release(&self, bindings: &ShortcutBindings, actions: &[ShortcutAction]) {
        for action in actions {
            self.port.unregister(bindings.get(*action));
        }
    }

    /// Registers a complete set; on refusal every successful probe is released.
    fn register_all(&mut self, bindings: &ShortcutBindings) -> Vec<Conflict> {
        let version = self.flags.bump();
        let mut registered_actions = Vec::new();
        let mut conflicts = Vec::new();
        let mut seen = HashSet::new();
        for action in ShortcutAction::CORE {
            let accelerator = bindings.get(action);
            let normalized = lowercase(accelerator);
            if seen.contains(&normalized) || !self.safe_register(accelerator, action, version) {
                conflicts.push(Conflict::new(action, accelerator));
                continue;
            }
            seen.insert(normalized);
            registered_actions.push(action);
        }
        if !conflicts.is_empty() {
            self.release(bindings, &registered_actions);
            self.flags.bump();
            self.registered = None;
            return conflicts;
        }
        self.registered = Some(bindings.clone());
        Vec::new()
    }

    fn release_registered(&mut self) {
        let Some(registered) = self.registered.take() else {
            return;
        };
        // Invalidate callbacks before releasing OS registrations: the OS can already
        // have queued a callback when unregister() returns.
        self.flags.bump();
        self.release(&registered, &ShortcutAction::CORE);
    }

    fn apply(&mut self, bindings: &ShortcutBindings) -> (bool, Vec<Conflict>) {
        if self.flags.terminal() {
            return (false, self.last_conflicts.clone());
        }
        let previous = self.desired.clone();
        self.release_registered();

        let conflicts = self.register_all(bindings);
        if conflicts.is_empty() {
            self.desired = Some(bindings.clone());
            if self.flags.suspended() {
                self.release_registered();
            }
            self.last_conflicts.clear();
            return (true, Vec::new());
        }

        // A suspended edit probes the OS too, so Settings can reject taken keys
        // immediately. Its successful rollback is released before returning.
        let restore_conflicts = match &previous {
            Some(previous) => self.register_all(previous),
            None => Vec::new(),
        };
        if self.flags.suspended() && restore_conflicts.is_empty() {
            self.release_registered();
        }
        // Keep the last committed configuration even if an OS app took one of its
        // bindings while Settings had our registrations suspended.
        self.desired = Some(previous.unwrap_or_else(|| bindings.clone()));
        let mut combined = conflicts;
        for lost in restore_conflicts {
            if !combined.iter().any(|conflict| conflict.action == lost.action) {
                combined.push(lost);
            }
        }
        self.last_conflicts = combined.clone();
        (false, combined)
    }

    fn set_suspended(&mut self, suspended: bool) -> Vec<Conflict> {
        if self.flags.terminal() || suspended == self.flags.suspended() {
            return Vec::new();
        }
        self.flags.suspended.store(suspended, Ordering::SeqCst);
        if suspended {
            self.release_registered();
            return Vec::new();
        }
        let Some(desired) = self.desired.clone() else {
            self.last_conflicts.clear();
            return Vec::new();
        };
        self.last_conflicts = self.register_all(&desired);
        self.last_conflicts.clone()
    }

    fn unregister_all(&mut self) {
        if self.flags.terminal() {
            return;
        }
        self.flags.terminal.store(true, Ordering::SeqCst);
        self.flags.suspended.store(true, Ordering::SeqCst);
        self.desired = None;
        self.last_conflicts.clear();
        self.release_registered();
    }
}

/// The nine independent quick-paste registrations.
struct Quick {
    port: Arc<dyn GlobalShortcutPort>,
    handler: ShortcutHandler,
    flags: Arc<Flags>,
    desired: Option<ShortcutBindings>,
    conflicts: Vec<Conflict>,
    registered: Vec<String>,
}

impl Quick {
    fn release(&mut self) {
        self.flags.bump();
        for accelerator in self.registered.drain(..) {
            self.port.unregister(&accelerator);
        }
    }

    fn callback(&self, action: ShortcutAction, version: u64) -> Callback {
        let flags = self.flags.clone();
        let handler = self.handler.clone();
        Arc::new(move || {
            if !flags.terminal() && !flags.suspended() && flags.version() == version {
                handler(action);
            }
        })
    }

    fn register(&mut self, bindings: &ShortcutBindings) {
        self.release();
        let version = self.flags.version();
        let mut seen: HashSet<String> = ShortcutAction::CORE
            .into_iter()
            .map(|action| lowercase(bindings.get(action)))
            .collect();
        self.conflicts.clear();
        for action in ShortcutAction::QUICK_PASTE {
            let accelerator = bindings.get(action);
            let normalized = lowercase(accelerator);
            let available = !seen.contains(&normalized)
                && self
                    .port
                    .register(accelerator, self.callback(action, version));
            seen.insert(normalized);
            if available {
                self.registered.push(accelerator.to_owned());
            } else {
                self.conflicts.push(Conflict::new(action, accelerator));
            }
        }
        if self.flags.suspended() {
            self.release();
        }
    }
}

struct State {
    core: Core,
    quick: Quick,
}

/// Registers the twelve global shortcuts and keeps them consistent across settings
/// edits, Settings-window suspension and shutdown.
pub struct GlobalShortcutManager {
    state: Mutex<State>,
}

impl GlobalShortcutManager {
    /// A manager with nothing registered yet; `handler` receives every fired action.
    pub fn new(port: Arc<dyn GlobalShortcutPort>, handler: ShortcutHandler) -> Self {
        Self {
            state: Mutex::new(State {
                core: Core::new(port.clone(), handler.clone()),
                quick: Quick {
                    port,
                    handler,
                    flags: Flags::new(),
                    desired: None,
                    conflicts: Vec::new(),
                    registered: Vec::new(),
                },
            }),
        }
    }

    /// Registers `bindings`. The core set is atomic (a refusal rolls back to the previous
    /// set); quick-paste refusals are reported but never fail the apply.
    pub fn apply_bindings(&self, bindings: &ShortcutBindings) -> ShortcutApplyResult {
        let mut guard = lock(&self.state);
        let State { core, quick } = &mut *guard;
        if quick.flags.terminal() {
            let mut conflicts = exported(&core.last_conflicts);
            conflicts.extend(exported(&quick.conflicts));
            return ShortcutApplyResult {
                applied: false,
                conflicts,
            };
        }
        let core_unchanged = quick.desired.as_ref().is_some_and(|desired| {
            core.last_conflicts.is_empty()
                && ShortcutAction::CORE
                    .into_iter()
                    .all(|action| desired.get(action) == bindings.get(action))
        });
        if !core_unchanged {
            quick.release();
        }
        let (applied, core_conflicts) = if core_unchanged {
            (true, Vec::new())
        } else {
            core.apply(bindings)
        };
        let previous = quick.desired.clone();
        if applied {
            quick.desired = Some(bindings.clone());
            quick.register(bindings);
        } else {
            if quick.desired.is_none() {
                quick.desired = Some(bindings.clone());
            }
            let lost_core = core_conflicts.iter().any(|conflict| {
                previous
                    .as_ref()
                    .is_some_and(|previous| previous.get(conflict.action) == conflict.accelerator)
            });
            if let Some(previous) = &previous
                && !lost_core
            {
                quick.register(previous);
            }
        }
        let mut conflicts = exported(&core_conflicts);
        conflicts.extend(exported(&quick.conflicts));
        ShortcutApplyResult { applied, conflicts }
    }

    /// Releases the registrations (keeping the last committed set) or re-registers it.
    /// Returns the conflicts of the resume.
    pub fn set_suspended(&self, suspended: bool) -> Vec<ShortcutConflict> {
        let mut guard = lock(&self.state);
        let State { core, quick } = &mut *guard;
        if quick.flags.terminal() || suspended == quick.flags.suspended() {
            return Vec::new();
        }
        quick.flags.suspended.store(suspended, Ordering::SeqCst);
        if suspended {
            quick.release();
        }
        let core_conflicts = core.set_suspended(suspended);
        if !suspended
            && core_conflicts.is_empty()
            && let Some(desired) = quick.desired.clone()
        {
            quick.register(&desired);
        }
        let mut conflicts = exported(&core_conflicts);
        conflicts.extend(exported(&quick.conflicts));
        conflicts
    }

    /// Conflicts of the last apply or resume (empty when every binding is live).
    pub fn conflicts(&self) -> Vec<ShortcutConflict> {
        let guard = lock(&self.state);
        let mut conflicts = exported(&guard.core.last_conflicts);
        conflicts.extend(exported(&guard.quick.conflicts));
        conflicts
    }

    /// Releases everything for good: later applies and resumes do nothing.
    pub fn unregister_all(&self) {
        let mut guard = lock(&self.state);
        let State { core, quick } = &mut *guard;
        quick.flags.terminal.store(true, Ordering::SeqCst);
        quick.release();
        core.unregister_all();
    }
}

/// The settings store registers a new shortcut set through this gate before persisting
/// it: a refused core set fails the update with `SHORTCUT_CONFLICT:<actions>`.
impl ShortcutGate for GlobalShortcutManager {
    fn apply(&self, shortcuts: &IndexMap<String, String>) -> DesktopResult<()> {
        let bindings = ShortcutBindings::from_settings(shortcuts)?;
        let result = self.apply_bindings(&bindings);
        if result.applied {
            return Ok(());
        }
        let actions: Vec<String> = result
            .conflicts
            .into_iter()
            .map(|conflict| conflict.action)
            .collect();
        Err(shortcut_conflict_error(&actions))
    }
}

impl ShortcutStatus for GlobalShortcutManager {
    fn conflicts(&self) -> Vec<ShortcutConflict> {
        GlobalShortcutManager::conflicts(self)
    }
}
