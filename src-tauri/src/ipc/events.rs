use crate::registry::WindowRegistry;
use clipboard_manager_host::json;
use desktop_contracts::ipc::parse_event;
use desktop_contracts::ports::EventSink;
use desktop_contracts::{DesktopError, DesktopEvent, DesktopResult};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, EventTarget, Runtime};

/// The wire name of an event; the same seven names as the oracle's
/// `DESKTOP_IPC_EVENTS`. Exhaustive: a new event needs a name here.
pub fn event_name(event: &DesktopEvent) -> &'static str {
    match event {
        DesktopEvent::HistoryInvalidated { .. } => "history:invalidated",
        DesktopEvent::QuickArmoryInvalidated => "quick-armory:invalidated",
        DesktopEvent::SettingsInvalidated { .. } => "settings:invalidated",
        DesktopEvent::LockStateChanged { .. } => "lock-state:changed",
        DesktopEvent::SyncStatusChanged { .. } => "sync-status:changed",
        DesktopEvent::OverlayStateChanged { .. } => "overlay-state:changed",
        DesktopEvent::PairingChanged => "pairing:changed",
    }
}

/// The event name and its payload: the compact, JS-compatible JSON text of the
/// event, validated against the oracle's exact event shape (`parse_event`) before
/// it leaves the process. A renderer parses the text it receives.
pub fn encode(event: &DesktopEvent) -> DesktopResult<(&'static str, String)> {
    let name = event_name(event);
    let value = parse_event(name, &serde_json::to_value(event)?)?;
    let payload = String::from_utf8(json::bytes(&value))
        .map_err(|_| DesktopError::new("EVENT_ENCODING_FAILED", "The event is not UTF-8"))?;
    Ok((name, payload))
}

/// Whether a listener registered for `target` is one of the regular windows.
fn is_broadcast_target(target: &EventTarget, labels: &[String]) -> bool {
    match target {
        EventTarget::WebviewWindow { label }
        | EventTarget::Webview { label }
        | EventTarget::Window { label }
        | EventTarget::AnyLabel { label } => labels.iter().any(|known| known == label),
        _ => false,
    }
}

/// Delivers desktop events to the windows that listen to them: the tooltip, the
/// armory and the settings window, whichever of them is registered. The event name,
/// payload and audience are fixed here; no caller supplies a name or a target.
///
/// An event is emitted once with a filter (not once per window), so a listener that
/// is registered globally is not called twice. The profile-setup and OCR windows are
/// never addressed: they hold no event permission either.
pub struct TauriEventSink<R: Runtime> {
    app: AppHandle<R>,
    registry: Arc<WindowRegistry>,
}

impl<R: Runtime> TauriEventSink<R> {
    /// A sink emitting through `app` to the windows registered in `registry`.
    pub fn new(app: AppHandle<R>, registry: Arc<WindowRegistry>) -> Self {
        Self { app, registry }
    }
}

impl<R: Runtime> EventSink for TauriEventSink<R> {
    fn emit(&self, event: DesktopEvent) -> DesktopResult<()> {
        let (name, payload) = encode(&event)?;
        let labels = self.registry.broadcast_labels();
        self.app
            .emit_filter(name, payload, |target| is_broadcast_target(target, &labels))
            .map_err(|error| DesktopError::new("EVENT_EMIT_FAILED", error.to_string()))
    }
}
