//! Tauri command layer: 61 fixed commands, label-based authorization, JSON-text
//! transport and the event sink. Owner: IPC slice.
//!
//! # Commands
//!
//! One `#[tauri::command]` per renderer channel, named like the channel with `:`
//! and `-` replaced by `_` (`history:get-payload` is `history_get_payload`), all
//! generated from the table in [`table`], plus the private `ocr_complete` of the
//! OCR window ([`ocr_command`]). A command takes `{ requestJson: string }`, the
//! compact JSON text of the request payload, and runs it through the
//! `desktop_services::invoke` dispatchers after [`authz::authenticate`] has decided
//! who is calling.
//!
//! # Wire convention
//!
//! * Success: the reply as JSON **text** (compact, already validated against the
//!   channel's reply contract). Void channels and absent nullable values reply the
//!   text `null`; the renderer bridge maps it from its per-channel table.
//! * Failure: a plain string `"<CODE>: <message>"` (`DesktopError`'s display), the
//!   code being a stable `UPPER_SNAKE` token. Unauthorized callers, malformed,
//!   oversized or invalid requests and invalid controller replies are all
//!   `INVALID_IPC_PAYLOAD: Invalid IPC payload`, as in the oracle; domain errors
//!   (`SNIPPET_TAG_CONFLICT`, `SHORTCUT_CONFLICT`, ...) pass through unchanged, so
//!   `message.includes(code)` checks in the UI keep working; a command called while
//!   its runtime is not installed is `RUNTIME_UNAVAILABLE: ...`.
//! * Events: the seven oracle names (`history:invalidated`, `quick-armory:invalidated`,
//!   `settings:invalidated`, `lock-state:changed`, `sync-status:changed`,
//!   `overlay-state:changed`, `pairing:changed`); the payload is the validated JSON
//!   **text** of the event. See [`events::TauriEventSink`].
//!
//! # Authorization
//!
//! Layered, each layer failing closed:
//!
//! 1. Tauri's ACL: every command is declared in `build.rs` and granted only by the
//!    capability of the one window that may call it (`capabilities/<label>.json`,
//!    `local` origins only); Tauri rejects anything else before our code runs.
//! 2. [`authz::authenticate`]: the window label must be registered in the
//!    [`WindowRegistry`](crate::registry::WindowRegistry) and show its registered
//!    document; the surface is derived from the label, never from the request.
//! 3. The dispatcher: `Channel::allowed(surface)`, the own-overlay rule, request
//!    validation and reply validation.
//!
//! # Integration
//!
//! The shell builds one `Arc<AppState>` over the registry it registers windows in,
//! calls [`install`] on the builder, and fills the [`AppState`] slots as the
//! lifecycle advances (setup dispatcher in first-run Phase A, runtime dispatcher
//! afterwards, the OCR sink once the broker exists). A [`TauriEventSink`] built from
//! the app handle is the services' `EventSink`.
#[macro_use]
pub mod table;
pub mod authz;
pub mod commands;
pub mod events;
pub mod ocr_command;
pub mod state;

#[cfg(test)]
mod tests;

use std::sync::Arc;
use tauri::{Builder, Runtime};

pub use events::TauriEventSink;
pub use state::{AppState, RUNTIME_UNAVAILABLE};

/// Manages `state` and installs the invoke handler (the 61 channel commands and
/// `ocr_complete`) on `builder`. Call once, before the builder runs.
pub fn install<R: Runtime>(builder: Builder<R>, state: Arc<AppState>) -> Builder<R> {
    builder
        .manage(state)
        .invoke_handler(commands::handler::<R>())
}
