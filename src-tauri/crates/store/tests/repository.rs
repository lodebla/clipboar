mod support;
use desktop_contracts::{
    ports::HistoryStore,
    sync::{SyncEnvelope, SyncOperationKind},
    *,
};
use desktop_store::{
    FileHistoryStore,
    mailbox::{MailboxNamespace, MailboxStorage},
};
use serde_json::json;
use std::sync::Arc;
use support::*;

#[tokio::test]
async fn cross_reads_ts_plain_encrypted_and_legacy_profiles_without_rewriting_valid_bytes() {
    for (group, relative) in [
        ("plain-profile", "profile"),
        ("plain-profile", "legacy/profile"),
        ("encrypted-profile", "profile"),
    ] {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("profile");
        copy_tree(&fixture(&format!("{group}/{relative}")), &root);
        let before = file_bytes(&root);
        let store = support::store(&root).await;
        let expected = read_json(fixture(&format!(
            "{group}/{}expected.json",
            if relative.starts_with("legacy") {
                "legacy/"
            } else {
                ""
            }
        )));
        assert_profile(&store, &expected).await;
        store.close().await.unwrap();
        assert_eq!(
            file_bytes(&root),
            before,
            "opening a valid TS profile must preserve ALL stored bytes"
        );
    }
}
#[tokio::test]
async fn same_transaction_delete_and_clear_keep_undo_payloads_and_thumbnails() {
    let temp = tempfile::tempdir().unwrap();
    let store = plain_store(temp.path());
    store.open().await.unwrap();

    let deleted = store
        .transact(vec![
            HistoryCommand::Put(item("put-then-delete", "undo payload")),
            HistoryCommand::Delete(vec!["put-then-delete".into()]),
        ])
        .await
        .unwrap();
    assert!(
        store
            .get_payload("put-then-delete")
            .await
            .unwrap()
            .is_none()
    );
    store
        .transact(vec![HistoryCommand::Restore(deleted.undo_token.unwrap())])
        .await
        .unwrap();
    assert_eq!(
        store
            .get_payload("put-then-delete")
            .await
            .unwrap()
            .unwrap()
            .content,
        "undo payload"
    );

    let mut image = item("put-then-clear", "unused");
    image.clip_type = ClipboardType::Image;
    image.content = "data:image/png;base64,AA==".into();
    let cleared = store
        .transact(vec![HistoryCommand::Put(image), HistoryCommand::Clear])
        .await
        .unwrap();
    assert!(store.get_payload("put-then-clear").await.unwrap().is_none());
    let generation = std::fs::read_to_string(&store.layout().current).unwrap();
    assert!(
        store
            .layout()
            .thumbnail_object("put-then-clear", generation.trim())
            .is_file(),
        "the published undo thumbnail must exist before restore can rebuild derived data"
    );
    store
        .transact(vec![HistoryCommand::Restore(cleared.undo_token.unwrap())])
        .await
        .unwrap();
    assert_eq!(
        store
            .get_payload("put-then-clear")
            .await
            .unwrap()
            .unwrap()
            .content,
        "data:image/png;base64,AA=="
    );
    assert!(
        store
            .get_thumbnail("put-then-clear")
            .await
            .unwrap()
            .is_some()
    );
}
#[tokio::test]
async fn complete_history_port_mutations_survive_close_and_reopen() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("profile");
    let store = plain_store(&root);
    store.open().await.unwrap();
    let put = store
        .transact(vec![
            HistoryCommand::Put(item("one", "first needle")),
            HistoryCommand::Put(item("two", "second text")),
        ])
        .await
        .unwrap();
    assert_eq!(put.revision, 1.0);
    assert_eq!(put.ids, vec!["one", "two"]);
    store
        .transact(vec![
            HistoryCommand::SetPinned {
                id: "one".into(),
                pinned: true,
            },
            HistoryCommand::UpdateLanguage {
                id: "one".into(),
                language: "rust".into(),
            },
            HistoryCommand::SetSnippetTag {
                id: "one".into(),
                tag: Some("Firma".into()),
            },
            HistoryCommand::AssignQuickSlot {
                slot: 2,
                item_id: "one".into(),
                replace: false,
            },
            HistoryCommand::UpdateSettings(json!({"themeName":"nord","retentionDays":7})),
        ])
        .await
        .unwrap();
    assert_eq!(
        store.get_quick_slots().await.unwrap(),
        vec![QuickSlot {
            slot: 2,
            item_id: "one".into()
        }]
    );
    assert_eq!(
        store
            .get_item_by_snippet_tag("FIRMA")
            .await
            .unwrap()
            .unwrap()
            .id,
        "one"
    );
    assert_eq!(
        store.get_shared_settings().await.unwrap().retention_days,
        7.0
    );
    let deletion = store
        .transact(vec![HistoryCommand::Delete(vec!["one".into()])])
        .await
        .unwrap();
    assert!(store.get_payload("one").await.unwrap().is_none());
    assert!(store.get_quick_slots().await.unwrap().is_empty());
    store
        .transact(vec![HistoryCommand::Restore(deletion.undo_token.unwrap())])
        .await
        .unwrap();
    assert_eq!(
        store.get_payload("one").await.unwrap().unwrap().content,
        "first needle"
    );
    let edit = store
        .transact(vec![HistoryCommand::ReplaceContent {
            id: "one".into(),
            content: "changed needle".into(),
        }])
        .await
        .unwrap();
    let replacement = edit.replacement.unwrap();
    assert_eq!(replacement.from, "one");
    assert_ne!(replacement.to, "one");
    assert!(store.get_payload("one").await.unwrap().is_none());
    assert_eq!(
        store
            .get_payload(&replacement.to)
            .await
            .unwrap()
            .unwrap()
            .content,
        "changed needle"
    );
    let undo = store
        .transact(vec![HistoryCommand::Restore(edit.undo_token.unwrap())])
        .await
        .unwrap();
    assert_eq!(undo.replacement.unwrap().to, "one");
    assert_eq!(
        store.get_payload("one").await.unwrap().unwrap().content,
        "first needle"
    );
    let before = store.get_catalog().await.unwrap();
    let operations = store
        .export_operations(Default::default(), None)
        .await
        .unwrap();
    let first_page = store
        .export_operations(Default::default(), Some(2))
        .await
        .unwrap();
    assert_eq!(first_page.len(), 2);
    let mut vector = RevisionVector::default();
    for op in &first_page {
        vector.insert(
            op.actor_id.clone(),
            desktop_contracts::sync::Revision {
                wall_time: op.clock.wall_time,
                counter: op.clock.counter,
            },
        );
    }
    assert_eq!(
        store.export_operations(vector, None).await.unwrap().len(),
        operations.len() - 2
    );
    store.close().await.unwrap();
    let reopened = support::store(&root).await;
    assert_eq!(reopened.get_catalog().await.unwrap(), before);
    assert_eq!(
        reopened
            .export_operations(Default::default(), None)
            .await
            .unwrap(),
        operations
    );
    let clear = reopened
        .transact(vec![HistoryCommand::Clear])
        .await
        .unwrap();
    assert!(reopened.get_catalog().await.unwrap().entries.is_empty());
    reopened
        .transact(vec![HistoryCommand::Restore(clear.undo_token.unwrap())])
        .await
        .unwrap();
    assert_eq!(reopened.get_catalog().await.unwrap().entries.len(), 2);
}
#[tokio::test]
async fn noop_replace_collision_snippet_slot_and_invalid_transaction_are_atomic() {
    let temp = tempfile::tempdir().unwrap();
    let store = plain_store(temp.path());
    store
        .transact(vec![
            HistoryCommand::Put(item("one", "one")),
            HistoryCommand::Put(item("two", "two")),
        ])
        .await
        .unwrap();
    let before = store.get_catalog().await.unwrap();
    let no_change = store
        .transact(vec![HistoryCommand::ReplaceContent {
            id: "one".into(),
            content: "one".into(),
        }])
        .await
        .unwrap();
    assert_eq!(no_change.revision, before.revision);
    store
        .transact(vec![
            HistoryCommand::SetSnippetTag {
                id: "one".into(),
                tag: Some("tag".into()),
            },
            HistoryCommand::AssignQuickSlot {
                slot: 1,
                item_id: "one".into(),
                replace: false,
            },
        ])
        .await
        .unwrap();
    let baseline = store.get_catalog().await.unwrap();
    assert_eq!(
        store
            .transact(vec![HistoryCommand::SetSnippetTag {
                id: "two".into(),
                tag: Some("tag".into())
            }])
            .await
            .unwrap_err()
            .code,
        "SNIPPET_TAG_CONFLICT"
    );
    assert_eq!(
        store
            .transact(vec![HistoryCommand::AssignQuickSlot {
                slot: 1,
                item_id: "two".into(),
                replace: false
            }])
            .await
            .unwrap_err()
            .code,
        "QUICK_SLOT_OCCUPIED"
    );
    assert!(
        store
            .transact(vec![
                HistoryCommand::SetPinned {
                    id: "one".into(),
                    pinned: false
                },
                HistoryCommand::UpdateSettings(json!({"unknownField":1}))
            ])
            .await
            .is_err()
    );
    assert_eq!(store.get_catalog().await.unwrap(), baseline);
    store
        .transact(vec![
            HistoryCommand::AssignQuickSlot {
                slot: 1,
                item_id: "two".into(),
                replace: true,
            },
            HistoryCommand::RemoveQuickSlot(1),
        ])
        .await
        .unwrap();
    assert!(store.get_quick_slots().await.unwrap().is_empty());
}
#[tokio::test]
async fn normalized_content_dedup_migrates_the_slot_and_pin_without_history_trimming() {
    let temp = tempfile::tempdir().unwrap();
    let crypto = Arc::new(desktop_crypto::ProfileCrypto::create_plain(PROFILE).unwrap());
    let store =
        FileHistoryStore::new(options(temp.path(), crypto).with_deduplicate_content(true)).unwrap();
    store
        .transact(vec![
            HistoryCommand::Put(item("old", "duplicate text")),
            HistoryCommand::AssignQuickSlot {
                slot: 5,
                item_id: "old".into(),
                replace: false,
            },
        ])
        .await
        .unwrap();
    store
        .transact(vec![HistoryCommand::Put(item(
            "new",
            " duplicate text \r\n",
        ))])
        .await
        .unwrap();
    assert_eq!(store.get_catalog().await.unwrap().entries.len(), 1);
    assert!(store.get_payload("old").await.unwrap().is_none());
    assert_eq!(store.get_quick_slots().await.unwrap()[0].item_id, "new");
    assert!(store.get_catalog().await.unwrap().entries[0].is_pinned);
    store
        .transact(vec![
            HistoryCommand::UpdateSettings(json!({"historyLimit":1,"retentionDays":0})),
            HistoryCommand::Put(item("other", "different")),
        ])
        .await
        .unwrap();
    assert_eq!(
        store.get_catalog().await.unwrap().entries.len(),
        2,
        "Desktop TS retains history; only generations are pruned"
    );
}
#[tokio::test]
async fn genuine_ts_import_parser_vectors_and_history_export_roundtrip() {
    let vector = read_json(fixture("plain-profile/import.json"));
    let temp = tempfile::tempdir().unwrap();
    let store = plain_store(temp.path());
    let result = store
        .import_history(vector["input"].as_str().unwrap())
        .await
        .unwrap();
    assert_eq!(model(result).unwrap(), vector["result"]);
    let exported = store.export_history().await.unwrap();
    let document = clipboard_manager_host::json::parse(
        clipboard_manager_host::json::utf8_lossy(&exported).as_bytes(),
    )
    .unwrap();
    assert_eq!(document["format"], "clipboard-manager-history");
    assert_eq!(document["version"], 1);
    assert_eq!(document["items"].as_array().unwrap().len(), 2);
    assert!(
        document["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|i| i.get("id").is_none() && i.get("searchableText").is_none())
    );
    let other = tempfile::tempdir().unwrap();
    let imported = plain_store(other.path());
    let result = imported.import_history(&exported).await.unwrap();
    assert_eq!(result.imported, 2);
    assert_eq!(result.skipped, 0);
    assert_eq!(imported.export_history().await.unwrap(), exported);
}
#[tokio::test]
async fn remote_duplicates_actor_clock_reuse_and_invalid_settings_preserve_durable_state() {
    let temp = tempfile::tempdir().unwrap();
    copy_tree(&fixture("plain-profile/profile"), temp.path());
    let store = support::store(temp.path()).await;
    let before = store.get_catalog().await.unwrap();
    let operations = store
        .export_operations(Default::default(), None)
        .await
        .unwrap();
    let duplicate = store.apply_operations(operations.clone()).await.unwrap();
    assert_eq!(duplicate.revision, before.revision);
    let mut reused = operations[0].clone();
    reused.operation_id = "reuse-clock".into();
    assert!(store.apply_operations(vec![reused]).await.is_err());
    let mut invalid = operations[0].clone();
    invalid.operation_id = "invalid-settings".into();
    invalid.actor_id = "remote".into();
    invalid.clock = HybridLogicalClock {
        actor_id: "remote".into(),
        wall_time: NOW + 40.0,
        counter: 0.0,
    };
    invalid.kind = SyncOperationKind::SharedSettingSet;
    invalid.target_id = "shared-settings".into();
    invalid.encrypted_body = SyncEnvelope::Plain {
        body: json!({"themeName":"not-a-theme","ocrEnabled":false}),
    };
    assert!(store.apply_operations(vec![invalid]).await.is_err());
    assert_eq!(store.get_catalog().await.unwrap(), before);
    let _ = store
        .persist_mailbox_operation(&operations[0], MailboxNamespace::Outgoing)
        .await
        .unwrap();
}

#[tokio::test]
async fn history_transfer_text_preserves_native_markers_through_a_json_response_and_reimport() {
    let root = tempfile::tempdir().unwrap();
    let store = plain_store(root.path());
    let content = "literal \u{FDD0}d800, marker \u{FDD0}Z, astral 😀";
    store
        .transact(vec![HistoryCommand::Put(ClipboardItem::from_native(item(
            "unicode-export",
            content,
        )))])
        .await
        .unwrap();
    let exported = store.export_history().await.unwrap();
    let expected = format!(
        r#"{{"format":"clipboard-manager-history","version":1,"items":[{{"type":"text","content":{},"timestamp":1700000000000,"isPinned":false,"source":"desktop"}}]}}"#,
        serde_json::to_string(content).unwrap()
    );
    assert_eq!(
        clipboard_manager_host::json::bytes(&json!(&exported)),
        serde_json::to_vec(&expected).unwrap(),
        "history export is a model string, including when embedded in an IPC response"
    );
    let target = tempfile::tempdir().unwrap();
    let imported = plain_store(target.path());
    assert_eq!(
        imported.import_history(&exported).await.unwrap().imported,
        1
    );
    assert_eq!(imported.export_history().await.unwrap(), exported);
}

#[tokio::test]
async fn history_import_text_preserves_raw_lone_surrogates_without_accepting_invalid_escapes() {
    let root = tempfile::tempdir().unwrap();
    let store = plain_store(root.path());
    let text = read_model_text(
        br#""{\"format\":\"clipboard-manager-history\",\"items\":[{\"type\":\"text\",\"content\":\"raw\ud800\",\"timestamp\":1}]}""#,
    );
    assert_eq!(store.import_history(&text).await.unwrap().imported, 1);
    let entry = store.get_catalog().await.unwrap().entries.remove(0);
    let payload = store.get_payload(&entry.id).await.unwrap().unwrap();
    assert_eq!(
        clipboard_manager_host::json::bytes(&json!(payload.content)),
        br#""raw\ud800""#
    );
    let malformed = read_model_text(
        br#""{\"format\":\"clipboard-manager-history\",\"items\":[{\"type\":\"text\",\"content\":\"\\\ud800\",\"timestamp\":1}]}""#,
    );
    let rejected = store.import_history(&malformed).await.unwrap();
    assert_eq!(rejected.imported, 0);
    assert_eq!(rejected.skipped, 0);
}

fn read_model_text(bytes: &[u8]) -> String {
    clipboard_manager_host::json::parse(bytes)
        .unwrap()
        .as_str()
        .unwrap()
        .to_owned()
}
