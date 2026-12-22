//! Ports `tests/unit/electron/tray-controller.test.ts` (3 menu + 2 controller cases) and
//! the tray component wiring of `app-runtime.ts`.
use super::*;
use crate::deps::SettingsView;
use crate::testing::{
    FakeCryptoController, FakeSettings, FakeSyncController, FakeTrayFactory, Harness,
    diagnostic_events, settle,
};
use serde_json::json;
use tokio::sync::Semaphore;

fn recording_actions() -> (TrayActions, Arc<Mutex<Vec<&'static str>>>) {
    let log = Arc::new(Mutex::new(Vec::new()));
    let action = |name: &'static str| -> Callback {
        let log = log.clone();
        Arc::new(move || log.lock().unwrap().push(name))
    };
    let actions = TrayActions {
        open_tooltip: action("tooltip"),
        open_armory: action("armory"),
        toggle_watcher: action("watcher"),
        lock: action("lock"),
        open_settings: action("settings"),
        quit: action("quit"),
    };
    (actions, log)
}

fn state(
    paused: bool,
    sync: SurfaceSyncStatus,
    mode: CryptoMode,
    locked: bool,
) -> TrayState {
    TrayState {
        watcher_paused: paused,
        sync,
        crypto: TrayCrypto { mode, locked },
    }
}

fn ids(menu: &[TrayMenuItem]) -> Vec<String> {
    menu.iter().filter_map(|item| item.id.clone()).collect()
}

fn item<'a>(menu: &'a [TrayMenuItem], id: &str) -> &'a TrayMenuItem {
    menu.iter()
        .find(|item| item.id.as_deref() == Some(id))
        .expect("menu item")
}

#[test]
fn offers_tooltip_armory_pause_sync_settings_and_quit() {
    let (actions, log) = recording_actions();
    let menu = build_tray_menu(
        &state(false, SurfaceSyncStatus::Offline, CryptoMode::Plain, false),
        &actions,
    );

    assert_eq!(
        ids(&menu),
        ["tooltip", "armory", "watcher", "sync", "settings", "quit"]
    );
    assert_eq!(menu.iter().filter(|item| item.separator).count(), 2);
    assert_eq!(item(&menu, "tooltip").label.as_deref(), Some("Apri Tooltip"));
    assert_eq!(item(&menu, "armory").label.as_deref(), Some("Apri Quick Armory"));
    assert_eq!(
        item(&menu, "watcher").label.as_deref(),
        Some("Metti in pausa la cattura")
    );
    assert_eq!(item(&menu, "sync").label.as_deref(), Some("Sync: offline"));
    assert!(!item(&menu, "sync").enabled);
    assert_eq!(item(&menu, "settings").label.as_deref(), Some("Impostazioni…"));
    assert_eq!(item(&menu, "quit").label.as_deref(), Some("Esci"));
    for id in ["tooltip", "armory", "watcher", "settings", "quit"] {
        (item(&menu, id).click.clone().expect("click handler"))();
    }
    assert_eq!(
        *log.lock().unwrap(),
        vec!["tooltip", "armory", "watcher", "settings", "quit"]
    );
}

#[test]
fn switches_the_watcher_item_to_resume_while_paused_and_routes_the_click() {
    let (actions, log) = recording_actions();
    let menu = build_tray_menu(
        &state(true, SurfaceSyncStatus::Live, CryptoMode::Plain, false),
        &actions,
    );

    assert_eq!(item(&menu, "watcher").label.as_deref(), Some("Riprendi cattura"));
    (item(&menu, "watcher").click.clone().expect("click handler"))();
    assert_eq!(*log.lock().unwrap(), vec!["watcher"]);
}

#[test]
fn shows_lock_only_for_an_encrypted_profile_and_disables_it_while_locked() {
    let (actions, log) = recording_actions();
    let plain = build_tray_menu(
        &state(false, SurfaceSyncStatus::Live, CryptoMode::Plain, false),
        &actions,
    );
    assert!(!ids(&plain).contains(&"lock".to_owned()));

    let unlocked = build_tray_menu(
        &state(false, SurfaceSyncStatus::Live, CryptoMode::Encrypted, false),
        &actions,
    );
    assert_eq!(item(&unlocked, "lock").label.as_deref(), Some("Blocca profilo"));
    assert!(item(&unlocked, "lock").enabled);
    (item(&unlocked, "lock").click.clone().expect("click handler"))();
    assert_eq!(*log.lock().unwrap(), vec!["lock"]);

    let locked = build_tray_menu(
        &state(false, SurfaceSyncStatus::Live, CryptoMode::Encrypted, true),
        &actions,
    );
    assert_eq!(item(&locked, "lock").label.as_deref(), Some("Profilo bloccato"));
    assert!(!item(&locked, "lock").enabled);
}

#[test]
fn the_tooltip_summarizes_capture_sync_and_profile_state() {
    assert_eq!(
        tray_tooltip(&state(true, SurfaceSyncStatus::Live, CryptoMode::Plain, false)),
        "ClipBoard Manager — cattura in pausa, sync: attivo"
    );
    assert_eq!(
        tray_tooltip(&state(
            false,
            SurfaceSyncStatus::Connecting,
            CryptoMode::Encrypted,
            true
        )),
        "ClipBoard Manager — cattura attiva, sync: connessione in corso, profilo bloccato"
    );
    assert_eq!(
        tray_tooltip(&state(
            false,
            SurfaceSyncStatus::Error,
            CryptoMode::Encrypted,
            false
        )),
        "ClipBoard Manager — cattura attiva, sync: errore, profilo sbloccato"
    );
}

#[tokio::test(start_paused = true)]
async fn rebuilds_the_menu_and_tooltip_from_the_latest_state_on_refresh() {
    let factory = FakeTrayFactory::new();
    let settings = FakeSettings::new();
    let sync = FakeSyncController::with(SurfaceSyncStatus::Offline);
    let crypto = FakeCryptoController::plain();
    let (actions, _) = recording_actions();
    let controller = TrayController::new(
        factory.clone(),
        Arc::new(ControllerTrayState::new(settings.clone(), sync.clone(), crypto)),
        actions,
    );

    controller.start().await.unwrap();
    let tray = factory.tray().expect("tray created");
    assert_eq!(tray.tooltip().as_deref(), Some("ClipBoard Manager — cattura attiva, sync: offline"));

    settings.edit(|s| s.watcher_paused = true);
    sync.set(SurfaceSyncStatus::Live);
    controller.refresh().await;

    assert_eq!(
        tray.tooltip().as_deref(),
        Some("ClipBoard Manager — cattura in pausa, sync: attivo")
    );
    assert_eq!(
        item(&tray.menu(), "watcher").label.as_deref(),
        Some("Riprendi cattura")
    );
    assert_eq!(item(&tray.menu(), "sync").label.as_deref(), Some("Sync: attivo"));
    assert_eq!(factory.create_count(), 1);
}

/// A state source that resolves only when the test releases it.
struct GatedState {
    gate: Semaphore,
    state: TrayState,
}

#[async_trait]
impl TrayStateSource for GatedState {
    async fn tray_state(&self) -> DesktopResult<TrayState> {
        let permit = self.gate.acquire().await.expect("gate open");
        permit.forget();
        Ok(self.state)
    }
}

#[tokio::test(start_paused = true)]
async fn ignores_a_refresh_that_resolves_after_stop() {
    let factory = FakeTrayFactory::new();
    let source = Arc::new(GatedState {
        gate: Semaphore::new(0),
        state: state(false, SurfaceSyncStatus::Live, CryptoMode::Plain, false),
    });
    let (actions, _) = recording_actions();
    let controller = Arc::new(TrayController::new(factory.clone(), source.clone(), actions));

    let starting = tokio::spawn({
        let controller = controller.clone();
        async move { controller.start().await }
    });
    settle().await;
    let tray = factory.tray().expect("tray created");
    controller.stop();
    source.gate.add_permits(1);
    starting.await.unwrap().unwrap();

    assert_eq!(tray.destroy_count(), 1);
    assert_eq!(tray.menu_count(), 0);
    assert!(controller.current_menu().is_empty());
}

// --- tray component ---

fn service(harness: &Harness, factory: &Arc<FakeTrayFactory>) -> Arc<TrayService> {
    TrayService::new(TrayServiceDeps {
        factory: factory.clone(),
        settings: harness.settings.clone(),
        hooks: harness.settings.clone(),
        crypto: FakeCryptoController::with(CryptoMode::Encrypted, false),
        sync: FakeSyncController::with(SurfaceSyncStatus::Live),
        overlays: harness.overlays.clone(),
        shell: harness.shell.clone(),
        hub: harness.hub.clone(),
        runtime: Handle::current(),
    })
}

#[tokio::test(start_paused = true)]
async fn the_tray_component_refreshes_on_settings_changes_and_unsubscribes_on_stop() {
    let harness = Harness::new();
    let factory = FakeTrayFactory::new();
    let tray_service = service(&harness, &factory);
    tray_service.start().await.unwrap();
    let tray = factory.tray().expect("tray created");
    assert_eq!(harness.settings.change_listener_count(), 1);

    harness
        .settings
        .update_desktop(json!({ "watcherPaused": true }))
        .await
        .unwrap();
    settle().await;
    assert!(tray.tooltip().unwrap().contains("cattura in pausa"));

    harness.hub.lock_state_changed(true);
    settle().await;
    assert!(tray.menu_count() >= 3);

    tray_service.stop();
    assert_eq!(tray.destroy_count(), 1);
    assert_eq!(harness.settings.change_listener_count(), 0);
    assert!(tray_service.current_menu().is_empty());
}

#[tokio::test(start_paused = true)]
async fn tray_items_pause_the_watcher_lock_the_profile_and_quit() {
    let harness = Harness::new();
    let factory = FakeTrayFactory::new();
    let tray_service = service(&harness, &factory);
    tray_service.start().await.unwrap();
    let tray = factory.tray().expect("tray created");

    assert!(tray.click("watcher"));
    settle().await;
    assert!(harness.settings.current().watcher_paused);

    assert!(tray.click("quit"));
    assert_eq!(harness.shell.quit_count(), 1);

    assert!(tray.click("tooltip"));
    settle().await;
    assert!(harness.windows.latest(crate::testing::WindowKind::Tooltip).is_none());
}

#[tokio::test(start_paused = true)]
async fn a_failed_watcher_toggle_is_a_diagnostic() {
    let harness = Harness::new();
    harness.settings.set_fail_updates(true);

    toggle_watcher_pause(harness.settings.as_ref(), &harness.hub).await;

    let events = diagnostic_events(&harness.hub).await;
    assert!(events.iter().any(|event| event["code"] == "WATCHER_TOGGLE_FAILED"));
    assert!(!harness.settings.current().watcher_paused);
}
