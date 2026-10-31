//! Event capture and a hub wired to it.
use crate::diagnostics::DiagnosticsService;
use crate::hub::Hub;
use crate::overlays::lock;
use desktop_contracts::ports::EventSink;
use desktop_contracts::{DesktopEvent, DesktopResult, OverlayState};
use serde_json::Value;
use std::sync::{Arc, Mutex};

/// Keeps every event the hub emitted.
#[derive(Default)]
pub struct RecordingEvents {
    events: Mutex<Vec<DesktopEvent>>,
}

impl RecordingEvents {
    /// Every event so far, oldest first.
    pub fn events(&self) -> Vec<DesktopEvent> {
        lock(&self.events).clone()
    }

    /// The overlay states announced so far, oldest first.
    pub fn overlay_states(&self) -> Vec<OverlayState> {
        lock(&self.events)
            .iter()
            .filter_map(|event| match event {
                DesktopEvent::OverlayStateChanged { state } => Some(state.clone()),
                _ => None,
            })
            .collect()
    }

    /// Forgets the events so far.
    pub fn clear(&self) {
        lock(&self.events).clear();
    }
}

impl EventSink for RecordingEvents {
    fn emit(&self, event: DesktopEvent) -> DesktopResult<()> {
        lock(&self.events).push(event);
        Ok(())
    }
}

/// A hub over a fresh recorder and a diagnostics service with a frozen clock.
pub fn test_hub() -> (Arc<Hub>, Arc<RecordingEvents>) {
    let events = Arc::new(RecordingEvents::default());
    let diagnostics = DiagnosticsService::new("0.0.0-test", "linux", "x64", Arc::new(|| 0.0));
    (Hub::new(events.clone(), diagnostics), events)
}

/// The diagnostics events recorded through `hub`, oldest first (the `at` stamp included).
pub async fn diagnostic_events(hub: &Hub) -> Vec<Value> {
    match hub.diagnostics().snapshot().await.get("events") {
        Some(Value::Array(events)) => events.clone(),
        _ => Vec::new(),
    }
}
