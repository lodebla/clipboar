//! Ported from `createShellController` (`shell:open-link`) in `src-electron/runtime/app-runtime.ts`:
//! the renderer sends a clip id and only http(s) links reach the OS shell.
mod history_support;

use desktop_contracts::{Channel, ClipboardType};
use desktop_services::{controllers::ShellController, history::LinkShell};
use history_support::*;

async fn rig() -> (Harness, Arc<FakeShell>, LinkShell) {
    let harness = Harness::plain().await;
    let shell = FakeShell::new();
    let link = LinkShell::new(harness.store.clone(), shell.clone());
    (harness, shell, link)
}

use std::sync::Arc;

#[tokio::test]
async fn opens_the_stored_http_and_https_links_in_the_default_browser() {
    let (harness, shell, link) = rig().await;
    harness
        .seed(vec![
            clip("a", ClipboardType::Link, "https://example.org/a?q=1", 1.0),
            clip("b", ClipboardType::Link, "http://example.org/b", 2.0),
        ])
        .await;
    for id in ["a", "b"] {
        let result = link.open_link(id).await.unwrap();
        assert!(result.success && result.error.is_none());
        Channel::ShellOpenLink
            .parse_response(Some(&serde_json::to_value(&result).unwrap()))
            .unwrap();
    }
    assert_eq!(
        shell.opened(),
        ["https://example.org/a?q=1", "http://example.org/b"]
    );
}

#[tokio::test]
async fn reports_a_missing_clip_without_opening_anything() {
    let (_harness, shell, link) = rig().await;
    let result = link.open_link("absent").await.unwrap();
    assert!(!result.success);
    assert_eq!(
        result.error.as_deref(),
        Some("Clipboard item no longer exists")
    );
    assert!(shell.opened().is_empty());
}

#[tokio::test]
async fn refuses_content_that_is_not_a_url() {
    let (harness, shell, link) = rig().await;
    harness
        .seed(vec![text("plain", "not a url at all", 1.0)])
        .await;
    let result = link.open_link("plain").await.unwrap();
    assert!(!result.success);
    assert_eq!(result.error.as_deref(), Some("LINK_INVALID"));
    assert!(shell.opened().is_empty());
}

#[tokio::test]
async fn refuses_every_scheme_but_http_and_https() {
    let (harness, shell, link) = rig().await;
    let urls = [
        "javascript:alert(1)",
        "file:///etc/passwd",
        "ftp://example.org/file",
        "data:text/html,<b>x</b>",
    ];
    harness
        .seed(
            urls.iter()
                .enumerate()
                .map(|(index, url)| text(&format!("clip-{index}"), url, index as f64))
                .collect(),
        )
        .await;
    for (index, url) in urls.iter().enumerate() {
        let result = link.open_link(&format!("clip-{index}")).await.unwrap();
        assert!(!result.success, "{url}");
        assert_eq!(result.error.as_deref(), Some("LINK_PROTOCOL_UNSUPPORTED"));
    }
    assert!(shell.opened().is_empty());
}

#[tokio::test]
async fn propagates_a_shell_that_cannot_open_the_url() {
    let (harness, shell, link) = rig().await;
    harness
        .seed(vec![clip(
            "a",
            ClipboardType::Link,
            "https://example.org/",
            1.0,
        )])
        .await;
    shell.fail();
    let error = link.open_link("a").await.unwrap_err();
    assert_eq!(error.code, "OPEN_EXTERNAL_FAILED");
}
