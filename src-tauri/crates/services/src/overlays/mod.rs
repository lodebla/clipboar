//! Tooltip, Quick Armory and Settings windows: pure placement, the three window
//! controllers, and the [`OverlayManager`] that composes them into the application's
//! overlay surface. Ports `src-electron/windows/*.ts` and the overlay parts of
//! `src-electron/runtime/app-runtime.ts`.
//!
//! All geometry is in physical pixels; see [`placement`].
mod armory;
mod manager;
pub mod placement;
mod settings_window;
mod tooltip;

#[cfg(test)]
mod tests;

pub use armory::{ArmoryWindowController, ArmoryWindowDeps};
pub use manager::{OverlayManager, OverlayManagerDeps, SettingsFocusObserver};
pub use settings_window::{
    FocusListener, READY_TIMEOUT, REPREPARE_DELAY, SettingsFocus, SettingsWindowController,
    SettingsWindowDeps,
};
pub use tooltip::{DEFAULT_BOUNDS_SAVE_DELAY, TooltipWindowController, TooltipWindowDeps};

use std::sync::{Mutex, MutexGuard, PoisonError};

/// Locks `mutex`, recovering the data when a panicking thread poisoned it: window and
/// shortcut state must keep working after a failure on another thread.
pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}
