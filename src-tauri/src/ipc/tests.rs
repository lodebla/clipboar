//! Tests of the command layer on Tauri's mock runtime: the command table, the
//! capability files, window authorization, the OCR completion command and event
//! delivery. The dispatchers' own behavior is tested in `desktop-services`.
use super::commands::{CHANNEL_COMMANDS, has_command};
use super::events::{TauriEventSink, encode};
use super::table::PRIVATE_COMMANDS;
use super::{AppState, install};
use crate::ocr_contract::{OcrCompletionSink, OcrReply};
use crate::registry::{
    LABEL_ARMORY, LABEL_OCR_RUNTIME, LABEL_PROFILE_SETUP, LABEL_SETTINGS, LABEL_TOOLTIP,
    WindowRegistry, surface_for_label,
};
use async_trait::async_trait;
use desktop_contracts::ports::EventSink;
use desktop_contracts::{Channel, DesktopEvent, Surface};
use desktop_services::controllers::{ControllerResult, SetupController};
use desktop_services::dto::{CryptoActionResult, ProfileChoice};
use desktop_services::invoke::SetupDispatcher;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder, mock_context, noop_assets};
use tauri::webview::InvokeRequest;
use tauri::{App, Listener, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

const INVALID: &str = "INVALID_IPC_PAYLOAD: Invalid IPC payload";

const TOOLTIP_ROUTE: &str = "tooltip.html#/tooltip";
const ARMORY_ROUTE: &str = "armory.html#/armory";
const SETTINGS_ROUTE: &str = "settings.html#/settings";
const SETUP_ROUTE: &str = "first-run.html";
const OCR_ROUTE: &str = "ocr.html";

const WINDOWS: [(&str, &str); 5] = [
    (LABEL_TOOLTIP, TOOLTIP_ROUTE),
    (LABEL_ARMORY, ARMORY_ROUTE),
    (LABEL_SETTINGS, SETTINGS_ROUTE),
    (LABEL_PROFILE_SETUP, SETUP_ROUTE),
    (LABEL_OCR_RUNTIME, OCR_ROUTE),
];

fn crate_path(relative: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(relative)
}

fn json_file(relative: &str) -> Value {
    let text = std::fs::read_to_string(crate_path(relative)).expect("the file exists");
    serde_json::from_str(&text).expect("the file is JSON")
}

// ---------------------------------------------------------------- table & capabilities

#[test]
fn the_command_table_is_exactly_the_channel_list_in_contract_order() {
    assert_eq!(CHANNEL_COMMANDS.len(), 61);
    let expected: Vec<String> = Channel::ALL.iter().map(|c| c.command_name()).collect();
    let table: Vec<String> = CHANNEL_COMMANDS.iter().map(|(n, _)| (*n).to_owned()).collect();
    assert_eq!(table, expected);
    for (name, channel) in CHANNEL_COMMANDS {
        assert_eq!(*name, channel.command_name());
    }
    for channel in Channel::ALL {
        assert!(has_command(*channel), "{}", channel.as_str());
    }
    let unique: BTreeSet<&str> = CHANNEL_COMMANDS.iter().map(|(n, _)| *n).collect();
    assert_eq!(unique.len(), 61);
    for private in PRIVATE_COMMANDS {
        assert!(!unique.contains(private), "{private} is also a channel command");
    }
    assert_eq!(PRIVATE_COMMANDS, &["ocr_complete"]);
}

fn permission(command: &str) -> String {
    format!("allow-{}", command.replace('_', "-"))
}

#[test]
fn each_capability_grants_exactly_what_the_surface_may_invoke() {
    for (label, _) in WINDOWS {
        let surface = surface_for_label(label).expect("a fixed label");
        let capability = json_file(&format!("capabilities/{label}.json"));
        assert_eq!(capability["identifier"], label);
        assert_eq!(capability["windows"], json!([label]));
        assert_eq!(capability["local"], true);
        for forbidden in ["remote", "webviews", "platforms"] {
            assert!(capability.get(forbidden).is_none(), "{label}: {forbidden}");
        }

        let mut expected: BTreeSet<String> = Channel::ALL
            .iter()
            .filter(|channel| channel.allowed(surface))
            .map(|channel| permission(&channel.command_name()))
            .collect();
        if matches!(surface, Surface::Tooltip | Surface::Armory | Surface::Settings) {
            // Listen and unlisten only: never `core:event:default`, never emit.
            expected.insert("core:event:allow-listen".to_owned());
            expected.insert("core:event:allow-unlisten".to_owned());
        }
        if surface == Surface::Tooltip {
            // The tooltip header is a drag region (`data-tauri-drag-region`).
            expected.insert("core:window:allow-start-dragging".to_owned());
        }
        if surface == Surface::Settings {
            // `tauri-plugin-dialog` backs `window.confirm` with this command; the
            // destructive Settings actions await that native confirmation.
            expected.insert("dialog:allow-message".to_owned());
        }
        if surface == Surface::OcrRuntime {
            expected.insert(permission("ocr_complete"));
        }
        let listed: Vec<&str> = capability["permissions"]
            .as_array()
            .expect("permissions")
            .iter()
            .map(|p| p.as_str().expect("a permission identifier"))
            .collect();
        let granted: BTreeSet<String> = listed.iter().map(|p| (*p).to_owned()).collect();
        assert_eq!(granted.len(), listed.len(), "{label}: duplicate permissions");
        assert_eq!(granted, expected, "{label}");
    }
    // The first-run window reaches exactly the two setup commands; the OCR window one.
    assert_eq!(
        json_file("capabilities/profile-setup.json")["permissions"],
        json!(["allow-setup-generate-recovery-key", "allow-setup-create-profile"])
    );
    assert_eq!(
        json_file("capabilities/ocr-runtime.json")["permissions"],
        json!(["allow-ocr-complete"])
    );
}

#[test]
fn the_configuration_lists_the_five_capabilities_and_a_strict_csp() {
    let config = json_file("tauri.conf.json");
    let security = &config["app"]["security"];
    assert_eq!(
        security["capabilities"],
        json!(["tooltip", "armory", "settings", "profile-setup", "ocr-runtime"])
    );
    let csp = security["csp"].as_str().expect("a CSP string");
    let directive = |name: &str| -> Vec<&str> {
        csp.split(';')
            .map(str::trim)
            .find_map(|d| d.strip_prefix(name).map(str::trim))
            .unwrap_or_else(|| panic!("directive {name} is missing"))
            .split_whitespace()
            .collect()
    };
    assert_eq!(directive("default-src"), ["'none'"]);
    assert_eq!(directive("script-src"), ["'self'", "'wasm-unsafe-eval'"]);
    assert_eq!(directive("worker-src"), ["'self'"]);
    assert_eq!(directive("object-src"), ["'none'"]);
    assert!(directive("style-src").contains(&"'unsafe-inline'"));
    assert!(directive("connect-src").contains(&"ipc:"));
    assert!(!csp.contains("'unsafe-eval'") && !csp.contains("blob:"));
    // The only remote-looking source is Tauri's own IPC host.
    for source in csp
        .split_whitespace()
        .map(|s| s.trim_end_matches(';'))
        .filter(|s| s.contains("://"))
    {
        assert!(source.ends_with("//ipc.localhost"), "{source}");
    }
    // `style-src` keeps `'unsafe-inline'` effective (runtime-injected style elements).
    assert_eq!(
        security["dangerousDisableAssetCspModification"],
        json!(["style-src"])
    );
}

// ------------------------------------------------------------------------- harness

struct Fixture {
    app: App<MockRuntime>,
    state: Arc<AppState>,
}

fn fixture() -> Fixture {
    let state = Arc::new(AppState::new(Arc::new(WindowRegistry::new())));
    let app = install(mock_builder(), state.clone())
        .build(mock_context(noop_assets()))
        .expect("the mock app builds");
    Fixture { app, state }
}

impl Fixture {
    /// Registers `label` with `route` and opens a window showing `route`.
    fn open(&self, label: &str, route: &str) -> WebviewWindow<MockRuntime> {
        self.state.registry().register(label, route);
        self.window_without_registration(label, route)
    }

    fn window_without_registration(&self, label: &str, route: &str) -> WebviewWindow<MockRuntime> {
        WebviewWindowBuilder::new(&self.app, label, WebviewUrl::App(route.into()))
            .build()
            .expect("the mock window opens")
    }
}

/// Invokes `command` from `window` the way the webview does; `Err` carries the
/// plain error string.
fn invoke(window: &WebviewWindow<MockRuntime>, command: &str, payload: Value) -> Result<Value, String> {
    let request = InvokeRequest {
        cmd: command.into(),
        callback: CallbackFn(0),
        error: CallbackFn(1),
        url: "tauri://localhost".parse().expect("a URL"),
        body: InvokeBody::Json(payload),
        headers: Default::default(),
        invoke_key: INVOKE_KEY.to_string(),
    };
    match get_ipc_response(window, request) {
        Ok(body) => Ok(body.deserialize::<Value>().expect("a JSON reply")),
        Err(error) => Err(error.as_str().expect("an error string").to_owned()),
    }
}

fn request(payload: Value) -> Value {
    json!({ "requestJson": payload.to_string() })
}

/// A setup controller double: a fixed recovery key, and the profile choices it saw.
#[derive(Default)]
struct Setup {
    choices: Mutex<Vec<ProfileChoice>>,
}

#[async_trait]
impl SetupController for Setup {
    async fn generate_recovery_key(&self) -> ControllerResult<String> {
        Ok("ABCDE-FGHJK".to_owned())
    }
    async fn create_profile(&self, choice: ProfileChoice) -> ControllerResult<CryptoActionResult> {
        self.choices.lock().expect("choices").push(choice);
        Ok(CryptoActionResult { success: true, error: None })
    }
}

// ------------------------------------------------------------- command authorization

#[test]
fn a_window_that_is_not_registered_is_no_caller() {
    let fx = fixture();
    let stranger = fx.window_without_registration(LABEL_TOOLTIP, TOOLTIP_ROUTE);
    assert_eq!(
        invoke(&stranger, "history_query", request(json!({}))),
        Err(INVALID.to_owned())
    );
    let unknown = fx.window_without_registration("somewhere-else", TOOLTIP_ROUTE);
    assert_eq!(
        invoke(&unknown, "history_query", request(json!({}))),
        Err(INVALID.to_owned())
    );
}

#[test]
fn an_unregistered_or_replaced_registration_loses_its_authority() {
    let fx = fixture();
    let registry = fx.state.registry().clone();
    let window = fx.open(LABEL_TOOLTIP, TOOLTIP_ROUTE);
    // Registered, but no runtime is installed yet.
    let unavailable = invoke(&window, "history_get_quick_slots", request(json!({})));
    assert!(
        unavailable.as_ref().is_err_and(|e| e.starts_with("RUNTIME_UNAVAILABLE: ")),
        "{unavailable:?}"
    );
    let generation = registry.identity(LABEL_TOOLTIP).expect("registered").generation;
    registry.unregister(LABEL_TOOLTIP, generation);
    assert_eq!(
        invoke(&window, "history_get_quick_slots", request(json!({}))),
        Err(INVALID.to_owned())
    );
}

#[test]
fn a_window_showing_another_document_than_its_registration_is_rejected() {
    let fx = fixture();
    // Registered for the tooltip document, but showing the armory's.
    fx.state.registry().register(LABEL_TOOLTIP, TOOLTIP_ROUTE);
    let window = fx.window_without_registration(LABEL_TOOLTIP, ARMORY_ROUTE);
    assert_eq!(
        invoke(&window, "history_get_quick_slots", request(json!({}))),
        Err(INVALID.to_owned())
    );
}

#[test]
fn the_ocr_window_cannot_invoke_any_channel_command() {
    let fx = fixture();
    let window = fx.open(LABEL_OCR_RUNTIME, OCR_ROUTE);
    for (name, _) in CHANNEL_COMMANDS {
        assert_eq!(
            invoke(&window, name, request(json!({}))),
            Err(INVALID.to_owned()),
            "{name}"
        );
    }
}

#[test]
fn the_setup_window_reaches_only_the_first_run_dispatcher() {
    let fx = fixture();
    let window = fx.open(LABEL_PROFILE_SETUP, SETUP_ROUTE);
    // Without a pending profile choice there is nothing to serve.
    assert_eq!(
        invoke(&window, "setup_generate_recovery_key", request(json!({}))),
        Err(INVALID.to_owned())
    );
    let controller = Arc::new(Setup::default());
    fx.state
        .set_setup(Some(Arc::new(SetupDispatcher::new(controller.clone()))));
    assert_eq!(
        invoke(&window, "setup_generate_recovery_key", request(json!({}))),
        Ok(json!("\"ABCDE-FGHJK\""))
    );
    assert_eq!(
        invoke(&window, "setup_create_profile", request(json!({ "mode": "plain" }))),
        Ok(json!("{\"success\":true}"))
    );
    assert_eq!(controller.choices.lock().expect("choices").clone(), [ProfileChoice::Plain]);
    // Every other channel is refused, whatever its payload.
    for (name, channel) in CHANNEL_COMMANDS {
        if matches!(channel, Channel::SetupGenerateRecoveryKey | Channel::SetupCreateProfile) {
            continue;
        }
        assert_eq!(
            invoke(&window, name, request(json!({}))),
            Err(INVALID.to_owned()),
            "{name}"
        );
    }
    // A malformed or hostile setup request fails closed and never reaches the controller.
    for hostile in [json!({ "mode": "encrypted" }), json!({ "mode": "plain", "x": 1 }), json!(null)] {
        assert_eq!(
            invoke(&window, "setup_create_profile", request(hostile)),
            Err(INVALID.to_owned())
        );
    }
    assert_eq!(controller.choices.lock().expect("choices").len(), 1);
    // The command takes the request text only.
    assert!(invoke(&window, "setup_generate_recovery_key", json!({})).is_err());
}

#[test]
fn an_overlay_cannot_reach_the_setup_dispatcher() {
    let fx = fixture();
    let window = fx.open(LABEL_TOOLTIP, TOOLTIP_ROUTE);
    fx.state
        .set_setup(Some(Arc::new(SetupDispatcher::new(Arc::new(Setup::default())))));
    let result = invoke(&window, "setup_generate_recovery_key", request(json!({})));
    assert!(
        result.as_ref().is_err_and(|e| e.starts_with("RUNTIME_UNAVAILABLE: ") || e == INVALID),
        "{result:?}"
    );
    assert!(result.is_err());
}

// ---------------------------------------------------------------- ocr_complete

#[derive(Default)]
struct Sink {
    calls: Mutex<Vec<(u64, String, OcrReply)>>,
    failure: Mutex<Option<String>>,
}

impl OcrCompletionSink for Sink {
    fn complete(&self, generation: u64, job_id: &str, reply: OcrReply) -> Result<(), String> {
        self.calls
            .lock()
            .expect("calls")
            .push((generation, job_id.to_owned(), reply));
        match self.failure.lock().expect("failure").clone() {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }
}

fn complete(window: &WebviewWindow<MockRuntime>, job: &str, reply: &str) -> Result<Value, String> {
    invoke(window, "ocr_complete", json!({ "jobId": job, "replyJson": reply }))
}

#[test]
fn ocr_complete_forwards_validated_replies_with_the_callers_generation() {
    let fx = fixture();
    let sink = Arc::new(Sink::default());
    fx.state.set_ocr_sink(Some(sink.clone()));
    let window = fx.open(LABEL_OCR_RUNTIME, OCR_ROUTE);
    let generation = fx.state.registry().identity(LABEL_OCR_RUNTIME).expect("registered").generation;

    assert_eq!(complete(&window, "ocr-1", r#"{"kind":"heartbeat"}"#), Ok(Value::Null));
    assert_eq!(complete(&window, "ocr-1", r#"{"kind":"result","text":"ciao\nmondo"}"#), Ok(Value::Null));
    assert_eq!(complete(&window, "ocr-2", r#"{"kind":"failure"}"#), Ok(Value::Null));
    assert_eq!(
        sink.calls.lock().expect("calls").clone(),
        vec![
            (generation, "ocr-1".to_owned(), OcrReply::Heartbeat),
            (generation, "ocr-1".to_owned(), OcrReply::Result { text: "ciao\nmondo".to_owned() }),
            (generation, "ocr-2".to_owned(), OcrReply::Failure),
        ]
    );

    // The window factory replaced the window: the label is registered again under a new
    // generation, and the sink is told the generation current at the call, not an old one.
    fx.state.registry().unregister(LABEL_OCR_RUNTIME, generation);
    let next = fx.state.registry().register(LABEL_OCR_RUNTIME, OCR_ROUTE);
    assert_ne!(next, generation);
    assert_eq!(complete(&window, "ocr-3", r#"{"kind":"heartbeat"}"#), Ok(Value::Null));
    assert_eq!(sink.calls.lock().expect("calls").last().map(|c| c.0), Some(next));
}

#[test]
fn ocr_complete_rejects_invalid_replies_and_ids_before_the_sink() {
    let fx = fixture();
    let sink = Arc::new(Sink::default());
    fx.state.set_ocr_sink(Some(sink.clone()));
    let window = fx.open(LABEL_OCR_RUNTIME, OCR_ROUTE);
    let too_long = format!(r#"{{"kind":"result","text":"{}"}}"#, "a".repeat(20_001));
    for reply in [
        "",
        "null",
        r#"{"kind":"unknown"}"#,
        r#"{"kind":"heartbeat","extra":1}"#,
        r#"{"kind":"result"}"#,
        r#"{"kind":"result","text":7}"#,
        &too_long,
    ] {
        assert_eq!(complete(&window, "ocr-1", reply), Err(INVALID.to_owned()), "{reply:.60}");
    }
    for job in ["", "a\nb", &"x".repeat(129)] {
        assert_eq!(
            complete(&window, job, r#"{"kind":"heartbeat"}"#),
            Err(INVALID.to_owned()),
            "{job:?}"
        );
    }
    assert!(sink.calls.lock().expect("calls").is_empty());
}

#[test]
fn ocr_complete_is_for_the_ocr_window_alone() {
    let fx = fixture();
    let sink = Arc::new(Sink::default());
    fx.state.set_ocr_sink(Some(sink.clone()));
    for (label, route) in WINDOWS.into_iter().filter(|(label, _)| *label != LABEL_OCR_RUNTIME) {
        let window = fx.open(label, route);
        assert_eq!(
            complete(&window, "ocr-1", r#"{"kind":"heartbeat"}"#),
            Err(INVALID.to_owned()),
            "{label}"
        );
    }
    // An unregistered window labelled like the OCR window is no caller either.
    let stranger = fx.window_without_registration(LABEL_OCR_RUNTIME, OCR_ROUTE);
    assert_eq!(
        complete(&stranger, "ocr-1", r#"{"kind":"heartbeat"}"#),
        Err(INVALID.to_owned())
    );
    assert!(sink.calls.lock().expect("calls").is_empty());
}

#[test]
fn ocr_complete_returns_the_sinks_error_verbatim_and_needs_a_sink() {
    let fx = fixture();
    let window = fx.open(LABEL_OCR_RUNTIME, OCR_ROUTE);
    let without_sink = complete(&window, "ocr-1", r#"{"kind":"heartbeat"}"#);
    assert!(
        without_sink.as_ref().is_err_and(|e| e.starts_with("RUNTIME_UNAVAILABLE: ")),
        "{without_sink:?}"
    );
    let sink = Arc::new(Sink::default());
    *sink.failure.lock().expect("failure") = Some("UNKNOWN_JOB: ocr-9".to_owned());
    fx.state.set_ocr_sink(Some(sink));
    assert_eq!(
        complete(&window, "ocr-9", r#"{"kind":"failure"}"#),
        Err("UNKNOWN_JOB: ocr-9".to_owned())
    );
}

// ----------------------------------------------------------------------- events

fn sample_events() -> Vec<(DesktopEvent, &'static str, &'static str)> {
    let from = |value: Value| serde_json::from_value::<DesktopEvent>(value).expect("an event");
    vec![
        (
            DesktopEvent::HistoryInvalidated { revision: 3.0 },
            "history:invalidated",
            r#"{"type":"history-invalidated","revision":3}"#,
        ),
        (
            DesktopEvent::QuickArmoryInvalidated,
            "quick-armory:invalidated",
            r#"{"type":"quick-armory-invalidated"}"#,
        ),
        (
            DesktopEvent::SettingsInvalidated { namespace: "shared".to_owned() },
            "settings:invalidated",
            r#"{"type":"settings-invalidated","namespace":"shared"}"#,
        ),
        (
            DesktopEvent::LockStateChanged { locked: true },
            "lock-state:changed",
            r#"{"type":"lock-state-changed","locked":true}"#,
        ),
        (
            from(json!({ "type": "sync-status-changed", "status": "live" })),
            "sync-status:changed",
            r#"{"type":"sync-status-changed","status":"live"}"#,
        ),
        (
            from(json!({ "type": "overlay-state-changed", "state": { "surface": "tooltip", "visible": true, "target": null, "pasteWarmup": null } })),
            "overlay-state:changed",
            r#"{"type":"overlay-state-changed","state":{"surface":"tooltip","visible":true,"target":null,"pasteWarmup":null}}"#,
        ),
        (DesktopEvent::PairingChanged, "pairing:changed", r#"{"type":"pairing-changed"}"#),
    ]
}

#[test]
fn events_encode_to_the_oracle_names_and_validated_json_text() {
    for (event, name, payload) in sample_events() {
        assert_eq!(encode(&event).expect("a valid event"), (name, payload.to_owned()));
    }
    // An event that violates the oracle's event contract never leaves the process.
    let invalid = DesktopEvent::SettingsInvalidated { namespace: "bogus".to_owned() };
    assert_eq!(
        encode(&invalid).expect_err("invalid namespace").code,
        "INVALID_IPC_PAYLOAD"
    );
}

#[test]
fn events_reach_each_regular_window_once_and_nothing_else() {
    let fx = fixture();
    let received: Arc<Mutex<Vec<(String, String, String)>>> = Arc::default();
    let windows: Vec<WebviewWindow<MockRuntime>> = WINDOWS
        .iter()
        .map(|(label, route)| fx.open(label, route))
        .collect();
    for (_, name, _) in sample_events() {
        for window in &windows {
            let received = received.clone();
            let label = window.label().to_owned();
            window.listen(name, move |delivered| {
                received.lock().expect("received").push((
                    label.clone(),
                    delivered.id().to_string(),
                    delivered.payload().to_owned(),
                ));
            });
        }
    }
    let sink = TauriEventSink::new(fx.app.handle().clone(), fx.state.registry().clone());
    for (event, _, payload) in sample_events() {
        received.lock().expect("received").clear();
        sink.emit(event).expect("emit");
        let delivered = received.lock().expect("received").clone();
        let mut labels: Vec<&str> = delivered.iter().map(|(l, _, _)| l.as_str()).collect();
        labels.sort_unstable();
        assert_eq!(labels, ["armory", "settings", "tooltip"], "{payload}");
        for (_, _, wire) in delivered {
            // The payload is the JSON *text* of the event: a JSON string.
            let text: String = serde_json::from_str(&wire).expect("a string payload");
            assert_eq!(text, payload);
        }
    }
}

#[test]
fn events_follow_the_registry_not_the_open_windows() {
    let fx = fixture();
    let tooltip = fx.open(LABEL_TOOLTIP, TOOLTIP_ROUTE);
    let armory = fx.open(LABEL_ARMORY, ARMORY_ROUTE);
    let count = Arc::new(Mutex::new(Vec::<String>::new()));
    for window in [&tooltip, &armory] {
        let count = count.clone();
        let label = window.label().to_owned();
        window.listen("pairing:changed", move |_| count.lock().expect("count").push(label.clone()));
    }
    let sink = TauriEventSink::new(fx.app.handle().clone(), fx.state.registry().clone());
    let armory_generation = fx.state.registry().identity(LABEL_ARMORY).expect("registered").generation;
    fx.state.registry().unregister(LABEL_ARMORY, armory_generation);
    sink.emit(DesktopEvent::PairingChanged).expect("emit");
    assert_eq!(count.lock().expect("count").clone(), ["tooltip"]);
}
