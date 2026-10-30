mod support;
use desktop_contracts::{ports::HistoryStore, *};
use desktop_crypto::ProfileCrypto;
use desktop_store::{FailPoint, FileHistoryStore};
use std::{
    io::{BufRead, BufReader, Write},
    process::{Command, Stdio},
    sync::Arc,
};
use support::*;
/// Child entrypoint: the parent kills this process at an observed public failpoint,
/// without unwinding destructors or manufacturing a crash journal.
#[test]
fn crash_child() {
    let Some(root) = std::env::var_os("DESKTOP_STORE_CRASH_ROOT") else {
        return;
    };
    let point = std::env::var("DESKTOP_STORE_CRASH_POINT").unwrap();
    let selected = FailPoint::ALL
        .into_iter()
        .find(|p| p.as_str() == point)
        .unwrap();
    let runtime = tokio::runtime::Runtime::new().unwrap();
    runtime.block_on(async {
        let root = std::path::PathBuf::from(root);
        let crypto = load_crypto(&root, true).await;
        let callback = Arc::new(move |point: FailPoint| {
            if point == selected {
                println!("CRASH_BOUNDARY");
                std::io::stdout().flush().unwrap();
                loop {
                    std::thread::park();
                }
            }
        });
        let store =
            FileHistoryStore::new(options(&root, crypto).with_fail_point_callback(callback))
                .unwrap();
        if selected == FailPoint::RecoveryRepair {
            store.open().await.unwrap();
        } else if selected.as_str().starts_with("rotation-") {
            store
                .rotate_passphrase(PASSPHRASE, "process replacement passphrase")
                .await
                .unwrap();
        } else if selected.as_str().starts_with("encryption-") {
            store
                .enable_encryption(
                    PASSPHRASE,
                    RECOVERY,
                    Arc::new(FixtureKeyStore),
                    Arc::new(Entropy::new(1)),
                )
                .await
                .unwrap();
        } else {
            store
                .transact(vec![HistoryCommand::SetPinned {
                    id: "link-1".into(),
                    pinned: true,
                }])
                .await
                .unwrap();
        }
        panic!("Requested crash boundary was not reached");
    });
}
#[tokio::test]
async fn real_process_kill_at_every_existing_failpoint_recovers_the_durable_boundary() {
    for point in FailPoint::ALL {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("profile");
        let rotation = point.as_str().starts_with("rotation-");
        let migration = point.as_str().starts_with("encryption-");
        let recovery = point == FailPoint::RecoveryRepair;
        let source = if rotation {
            "encrypted-profile/profile"
        } else if recovery {
            "plain-profile/crashes/invalid-current/profile"
        } else {
            "plain-profile/profile"
        };
        copy_tree(&fixture(source), &root);
        let expected = read_json(fixture(if rotation {
            "encrypted-profile/expected.json"
        } else if recovery {
            "plain-profile/crashes/invalid-current/expected.json"
        } else {
            "plain-profile/expected.json"
        }));
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "crash_child", "--nocapture"])
            .env("DESKTOP_STORE_CRASH_ROOT", &root)
            .env("DESKTOP_STORE_CRASH_POINT", point.as_str())
            .current_dir(temp.path())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut output = BufReader::new(child.stdout.take().unwrap());
        let mut observed = false;
        let mut line = String::new();
        while output.read_line(&mut line).unwrap() != 0 {
            if line.contains("CRASH_BOUNDARY") {
                observed = true;
                break;
            }
            line.clear();
        }
        if !observed {
            let failure = child.wait_with_output().unwrap();
            panic!(
                "Child failed before {}: {}",
                point.as_str(),
                String::from_utf8_lossy(&failure.stderr)
            );
        }
        child.kill().unwrap();
        assert!(!child.wait().unwrap().success());
        desktop_store::migration::recover_encryption_migration(&root).unwrap();
        let metadata = desktop_store::load_crypto_profile_metadata_from_manifest(&read_json(
            root.join("manifest.json"),
        ))
        .unwrap();
        let crypto = Arc::new(
            ProfileCrypto::load(
                metadata,
                Arc::new(FixtureKeyStore),
                Arc::new(Entropy::new(200)),
            )
            .unwrap(),
        );
        if crypto.is_encrypted() {
            assert!(
                crypto
                    .unlock_with_passphrase(if point == FailPoint::RotationAfterManifest {
                        "process replacement passphrase"
                    } else {
                        PASSPHRASE
                    })
                    .await
                    .is_success()
            );
        }
        let store = FileHistoryStore::new(options(&root, crypto)).unwrap();
        let catalog = store.get_catalog().await.unwrap();
        let published = !rotation
            && !migration
            && !recovery
            && matches!(
                point,
                FailPoint::AfterCurrentPublication
                    | FailPoint::JournalCleanup
                    | FailPoint::AfterJournalCleanup
                    | FailPoint::BeforeRetention
                    | FailPoint::AfterRetention
            );
        assert_eq!(
            catalog.revision,
            expected["catalog"]["revision"].as_f64().unwrap() + if published { 1.0 } else { 0.0 },
            "{}",
            point.as_str()
        );
        if published {
            assert!(
                catalog
                    .entries
                    .iter()
                    .find(|e| e.id == "link-1")
                    .unwrap()
                    .is_pinned
            );
        } else {
            assert_eq!(model(catalog).unwrap(), expected["catalog"]);
        }
        if migration {
            assert_eq!(
                store.crypto().is_encrypted(),
                matches!(
                    point,
                    FailPoint::EncryptionAfterManifest | FailPoint::EncryptionAfterCleanup
                )
            );
        }
    }
}
