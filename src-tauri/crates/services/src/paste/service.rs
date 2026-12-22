//! The paste component (port of `ensurePasteController` and the quick-paste handlers in
//! `src-electron/runtime/app-runtime.ts`, glued over `desktop_platform::paste`).
use super::controller::RecordingPasteController;
use super::notice::PasteNotices;
use super::quick::resolve_quick_paste_item;
use super::repository::{PasteHistory, StorePasteRepository};
use crate::deps::{DirectPasteProbe, SettingsView};
use crate::hub::Hub;
use crate::overlays::OverlayManager;
use crate::ports::SystemShell;
use async_trait::async_trait;
use desktop_contracts::{DesktopResult, PasteResult};
use desktop_platform::clipboard::{Fingerprint, WriteSuppression};
use desktop_platform::paste::{
    OverlaySource, OverlayUi, PasteClipboard, PasteRuntime, PasteRuntimeOptions, PasteTime,
    TargetAdapter,
};
use std::sync::Arc;

/// Collaborators of [`PasteService`].
pub struct PasteServiceDeps {
    /// The system clipboard the paste transaction writes through.
    pub clipboard: Arc<dyn PasteClipboard>,
    /// The native paste target adapter, or `CopyOnlyTargetAdapter` where none exists.
    pub adapter: Arc<dyn TargetAdapter>,
    /// True when `adapter` is a native adapter rather than copy-only (onboarding `directPaste`).
    pub direct_paste: bool,
    /// The overlay surface the runtime shows and hides; the runtime is attached to it.
    pub overlays: Arc<OverlayManager>,
    /// Payloads and quick-paste data.
    pub history: Arc<dyn PasteHistory>,
    /// Paste delay, retained-clipboard and auto-paste settings.
    pub settings: Arc<dyn SettingsView>,
    /// Diagnostics.
    pub hub: Arc<Hub>,
    /// Keyed clipboard fingerprint shared with the watcher.
    pub fingerprint: Fingerprint,
    /// Suppression of the watcher for our own clipboard writes (shared with the watcher).
    pub suppression: Arc<WriteSuppression>,
    /// Processes owning this application's windows; never captured as paste targets
    /// (`std::process::id()` for the shell process).
    pub excluded_processes: Vec<u32>,
    /// Clock and sleeper of the paste transaction.
    pub time: Arc<dyn PasteTime>,
    /// Shows the message of a paste that did not go through while its panel is hidden.
    pub shell: Arc<dyn SystemShell>,
}

/// The paste runtime and the glue the rest of the application calls it through.
pub struct PasteService {
    runtime: Arc<PasteRuntime>,
    history: Arc<dyn PasteHistory>,
    controller: Arc<RecordingPasteController>,
    notices: Arc<PasteNotices>,
    direct_paste: bool,
}

impl PasteService {
    /// Builds the paste runtime and attaches it to the overlay manager. Must run inside
    /// the Tokio runtime (the runtime starts its adapter warm-up).
    pub fn new(deps: PasteServiceDeps) -> Arc<Self> {
        let repository = Arc::new(StorePasteRepository::new(
            deps.settings,
            deps.history.clone(),
            deps.hub.clone(),
        ));
        let overlays: Arc<dyn OverlayUi> = deps.overlays.clone();
        let notices = Arc::new(PasteNotices::new(
            overlays.clone(),
            deps.shell,
            deps.hub.clone(),
        ));
        let runtime = PasteRuntime::new(PasteRuntimeOptions {
            clipboard: deps.clipboard,
            adapter: deps.adapter,
            overlays,
            repository,
            fingerprint: deps.fingerprint,
            suppression: deps.suppression,
            excluded_processes: deps.excluded_processes,
            time: deps.time,
        });
        deps.overlays.attach_paste_runtime(&runtime);
        Arc::new(Self {
            controller: Arc::new(RecordingPasteController::new(
                runtime.clone(),
                deps.hub,
                notices.clone(),
            )),
            runtime,
            history: deps.history,
            notices,
            direct_paste: deps.direct_paste,
        })
    }

    /// The paste runtime (coordinator, capture service, watcher factory).
    pub fn runtime(&self) -> &Arc<PasteRuntime> {
        &self.runtime
    }

    /// The diagnostics-recording controller the IPC layer serves (`paste:*` commands).
    pub fn controller(&self) -> Arc<RecordingPasteController> {
        self.controller.clone()
    }

    /// Pastes the item a numbered shortcut selects into the current foreground application
    /// without opening an overlay. `Ok(None)` when the shortcut selects nothing.
    pub async fn quick_paste(&self, index: u8) -> DesktopResult<Option<PasteResult>> {
        let snapshot = self.history.quick_paste_snapshot().await?;
        let Some(item) = resolve_quick_paste_item(&snapshot.candidates, &snapshot.slots, index)
        else {
            return Ok(None);
        };
        let result = self.runtime.paste_foreground(&item.id).await;
        // A quick paste has no panel of its own; it pastes on behalf of the Tooltip.
        drop(self.notices.report(OverlaySource::Tooltip, &result));
        Ok(Some(result))
    }

    /// Stops the runtime: in-flight operations are cancelled and new ones are refused.
    pub async fn stop(&self) {
        self.runtime.stop().await;
    }
}

#[async_trait]
impl DirectPasteProbe for PasteService {
    async fn direct_paste_available(&self) -> bool {
        self.direct_paste
    }
}
