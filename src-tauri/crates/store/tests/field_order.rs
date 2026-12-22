mod support;
use desktop_contracts::{ports::HistoryStore, *};
use std::fs;
use support::*;
fn entries(envelope: serde_json::Value) -> Vec<serde_json::Value> {
    envelope["body"]["snapshot"]["entries"]
        .as_array()
        .unwrap()
        .clone()
}
#[tokio::test]
async fn reopened_optional_metadata_assignment_keeps_real_ts_entry_and_nested_key_order() {
    let temp = tempfile::tempdir().unwrap();
    copy_tree(&fixture("plain-profile/field-order/profile"), temp.path());
    let store = support::store(temp.path()).await;
    store
        .transact(vec![
            HistoryCommand::SetSnippetTag {
                id: "order-text".into(),
                tag: Some("order-tag".into()),
            },
            HistoryCommand::UpdateLanguage {
                id: "order-text".into(),
                language: "rust".into(),
            },
            HistoryCommand::SetOcrText {
                id: "order-image".into(),
                text: "OCR after reopen".into(),
            },
        ])
        .await
        .unwrap();
    let generation = fs::read_to_string(store.layout().current.clone()).unwrap();
    let actual = entries(read_json(
        store.layout().generation(generation.trim()).catalog,
    ));
    let expected = entries(read_json(fixture(
        "plain-profile/field-order/catalog.envelope",
    )));
    assert_eq!(actual.len(), expected.len());
    for (actual, expected) in actual.iter().zip(&expected) {
        assert_eq!(
            clipboard_manager_host::json::bytes(actual),
            clipboard_manager_host::json::bytes(expected),
            "raw stored keys must match TS, not just parsed values"
        );
    }
}
#[tokio::test]
async fn remote_operation_bodies_and_nested_file_payloads_are_never_reconstituted_or_reordered() {
    let temp = tempfile::tempdir().unwrap();
    copy_tree(&fixture("plain-profile/field-order/profile"), temp.path());
    let store = support::store(temp.path()).await;
    let operation = SyncOperation::parse(read_json(fixture(
        "plain-profile/field-order/remote-operation.json",
    )))
    .unwrap();
    let commit = store
        .apply_operations(vec![operation.clone()])
        .await
        .unwrap();
    assert_eq!(
        fs::read(store.layout().outgoing_operation(&operation.operation_id)).unwrap(),
        fs::read(fixture(
            "plain-profile/field-order/remote-stored-operation.json"
        ))
        .unwrap()
    );
    assert_eq!(
        fs::read(store.layout().clip_object("order-file", &commit.generation)).unwrap(),
        fs::read(fixture("plain-profile/field-order/remote-clip.envelope")).unwrap()
    );
    let actual = entries(read_json(
        store.layout().generation(&commit.generation).catalog,
    ));
    let expected = entries(read_json(fixture(
        "plain-profile/field-order/remote-catalog.envelope",
    )));
    for (actual, expected) in actual.iter().zip(&expected) {
        assert_eq!(
            clipboard_manager_host::json::bytes(actual),
            clipboard_manager_host::json::bytes(expected)
        );
    }
}
#[tokio::test]
async fn imported_real_ts_json_preserves_item_construction_order_in_outgoing_operations() {
    let vector = read_json(fixture("plain-profile/import.json"));
    let temp = tempfile::tempdir().unwrap();
    let store = plain_store(temp.path());
    store
        .import_history(vector["input"].as_str().unwrap())
        .await
        .unwrap();
    let actual = store
        .export_operations(Default::default(), None)
        .await
        .unwrap();
    let expected = vector["expected"]["operations"].as_array().unwrap();
    assert_eq!(actual.len(), expected.len());
    for (actual, expected) in actual.iter().zip(expected) {
        let actual = serde_json::to_value(actual).unwrap();
        assert_eq!(
            clipboard_manager_host::json::bytes(&actual["encryptedBody"]["body"]),
            clipboard_manager_host::json::bytes(&expected["encryptedBody"]["body"])
        );
    }
}
