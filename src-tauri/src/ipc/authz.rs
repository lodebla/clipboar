use crate::registry::WindowRegistry;
use desktop_contracts::{DesktopResult, Surface};
use desktop_services::invoke::invalid_ipc_payload;
use tauri::{Runtime, WebviewWindow};

/// An authenticated command caller: one of the five fixed windows, showing its
/// own document.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Caller {
    /// The surface the window serves.
    pub surface: Surface,
    /// The registration generation of the window; a replaced window gets a new one.
    pub generation: u64,
}

/// The URL path of the document a registry route points at:
/// `"tooltip.html#/tooltip"` is served at `"/tooltip.html"`.
fn document_path(route: &str) -> String {
    let document = route.split(['#', '?']).next().unwrap_or_default();
    format!("/{}", document.trim_start_matches('/'))
}

/// Decides who is calling. Port of the sender check of `src-electron/runtime/app-runtime.ts`:
/// the sender must be the registered window of a surface, showing that surface's own
/// document.
///
/// * the window label must be registered in `registry` (the five fixed labels, and only
///   while the window factory has them registered: an unknown, not yet registered or
///   already unregistered window is no caller), and
/// * the document the window currently shows must be the one its registration routes to,
///   so a window navigated to another page of the application loses its authority.
///
/// Whether a *remote* origin may call at all is decided by Tauri before any command runs:
/// every capability here is `local` only.
///
/// Every failure is `INVALID_IPC_PAYLOAD`, as in the oracle.
pub fn authenticate<R: Runtime>(
    window: &WebviewWindow<R>,
    registry: &WindowRegistry,
) -> DesktopResult<Caller> {
    let identity = registry
        .identity(window.label())
        .ok_or_else(invalid_ipc_payload)?;
    let url = window.url().map_err(|_| invalid_ipc_payload())?;
    if url.path() != document_path(&identity.route) {
        return Err(invalid_ipc_payload());
    }
    Ok(Caller {
        surface: identity.surface,
        generation: identity.generation,
    })
}

#[cfg(test)]
mod tests {
    use super::document_path;

    #[test]
    fn a_route_names_the_document_path_without_fragment_or_query() {
        assert_eq!(document_path("tooltip.html#/tooltip"), "/tooltip.html");
        assert_eq!(document_path("ocr.html"), "/ocr.html");
        assert_eq!(document_path("/first-run.html?x=1#/y"), "/first-run.html");
        assert_eq!(document_path(""), "/");
    }
}
