//! Paste composition glue over `desktop_platform::paste` (port of
//! `src-electron/paste/paste-runtime-composition.ts` as wired by
//! `src-electron/runtime/app-runtime.ts`): the runtime's settings/payload repository,
//! the diagnostics-recording controller, quick paste, the system notification of a paste that
//! did not go through, and the paste component.
mod controller;
mod notice;
mod quick;
pub(crate) mod ranking;
mod repository;
mod service;

#[cfg(test)]
mod tests;

pub use controller::RecordingPasteController;
pub use notice::{PasteNotices, paste_notice};
pub use quick::{QuickPasteCandidate, resolve_quick_paste_item};
pub use repository::{
    PasteHistory, QuickPasteSnapshot, StoreHistory, StorePasteRepository,
};
pub use service::{PasteService, PasteServiceDeps};
