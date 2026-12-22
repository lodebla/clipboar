//! Global shortcuts: the manager that registers the twelve accelerators (port of
//! `src-electron/global-shortcuts.ts`), the settings gate implementation, and the
//! component that follows the Settings window's focus (the shortcuts part of
//! `src-electron/runtime/app-runtime.ts`).
mod action;
mod manager;
mod service;

#[cfg(test)]
mod tests;

pub use action::{ShortcutAction, ShortcutBindings};
pub use manager::{GlobalShortcutManager, ShortcutApplyResult, ShortcutHandler};
pub use service::{ShortcutService, ShortcutServiceDeps};
