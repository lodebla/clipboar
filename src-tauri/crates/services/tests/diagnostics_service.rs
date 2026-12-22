//! Diagnostics: ports `tests/unit/electron/diagnostics-service.test.ts` and covers the runtime
//! sources and controller of the settings slice.
mod settings_support;

use async_trait::async_trait;
use desktop_services::{
    controllers::DiagnosticsController,
    crypto::{CryptoService, CryptoServiceDeps},
    diagnostics::{DiagnosticsService, DiagnosticsSources, redact_diagnostic},
    pairing::SyncStatusService,
    settings::diagnostics_sources::{DiagnosticsControllerService, RuntimeDiagnosticsSources},
};
use serde_json::{Value, json};
use settings_support::{
    FakePairing, FakeShortcuts, FakeWatcher, Fixture, StaticSettings, counting_callback,
    leaky_watcher_status,
};
use std::sync::Arc;

fn redact(value: Value) -> Value {
    Value::Object(redact_diagnostic(value.as_object().unwrap()))
}

// "redacts sensitive diagnostic fields"
#[test]
fn redacts_sensitive_fields() {
    assert_eq!(
        redact(
            json!({ "code": "SYNC_FAILED", "content": "secret", "passphrase": "hidden", "operationId": "op-1" })
        ),
        json!({ "code": "SYNC_FAILED", "operationId": "op-1" })
    );
}

// "drops unknown keys at every depth, including inside arrays"
#[test]
fn drops_unknown_keys_at_every_depth() {
    assert_eq!(
        redact(json!({
            "watcher": { "running": true, "lastCapturedText": "password123", "lastErrorCode": "X" },
            "events": [{ "code": "PASTE", "preview": "card number", "domain": "bank.example" }],
        })),
        json!({
            "watcher": { "running": true, "lastErrorCode": "X" },
            "events": [{ "code": "PASTE" }],
        })
    );
}

// "exports only redacted source-app lookup outcome counters"
#[test]
fn keeps_only_source_app_lookup_counters() {
    assert_eq!(
        redact(json!({
            "watcher": {
                "sourceAppLookups": { "ok": 2, "timeout": 1, "failed": 0, "no-owner": 3 },
                "windowTitle": "Private title",
                "executable": "C:\\Apps\\private.exe",
            },
        })),
        json!({
            "watcher": { "sourceAppLookups": { "ok": 2, "timeout": 1, "failed": 0, "no-owner": 3 } },
        })
    );
}

struct FixedSources {
    watcher: Result<Value, String>,
}

impl FixedSources {
    fn healthy() -> Self {
        Self {
            watcher: Ok(json!({ "running": true, "watcherPaused": false, "content": "leak" })),
        }
    }
}

#[async_trait]
impl DiagnosticsSources for FixedSources {
    async fn watcher(&self) -> Result<Value, String> {
        self.watcher.clone()
    }
    async fn crypto(&self) -> Result<Value, String> {
        Ok(json!({ "mode": "encrypted", "locked": false, "keyVersion": 1, "recoveryKey": "R-1" }))
    }
    async fn sync(&self) -> Result<String, String> {
        Ok("offline".to_owned())
    }
    async fn shortcuts(&self) -> Result<Value, String> {
        Ok(json!({ "conflicts": [{ "action": "toggleTooltip", "accelerator": "Alt+Space" }] }))
    }
    async fn settings(&self) -> Result<Value, String> {
        Ok(json!({ "launchAtLogin": true, "autoPasteEnabled": true, "pasteDelayMs": 100 }))
    }
}

fn service() -> Arc<DiagnosticsService> {
    let now: Arc<dyn Fn() -> f64 + Send + Sync> = Arc::new(|| 1000.0);
    DiagnosticsService::new("0.7.21", "win32", "x64", now)
}

// "exports a redacted snapshot with the bounded event log"
#[tokio::test]
async fn exports_a_redacted_snapshot_with_the_event_log() {
    let diagnostics = service();
    diagnostics.set_sources(Arc::new(FixedSources::healthy()));
    diagnostics.record(
        json!({ "code": "PASTE_HELPER_READY", "durationMs": 20_000, "payload": "top secret" }),
    );
    let text = diagnostics.export().await;
    let exported: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(exported["version"], "0.7.21");
    assert_eq!(exported["watcher"]["running"], true);
    assert_eq!(exported["crypto"]["mode"], "encrypted");
    assert_eq!(exported["crypto"]["keyVersion"], 1);
    assert_eq!(exported["sync"], "offline");
    assert_eq!(
        exported["shortcuts"]["conflicts"],
        json!([{ "action": "toggleTooltip", "accelerator": "Alt+Space" }])
    );
    assert_eq!(exported["launchAtLogin"], true);
    let events = exported["events"].as_array().unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["at"].as_f64(), Some(1000.0));
    assert_eq!(events[0]["code"], "PASTE_HELPER_READY");
    assert_eq!(events[0]["durationMs"].as_f64(), Some(20_000.0));
    assert_eq!(events[0].as_object().unwrap().len(), 3);
    for secret in ["leak", "R-1", "top secret"] {
        assert!(!text.contains(secret), "{secret}");
    }
    // Two-space indented like JSON.stringify(x, null, 2).
    assert!(text.starts_with("{\n  \""));
}

// "keeps only the latest 200 events and survives a failing source"
#[tokio::test]
async fn keeps_the_latest_200_events_and_survives_a_failing_source() {
    let diagnostics = service();
    diagnostics.set_sources(Arc::new(FixedSources {
        watcher: Err("watcher down".to_owned()),
    }));
    for index in 0..250 {
        diagnostics.record(json!({ "count": index }));
    }
    let snapshot = diagnostics.snapshot().await;
    let events = snapshot["events"].as_array().unwrap();
    assert_eq!(events.len(), 200);
    assert_eq!(events[0]["count"], 50);
    assert_eq!(events[199]["count"], 249);
    assert_eq!(snapshot["watcher"], Value::Null);
    assert_eq!(snapshot["sync"], "offline");
}

// The sources and controller the runtime installs (createDiagnosticsService wiring).
#[tokio::test]
async fn runtime_sources_report_live_component_state() {
    let fixture = Fixture::encrypted().await;
    let (_, noop) = counting_callback();
    let crypto = CryptoService::new(CryptoServiceDeps {
        crypto: fixture.crypto.clone(),
        backend: fixture.store.clone(),
        key_store: fixture.key_store.clone(),
        entropy: fixture.entropy.clone(),
        pairing: FakePairing::with_paired(&[]),
        hub: fixture.hub.clone(),
        clear_link_preview_cache: noop.clone(),
        clear_app_icon_cache: noop.clone(),
        stop_ocr: noop,
        unlock_listener: None,
        sync: None,
    });
    let sources = RuntimeDiagnosticsSources {
        watcher: Some(Arc::new(FakeWatcher(leaky_watcher_status()))),
        crypto,
        sync: SyncStatusService::new(fixture.hub.clone()),
        shortcuts: Some(Arc::new(FakeShortcuts(vec![(
            "toggleTooltip".to_owned(),
            "Alt+Space".to_owned(),
        )]))),
        settings: StaticSettings::defaults(),
    };
    fixture.diagnostics.set_sources(Arc::new(sources));
    let controller = DiagnosticsControllerService::new(fixture.diagnostics.clone());
    let snapshot = controller.snapshot().await.unwrap();
    assert_eq!(
        snapshot["watcher"],
        json!({ "running": true, "watcherPaused": false })
    );
    assert_eq!(snapshot["crypto"]["mode"], "encrypted");
    assert_eq!(snapshot["crypto"]["locked"], false);
    assert!(snapshot["crypto"]["keyVersion"].is_number());
    assert_eq!(snapshot["sync"], "offline");
    assert_eq!(
        snapshot["shortcuts"],
        json!({ "conflicts": [{ "action": "toggleTooltip", "accelerator": "Alt+Space" }] })
    );
    assert_eq!(snapshot["launchAtLogin"], true);
    assert!(snapshot["pasteDelayMs"].is_number());
    // The export is the snapshot, written like JSON.stringify(snapshot, null, 2).
    assert_eq!(
        controller.export().await.unwrap().as_bytes(),
        clipboard_manager_host::json::pretty_bytes(&snapshot).as_slice()
    );
}

// Absent components report their neutral state.
#[tokio::test]
async fn absent_components_report_neutral_state() {
    let fixture = Fixture::plain().await;
    let (_, noop) = counting_callback();
    let crypto = CryptoService::new(CryptoServiceDeps {
        crypto: fixture.crypto.clone(),
        backend: fixture.store.clone(),
        key_store: fixture.key_store.clone(),
        entropy: fixture.entropy.clone(),
        pairing: FakePairing::with_paired(&[]),
        hub: fixture.hub.clone(),
        clear_link_preview_cache: noop.clone(),
        clear_app_icon_cache: noop.clone(),
        stop_ocr: noop,
        unlock_listener: None,
        sync: None,
    });
    let sources = RuntimeDiagnosticsSources {
        watcher: None,
        crypto,
        sync: SyncStatusService::new(fixture.hub.clone()),
        shortcuts: None,
        settings: StaticSettings::defaults(),
    };
    assert_eq!(
        sources.watcher().await.unwrap(),
        json!({ "running": false })
    );
    assert_eq!(
        sources.shortcuts().await.unwrap(),
        json!({ "conflicts": [] })
    );
    assert_eq!(sources.crypto().await.unwrap()["mode"], "plain");
    assert_eq!(sources.sync().await.unwrap(), "offline");
    assert_eq!(sources.settings().await.unwrap()["watcherPaused"], false);
}
