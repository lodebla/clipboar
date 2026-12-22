//! Ports `tests/unit/electron/global-shortcuts.test.ts` (19 cases, in file order) and the
//! Settings-focus cases of `tests/unit/electron/app-runtime.test.ts`.
use super::*;
use crate::deps::{SettingsView, ShortcutConflict, ShortcutStatus};
use crate::testing::{FakeGlobalShortcutPort, Harness, WindowKind, settle};
use desktop_contracts::DesktopSurfaceSettings;
use crate::ports::WindowHandle;
use desktop_store::settings::ShortcutGate;
use serde_json::json;
use std::sync::{Arc, Mutex};

fn defaults() -> ShortcutBindings {
    ShortcutBindings::from_settings(&DesktopSurfaceSettings::default().shortcuts)
        .expect("default shortcuts are complete")
}

fn conflict(action: &str, accelerator: &str) -> ShortcutConflict {
    ShortcutConflict {
        action: action.to_owned(),
        accelerator: accelerator.to_owned(),
    }
}

fn applied(conflicts: Vec<ShortcutConflict>) -> ShortcutApplyResult {
    ShortcutApplyResult {
        applied: true,
        conflicts,
    }
}

fn refused(conflicts: Vec<ShortcutConflict>) -> ShortcutApplyResult {
    ShortcutApplyResult {
        applied: false,
        conflicts,
    }
}

/// Every accelerator of `bindings`, sorted (the TS `Object.values(bindings).sort()`).
fn accelerators(bindings: &ShortcutBindings) -> Vec<String> {
    let mut values: Vec<String> = ShortcutAction::ALL
        .into_iter()
        .map(|action| bindings.get(action).to_owned())
        .collect();
    values.sort();
    values
}

struct Fixture {
    port: Arc<FakeGlobalShortcutPort>,
    manager: GlobalShortcutManager,
    fired: Arc<Mutex<Vec<ShortcutAction>>>,
}

impl Fixture {
    fn new() -> Self {
        Self::with_taken(&[])
    }

    fn with_taken(taken: &[&str]) -> Self {
        let port = Arc::new(FakeGlobalShortcutPort::new());
        for accelerator in taken {
            port.take(accelerator);
        }
        let fired = Arc::new(Mutex::new(Vec::new()));
        let sink = fired.clone();
        let manager = GlobalShortcutManager::new(
            port.clone(),
            Arc::new(move |action| sink.lock().expect("fired lock").push(action)),
        );
        Self {
            port,
            manager,
            fired,
        }
    }

    fn fired(&self) -> Vec<ShortcutAction> {
        self.fired.lock().expect("fired lock").clone()
    }

    fn take_fired(&self) -> Vec<ShortcutAction> {
        std::mem::take(&mut *self.fired.lock().expect("fired lock"))
    }
}

// --- global shortcut manager (global-shortcuts.test.ts) ---

#[test]
fn keeps_core_and_eight_quick_bindings_when_one_quick_default_is_taken_at_startup() {
    let defaults = defaults();
    let pasteitem3 = defaults.get(ShortcutAction::PasteItem3).to_owned();
    let fixture = Fixture::with_taken(&[&pasteitem3]);

    assert_eq!(
        fixture.manager.apply_bindings(&defaults),
        applied(vec![conflict("pasteItem3", &pasteitem3)])
    );

    assert_eq!(fixture.port.registered_count(), 11);
    for action in ShortcutAction::CORE {
        assert!(fixture.port.is_registered(defaults.get(action)));
    }
    for action in ShortcutAction::QUICK_PASTE {
        assert_eq!(
            fixture.port.is_registered(defaults.get(action)),
            action != ShortcutAction::PasteItem3,
            "{action}"
        );
    }
}

#[test]
fn does_not_release_core_registrations_while_editing_quick_bindings() {
    let defaults = defaults();
    let fixture = Fixture::new();
    fixture.manager.apply_bindings(&defaults);
    fixture.port.clear_calls();

    fixture
        .manager
        .apply_bindings(&defaults.clone().with(ShortcutAction::PasteItem3, "Alt+F3"));

    let released = fixture.port.unregistrations();
    for action in ShortcutAction::CORE {
        assert!(!released.contains(&defaults.get(action).to_owned()), "{action}");
        assert!(fixture.port.is_registered(defaults.get(action)), "{action}");
    }
}

#[test]
fn commits_a_core_edit_despite_a_conflicting_quick_paste_edit() {
    let defaults = defaults();
    let fixture = Fixture::with_taken(&["Alt+F3"]);
    fixture.manager.apply_bindings(&defaults);
    let next = defaults
        .clone()
        .with(ShortcutAction::ToggleTooltip, "Alt+Shift+T")
        .with(ShortcutAction::PasteItem3, "Alt+F3");

    assert_eq!(
        fixture.manager.apply_bindings(&next),
        applied(vec![conflict("pasteItem3", "Alt+F3")])
    );

    assert!(fixture.port.is_registered("Alt+Shift+T"));
    assert!(!fixture.port.is_registered(defaults.get(ShortcutAction::ToggleTooltip)));
    assert!(fixture.port.is_registered(next.get(ShortcutAction::ToggleArmory)));
    assert!(fixture.port.is_registered(next.get(ShortcutAction::PauseWatcher)));
    for action in ShortcutAction::QUICK_PASTE {
        assert_eq!(
            fixture.port.is_registered(next.get(action)),
            action != ShortcutAction::PasteItem3,
            "{action}"
        );
    }
    assert_eq!(fixture.manager.conflicts(), vec![conflict("pasteItem3", "Alt+F3")]);
}

#[test]
fn routes_all_nine_quick_paste_bindings_and_isolates_a_duplicate_quick_binding() {
    let defaults = defaults();
    let fixture = Fixture::new();
    fixture.manager.apply_bindings(&defaults);

    for action in ShortcutAction::QUICK_PASTE {
        fixture.take_fired();
        assert!(fixture.port.fire(defaults.get(action)), "{action}");
        assert_eq!(fixture.fired(), vec![action]);
    }

    let duplicate = defaults.clone().with(
        ShortcutAction::PasteItem9,
        defaults.get(ShortcutAction::PasteItem1),
    );
    assert_eq!(
        fixture.manager.apply_bindings(&duplicate),
        applied(vec![conflict(
            "pasteItem9",
            defaults.get(ShortcutAction::PasteItem1)
        )])
    );
    assert!(fixture.port.is_registered(defaults.get(ShortcutAction::ToggleTooltip)));
    assert_eq!(fixture.port.registered_count(), 11);
}

#[test]
fn registers_every_binding_and_routes_each_to_its_action() {
    let defaults = defaults();
    let fixture = Fixture::new();

    assert_eq!(fixture.manager.apply_bindings(&defaults), applied(vec![]));

    assert!(fixture.port.fire(defaults.get(ShortcutAction::ToggleArmory)));
    assert_eq!(fixture.fired(), vec![ShortcutAction::ToggleArmory]);
    assert_eq!(fixture.port.registered(), accelerators(&defaults));
}

// TS: "returns asynchronous overlay completion through the registered shortcut". A Rust
// handler returns nothing (completion is the caller's spawned task), so the ported
// guarantee is that the registered callback runs the handler synchronously on the
// calling thread, with the action the accelerator is bound to.
#[test]
fn runs_the_handler_synchronously_from_the_registered_shortcut() {
    let defaults = defaults();
    let fixture = Fixture::new();
    fixture.manager.apply_bindings(&defaults);

    let callback = fixture
        .port
        .callback(defaults.get(ShortcutAction::ToggleTooltip))
        .expect("tooltip shortcut is registered");
    assert!(fixture.fired().is_empty());
    callback();

    assert_eq!(fixture.fired(), vec![ShortcutAction::ToggleTooltip]);
}

#[test]
fn rolls_back_to_the_previous_set_when_a_new_accelerator_is_taken() {
    let defaults = defaults();
    let fixture = Fixture::with_taken(&["Alt+Space"]);
    fixture.manager.apply_bindings(&defaults);

    let result = fixture
        .manager
        .apply_bindings(&defaults.clone().with(ShortcutAction::ToggleTooltip, "Alt+Space"));

    assert_eq!(result, refused(vec![conflict("toggleTooltip", "Alt+Space")]));
    assert_eq!(fixture.port.registered(), accelerators(&defaults));
    assert_eq!(fixture.manager.conflicts().len(), 1);
}

#[test]
fn reports_the_previous_bindings_lost_when_rollback_cannot_reregister_them() {
    let defaults = defaults();
    let fixture = Fixture::with_taken(&["Alt+Space"]);
    fixture.manager.apply_bindings(&defaults);
    // Another application grabs the Armory shortcut while it is released.
    fixture
        .port
        .take(defaults.get(ShortcutAction::ToggleArmory));

    let result = fixture
        .manager
        .apply_bindings(&defaults.clone().with(ShortcutAction::ToggleTooltip, "Alt+Space"));

    assert!(!result.applied);
    assert_eq!(
        result.conflicts,
        vec![
            conflict("toggleTooltip", "Alt+Space"),
            conflict("toggleArmory", defaults.get(ShortcutAction::ToggleArmory)),
        ]
    );
    assert_eq!(fixture.manager.conflicts(), result.conflicts);
    // Nothing half-registered remains.
    assert_eq!(fixture.port.registered_count(), 0);
}

#[test]
fn reports_a_duplicate_accelerator_inside_one_configuration_as_a_conflict() {
    let defaults = defaults();
    let fixture = Fixture::new();

    let result = fixture.manager.apply_bindings(&defaults.clone().with(
        ShortcutAction::ToggleArmory,
        defaults.get(ShortcutAction::ToggleTooltip),
    ));

    assert!(!result.applied);
    assert_eq!(
        result.conflicts,
        vec![conflict(
            "toggleArmory",
            defaults.get(ShortcutAction::ToggleTooltip)
        )]
    );
    // No previous set: nothing half-registered remains.
    assert_eq!(fixture.port.registered_count(), 0);
}

// TS: the port throws for the first registration; here the fake port refuses the
// malformed accelerator, which is how `GlobalShortcutPort::register` reports it.
#[test]
fn treats_a_malformed_accelerator_as_a_conflict_instead_of_throwing() {
    let fixture = Fixture::new();

    let result = fixture
        .manager
        .apply_bindings(&defaults().with(ShortcutAction::ToggleTooltip, "Nope+"));

    assert_eq!(result.conflicts, vec![conflict("toggleTooltip", "Nope+")]);
}

#[test]
fn retries_persisted_bindings_after_an_initial_refusal_when_the_key_remains_taken() {
    let defaults = defaults();
    let armory = defaults.get(ShortcutAction::ToggleArmory).to_owned();
    let fixture = Fixture::with_taken(&[&armory]);

    let initial = fixture.manager.apply_bindings(&defaults);

    assert_eq!(initial, refused(vec![conflict("toggleArmory", &armory)]));
    assert_eq!(fixture.port.registered_count(), 0);

    fixture.manager.set_suspended(true);
    assert_eq!(
        fixture.manager.set_suspended(false),
        vec![conflict("toggleArmory", &armory)]
    );
    assert_eq!(fixture.port.registered_count(), 0);
    assert_eq!(fixture.manager.conflicts(), vec![conflict("toggleArmory", &armory)]);
}

#[test]
fn restores_initially_refused_persisted_bindings_when_the_key_is_released() {
    let defaults = defaults();
    let armory = defaults.get(ShortcutAction::ToggleArmory).to_owned();
    let fixture = Fixture::with_taken(&[&armory]);
    fixture.manager.apply_bindings(&defaults);
    fixture.manager.set_suspended(true);
    fixture.port.release_key(&armory);

    assert_eq!(fixture.manager.set_suspended(false), vec![]);

    assert_eq!(fixture.port.registered(), accelerators(&defaults));
}

#[test]
fn lets_a_valid_suspended_edit_replace_a_refused_initial_binding_set() {
    let defaults = defaults();
    let armory = defaults.get(ShortcutAction::ToggleArmory).to_owned();
    let fixture = Fixture::with_taken(&[&armory]);
    fixture.manager.apply_bindings(&defaults);
    fixture.manager.set_suspended(true);
    let edited = defaults.with(ShortcutAction::ToggleArmory, "Alt+Shift+K");

    assert_eq!(fixture.manager.apply_bindings(&edited), applied(vec![]));
    assert_eq!(fixture.port.registered_count(), 0);
    assert_eq!(fixture.manager.set_suspended(false), vec![]);

    assert_eq!(fixture.port.registered(), accelerators(&edited));
}

#[test]
fn suspends_registrations_and_ignores_a_handler_captured_before_suspension() {
    let defaults = defaults();
    let fixture = Fixture::new();
    fixture.manager.apply_bindings(&defaults);
    let stale = fixture
        .port
        .callback(defaults.get(ShortcutAction::ToggleTooltip))
        .expect("tooltip shortcut is registered");

    assert_eq!(fixture.manager.set_suspended(true), vec![]);
    assert_eq!(fixture.port.registered_count(), 0);
    stale();

    assert!(fixture.fired().is_empty());
}

#[test]
fn probes_updates_while_suspended_releases_them_and_resumes_the_latest_bindings() {
    let defaults = defaults();
    let fixture = Fixture::new();
    fixture.manager.apply_bindings(&defaults);
    fixture.manager.set_suspended(true);
    let next = defaults.with(ShortcutAction::ToggleTooltip, "Alt+Shift+V");

    assert_eq!(fixture.manager.apply_bindings(&next), applied(vec![]));

    assert_eq!(fixture.port.registered_count(), 0);
    assert!(fixture.port.registrations().contains(&"Alt+Shift+V".to_owned()));
    assert_eq!(fixture.manager.set_suspended(false), vec![]);
    assert_eq!(fixture.port.registered(), accelerators(&next));
}

#[test]
fn keeps_the_previous_desired_bindings_after_a_rejected_suspended_update() {
    let defaults = defaults();
    let fixture = Fixture::with_taken(&["Alt+Space"]);
    fixture.manager.apply_bindings(&defaults);
    fixture.manager.set_suspended(true);

    assert_eq!(
        fixture
            .manager
            .apply_bindings(&defaults.clone().with(ShortcutAction::ToggleTooltip, "Alt+Space")),
        refused(vec![conflict("toggleTooltip", "Alt+Space")])
    );
    assert_eq!(fixture.port.registered_count(), 0);
    assert_eq!(fixture.manager.set_suspended(false), vec![]);

    assert_eq!(fixture.port.registered(), accelerators(&defaults));
}

#[test]
fn reports_externally_stolen_bindings_on_resume_without_leaving_a_partial_set() {
    let defaults = defaults();
    let armory = defaults.get(ShortcutAction::ToggleArmory).to_owned();
    let fixture = Fixture::new();
    fixture.manager.apply_bindings(&defaults);
    fixture.manager.set_suspended(true);
    fixture.port.take(&armory);

    assert_eq!(
        fixture.manager.set_suspended(false),
        vec![conflict("toggleArmory", &armory)]
    );

    assert_eq!(fixture.port.registered_count(), 0);
    assert_eq!(fixture.manager.conflicts(), vec![conflict("toggleArmory", &armory)]);
}

#[test]
fn does_not_resurrect_cleared_bindings_after_terminal_unregister_all() {
    let defaults = defaults();
    let fixture = Fixture::new();
    fixture.manager.apply_bindings(&defaults);
    fixture.manager.set_suspended(true);
    fixture.port.clear_calls();
    fixture.manager.unregister_all();

    assert_eq!(fixture.manager.set_suspended(false), vec![]);
    assert_eq!(fixture.manager.apply_bindings(&defaults), refused(vec![]));

    assert_eq!(fixture.port.registered_count(), 0);
    assert!(fixture.port.registrations().is_empty());
}

#[test]
fn releases_everything_on_unregister_all() {
    let fixture = Fixture::new();
    fixture.manager.apply_bindings(&defaults());

    fixture.manager.unregister_all();

    assert_eq!(fixture.port.registered_count(), 0);
}

// --- additions beyond the oracle ---

#[test]
fn ignores_a_callback_the_os_queued_before_the_registration_was_replaced() {
    let defaults = defaults();
    let fixture = Fixture::new();
    fixture.manager.apply_bindings(&defaults);
    let queued = fixture
        .port
        .callback(defaults.get(ShortcutAction::ToggleArmory))
        .expect("armory shortcut is registered");
    let queued_quick = fixture
        .port
        .callback(defaults.get(ShortcutAction::PasteItem2))
        .expect("quick shortcut is registered");

    fixture.manager.apply_bindings(
        &defaults
            .with(ShortcutAction::ToggleArmory, "Alt+Shift+K")
            .with(ShortcutAction::PasteItem2, "Alt+F2"),
    );
    queued();
    queued_quick();

    assert!(fixture.fired().is_empty());
}

#[test]
fn a_quick_binding_equal_to_a_core_binding_is_a_quick_conflict_not_a_core_failure() {
    let defaults = defaults();
    let fixture = Fixture::new();

    let result = fixture.manager.apply_bindings(&defaults.clone().with(
        ShortcutAction::PasteItem4,
        defaults.get(ShortcutAction::PauseWatcher),
    ));

    assert_eq!(
        result,
        applied(vec![conflict(
            "pasteItem4",
            defaults.get(ShortcutAction::PauseWatcher)
        )])
    );
    assert_eq!(fixture.port.registered_count(), 11);
}

#[test]
fn accelerator_duplicates_are_detected_case_insensitively() {
    let defaults = defaults();
    let fixture = Fixture::new();

    let result = fixture
        .manager
        .apply_bindings(&defaults.with(ShortcutAction::ToggleArmory, "commandorcontrol+shift+v"));

    assert!(!result.applied);
    assert_eq!(
        result.conflicts,
        vec![conflict("toggleArmory", "commandorcontrol+shift+v")]
    );
}

#[test]
fn shortcut_status_reports_the_same_conflicts() {
    let defaults = defaults();
    let pasteitem1 = defaults.get(ShortcutAction::PasteItem1).to_owned();
    let fixture = Fixture::with_taken(&[&pasteitem1]);
    fixture.manager.apply_bindings(&defaults);

    let status: &dyn ShortcutStatus = &fixture.manager;

    assert_eq!(status.conflicts(), vec![conflict("pasteItem1", &pasteitem1)]);
}

// --- actions and bindings ---

#[test]
fn actions_round_trip_their_persisted_keys_and_quick_indexes() {
    for action in ShortcutAction::ALL {
        assert_eq!(ShortcutAction::parse(action.as_str()), Some(action));
    }
    assert_eq!(ShortcutAction::parse("pasteItem10"), None);
    let indexes: Vec<Option<u8>> = ShortcutAction::ALL
        .into_iter()
        .map(ShortcutAction::quick_paste_index)
        .collect();
    assert_eq!(
        indexes,
        vec![
            None,
            None,
            None,
            Some(1),
            Some(2),
            Some(3),
            Some(4),
            Some(5),
            Some(6),
            Some(7),
            Some(8),
            Some(9)
        ]
    );
}

#[test]
fn bindings_round_trip_the_settings_map_and_require_every_action() {
    let settings = DesktopSurfaceSettings::default().shortcuts;
    let bindings = ShortcutBindings::from_settings(&settings).expect("complete");
    assert_eq!(bindings.to_settings(), settings);

    let mut incomplete = settings;
    incomplete.shift_remove("pasteItem7");
    let error = ShortcutBindings::from_settings(&incomplete).expect_err("missing action");
    assert_eq!(error.code, "INVALID_SETTINGS");
}

// --- settings gate ---

#[test]
fn the_gate_accepts_a_registrable_set_and_refuses_a_conflicting_one_with_the_actions() {
    let defaults = defaults();
    let fixture = Fixture::with_taken(&["Alt+Space"]);
    let gate: &dyn ShortcutGate = &fixture.manager;

    gate.apply(&defaults.to_settings()).expect("defaults register");
    let error = gate
        .apply(
            &defaults
                .clone()
                .with(ShortcutAction::ToggleTooltip, "Alt+Space")
                .to_settings(),
        )
        .expect_err("taken accelerator");

    assert_eq!(error.code, "SHORTCUT_CONFLICT");
    assert_eq!(error.message, "SHORTCUT_CONFLICT:toggleTooltip");
    assert_eq!(fixture.port.registered(), accelerators(&defaults));
}

#[test]
fn the_gate_accepts_a_set_whose_only_conflicts_are_quick_paste_bindings() {
    let defaults = defaults();
    let fixture = Fixture::with_taken(&["Alt+F3"]);
    let gate: &dyn ShortcutGate = &fixture.manager;

    gate.apply(
        &defaults
            .with(ShortcutAction::PasteItem3, "Alt+F3")
            .to_settings(),
    )
    .expect("quick conflicts never fail a settings edit");

    assert_eq!(fixture.manager.conflicts(), vec![conflict("pasteItem3", "Alt+F3")]);
}

// --- shortcut service over the overlay harness ---

fn service(harness: &Harness, port: &Arc<FakeGlobalShortcutPort>) -> Arc<ShortcutService> {
    ShortcutService::new(ShortcutServiceDeps {
        port: port.clone(),
        settings: harness.settings.clone(),
        hooks: harness.settings.clone(),
        hub: harness.hub.clone(),
        overlays: harness.overlays.clone(),
        paste: harness.paste.clone(),
        runtime: tokio::runtime::Handle::current(),
    })
}

#[tokio::test(start_paused = true)]
async fn start_registers_the_persisted_bindings_and_installs_the_settings_gate() {
    let harness = Harness::new();
    let port = Arc::new(FakeGlobalShortcutPort::new());
    let shortcuts = service(&harness, &port);

    assert!(!harness.settings.has_gate());
    shortcuts.start().await.expect("start");

    assert_eq!(port.registered(), accelerators(&defaults()));
    assert!(harness.settings.has_gate());
    assert!(shortcuts.conflicts().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_settings_edit_goes_through_the_gate_and_a_refused_edit_changes_nothing() {
    let harness = Harness::new();
    let port = Arc::new(FakeGlobalShortcutPort::new());
    port.take("Alt+Space");
    let shortcuts = service(&harness, &port);
    shortcuts.start().await.expect("start");

    let accepted = harness
        .settings
        .update_desktop(json!({ "shortcuts": { "toggleTooltip": "Alt+Shift+V" } }))
        .await
        .expect("registrable edit");
    let refused = harness
        .settings
        .update_desktop(json!({ "shortcuts": { "toggleTooltip": "Alt+Space" } }))
        .await
        .expect_err("taken edit");

    assert_eq!(accepted.shortcuts["toggleTooltip"], "Alt+Shift+V");
    assert_eq!(refused.message, "SHORTCUT_CONFLICT:toggleTooltip");
    assert_eq!(harness.settings.current().shortcuts["toggleTooltip"], "Alt+Shift+V");
    assert!(port.is_registered("Alt+Shift+V"));
    assert!(!port.is_registered("Alt+Space"));
    assert_eq!(port.registered_count(), 12);
}

#[tokio::test(start_paused = true)]
async fn start_reports_initial_conflicts_as_a_diagnostic_without_failing() {
    let harness = Harness::new();
    let port = Arc::new(FakeGlobalShortcutPort::new());
    let armory = defaults().get(ShortcutAction::ToggleArmory).to_owned();
    port.take(&armory);
    let shortcuts = service(&harness, &port);

    shortcuts.start().await.expect("start");

    let events = crate::testing::diagnostic_events(&harness.hub).await;
    let recorded = events
        .iter()
        .find(|event| event["code"] == "SHORTCUT_CONFLICT")
        .expect("conflict diagnostic");
    assert_eq!(
        recorded["conflicts"],
        json!([{ "action": "toggleArmory", "accelerator": armory }])
    );
    assert_eq!(shortcuts.conflicts(), vec![conflict("toggleArmory", &armory)]);
}

#[tokio::test(start_paused = true)]
async fn a_fired_shortcut_opens_the_overlay_and_pause_toggles_the_watcher() {
    let harness = Harness::new();
    harness.start_overlays();
    let port = Arc::new(FakeGlobalShortcutPort::new());
    let shortcuts = service(&harness, &port);
    shortcuts.start().await.expect("start");
    let defaults = defaults();

    port.fire(defaults.get(ShortcutAction::ToggleTooltip));
    settle().await;
    let tooltip = harness
        .windows
        .latest(WindowKind::Tooltip)
        .expect("tooltip window");
    assert!(tooltip.is_visible());

    port.fire(defaults.get(ShortcutAction::PauseWatcher));
    settle().await;
    assert!(harness.settings.current().watcher_paused);
    port.fire(defaults.get(ShortcutAction::PauseWatcher));
    settle().await;
    assert!(!harness.settings.current().watcher_paused);
}

#[tokio::test(start_paused = true)]
async fn a_quick_paste_shortcut_pastes_the_selected_item_into_the_foreground_target() {
    let harness = Harness::new();
    harness.start_overlays();
    harness.history.add_text("older", "older text", 10.0);
    harness.history.add_text("newest", "newest text", 30.0);
    harness.history.add_text("middle", "middle text", 20.0);
    let port = Arc::new(FakeGlobalShortcutPort::new());
    let shortcuts = service(&harness, &port);
    shortcuts.start().await.expect("start");

    port.fire(defaults().get(ShortcutAction::PasteItem2));
    settle().await;
    // The paste waits the configured delay between staging the clipboard and injecting.
    tokio::time::advance(std::time::Duration::from_secs(1)).await;
    settle().await;

    assert_eq!(harness.clipboard.written_contents(), vec!["middle text".to_owned()]);
    assert_eq!(harness.adapter.injections(), vec!["0x1".to_owned()]);
}

// app-runtime.test.ts: "releases registered shortcuts only while Settings owns focus".
#[tokio::test(start_paused = true)]
async fn releases_registered_shortcuts_only_while_settings_owns_focus() {
    let harness = Harness::new();
    harness.start_overlays();
    let port = Arc::new(FakeGlobalShortcutPort::new());
    let shortcuts = service(&harness, &port);
    shortcuts.start().await.expect("start");
    assert_eq!(port.registered_count(), 12);
    let settings_window = harness
        .windows
        .latest(WindowKind::Settings)
        .expect("prepared settings window");
    assert_eq!(settings_window.count("show"), 0);
    assert_eq!(port.registered_count(), 12);

    settings_window.set_focused(true);
    harness.shell.fire_app_focus();
    settle().await;
    assert_eq!(port.registered_count(), 0);

    settings_window.set_focused(false);
    settings_window.emit(crate::ports::WindowEvent::Blur);
    settle().await;
    assert_eq!(port.registered_count(), 12);
}

// app-runtime.test.ts: "does not resume global shortcuts when Settings closes during shutdown".
#[tokio::test(start_paused = true)]
async fn does_not_resume_global_shortcuts_when_settings_closes_during_shutdown() {
    for overlays_stop_first in [true, false] {
        let harness = Harness::new();
        harness.start_overlays();
        let port = Arc::new(FakeGlobalShortcutPort::new());
        let shortcuts = service(&harness, &port);
        shortcuts.start().await.expect("start");
        let settings_window = harness
            .windows
            .latest(WindowKind::Settings)
            .expect("prepared settings window");
        settings_window.set_focused(true);
        harness.shell.fire_app_focus();
        settle().await;
        assert_eq!(port.registered_count(), 0);
        let registrations = port.registrations().len();

        // The runtime stops components in reverse start order (overlays before shortcuts).
        if overlays_stop_first {
            harness.overlays.stop();
            shortcuts.stop();
        } else {
            shortcuts.stop();
            harness.overlays.stop();
        }
        settle().await;

        assert_eq!(port.registrations().len(), registrations);
        assert_eq!(port.registered_count(), 0);
    }
}

#[tokio::test(start_paused = true)]
async fn stop_clears_the_gate_and_releases_everything() {
    let harness = Harness::new();
    harness.start_overlays();
    let port = Arc::new(FakeGlobalShortcutPort::new());
    let shortcuts = service(&harness, &port);
    shortcuts.start().await.expect("start");

    shortcuts.stop();

    assert!(!harness.settings.has_gate());
    assert_eq!(port.registered_count(), 0);
    port.fire(defaults().get(ShortcutAction::ToggleTooltip));
    settle().await;
    assert!(
        harness
            .windows
            .latest(WindowKind::Tooltip)
            .is_some_and(|window| !window.is_visible())
    );
}

#[tokio::test(start_paused = true)]
async fn settings_already_focused_at_start_suspends_immediately() {
    let harness = Harness::new();
    harness.start_overlays();
    let settings_window = harness
        .windows
        .latest(WindowKind::Settings)
        .expect("prepared settings window");
    settings_window.set_focused(true);
    let port = Arc::new(FakeGlobalShortcutPort::new());
    let shortcuts = service(&harness, &port);

    shortcuts.start().await.expect("start");
    settle().await;

    assert_eq!(port.registered_count(), 0);
    harness.overlays.set_settings_focus_observer(None);
}
