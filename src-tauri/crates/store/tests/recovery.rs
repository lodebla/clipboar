mod support;
use desktop_contracts::{ports::HistoryStore, *};
use desktop_store::{
    FailPoint, FileHistoryStore,
    atomic::{ensure_durable_directory, write_atomic_file, write_atomic_json},
    migration::recover_encryption_migration,
};
use serde_json::json;
use std::fs;
use support::*;
#[tokio::test]
async fn all_ts_crash_journals_recover_to_the_ts_selected_generation() {
    for group in ["plain-profile", "encrypted-profile"] {
        let cases = read_json(fixture(&format!("{group}/crashes.json")));
        for case in cases.as_array().unwrap() {
            let temp = tempfile::tempdir().unwrap();
            copy_tree(
                &fixture(&format!("{group}/{}", case["profile"].as_str().unwrap())),
                temp.path(),
            );
            let store = support::store(temp.path()).await;
            let expected = read_json(fixture(&format!(
                "{group}/{}",
                case["expected"].as_str().unwrap()
            )));
            assert_profile(&store, &expected).await;
            store.close().await.unwrap();
            let before = file_bytes(temp.path());
            let reopened = support::store(temp.path()).await;
            assert_profile(&reopened, &expected).await;
            assert_eq!(
                file_bytes(temp.path()),
                before,
                "second recovery is idempotent at {}",
                case["point"]
            );
        }
    }
}
#[tokio::test]
async fn bootstrap_recovery_accepts_committed_and_incomplete_first_generations() {
    for name in ["interrupted-bootstrap", "incomplete-bootstrap"] {
        let temp = tempfile::tempdir().unwrap();
        copy_tree(
            &fixture(&format!("plain-profile/crashes/{name}/profile")),
            temp.path(),
        );
        let store = support::store(temp.path()).await;
        let expected = read_json(fixture(&format!(
            "plain-profile/crashes/{name}/expected.json"
        )));
        assert_profile(&store, &expected).await;
        assert!(
            !fs::read_dir(temp.path().join("recovery"))
                .unwrap()
                .collect::<Vec<_>>()
                .is_empty()
        );
    }
}
#[tokio::test]
async fn rust_crash_boundaries_preserve_current_until_publication_and_recover_post_publication() {
    for point in [
        FailPoint::AfterJournal,
        FailPoint::AfterOperations,
        FailPoint::AfterObject,
        FailPoint::AfterGeneration,
        FailPoint::BeforeCurrent,
        FailPoint::AfterCurrentPublication,
        FailPoint::JournalCleanup,
        FailPoint::AfterJournalCleanup,
        FailPoint::BeforeRetention,
        FailPoint::AfterRetention,
    ] {
        let temp = tempfile::tempdir().unwrap();
        copy_tree(&fixture("plain-profile/profile"), temp.path());
        let original = read_json(fixture("plain-profile/expected.json"));
        let crypto = load_crypto(temp.path(), true).await;
        let store =
            FileHistoryStore::new(options(temp.path(), crypto).with_fail_point(point)).unwrap();
        store.open().await.unwrap();
        let _ = store
            .transact(vec![HistoryCommand::SetPinned {
                id: "link-1".into(),
                pinned: true,
            }])
            .await;
        store.close().await.unwrap();
        let recovered = support::store(temp.path()).await;
        let catalog = recovered.get_catalog().await.unwrap();
        let published = matches!(
            point,
            FailPoint::AfterCurrentPublication
                | FailPoint::JournalCleanup
                | FailPoint::AfterJournalCleanup
                | FailPoint::BeforeRetention
                | FailPoint::AfterRetention
        );
        assert_eq!(
            catalog.revision,
            original["catalog"]["revision"].as_f64().unwrap() + if published { 1.0 } else { 0.0 },
            "{}",
            point.as_str()
        );
        assert_eq!(
            catalog
                .entries
                .iter()
                .find(|e| e.id == "link-1")
                .unwrap()
                .is_pinned,
            published
        );
    }
}
#[tokio::test]
async fn recovery_failure_is_retryable_and_newer_unselected_generations_never_win() {
    let temp = tempfile::tempdir().unwrap();
    copy_tree(
        &fixture("plain-profile/crashes/invalid-current/profile"),
        temp.path(),
    );
    let crypto = load_crypto(temp.path(), true).await;
    let failed = FileHistoryStore::new(
        options(temp.path(), crypto).with_fail_point(FailPoint::RecoveryRepair),
    )
    .unwrap();
    assert_eq!(failed.open().await.unwrap_err().code, "INJECTED_CRASH");
    let expected = read_json(fixture(
        "plain-profile/crashes/invalid-current/expected.json",
    ));
    let recovered = support::store(temp.path()).await;
    assert_profile(&recovered, &expected).await;
}
#[test]
fn atomic_bytes_modes_json_and_directory_creation_match_real_ts_vectors() {
    let temp = tempfile::tempdir().unwrap();
    let directory = temp.path().join("nested/private");
    ensure_durable_directory(&directory).unwrap();
    let file = directory.join("record.json");
    let expected = fs::read(fixture("path-json/compact.json")).unwrap();
    let value = clipboard_manager_host::json::parse(&expected).unwrap();
    write_atomic_json(&file, &value).unwrap();
    assert_eq!(fs::read(&file).unwrap(), expected);
    write_atomic_file(&file, b"replacement\n").unwrap();
    assert_eq!(fs::read(&file).unwrap(), b"replacement\n");
    assert!(
        fs::read_dir(&directory)
            .unwrap()
            .all(|e| e.unwrap().file_name() == "record.json")
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&directory).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
}
#[test]
fn migration_paths_fail_closed_before_any_outside_file_can_be_removed() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("profile");
    fs::create_dir(&root).unwrap();
    let outside = temp.path().join("outside");
    fs::write(&outside, b"preserve").unwrap();
    write_atomic_json(
        &root.join("manifest.json"),
        &json!({"cipherSuite":"none","committedGeneration":"generation-1"}),
    )
    .unwrap();
    write_atomic_json(&root.join("encryption-migration.json"),&json!({"targetGeneration":"generation-2","originalFiles":[],"encryptedFiles":["../outside"]})).unwrap();
    assert!(recover_encryption_migration(&root).is_err());
    assert_eq!(fs::read(outside).unwrap(), b"preserve");
}
#[test]
fn path_segments_and_legacy_windows_root_are_static_ts_vectors() {
    let vectors = read_json(fixture("path-json/paths.json"));
    for vector in vectors.as_array().unwrap() {
        assert_eq!(
            desktop_store::layout::safe_segment(vector["value"].as_str().unwrap()),
            vector["segment"].as_str().unwrap()
        );
    }
    let root = read_json(fixture("path-json/windows-root.json"));
    if cfg!(windows) {
        assert_eq!(
            desktop_store::migration::windows_user_data_root(std::path::Path::new(
                root["appData"].as_str().unwrap()
            ))
            .to_str()
            .unwrap(),
            root["userDataRoot"]
        );
    }
}
#[test]
fn crypto_manifest_metadata_uses_js_integer_range_instead_of_u32_or_safe_integer_caps() {
    for case in read_json(fixture("path-json/manifest-numbers.json"))
        .as_array()
        .unwrap()
    {
        let actual = desktop_store::load_crypto_profile_metadata_from_manifest(&case["input"]);
        assert_eq!(model(actual).unwrap(), case["result"]);
    }
}
