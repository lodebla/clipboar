//! The renderer-facing paste controller (port of `recordingPasteController` in
//! `src-electron/runtime/app-runtime.ts`): every paste/copy outcome feeds diagnostics as
//! codes only, never content, and a paste that did not go through is reported to the user
//! when its panel is hidden.
use super::notice::PasteNotices;
use crate::controllers::{ControllerResult, PasteController};
use crate::hub::Hub;
use async_trait::async_trait;
use desktop_contracts::{
    CopyItemsRequest, DesktopError, DesktopResult, PasteExecuteRequest, PasteResult,
};
use desktop_platform::paste::{OverlaySource, PasteRuntime};
use serde_json::json;
use std::sync::Arc;

/// Separator used by bulk operations that name none.
const DEFAULT_SEPARATOR: &str = "newline";

/// Paste, copy and bulk operations over the paste runtime, recording each outcome.
pub struct RecordingPasteController {
    runtime: Arc<PasteRuntime>,
    hub: Arc<Hub>,
    notices: Arc<PasteNotices>,
}

/// The overlay a request names (validated at the IPC boundary, re-checked here).
fn overlay_source(source: &str) -> DesktopResult<OverlaySource> {
    match source {
        "tooltip" => Ok(OverlaySource::Tooltip),
        "quick-armory" => Ok(OverlaySource::QuickArmory),
        _ => Err(DesktopError::new(
            "INVALID_PASTE_SOURCE",
            "Unknown paste source",
        )),
    }
}

impl RecordingPasteController {
    /// A controller over `runtime`.
    pub fn new(runtime: Arc<PasteRuntime>, hub: Arc<Hub>, notices: Arc<PasteNotices>) -> Self {
        Self {
            runtime,
            hub,
            notices,
        }
    }

    fn record(&self, code: &str, surface: &str, result: PasteResult) -> PasteResult {
        let mut event = json!({
            "code": code,
            "surface": surface,
            "status": result.status,
            "adapter": result.adapter,
            "copied": result.copied,
            "injected": result.injected,
        });
        if let Some(diagnostic) = &result.diagnostic_code
            && !diagnostic.is_empty()
        {
            event["diagnosticCode"] = json!(diagnostic);
        }
        self.hub.record(event);
        result
    }
}

#[async_trait]
impl PasteController for RecordingPasteController {
    async fn paste(&self, request: PasteExecuteRequest) -> ControllerResult<PasteResult> {
        let source = overlay_source(&request.source)?;
        let result = self.runtime.paste(&request.item_id, source).await;
        drop(self.notices.report(source, &result));
        Ok(self.record("paste", &request.source, result))
    }

    async fn copy(&self, request: PasteExecuteRequest) -> ControllerResult<PasteResult> {
        let source = overlay_source(&request.source)?;
        let result = self.runtime.copy(&request.item_id, source).await;
        Ok(self.record("copy", &request.source, result))
    }

    async fn copy_items(&self, request: CopyItemsRequest) -> ControllerResult<PasteResult> {
        let source = overlay_source(&request.source)?;
        let separator = request.separator.as_deref().unwrap_or(DEFAULT_SEPARATOR);
        let result = self
            .runtime
            .copy_items(&request.item_ids, source, separator)
            .await;
        Ok(self.record("copy-items", &request.source, result))
    }

    async fn paste_items(&self, request: CopyItemsRequest) -> ControllerResult<PasteResult> {
        let source = overlay_source(&request.source)?;
        let separator = request.separator.as_deref().unwrap_or(DEFAULT_SEPARATOR);
        let result = self
            .runtime
            .paste_items(&request.item_ids, source, separator)
            .await;
        drop(self.notices.report(source, &result));
        Ok(self.record("paste", &request.source, result))
    }
}
