mod support;
use desktop_contracts::{ports::HistoryStore, *};
use desktop_store::{
    FileHistoryStore,
    atomic::write_atomic_json,
    settings::{DesktopSettingsStore, ShortcutGate},
};
use serde_json::json;
use std::{
    fs,
    sync::{Arc, Mutex},
};
use support::*;
#[tokio::test]
async fn every_real_ts_query_page_filter_facet_and_fuzzy_boundary_matches() {
    let vectors = read_json(fixture("searches/vectors.json"));
    let temp = tempfile::tempdir().unwrap();
    copy_tree(&fixture("searches/profile"), temp.path());
    let crypto = load_crypto(temp.path(), true).await;
    let store = FileHistoryStore::new(
        options(temp.path(), crypto).with_locale(vectors["locale"].as_str().unwrap()),
    )
    .unwrap();
    store.open().await.unwrap();
    assert_eq!(
        model(store.get_catalog().await.unwrap()).unwrap(),
        vectors["catalog"]
    );
    for case in vectors["cases"].as_array().unwrap() {
        let request = serde_json::from_value(case["query"].clone()).unwrap();
        assert_eq!(
            model(store.query_history(request).await.unwrap()).unwrap(),
            case["page"],
            "query {:?}",
            case["query"]
        );
    }
}
#[tokio::test]
async fn stale_or_corrupt_derived_search_is_rebuilt_without_changing_authoritative_bytes() {
    let temp = tempfile::tempdir().unwrap();
    copy_tree(&fixture("searches/stale-profile"), temp.path());
    let before = file_bytes(temp.path());
    let expected = read_json(fixture("searches/stale-expected.json"));
    let store = support::store(temp.path()).await;
    store.open().await.unwrap();
    assert_eq!(
        model(store.get_catalog().await.unwrap()).unwrap(),
        expected["catalog"]
    );
    let page = store
        .query_history(HistoryQuery {
            query: "alphabet".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(model(page).unwrap(), expected["page"]);
    for (path, bytes) in before {
        if !path.starts_with("derived") {
            assert_eq!(fs::read(temp.path().join(path)).unwrap(), bytes);
        }
    }
}
#[tokio::test]
async fn changes_invalidate_cached_search_and_stale_revision_resets_offset() {
    let temp = tempfile::tempdir().unwrap();
    let store = plain_store(temp.path());
    store
        .transact(vec![HistoryCommand::Put(item("one", "needle text"))])
        .await
        .unwrap();
    let first = store
        .query_history(HistoryQuery {
            query: "needle".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(first.items.len(), 1);
    store
        .transact(vec![
            HistoryCommand::Delete(vec!["one".into()]),
            HistoryCommand::Put(item("two", "needle again")),
        ])
        .await
        .unwrap();
    let second = store
        .query_history(HistoryQuery {
            query: "needle".into(),
            offset: 500.0,
            expected_revision: Some(first.revision),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(second.reset);
    assert_eq!(
        second
            .items
            .iter()
            .map(|e| e.id.as_str())
            .collect::<Vec<_>>(),
        vec!["two"]
    );
}
struct Gate(Mutex<Vec<indexmap::IndexMap<String, String>>>);
impl ShortcutGate for Gate {
    fn apply(&self, shortcuts: &indexmap::IndexMap<String, String>) -> DesktopResult<()> {
        self.0.lock().unwrap().push(shortcuts.clone());
        Ok(())
    }
}
#[tokio::test]
async fn desktop_settings_keep_shortcut_merge_surface_local_and_roll_back_registration_on_write_failure()
 {
    let temp = tempfile::tempdir().unwrap();
    let gate = Arc::new(Gate(Mutex::new(vec![])));
    let settings = DesktopSettingsStore::new(temp.path()).with_shortcut_gate(gate.clone());
    let initial = settings.get().await.unwrap();
    assert!(initial.launch_at_login);
    let updated=settings.update(json!({"watcherPaused":true,"shortcuts":{"toggleTooltip":"Alt+V"},"ignoredApps":[" C:\\Apps\\Editor.EXE ","c:/apps/editor.exe"]})).await.unwrap();
    assert!(updated.watcher_paused);
    assert_eq!(updated.shortcuts["toggleTooltip"], "Alt+V");
    assert_eq!(
        updated.shortcuts["pasteItem1"],
        initial.shortcuts["pasteItem1"]
    );
    assert_eq!(updated.ignored_apps, vec!["c:/apps/editor.exe"]);
    assert_eq!(settings.get().await.unwrap(), updated);
    // An occupied destination directory makes the atomic rename fail on all targets.
    fs::remove_file(settings.path()).unwrap();
    fs::create_dir(settings.path()).unwrap();
    let result = settings
        .update(json!({"shortcuts":{"toggleTooltip":"Alt+R"}}))
        .await;
    assert!(result.is_err());
    let bindings = gate.0.lock().unwrap();
    assert_eq!(bindings.len(), 3);
    assert_eq!(
        bindings.last().unwrap(),
        &DesktopSurfaceSettings::default().shortcuts
    );
}
#[tokio::test]
async fn desktop_settings_legacy_and_nested_bounds_follow_shared_ts_fixtures() {
    let vectors = read_json(fixture("ipc-settings-category/settings.json"));
    let temp = tempfile::tempdir().unwrap();
    let store = DesktopSettingsStore::new(temp.path());
    // Fixture schema is owned by the shared producer; exercise every desktop normalization case.
    for case in vectors["desktopCases"].as_array().unwrap() {
        write_atomic_json(store.path(), &case["patch"]).unwrap();
        assert_eq!(model(store.get().await.unwrap()).unwrap(), case["result"]);
    }
}
#[tokio::test]
async fn cached_date_context_uses_the_current_injected_clock_on_every_today_query() {
    let temp = tempfile::tempdir().unwrap();
    let clock = Arc::new(FixedClock::new(NOW));
    let mut configured = options(
        temp.path(),
        Arc::new(desktop_crypto::ProfileCrypto::create_plain(PROFILE).unwrap()),
    );
    configured.clock = clock.clone();
    let store = FileHistoryStore::new(configured).unwrap();
    store
        .transact(vec![HistoryCommand::Put(item("dated", "today item"))])
        .await
        .unwrap();
    let query = HistoryQuery {
        filters: HistoryFilters {
            date: "today".into(),
            ..Default::default()
        },
        ..Default::default()
    };
    assert_eq!(
        store
            .query_history(query.clone())
            .await
            .unwrap()
            .items
            .len(),
        1
    );
    clock.set(NOW + 7.0 * 86_400_000.0);
    assert_eq!(store.query_history(query).await.unwrap().items.len(), 0);
}
