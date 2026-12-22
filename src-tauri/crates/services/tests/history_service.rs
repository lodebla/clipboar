//! Ported from `createHistoryController` in `src-electron/runtime/app-runtime.ts`, the
//! `app-runtime.test.ts` repository-adapter cases and `history-export.test.ts`, over the real
//! `FileHistoryStore` in a temporary directory.
mod history_support;

use desktop_contracts::{
    Channel, ClipboardType, DesktopEvent, FileEntry, HistoryCommand, link_preview::LinkPreview,
    ports::HistoryStore,
};
use desktop_services::dto::HistoryMutation;
use desktop_services::{
    controllers::HistoryController,
    ocr_queue::{OCR_LANGUAGE, OcrHost, StoreOcrHost},
};
use history_support::*;
use serde::Serialize;
use serde_json::{Value, json};
use std::time::Duration;
use tempfile::TempDir;

/// The controller's answer must satisfy the channel's response contract.
fn assert_channel<T: Serialize>(channel: Channel, value: &T) {
    channel
        .parse_response(Some(&serde_json::to_value(value).unwrap()))
        .unwrap_or_else(|error| panic!("{channel:?} response rejected: {error}"));
}

fn document(items: Vec<Value>) -> String {
    json!({ "format": "clipboard-manager-history", "version": 1, "items": items }).to_string()
}

async fn catalog_entry(harness: &Harness, id: &str) -> desktop_contracts::HistoryCatalogEntry {
    harness
        .store
        .get_catalog()
        .await
        .unwrap()
        .entries
        .into_iter()
        .find(|entry| entry.id == id)
        .unwrap_or_else(|| panic!("{id} is in the catalog"))
}

// "serves renderer queries through the repository adapter" (plain profile)
#[tokio::test]
async fn queries_and_payloads_through_the_plain_repository_contract() {
    let harness = Harness::plain().await;
    harness
        .seed(vec![text("clip-1", "hello history", 10.0)])
        .await;
    let page = harness.history.query_history(query()).await.unwrap();
    assert!(page.success);
    assert_eq!(page.items.len(), 1);
    assert_eq!(page.items[0].id, "clip-1");
    assert_channel(Channel::HistoryQuery, &page);

    let payload = harness.history.get_payload("clip-1").await.unwrap();
    assert!(payload.success);
    assert_eq!(payload.payload.as_ref().unwrap().content, "hello history");
    assert_channel(Channel::HistoryGetPayload, &payload);

    let missing = harness.history.get_payload("absent").await.unwrap();
    assert!(!missing.success && missing.payload.is_none());
    assert_eq!(
        missing.error.as_deref(),
        Some("Clipboard item no longer exists")
    );
    assert_channel(Channel::HistoryGetPayload, &missing);
}

// "serves renderer queries and payloads through an encrypted profile", "starts locked and serves
// history once unlocked" (one profile: PBKDF2 makes each encrypted profile costly)
#[tokio::test]
async fn encrypted_profiles_answer_after_unlock_and_refuse_while_locked() {
    let first = Harness::over(TempDir::new().unwrap(), encrypted_crypto().await, false);
    first.seed(vec![text("secret", "classified", 1.0)]).await;
    let payload = first.history.get_payload("secret").await.unwrap();
    assert_eq!(payload.payload.unwrap().content, "classified");
    first.ocr.stop();
    first.store.close().await.unwrap();
    let Harness { dir, .. } = first;

    let locked_crypto = reloaded_crypto(dir.path());
    assert!(locked_crypto.is_locked());
    let harness = Harness::over(dir, locked_crypto.clone(), false);
    let host = StoreOcrHost::new(harness.store.clone(), harness.hub.clone());
    assert_eq!(
        harness
            .history
            .query_history(query())
            .await
            .unwrap_err()
            .code,
        "PROFILE_LOCKED"
    );
    assert_eq!(
        harness
            .history
            .get_payload("secret")
            .await
            .unwrap_err()
            .code,
        "PROFILE_LOCKED"
    );
    assert!(!host.enabled().await, "OCR never runs on a locked profile");

    locked_crypto.unlock_with_passphrase(PASSPHRASE).await;
    assert!(!locked_crypto.is_locked());
    let page = harness.history.query_history(query()).await.unwrap();
    assert_eq!(page.items.len(), 1);
    let payload = harness.history.get_payload("secret").await.unwrap();
    assert_eq!(payload.payload.unwrap().content, "classified");
    assert!(host.enabled().await);
}

#[tokio::test]
async fn serves_ready_thumbnails_and_reports_missing_entries() {
    let harness = Harness::plain().await;
    harness
        .seed(vec![
            clip("img", ClipboardType::Image, &image_url(b"png-1"), 5.0),
            text("note", "plain", 6.0),
        ])
        .await;
    let ready = harness.history.get_thumbnail("img").await.unwrap();
    assert!(ready.success);
    assert_eq!(ready.state, "ready");
    assert_eq!(ready.thumbnail.as_ref().unwrap().data_url, THUMBNAIL);
    assert_channel(Channel::HistoryGetThumbnail, &ready);

    let missing = harness.history.get_thumbnail("absent").await.unwrap();
    assert!(!missing.success && missing.thumbnail.is_none());
    assert_eq!(missing.state, "missing");
    assert_channel(Channel::HistoryGetThumbnail, &missing);

    let not_an_image = harness.history.get_thumbnail("note").await.unwrap();
    assert!(not_an_image.thumbnail.is_none());
    assert_channel(Channel::HistoryGetThumbnail, &not_an_image);
}

#[tokio::test]
async fn announces_deletes_and_restores_and_flags_quick_slot_changes() {
    let harness = Harness::plain().await;
    harness
        .seed(vec![text("a", "alpha", 1.0), text("b", "beta", 2.0)])
        .await;
    assert!(
        harness
            .history
            .assign_quick_slot(3, "a", false)
            .await
            .unwrap()
            .success
    );
    harness.events.drain();

    let deleted = harness
        .history
        .delete_items(vec!["b".into()])
        .await
        .unwrap();
    assert_eq!(deleted.reason, "delete");
    assert_eq!(harness.events.drain(), [invalidated(deleted.revision)]);
    assert_channel(Channel::HistoryDeleteItems, &deleted);

    let token = deleted.undo_token.clone().unwrap();
    let restored = harness.history.restore_delete(&token).await.unwrap();
    assert_eq!(restored.reason, "restore");
    assert_eq!(harness.events.drain(), [invalidated(restored.revision)]);
    assert_eq!(harness.catalog_ids().await.len(), 2);

    let gone = harness
        .history
        .delete_items(vec!["a".into()])
        .await
        .unwrap();
    let events = harness.events.drain();
    assert!(events.contains(&invalidated(gone.revision)));
    assert!(
        events.contains(&DesktopEvent::QuickArmoryInvalidated),
        "the slot of a deleted clip is freed"
    );
    assert!(harness.history.get_quick_slots().await.unwrap().is_empty());
}

#[tokio::test]
async fn mutations_use_the_store_reasons_and_announce_once() {
    let harness = Harness::plain().await;
    harness
        .seed(vec![
            text("a", "alpha", 1.0),
            clip("img", ClipboardType::Image, &image_url(b"png-2"), 2.0),
        ])
        .await;
    harness.events.drain();
    let announced_once = |reason: &str, mutation: &HistoryMutation| {
        assert_eq!(mutation.reason, reason);
        assert_channel(Channel::HistorySetPinned, mutation);
        assert_eq!(
            harness.events.drain(),
            [invalidated(mutation.revision)],
            "{reason}"
        );
    };
    announced_once("pin", &harness.history.set_pinned("a", true).await.unwrap());
    announced_once(
        "update-language",
        &harness.history.update_language("a", "rust").await.unwrap(),
    );
    announced_once(
        "update-ocr",
        &harness
            .history
            .set_ocr_text("img", "Fattura")
            .await
            .unwrap(),
    );
    announced_once(
        "update-snippet",
        &harness
            .history
            .set_snippet_tag("a", Some("firma"))
            .await
            .unwrap(),
    );
    let entry = catalog_entry(&harness, "a").await;
    assert!(entry.is_pinned);
    assert_eq!(entry.language.as_deref(), Some("rust"));
    assert_eq!(entry.snippet_tag.as_deref(), Some("firma"));
    assert_eq!(
        catalog_entry(&harness, "img").await.ocr_text.as_deref(),
        Some("Fattura")
    );

    let cleared = harness.history.set_snippet_tag("a", None).await.unwrap();
    assert_eq!(cleared.reason, "update-snippet");
    assert_eq!(catalog_entry(&harness, "a").await.snippet_tag, None);
}

#[tokio::test]
async fn replacing_content_moves_the_quick_slot_to_the_new_clip() {
    let harness = Harness::plain().await;
    harness.seed(vec![text("a", "alpha", 1.0)]).await;
    harness
        .history
        .assign_quick_slot(2, "a", false)
        .await
        .unwrap();
    harness.events.drain();

    let replaced = harness
        .history
        .replace_item_content("a", "alpha v2")
        .await
        .unwrap();
    assert_eq!(replaced.reason, "replace-content");
    assert!(replaced.replacement.is_some());
    let events = harness.events.drain();
    assert!(events.contains(&invalidated(replaced.revision)));
    assert!(events.contains(&DesktopEvent::QuickArmoryInvalidated));
    let ids = harness.catalog_ids().await;
    assert_eq!(ids.len(), 1);
    assert_ne!(ids[0], "a");
    let slots = harness.history.get_quick_slots().await.unwrap();
    assert_eq!(
        (slots[0].slot, slots[0].item.id.as_str()),
        (2, ids[0].as_str())
    );
    let payload = harness.history.get_payload(&ids[0]).await.unwrap();
    assert_eq!(payload.payload.unwrap().content, "alpha v2");
}

#[tokio::test]
async fn rejects_a_snippet_tag_owned_by_another_clip_and_finds_clips_by_tag() {
    let harness = Harness::plain().await;
    harness
        .seed(vec![text("a", "alpha", 1.0), text("b", "beta", 2.0)])
        .await;
    harness
        .history
        .set_snippet_tag("a", Some("firma"))
        .await
        .unwrap();
    let conflict = harness
        .history
        .set_snippet_tag("b", Some("firma"))
        .await
        .unwrap_err();
    assert_eq!(conflict.code, "SNIPPET_TAG_CONFLICT");
    let found = harness
        .history
        .get_item_by_snippet_tag("firma")
        .await
        .unwrap();
    assert_eq!(found.unwrap().id, "a");
    assert!(
        harness
            .history
            .get_item_by_snippet_tag("other")
            .await
            .unwrap()
            .is_none()
    );
}

// Derived images are named by content, stamped by the clock and queued for OCR.
#[tokio::test(start_paused = true)]
async fn derived_images_are_named_by_content_and_queued_for_ocr_while_enabled() {
    let harness = Harness::plain().await;
    let url = image_url(b"derived-png");
    let mutation = harness.history.add_derived_image(&url).await.unwrap();
    assert_eq!(mutation.reason, "add");
    let id = harness
        .crypto
        .clip_id(ClipboardType::Image, &url)
        .await
        .unwrap();
    assert_eq!(mutation.ids, std::slice::from_ref(&id));
    let entry = catalog_entry(&harness, &id).await;
    assert_eq!(
        (entry.clip_type, entry.source.as_str(), entry.timestamp),
        (ClipboardType::Image, "desktop", NOW)
    );

    harness.engine.wait_for_calls(1).await;
    assert_eq!(
        harness.engine.call(0),
        (b"derived-png".to_vec(), OCR_LANGUAGE.to_owned())
    );
    harness.engine.resolve(0, " Fattura  42 ");
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(
        catalog_entry(&harness, &id).await.ocr_text.as_deref(),
        Some("Fattura 42")
    );

    harness
        .store
        .transact(vec![HistoryCommand::UpdateSettings(
            json!({ "ocrEnabled": false }),
        )])
        .await
        .unwrap();
    harness
        .history
        .add_derived_image(&image_url(b"second"))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(
        harness.engine.call_count(),
        1,
        "OCR disabled: nothing is queued"
    );
}

#[tokio::test]
async fn quick_slots_conflict_until_replacement_is_explicit() {
    let harness = Harness::plain().await;
    harness
        .seed(vec![text("first", "one", 1.0), text("second", "two", 2.0)])
        .await;
    let assigned = harness
        .history
        .assign_quick_slot(2, "first", false)
        .await
        .unwrap();
    assert!(assigned.success);
    assert_eq!(assigned.slots.len(), 1);
    assert_channel(Channel::HistoryAssignQuickSlot, &assigned);

    let conflict = harness
        .history
        .assign_quick_slot(2, "second", false)
        .await
        .unwrap();
    assert!(!conflict.success);
    assert_eq!(conflict.error.as_deref(), Some("Quick Slot 2 is occupied"));
    assert_eq!(conflict.conflict.as_ref().unwrap().item.id, "first");
    assert_channel(Channel::HistoryAssignQuickSlot, &conflict);

    let replaced = harness
        .history
        .assign_quick_slot(2, "second", true)
        .await
        .unwrap();
    assert!(replaced.success);
    assert_eq!(replaced.slots[0].item.id, "second");
}

#[tokio::test]
async fn racing_assignments_report_the_winner_as_the_conflict() {
    let harness = Harness::plain().await;
    harness
        .seed(vec![text("first", "one", 1.0), text("second", "two", 2.0)])
        .await;
    let (left, right) = tokio::join!(
        harness.history.assign_quick_slot(2, "first", false),
        harness.history.assign_quick_slot(2, "second", false)
    );
    let (left, right) = (left.unwrap(), right.unwrap());
    assert_ne!(left.success, right.success, "exactly one assignment wins");
    let (winner, loser) = if left.success {
        (left, right)
    } else {
        (right, left)
    };
    assert_eq!(loser.conflict.unwrap().item.id, winner.slots[0].item.id);
}

#[tokio::test]
async fn lists_quick_slots_in_slot_order_and_removes_them() {
    let harness = Harness::plain().await;
    harness
        .seed(vec![text("a", "alpha", 1.0), text("b", "beta", 2.0)])
        .await;
    harness
        .history
        .assign_quick_slot(5, "a", false)
        .await
        .unwrap();
    harness
        .history
        .assign_quick_slot(2, "b", false)
        .await
        .unwrap();
    let views = harness.history.get_quick_slots().await.unwrap();
    assert_eq!(
        views.iter().map(|view| view.slot).collect::<Vec<_>>(),
        [2, 5]
    );
    assert_channel(Channel::HistoryGetQuickSlots, &views);
    harness.events.drain();

    let removed = harness.history.remove_quick_slot(5).await.unwrap();
    assert!(removed.success);
    assert_eq!(removed.slots.len(), 1);
    assert!(
        harness
            .events
            .drain()
            .contains(&DesktopEvent::QuickArmoryInvalidated)
    );
    assert!(!harness.history.remove_quick_slot(0).await.unwrap().success);
}

#[tokio::test]
async fn reports_the_armory_session_with_its_quick_slots() {
    let harness = Harness::plain().await;
    harness.seed(vec![text("a", "alpha", 1.0)]).await;
    harness
        .history
        .assign_quick_slot(1, "a", false)
        .await
        .unwrap();
    let session = harness.history.get_armory_session().await.unwrap();
    assert_eq!(session.slots.len(), 1);
    assert!(session.entries.iter().any(|entry| entry.id == "a"));
    assert_channel(Channel::HistoryGetArmorySession, &session);
}

#[tokio::test]
async fn clears_history_with_an_undo_token_and_drops_the_preview_cache() {
    let harness = Harness::plain().await;
    let empty = harness.history.clear_history().await.unwrap();
    assert!(empty.ids.is_empty() && empty.undo_token.is_none());
    assert!(
        harness.events.drain().is_empty(),
        "nothing changed: nothing is announced"
    );

    harness
        .seed(vec![text("a", "alpha", 1.0), text("b", "beta", 2.0)])
        .await;
    harness.events.drain();
    let cleared = harness.history.clear_history().await.unwrap();
    assert_eq!(cleared.ids.len(), 2);
    assert!(harness.catalog_ids().await.is_empty());
    assert!(harness.previews.cleared() >= 1);
    assert!(
        harness
            .events
            .drain()
            .contains(&invalidated(cleared.revision))
    );
    harness
        .history
        .restore_delete(cleared.undo_token.as_deref().unwrap())
        .await
        .unwrap();
    assert_eq!(harness.catalog_ids().await.len(), 2);
}

// "keeps OCR text, file references, source app, snippet tag and list position"
#[tokio::test]
async fn import_keeps_ocr_text_files_source_app_snippet_tag_and_position() {
    let harness = Harness::plain().await;
    let files = json!([
        { "path": "C:/Docs/a.txt", "name": "a.txt", "size": 3, "extension": "txt", "modifiedAt": 5, "preview": { "kind": "text", "text": "abc" } },
        { "path": "C:/Docs/b.png", "name": "b.png", "size": 9, "extension": "png", "preview": { "kind": "image" } }
    ]);
    let source_app = json!({ "name": "Esplora file", "executable": "C:/Windows/explorer.exe", "windowTitle": "Docs" });
    let result = harness
        .history
        .import_history(&document(vec![
            json!({ "type": "image", "content": image_url(b"imported"), "timestamp": 1, "isPinned": false, "source": "desktop", "ocrText": "Fattura 42" }),
            json!({ "type": "file", "content": "C:/Docs/a.txt\nC:/Docs/b.png", "timestamp": 2, "isPinned": true, "source": "desktop", "files": files, "sourceApp": source_app }),
            json!({ "type": "text", "content": "Cordiali saluti", "timestamp": 3, "isPinned": false, "source": "extension", "snippetTag": "firma", "positionId": "c-original-id" }),
        ]))
        .await
        .unwrap();
    assert_eq!((result.imported, result.skipped), (3, 0));
    assert_channel(Channel::HistoryImport, &result);

    let entries = harness.store.get_catalog().await.unwrap().entries;
    let by_type = |clip_type| {
        entries
            .iter()
            .find(|entry| entry.clip_type == clip_type)
            .unwrap()
    };
    assert_eq!(
        by_type(ClipboardType::Image).ocr_text.as_deref(),
        Some("Fattura 42")
    );
    let file = by_type(ClipboardType::File);
    assert!(file.is_pinned);
    assert_eq!(file.files.as_ref().unwrap().len(), 2);
    assert_eq!(
        file.source_app.as_ref().unwrap().executable,
        "C:/Windows/explorer.exe"
    );
    let snippet = by_type(ClipboardType::Text);
    assert_eq!(snippet.snippet_tag.as_deref(), Some("firma"));
    assert_eq!(snippet.position_id.as_deref(), Some("c-original-id"));
    assert_eq!(snippet.source, "extension");

    let events = harness.events.drain();
    assert_eq!(
        events.len(),
        1,
        "one announcement for the whole import: {events:?}"
    );
    assert!(matches!(events[0], DesktopEvent::HistoryInvalidated { .. }));
}

// "skips whole clips whose new fields break the shared contract"
#[tokio::test]
async fn import_skips_clips_that_break_the_shared_contract() {
    let harness = Harness::plain().await;
    let base =
        json!({ "content": "testo", "timestamp": 1, "isPinned": false, "source": "desktop" });
    let with = |extra: Value| {
        let mut item = base.clone();
        item.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        item
    };
    let items = vec![
        with(json!({ "type": "text", "ocrText": "only images carry OCR" })),
        with(json!({ "type": "text", "snippetTag": "Firma" })),
        with(json!({ "type": "text", "snippetTag": "firma--mail" })),
        with(
            json!({ "type": "image", "content": "data:image/png;base64,AAAA", "snippetTag": "logo" }),
        ),
        with(json!({ "type": "text", "sourceApp": { "name": "", "executable": "x.exe" } })),
        with(json!({ "type": "text", "positionId": "" })),
        with(
            json!({ "type": "file", "content": "C:/a.txt", "files": [{ "path": "C:/b.txt", "name": "b.txt", "size": 1, "extension": "txt" }] }),
        ),
        with(json!({ "type": "file", "content": "C:/a.txt" })),
    ];
    let count = items.len();
    let result = harness
        .history
        .import_history(&document(items))
        .await
        .unwrap();
    assert_eq!((result.imported, result.skipped), (0, count));
    assert!(harness.catalog_ids().await.is_empty());
    assert!(harness.events.drain().is_empty());
}

#[tokio::test]
async fn export_and_import_round_trip_between_profiles() {
    let source = Harness::plain().await;
    source
        .seed(vec![
            text("a", "alpha", 1.0),
            clip("l", ClipboardType::Link, "https://example.org/", 2.0),
        ])
        .await;
    source.history.set_pinned("a", true).await.unwrap();
    let exported = source.history.export_history().await.unwrap();
    assert_channel(Channel::HistoryExport, &exported);

    let target = Harness::plain().await;
    let result = target.history.import_history(&exported).await.unwrap();
    assert_eq!((result.imported, result.skipped), (2, 0));
    let entries = target.store.get_catalog().await.unwrap().entries;
    assert_eq!(entries.len(), 2);
    let pinned = entries.iter().find(|entry| entry.is_pinned).unwrap();
    let payload = target.history.get_payload(&pinned.id).await.unwrap();
    assert_eq!(payload.payload.unwrap().content, "alpha");

    assert_eq!(
        target
            .history
            .import_history("not json")
            .await
            .map(|r| (r.imported, r.skipped))
            .ok(),
        Some((0, 0)),
        "a foreign document imports nothing"
    );
}

#[tokio::test]
async fn reports_file_availability_from_the_disk() {
    let harness = Harness::plain().await;
    let folder = TempDir::new().unwrap();
    let path = folder.path().join("report.txt");
    std::fs::write(&path, "x").unwrap();
    let path = path.to_string_lossy().into_owned();
    let mut file = clip("f", ClipboardType::File, &path, 1.0);
    file.files = Some(vec![FileEntry {
        path: path.clone(),
        name: "report.txt".into(),
        size: 1.0,
        extension: "txt".into(),
        modified_at: None,
        preview: None,
    }]);
    harness.seed(vec![file, text("t", "plain", 2.0)]).await;

    let available = harness.history.get_file_availability("f").await.unwrap();
    assert!(available);
    assert_channel(Channel::HistoryGetFileAvailability, &available);
    assert!(!harness.history.get_file_availability("t").await.unwrap());
    assert!(
        !harness
            .history
            .get_file_availability("absent")
            .await
            .unwrap()
    );
    std::fs::remove_file(&path).unwrap();
    assert!(!harness.history.get_file_availability("f").await.unwrap());
}

#[tokio::test]
async fn forwards_link_previews_icons_and_image_drags_to_the_platform_services() {
    let harness = Harness::plain().await;
    let preview = LinkPreview {
        url: "https://example.org/".into(),
        title: Some("Example".into()),
        site_name: None,
        image: None,
        icon: None,
    };
    harness.previews.insert("a", preview.clone());
    assert_eq!(
        harness.history.get_link_preview("a").await.unwrap(),
        Some(preview)
    );
    assert_eq!(
        harness.history.get_link_preview("none").await.unwrap(),
        None
    );
    harness.history.clear_link_preview_cache();
    assert_eq!(harness.previews.cleared(), 1);

    harness
        .icons
        .insert("C:/app.exe", "data:image/png;base64,AAAA");
    assert_eq!(
        harness
            .history
            .get_app_icon("C:/app.exe")
            .await
            .unwrap()
            .as_deref(),
        Some("data:image/png;base64,AAAA")
    );
    assert_eq!(
        harness.history.get_app_icon("C:/none.exe").await.unwrap(),
        None
    );
    assert_eq!(
        harness
            .history
            .get_app_icon("locked.exe")
            .await
            .unwrap_err()
            .code,
        "PROFILE_LOCKED"
    );
    harness.history.clear_app_icon_cache();
    assert_eq!(harness.icons.cleared(), 1);

    harness.history.start_image_drag("img").await.unwrap();
    assert_eq!(harness.drag.started(), ["img"]);
    harness.drag.fail_with("IMAGE_DRAG_FAILED");
    assert_eq!(
        harness
            .history
            .start_image_drag("img")
            .await
            .unwrap_err()
            .code,
        "IMAGE_DRAG_FAILED"
    );
}
