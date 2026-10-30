//! Explicit Node-enabled reverse interoperability; ordinary cargo tests use static TS bytes only.
mod support;
use desktop_contracts::{ports::HistoryStore, *};
use desktop_crypto::ProfileCrypto;
use desktop_store::{FileHistoryStore, atomic::write_atomic_json};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
};
use support::*;
#[tokio::test]
#[ignore = "Requires Node/tsx; run cargo test -p desktop-store --test ts_interop -- --ignored"]
async fn real_ts_reads_new_and_mutated_rust_plain_and_encrypted_generations_then_rust_reads_ts_write()
 {
    let temporary = tempfile::tempdir().unwrap();
    let base = std::env::var_os("RUST_STORE_INTEROP_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| temporary.path().to_path_buf());
    fs::create_dir_all(&base).unwrap();
    for encrypted in [false, true] {
        for fresh in [false, true] {
            let case_root = base.join(format!(
                "{}-{}-{}",
                if encrypted { "encrypted" } else { "plain" },
                if fresh { "new" } else { "mutated" },
                uuid::Uuid::new_v4()
            ));
            let root = case_root.join("profile");
            let group = if encrypted {
                "encrypted-profile"
            } else {
                "plain-profile"
            };
            let store = if fresh {
                let crypto = if encrypted {
                    Arc::new(
                        ProfileCrypto::create_encrypted(
                            PROFILE,
                            PASSPHRASE,
                            RECOVERY,
                            Arc::new(FixtureKeyStore),
                            Arc::new(Entropy::new(1)),
                        )
                        .await
                        .unwrap(),
                    )
                } else {
                    Arc::new(ProfileCrypto::create_plain(PROFILE).unwrap())
                };
                let store = FileHistoryStore::new(options(&root, crypto)).unwrap();
                let expected = read_json(fixture(&format!("{group}/expected.json")));
                let mut commands = Vec::new();
                for entry in expected["catalog"]["entries"].as_array().unwrap() {
                    let payload = expected["payloads"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|p| p["id"] == entry["id"])
                        .unwrap();
                    let mut item = entry.clone();
                    item.as_object_mut()
                        .unwrap()
                        .insert("content".into(), payload["content"].clone());
                    let item: ClipboardItem = serde_json::from_value(item).unwrap();
                    commands.push(HistoryCommand::Put(item));
                }
                store.transact(commands).await.unwrap();
                store
            } else {
                copy_tree(&fixture(&format!("{group}/profile")), &root);
                support::store(&root).await
            };
            store
                .transact(vec![
                    HistoryCommand::Put(ClipboardItem::from_native(item(
                        "rust-readback",
                        "Synthetic Rust needle \u{FDD0}d800 😀 café\nsecond line\u{0001}",
                    ))),
                    HistoryCommand::SetSnippetTag {
                        id: "rust-readback".into(),
                        tag: Some("rust-tag".into()),
                    },
                    HistoryCommand::AssignQuickSlot {
                        slot: 7,
                        item_id: "rust-readback".into(),
                        replace: true,
                    },
                ])
                .await
                .unwrap();
            let queries = [
                HistoryQuery {
                    query: "needle".into(),
                    limit: 3.0,
                    ..Default::default()
                },
                HistoryQuery {
                    query: "".into(),
                    offset: 50.0,
                    expected_revision: Some(-1.0),
                    ..Default::default()
                },
            ];
            let mut pages = Vec::new();
            for query in queries {
                pages.push(
                    json!({"page":store.query_history(query.clone()).await.unwrap(),"query":query}),
                );
            }
            write_atomic_json(&case_root.join("rust-expected.json"),&json!({"catalog":store.get_catalog().await.unwrap(),"settings":store.get_shared_settings().await.unwrap(),"slots":store.get_quick_slots().await.unwrap(),"operations":store.export_operations(Default::default(),None).await.unwrap(),"exported":store.export_history().await.unwrap(),"pages":pages})).unwrap();
            store.close().await.unwrap();
            let repository = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
            let output = Command::new("node")
                .args([
                    "--import",
                    "tsx",
                    "scripts/rust-fixtures/read-rust-output.ts",
                    "--",
                ])
                .arg(&case_root)
                .arg("--mutate")
                .current_dir(&repository)
                .output()
                .expect("start real TS reader");
            assert!(
                output.status.success(),
                "TS reader failed for {}:\n{}",
                case_root.display(),
                String::from_utf8_lossy(&output.stderr)
            );
            let summary: Value =
                clipboard_manager_host::json::parse(&output.stdout).expect("reader JSON");
            assert_eq!(summary["success"], true);
            assert_eq!(summary["mutated"], true);
            let reopened = support::store(&root).await;
            assert_eq!(
                reopened
                    .get_payload("ts-readback")
                    .await
                    .unwrap()
                    .unwrap()
                    .content,
                "Synthetic TS reverse-write"
            );
            reopened.close().await.unwrap();
        }
    }
}
