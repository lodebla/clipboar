//! `SettingsService`: ports the settings controller cases of
//! `tests/unit/electron/app-runtime.test.ts` and the `DesktopSettingsService` wiring.
mod settings_support;

use async_trait::async_trait;
use desktop_contracts::{DesktopEvent, DesktopResult, DesktopSurfaceSettings, ports::HistoryStore};
use desktop_platform::app_icons::AppIconLookup;
use desktop_services::{
    controllers::SettingsController,
    deps::{SettingsHooks, WatcherPauseListener, shortcut_conflict_error},
    ports::{Callback, SystemShell},
    settings::{SettingsDeps, SettingsService},
};
use desktop_store::settings::ShortcutGate;
use image::DynamicImage;
use indexmap::IndexMap;
use serde_json::json;
use settings_support::{Fixture, counting_callback};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};

struct FakeShell {
    supported: bool,
    picked: Option<String>,
    launch_calls: Mutex<Vec<bool>>,
}

impl FakeShell {
    fn new(supported: bool, picked: Option<&str>) -> Arc<Self> {
        Arc::new(Self {
            supported,
            picked: picked.map(str::to_owned),
            launch_calls: Mutex::new(Vec::new()),
        })
    }
    fn launch_calls(&self) -> Vec<bool> {
        self.launch_calls.lock().unwrap().clone()
    }
}

#[async_trait]
impl SystemShell for FakeShell {
    async fn pick_executable(&self) -> DesktopResult<Option<String>> {
        Ok(self.picked.clone())
    }
    fn open_external(&self, _url: &str) -> DesktopResult<()> {
        Ok(())
    }
    fn set_launch_at_login(&self, enabled: bool) -> DesktopResult<()> {
        self.launch_calls.lock().unwrap().push(enabled);
        Ok(())
    }
    fn launch_at_login_supported(&self) -> bool {
        self.supported
    }
    fn on_app_focus(&self, _listener: Callback) {}
    fn notify(&self, _message: &str) -> DesktopResult<()> {
        Ok(())
    }
    fn quit(&self) {}
}

#[derive(Default)]
struct FakeIcons {
    lookups: Mutex<Vec<String>>,
}

impl AppIconLookup for FakeIcons {
    fn get_file_icon(&self, executable: &str) -> DesktopResult<Option<DynamicImage>> {
        self.lookups.lock().unwrap().push(executable.to_owned());
        Ok(Some(DynamicImage::new_rgba8(2, 2)))
    }
}

struct Harness {
    fixture: Fixture,
    service: Arc<SettingsService>,
    shell: Arc<FakeShell>,
    icons: Arc<FakeIcons>,
    link_clears: Arc<AtomicUsize>,
    ocr_clears: Arc<AtomicUsize>,
}

fn build(
    fixture: &Fixture,
    shell: Arc<FakeShell>,
    icons: Arc<FakeIcons>,
    link: Callback,
    ocr: Callback,
) -> Arc<SettingsService> {
    SettingsService::new(SettingsDeps {
        user_data_root: fixture.user_data.clone(),
        store: fixture.store.clone(),
        hub: fixture.hub.clone(),
        shell,
        icon_lookup: icons,
        clear_link_preview_cache: link,
        clear_ocr_queue: ocr,
    })
}

impl Harness {
    async fn new(supported: bool, picked: Option<&str>) -> Self {
        let fixture = Fixture::plain().await;
        let shell = FakeShell::new(supported, picked);
        let icons = Arc::new(FakeIcons::default());
        let (link_clears, link) = counting_callback();
        let (ocr_clears, ocr) = counting_callback();
        let service = build(&fixture, shell.clone(), icons.clone(), link, ocr);
        Self {
            fixture,
            service,
            shell,
            icons,
            link_clears,
            ocr_clears,
        }
    }
}

fn surface_invalidated() -> DesktopEvent {
    DesktopEvent::SettingsInvalidated {
        namespace: "surface".into(),
    }
}

// app-runtime.test.ts: shared settings are a profile operation, announced as "shared".
#[tokio::test]
async fn shared_update_commits_to_the_profile_and_announces_shared() {
    let h = Harness::new(false, None).await;
    let updated = h
        .service
        .update_shared_settings(json!({ "linkPreviews": true }))
        .await
        .unwrap();
    assert!(updated.link_previews);
    assert!(
        h.fixture
            .store
            .get_shared_settings()
            .await
            .unwrap()
            .link_previews
    );
    assert!(h.service.get_shared_settings().await.unwrap().link_previews);
    let events = h.fixture.events.all();
    assert!(events.contains(&DesktopEvent::SettingsInvalidated {
        namespace: "shared".into()
    }));
    assert!(
        !events
            .iter()
            .any(|event| matches!(event, DesktopEvent::HistoryInvalidated { .. }))
    );
    assert_eq!(h.link_clears.load(Ordering::SeqCst), 0);
}

// app-runtime.test.ts: switching link previews or OCR off drops their caches and queues.
#[tokio::test]
async fn disabled_features_clear_their_caches() {
    let h = Harness::new(false, None).await;
    h.service
        .update_shared_settings(json!({ "linkPreviews": true }))
        .await
        .unwrap();
    assert_eq!(h.link_clears.load(Ordering::SeqCst), 0);
    assert_eq!(h.ocr_clears.load(Ordering::SeqCst), 0);
    h.service
        .update_shared_settings(json!({ "linkPreviews": false, "ocrEnabled": false }))
        .await
        .unwrap();
    assert_eq!(h.link_clears.load(Ordering::SeqCst), 1);
    assert_eq!(h.ocr_clears.load(Ordering::SeqCst), 1);
    // An empty patch writes nothing and announces nothing, but still enforces the disabled features.
    h.fixture.events.clear();
    h.service.update_shared_settings(json!({})).await.unwrap();
    assert!(h.fixture.events.all().is_empty());
    assert_eq!(h.link_clears.load(Ordering::SeqCst), 2);
    assert_eq!(h.ocr_clears.load(Ordering::SeqCst), 2);
}

struct PauseLog(Arc<Mutex<Vec<String>>>);

#[async_trait]
impl WatcherPauseListener for PauseLog {
    async fn watcher_pause_changed(&self, paused: bool) {
        self.0.lock().unwrap().push(format!("watcher:{paused}"));
    }
}

// DesktopSettingsService: durable update, watcher listeners before change listeners, then the broadcast.
#[tokio::test]
async fn desktop_update_persists_and_notifies_in_order() {
    let h = Harness::new(false, None).await;
    let log = Arc::new(Mutex::new(Vec::<String>::new()));
    let pause_subscription = h
        .service
        .subscribe_watcher_paused(Arc::new(PauseLog(log.clone())));
    let change_log = log.clone();
    let _changes = h.service.subscribe_changes(Arc::new(
        move |next: &DesktopSurfaceSettings, previous: &DesktopSurfaceSettings| {
            change_log.lock().unwrap().push(format!(
                "change:{}<-{}",
                next.watcher_paused, previous.watcher_paused
            ));
        },
    ));

    let next = h
        .service
        .update_desktop_settings(json!({ "watcherPaused": true }))
        .await
        .unwrap();
    assert!(next.watcher_paused);
    assert_eq!(
        *log.lock().unwrap(),
        vec!["watcher:true", "change:true<-false"]
    );
    assert!(h.fixture.events.contains(&surface_invalidated()));
    assert!(h.service.desktop_settings_path().is_file());

    // A fresh service over the same user data reads the persisted value.
    let (_, link) = counting_callback();
    let (_, ocr) = counting_callback();
    let fresh = build(
        &h.fixture,
        FakeShell::new(false, None),
        Arc::new(FakeIcons::default()),
        link,
        ocr,
    );
    assert!(fresh.get_desktop_settings().await.unwrap().watcher_paused);

    // Unrelated changes skip the watcher listener; a dropped subscription stops receiving.
    h.service
        .update_desktop_settings(json!({ "launchAtLogin": false }))
        .await
        .unwrap();
    assert_eq!(log.lock().unwrap().len(), 3);
    assert_eq!(log.lock().unwrap()[2], "change:true<-true");
    drop(pause_subscription);
    h.service
        .update_desktop_settings(json!({ "watcherPaused": false }))
        .await
        .unwrap();
    assert_eq!(log.lock().unwrap().len(), 4);
    assert_eq!(log.lock().unwrap()[3], "change:false<-true");
}

struct Gate {
    refuse: bool,
    seen: Mutex<Vec<IndexMap<String, String>>>,
}

impl ShortcutGate for Gate {
    fn apply(&self, shortcuts: &IndexMap<String, String>) -> DesktopResult<()> {
        self.seen.lock().unwrap().push(shortcuts.clone());
        if self.refuse {
            Err(shortcut_conflict_error(&["toggleTooltip".to_owned()]))
        } else {
            Ok(())
        }
    }
}

// DesktopSettingsStore shortcut gate: registration happens before persistence; a refusal changes nothing.
#[tokio::test]
async fn shortcut_gate_runs_before_persisting() {
    let h = Harness::new(false, None).await;
    let before = h.service.get_desktop_settings().await.unwrap();
    let refusing = Arc::new(Gate {
        refuse: true,
        seen: Mutex::new(Vec::new()),
    });
    h.service.set_shortcut_gate(Some(refusing.clone()));
    let patch = json!({ "shortcuts": { "toggleTooltip": "Alt+Shift+K" } });
    let error = h
        .service
        .update_desktop_settings(patch.clone())
        .await
        .unwrap_err();
    assert_eq!(error.code, "SHORTCUT_CONFLICT");
    assert_eq!(error.message, "SHORTCUT_CONFLICT:toggleTooltip");
    assert_eq!(
        h.service.get_desktop_settings().await.unwrap().shortcuts,
        before.shortcuts
    );
    assert!(!h.fixture.events.contains(&surface_invalidated()));

    let accepting = Arc::new(Gate {
        refuse: false,
        seen: Mutex::new(Vec::new()),
    });
    h.service.set_shortcut_gate(Some(accepting.clone()));
    let updated = h.service.update_desktop_settings(patch).await.unwrap();
    assert_eq!(updated.shortcuts["toggleTooltip"], "Alt+Shift+K");
    let seen = accepting.seen.lock().unwrap().clone();
    assert_eq!(seen.last().unwrap()["toggleTooltip"], "Alt+Shift+K");
    assert!(h.fixture.events.contains(&surface_invalidated()));

    // Without a gate every set is accepted.
    h.service.set_shortcut_gate(None);
    let updated = h
        .service
        .update_desktop_settings(json!({ "shortcuts": { "toggleArmory": "Alt+Shift+J" } }))
        .await
        .unwrap();
    assert_eq!(updated.shortcuts["toggleArmory"], "Alt+Shift+J");
}

// applyLaunchAtLogin: registered at startup and on change, only where the shell supports it.
#[tokio::test]
async fn launch_at_login_registers_only_when_supported_and_changed() {
    let h = Harness::new(true, None).await;
    h.service
        .update_desktop_settings(json!({ "launchAtLogin": false }))
        .await
        .unwrap();
    h.service
        .update_desktop_settings(json!({ "watcherPaused": true }))
        .await
        .unwrap();
    assert_eq!(h.shell.launch_calls(), vec![false]);
    h.service.apply_startup_launch_at_login().await.unwrap();
    assert_eq!(h.shell.launch_calls(), vec![false, false]);

    let unsupported = Harness::new(false, None).await;
    unsupported
        .service
        .update_desktop_settings(json!({ "launchAtLogin": false }))
        .await
        .unwrap();
    unsupported
        .service
        .apply_startup_launch_at_login()
        .await
        .unwrap();
    assert!(unsupported.shell.launch_calls().is_empty());
}

// resetSettings: shared defaults through the profile, then the surface-local document.
#[tokio::test]
async fn reset_restores_shared_and_surface_defaults() {
    let h = Harness::new(false, None).await;
    h.service
        .update_shared_settings(json!({ "linkPreviews": true }))
        .await
        .unwrap();
    h.service
        .update_desktop_settings(json!({ "watcherPaused": true }))
        .await
        .unwrap();
    h.fixture.events.clear();
    h.service.reset_settings().await.unwrap();
    assert!(!h.service.get_shared_settings().await.unwrap().link_previews);
    assert!(
        !h.service
            .get_desktop_settings()
            .await
            .unwrap()
            .watcher_paused
    );
    assert!(
        h.fixture
            .events
            .contains(&DesktopEvent::SettingsInvalidated {
                namespace: "shared".into()
            })
    );
    assert!(h.fixture.events.contains(&surface_invalidated()));
}

// getIgnoredAppIcon: only listed, absolute executables are looked up; removal revokes access.
#[tokio::test]
async fn ignored_app_icon_follows_the_ignore_list() {
    let h = Harness::new(false, None).await;
    h.service
        .update_desktop_settings(json!({ "ignoredApps": ["/Usr/Bin/Tool", "relative.exe"] }))
        .await
        .unwrap();
    assert!(
        h.service
            .get_ignored_app_icon("/usr/bin/tool")
            .await
            .unwrap()
            .is_some()
    );
    assert!(
        h.service
            .get_ignored_app_icon(" /USR/BIN/TOOL ")
            .await
            .unwrap()
            .is_some()
    );
    assert!(
        h.service
            .get_ignored_app_icon("/usr/bin/other")
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        h.service
            .get_ignored_app_icon("relative.exe")
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        h.service
            .get_ignored_app_icon("   ")
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        *h.icons.lookups.lock().unwrap(),
        vec!["/usr/bin/tool", "/usr/bin/tool"]
    );
    h.service
        .update_desktop_settings(json!({ "ignoredApps": [] }))
        .await
        .unwrap();
    assert!(
        h.service
            .get_ignored_app_icon("/usr/bin/tool")
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(h.icons.lookups.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn picker_delegates_to_the_shell() {
    let picked = Harness::new(false, Some("C:/Apps/tool.exe")).await;
    assert_eq!(
        picked.service.pick_ignored_app_executable().await.unwrap(),
        Some("C:/Apps/tool.exe".to_owned())
    );
    let cancelled = Harness::new(false, None).await;
    assert_eq!(
        cancelled
            .service
            .pick_ignored_app_executable()
            .await
            .unwrap(),
        None
    );
}
