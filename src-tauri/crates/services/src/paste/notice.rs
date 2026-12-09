//! The message for a paste that did not go through, raised by the back end because the panel
//! that would show it is no longer on screen: a paste hides its Tooltip or Quick Armory before
//! it reactivates the target, and a quick paste has no panel at all.
use crate::hub::Hub;
use crate::ports::SystemShell;
use desktop_contracts::PasteResult;
use desktop_platform::paste::{OverlaySource, OverlayUi};
use serde_json::json;
use std::sync::Arc;

/// The sentence for `result`, worded as the Tooltip words it; `None` for a paste that went
/// through and for `paste.busy` (the paste already running reports its own outcome).
pub fn paste_notice(result: &PasteResult) -> Option<&'static str> {
    let diagnostic = result.diagnostic_code.as_deref();
    if diagnostic == Some("paste.busy") {
        return None;
    }
    Some(match (result.status.as_str(), result.copied) {
        ("confirmed" | "injected-unverified", _) => return None,
        ("copied-only", _) if diagnostic == Some("file.unavailable") => "File non più disponibile",
        ("copied-only", false) if diagnostic == Some("target.missing") => {
            "Nessuna destinazione per incollare."
        }
        ("copied-only", _) => "Copiato negli appunti: premi Ctrl+V nella destinazione.",
        ("target-stale", true) => {
            "La destinazione non è più disponibile: la clip è negli appunti, incolla con Ctrl+V."
        }
        ("target-stale", false) => "Nessuna destinazione per incollare.",
        ("permission-denied", true) => {
            "Incolla non consentito: la clip è negli appunti, incolla con Ctrl+V."
        }
        ("permission-denied", false) => "Clip non disponibile: sblocca il profilo e riprova.",
        (_, true) => "Incolla automatico non disponibile: la clip è negli appunti.",
        (_, false) => "Impossibile incollare questa clip.",
    })
}

/// Shows the message of a failed paste as a system notification when its panel is hidden.
pub struct PasteNotices {
    overlays: Arc<dyn OverlayUi>,
    shell: Arc<dyn SystemShell>,
    hub: Arc<Hub>,
}

impl PasteNotices {
    pub fn new(overlays: Arc<dyn OverlayUi>, shell: Arc<dyn SystemShell>, hub: Arc<Hub>) -> Self {
        Self {
            overlays,
            shell,
            hub,
        }
    }

    /// Notifies the user of `result` unless it needs no message or `source`, the panel the
    /// paste came from, is on screen and shows the message itself.
    pub fn report(&self, source: OverlaySource, result: &PasteResult) {
        let Some(message) = paste_notice(result) else {
            return;
        };
        if self.overlays.is_visible(source) {
            return;
        }
        let shown = self.shell.notify(message);
        // Diagnostics keep allow-listed keys only: `ok` says whether the user got the message.
        let mut event = json!({
            "code": "PASTE_NOTICE",
            "surface": source.as_str(),
            "status": result.status,
            "ok": shown.is_ok(),
        });
        if let Some(diagnostic) = &result.diagnostic_code {
            event["diagnosticCode"] = json!(diagnostic);
        }
        if let Err(error) = &shown {
            event["lastErrorCode"] = json!(error.code);
        }
        self.hub.record(event);
    }
}
