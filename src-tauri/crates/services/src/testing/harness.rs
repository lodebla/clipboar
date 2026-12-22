//! The windows slice assembled over fakes: overlay manager, paste service, settings.
use super::{
    EventLog, FakePasteClipboard, FakePasteHistory, FakeSettings, FakeSystemShell,
    FakeWindowFactory, RecordingEvents, ScriptedTargetAdapter, test_hub,
};
use crate::hub::Hub;
use crate::overlays::{OverlayManager, OverlayManagerDeps};
use crate::paste::{PasteService, PasteServiceDeps};
use desktop_platform::clipboard::{Fingerprint, WriteSuppression};
use desktop_platform::paste::SystemPasteTime;
use std::sync::Arc;
use tokio::runtime::Handle;

/// Every collaborator of the overlay manager and the paste service, wired as the runtime
/// wires them: the manager first, then the paste service (which attaches its runtime).
/// Nothing is started.
pub struct Harness {
    /// Window and paste-adapter calls in one ordered log.
    pub log: EventLog,
    /// Creates the fake windows.
    pub windows: Arc<FakeWindowFactory>,
    /// Surface settings and hooks.
    pub settings: Arc<FakeSettings>,
    /// Quit, focus and dialog recorder.
    pub shell: Arc<FakeSystemShell>,
    /// Diagnostics and events.
    pub hub: Arc<Hub>,
    /// Events the hub emitted.
    pub events: Arc<RecordingEvents>,
    /// The overlay component under test.
    pub overlays: Arc<OverlayManager>,
    /// The paste target.
    pub adapter: Arc<ScriptedTargetAdapter>,
    /// The system clipboard.
    pub clipboard: Arc<FakePasteClipboard>,
    /// History reads.
    pub history: Arc<FakePasteHistory>,
    /// The paste component.
    pub paste: Arc<PasteService>,
}

impl Default for Harness {
    fn default() -> Self {
        Self::new()
    }
}

impl Harness {
    /// Assembles the fakes. Must run inside a Tokio runtime (the paste runtime spawns).
    pub fn new() -> Self {
        let log = EventLog::new();
        let windows = FakeWindowFactory::logged(log.clone());
        let settings = FakeSettings::new();
        let shell = FakeSystemShell::new();
        let (hub, events) = test_hub();
        let overlays = OverlayManager::new(OverlayManagerDeps {
            windows: windows.clone(),
            settings: settings.clone(),
            shell: shell.clone(),
            hub: hub.clone(),
            runtime: Handle::current(),
        });
        let adapter = ScriptedTargetAdapter::logged(log.clone());
        let clipboard = FakePasteClipboard::new();
        let history = FakePasteHistory::new();
        let paste = PasteService::new(PasteServiceDeps {
            clipboard: clipboard.clone(),
            adapter: adapter.clone(),
            direct_paste: true,
            overlays: overlays.clone(),
            history: history.clone(),
            settings: settings.clone(),
            hub: hub.clone(),
            fingerprint: Fingerprint::new(&[7; 32]).expect("fingerprint key"),
            suppression: Arc::new(WriteSuppression::default()),
            excluded_processes: vec![std::process::id()],
            time: Arc::new(SystemPasteTime),
            shell: shell.clone(),
        });
        Self {
            log,
            windows,
            settings,
            shell,
            hub,
            events,
            overlays,
            adapter,
            clipboard,
            history,
            paste,
        }
    }

    /// Starts the overlay component and prepares Settings, like the runtime's startup.
    pub fn start_overlays(&self) {
        self.overlays.start().expect("overlays start");
        self.overlays.prepare_settings();
    }
}
