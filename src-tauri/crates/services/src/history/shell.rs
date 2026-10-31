//! `shell:open-link` (`createShellController` in `src-electron/runtime/app-runtime.ts`).
use crate::{
    controllers::{ControllerResult, ShellController},
    dto::OpenLinkResult,
    ports::SystemShell,
};
use async_trait::async_trait;
use desktop_contracts::{ports::HistoryStore, trim_js};
use desktop_platform::images::native_text;
use desktop_store::FileHistoryStore;
use std::sync::Arc;
use url::Url;

/// Opens the link a history clip holds in the default browser, http(s) only.
///
/// The renderer sends a clip id, never a URL: the target is resolved from the stored
/// payload here, so a compromised surface cannot open arbitrary schemes.
pub struct LinkShell {
    store: FileHistoryStore,
    shell: Arc<dyn SystemShell>,
}

impl LinkShell {
    /// Binds the controller to the profile store and the OS shell.
    pub fn new(store: FileHistoryStore, shell: Arc<dyn SystemShell>) -> Self {
        Self { store, shell }
    }
}

fn refusal(error: &str) -> ControllerResult<OpenLinkResult> {
    Ok(OpenLinkResult {
        success: false,
        error: Some(error.to_owned()),
    })
}

#[async_trait]
impl ShellController for LinkShell {
    /// Failures the user can see are results (`Clipboard item no longer exists`,
    /// `LINK_INVALID`, `LINK_PROTOCOL_UNSUPPORTED`); a locked profile and a shell that
    /// cannot open the URL are errors.
    async fn open_link(&self, item_id: &str) -> ControllerResult<OpenLinkResult> {
        let Some(payload) = self.store.get_payload(item_id).await? else {
            return refusal("Clipboard item no longer exists");
        };
        let Ok(url) = Url::parse(trim_js(&native_text(&payload.content))) else {
            return refusal("LINK_INVALID");
        };
        if !matches!(url.scheme(), "http" | "https") {
            return refusal("LINK_PROTOCOL_UNSUPPORTED");
        }
        self.shell.open_external(url.as_str())?;
        Ok(OpenLinkResult {
            success: true,
            error: None,
        })
    }
}
