//! Ported from `clipboard-runtime-composition.test.ts` (AC7: capture through the real
//! repository, persisted pause, cross-session deduplication), `desktop-recapture.test.ts` and
//! the capture/remote-operation composition of `src-electron/runtime/app-runtime.ts`.
//! The real `ClipboardWatcher` drives the `CaptureService` over a fake clipboard.
mod history_support;

use desktop_contracts::{
    ClipboardItem, ClipboardSnapshot, ClipboardType, DesktopEvent, DesktopResult, FileEntry,
    HistoryCommand, QuickSlot, RevisionVector, SourceContext,
    ports::{ClipboardPort, HistoryStore},
};
use desktop_platform::clipboard::{
    CaptureSink, ClipboardObservation, ClipboardObserver, ClipboardWatcher, Fingerprint,
    WriteSuppression,
};
use desktop_services::{controllers::HistoryController, deps::RemoteOperationApplier};
use history_support::*;
use serde_json::json;
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tempfile::TempDir;

#[derive(Default)]
struct FakeClipboard {
    value: Mutex<ClipboardObservation>,
}

impl FakeClipboard {
    fn show(&self, text: &str) {
        *lock(&self.value) = ClipboardObservation {
            text: Some(text.into()),
            image: Some(String::new()),
            ..Default::default()
        };
    }
}

impl ClipboardPort for FakeClipboard {
    fn read_snapshot(&self) -> DesktopResult<ClipboardSnapshot> {
        Ok(ClipboardSnapshot { items: Vec::new() })
    }
    fn write_items(&self, _: &[ClipboardItem]) -> DesktopResult<()> {
        Ok(())
    }
    fn file_availability(&self, _: &[FileEntry]) -> DesktopResult<bool> {
        Ok(true)
    }
}

impl ClipboardObserver for FakeClipboard {
    fn observe(&self) -> DesktopResult<ClipboardObservation> {
        Ok(lock(&self.value).clone())
    }
}

/// A started watcher over an empty fake clipboard, sinking into the harness' capture service.
fn started_watcher(harness: &Harness) -> (ClipboardWatcher, Arc<FakeClipboard>) {
    let clipboard = Arc::new(FakeClipboard::default());
    clipboard.show("");
    let watcher = ClipboardWatcher::new(
        clipboard.clone(),
        harness.capture.clone(),
        Fingerprint::new(b"fixture-key").unwrap(),
        Arc::new(WriteSuppression::default()),
    );
    watcher.start_at(0);
    (watcher, clipboard)
}

async fn copy_text(harness: &Harness, content: &str) {
    let (watcher, clipboard) = started_watcher(harness);
    clipboard.show(content);
    watcher.poll_at(250).await;
    watcher.stop();
}

fn kinds(commit: &desktop_contracts::Commit) -> Vec<String> {
    commit
        .operations
        .iter()
        .map(|operation| {
            serde_json::to_value(operation.kind)
                .unwrap()
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect()
}

fn canonical() -> ClipboardItem {
    ClipboardItem {
        is_pinned: true,
        language: Some("typescript".into()),
        custom_category: Some("notes".into()),
        exclusive_category: Some("notes".into()),
        source_context: Some(SourceContext {
            domain: "example.org".into(),
            page_title: "source title".into(),
            favicon_url: None,
        }),
        ..text("canonical", "recaptured text", 1.0)
    }
}

fn replica(dir: &TempDir) -> desktop_store::FileHistoryStore {
    open_store_as(
        "b",
        dir.path(),
        plain_crypto(),
        Arc::new(FixedClock::new(NOW)),
        false,
    )
}

fn slot(slot: u8, item: &str) -> QuickSlot {
    QuickSlot {
        slot,
        item_id: item.into(),
    }
}

// "AC7: captures clipboard changes through the real repository exactly once"
#[tokio::test]
async fn captures_a_clipboard_change_exactly_once_under_its_content_id() {
    let harness = Harness::plain().await;
    let (watcher, clipboard) = started_watcher(&harness);
    clipboard.show("runtime-captured");
    watcher.poll_at(250).await;
    watcher.poll_at(500).await;

    let page = harness.history.query_history(query()).await.unwrap();
    assert_eq!(page.items.len(), 1);
    let entry = &page.items[0];
    assert_eq!(
        (entry.clip_type, entry.source.as_str()),
        (ClipboardType::Text, "desktop")
    );
    let id = harness
        .crypto
        .clip_id(ClipboardType::Text, "runtime-captured")
        .await
        .unwrap();
    assert_eq!(entry.id, id);
    let payload = harness.store.get_payload(&id).await.unwrap().unwrap();
    assert_eq!(payload.content, "runtime-captured");
    let events = harness.events.drain();
    assert!(
        matches!(events.as_slice(), [DesktopEvent::HistoryInvalidated { .. }]),
        "{events:?}"
    );

    // Stopped watchers capture nothing.
    watcher.stop();
    clipboard.show("post-stop-change");
    watcher.poll_at(1_000).await;
    assert_eq!(harness.catalog_ids().await.len(), 1);
}

// "AC7: honors a persisted watcherPaused=true at startup, resumes through the typed settings"
#[tokio::test]
async fn honors_a_persisted_pause_and_resumes_through_the_settings() {
    let harness = Harness::plain().await;
    harness
        .settings
        .set_desktop(json!({ "watcherPaused": true }));
    let (watcher, clipboard) = started_watcher(&harness);
    clipboard.show("paused-capture-attempt");
    watcher.poll_at(250).await;
    assert!(
        harness.catalog_ids().await.is_empty(),
        "a persisted pause prevents capture"
    );

    watcher.set_paused(false, 500).await.unwrap();
    assert_eq!(
        harness.settings.patches(),
        [json!({ "watcherPaused": false })]
    );
    assert!(!harness.settings.desktop_now().watcher_paused);
    clipboard.show("post-resume-capture");
    watcher.poll_at(750).await;
    let ids = harness.catalog_ids().await;
    assert_eq!(ids.len(), 1);
    let payload = harness.store.get_payload(&ids[0]).await.unwrap().unwrap();
    assert_eq!(payload.content, "post-resume-capture");
}

#[tokio::test]
async fn settings_reach_the_watcher_and_settings_failures_surface() {
    let harness = Harness::plain().await;
    harness
        .settings
        .set_desktop(json!({ "watcherPaused": true, "ignoredApps": ["c:/blocked.exe"] }));
    let settings = harness.capture.settings().await.unwrap();
    assert!(settings.paused);
    assert_eq!(settings.ignored_apps, ["c:/blocked.exe"]);
    harness.settings.fail_desktop_updates(true);
    let error = harness.capture.persist_paused(false).await.unwrap_err();
    assert_eq!(error.code, "SETTINGS_WRITE_FAILED");
}

// "AC7: deduplicates the same clipboard payload across runtime sessions"
#[tokio::test]
async fn deduplicates_the_same_payload_across_sessions() {
    let first = Harness::plain().await;
    copy_text(&first, "same payload across sessions").await;
    let before = first.history.query_history(query()).await.unwrap();
    assert_eq!(before.items.len(), 1);

    let second = first.reopen(false).await;
    copy_text(&second, "same payload across sessions").await;
    let page = second.history.query_history(query()).await.unwrap();
    assert_eq!(page.items.len(), 1);
    assert_ne!(
        page.revision, before.revision,
        "the recapture is a new revision"
    );
}

// The capture pipeline over `desktop-recapture`: a recapture keeps what the user added.
#[tokio::test]
async fn recapturing_a_clip_keeps_its_pin_language_and_quick_slot() {
    let harness = Harness::plain().await;
    harness
        .capture
        .capture(text("ignored", "recaptured text", 1.0))
        .await
        .unwrap();
    let id = harness
        .crypto
        .clip_id(ClipboardType::Text, "recaptured text")
        .await
        .unwrap();
    harness.history.set_pinned(&id, true).await.unwrap();
    harness
        .history
        .update_language(&id, "typescript")
        .await
        .unwrap();
    harness
        .history
        .assign_quick_slot(2, &id, false)
        .await
        .unwrap();

    harness
        .capture
        .capture(text("ignored", "recaptured text", 2.0))
        .await
        .unwrap();
    let entries = harness.store.get_catalog().await.unwrap().entries;
    assert_eq!(entries.len(), 1);
    assert!(entries[0].is_pinned);
    assert_eq!(entries[0].language.as_deref(), Some("typescript"));
    assert_eq!(
        harness.store.get_quick_slots().await.unwrap(),
        [slot(2, &id)]
    );
}

// "preserves same-ID metadata and slot through recapture, export, and reopen"
#[tokio::test]
async fn store_recapture_preserves_same_id_metadata_and_slot_through_export_and_reopen() {
    let device = Harness::plain().await;
    let initial = device
        .store
        .transact(vec![
            HistoryCommand::Put(canonical()),
            HistoryCommand::AssignQuickSlot {
                slot: 2,
                item_id: "canonical".into(),
                replace: false,
            },
        ])
        .await
        .unwrap();
    let replica_dir = TempDir::new().unwrap();
    let replica = replica(&replica_dir);
    replica
        .apply_operations(initial.operations.clone())
        .await
        .unwrap();

    let recapture = device
        .store
        .transact(vec![HistoryCommand::Put(text(
            "canonical",
            "recaptured text",
            2.0,
        ))])
        .await
        .unwrap();
    let entry = device.store.get_catalog().await.unwrap().entries[0].clone();
    let expected = canonical();
    assert_eq!(entry.id, "canonical");
    assert!(entry.is_pinned);
    assert_eq!(entry.language, expected.language);
    assert_eq!(entry.custom_category, expected.custom_category);
    assert_eq!(entry.exclusive_category, expected.exclusive_category);
    assert_eq!(entry.source_context, expected.source_context);
    assert_eq!(
        device.store.get_quick_slots().await.unwrap(),
        [slot(2, "canonical")]
    );
    assert_eq!(kinds(&recapture), ["clip-upsert"]);

    let missing = device
        .store
        .export_operations(replica.current_revision_vector().await.unwrap(), None)
        .await
        .unwrap();
    replica.apply_operations(missing).await.unwrap();
    assert_eq!(
        replica.get_catalog().await.unwrap().entries,
        device.store.get_catalog().await.unwrap().entries
    );
    assert_eq!(
        replica.get_quick_slots().await.unwrap(),
        device.store.get_quick_slots().await.unwrap()
    );

    device.store.close().await.unwrap();
    let reopened = open_store(
        device.dir.path(),
        device.crypto.clone(),
        device.clock.clone(),
        false,
    );
    let payload = reopened.get_payload("canonical").await.unwrap().unwrap();
    assert_eq!(payload.content, "recaptured text");
    assert_eq!(
        reopened.get_quick_slots().await.unwrap(),
        [slot(2, "canonical")]
    );
}

// "keeps the same-ID slot instead of stealing a cross-ID duplicate slot"
#[tokio::test]
async fn store_recapture_keeps_the_same_id_slot_instead_of_stealing_a_duplicate_slot() {
    let device = Harness::deduplicating().await;
    let duplicate = ClipboardItem {
        language: Some("python".into()),
        custom_category: Some("other".into()),
        exclusive_category: Some("other".into()),
        source_context: Some(SourceContext {
            domain: "other.example".into(),
            page_title: "Duplicate".into(),
            favicon_url: None,
        }),
        ..text("duplicate", "different content", 1.0)
    };
    device
        .store
        .transact(vec![
            HistoryCommand::Put(canonical()),
            HistoryCommand::AssignQuickSlot {
                slot: 2,
                item_id: "canonical".into(),
                replace: false,
            },
            HistoryCommand::Put(duplicate),
            HistoryCommand::AssignQuickSlot {
                slot: 4,
                item_id: "duplicate".into(),
                replace: false,
            },
        ])
        .await
        .unwrap();
    let commit = device
        .store
        .transact(vec![HistoryCommand::Put(text(
            "canonical",
            "different content",
            3.0,
        ))])
        .await
        .unwrap();

    assert_eq!(
        device.store.get_quick_slots().await.unwrap(),
        [slot(2, "canonical")]
    );
    let entries = device.store.get_catalog().await.unwrap().entries;
    let expected = canonical();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].id, "canonical");
    assert!(entries[0].is_pinned);
    assert_eq!(entries[0].language, expected.language);
    assert_eq!(entries[0].custom_category, expected.custom_category);
    assert_eq!(entries[0].source_context, expected.source_context);
    let slot_operations: Vec<(String, String)> = commit
        .operations
        .iter()
        .zip(kinds(&commit))
        .filter(|(_, kind)| kind.starts_with("slot-"))
        .map(|(operation, kind)| (kind, operation.target_id.clone()))
        .collect();
    assert_eq!(
        slot_operations,
        [("slot-remove".to_owned(), "4".to_owned())]
    );

    device.store.close().await.unwrap();
    let reopened = open_store(
        device.dir.path(),
        device.crypto.clone(),
        device.clock.clone(),
        true,
    );
    let payload = reopened.get_payload("canonical").await.unwrap().unwrap();
    assert_eq!(payload.content, "different content");
    assert!(reopened.get_payload("duplicate").await.unwrap().is_none());

    let replica_dir = TempDir::new().unwrap();
    let replica = replica(&replica_dir);
    let all = reopened
        .export_operations(RevisionVector::default(), None)
        .await
        .unwrap();
    replica.apply_operations(all).await.unwrap();
    assert_eq!(
        replica.get_catalog().await.unwrap().entries,
        reopened.get_catalog().await.unwrap().entries
    );
    assert_eq!(
        replica.get_quick_slots().await.unwrap(),
        [slot(2, "canonical")]
    );
}

#[tokio::test]
async fn prefetches_the_link_preview_of_each_committed_clip_once() {
    let harness = Harness::plain().await;
    let url = "https://example.org/a";
    harness
        .capture
        .capture(clip("x", ClipboardType::Link, url, 1.0))
        .await
        .unwrap();
    let first = harness
        .crypto
        .clip_id(ClipboardType::Link, url)
        .await
        .unwrap();
    assert_eq!(
        harness.previews.wait_for_prefetches(1).await,
        std::slice::from_ref(&first)
    );

    harness
        .capture
        .capture(clip("y", ClipboardType::Link, "https://example.org/b", 2.0))
        .await
        .unwrap();
    let second = harness
        .crypto
        .clip_id(ClipboardType::Link, "https://example.org/b")
        .await
        .unwrap();
    assert_eq!(
        harness.previews.wait_for_prefetches(2).await,
        [first, second]
    );
}

#[tokio::test(start_paused = true)]
async fn queues_captured_images_for_ocr_only_when_enabled_and_not_yet_recognized() {
    let harness = Harness::plain().await;
    let shot = clip("x", ClipboardType::Image, &image_url(b"shot-1"), 1.0);
    harness.capture.capture(shot.clone()).await.unwrap();
    harness.engine.wait_for_calls(1).await;
    assert_eq!(harness.engine.call(0).0, b"shot-1");
    harness.engine.resolve(0, "Fattura 42");
    tokio::time::sleep(Duration::from_secs(1)).await;
    let id = harness
        .crypto
        .clip_id(ClipboardType::Image, &shot.content)
        .await
        .unwrap();
    let entries = harness.store.get_catalog().await.unwrap().entries;
    assert_eq!(entries[0].ocr_text.as_deref(), Some("Fattura 42"));

    harness.capture.capture(shot).await.unwrap();
    harness
        .capture
        .capture(text("t", "plain text", 2.0))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(
        harness.engine.call_count(),
        1,
        "recognized images and text are not queued: {id}"
    );

    harness
        .store
        .transact(vec![HistoryCommand::UpdateSettings(
            json!({ "ocrEnabled": false }),
        )])
        .await
        .unwrap();
    harness
        .capture
        .capture(clip("z", ClipboardType::Image, &image_url(b"shot-2"), 3.0))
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
async fn applies_remote_operations_and_announces_what_changed() {
    let harness = Harness::plain().await;
    let phone_dir = TempDir::new().unwrap();
    let phone = open_store_as(
        "phone",
        phone_dir.path(),
        plain_crypto(),
        Arc::new(FixedClock::new(NOW)),
        false,
    );
    let added = phone
        .transact(vec![HistoryCommand::Put(text(
            "remote",
            "from the phone",
            1.0,
        ))])
        .await
        .unwrap();

    harness
        .capture
        .apply_remote_operations(added.operations.clone())
        .await
        .unwrap();
    assert_eq!(harness.catalog_ids().await, ["remote"]);
    let events = harness.events.drain();
    assert!(
        matches!(events.as_slice(), [DesktopEvent::HistoryInvalidated { .. }]),
        "{events:?}"
    );
    assert_eq!(harness.previews.wait_for_prefetches(1).await, ["remote"]);
    assert_eq!(
        harness.previews.cleared(),
        1,
        "link previews are off: the cache is dropped"
    );

    // Operations that are already applied change nothing and announce nothing.
    harness
        .capture
        .apply_remote_operations(added.operations)
        .await
        .unwrap();
    assert!(harness.events.drain().is_empty());
    assert_eq!(harness.previews.cleared(), 1);

    harness
        .store
        .transact(vec![HistoryCommand::UpdateSettings(
            json!({ "linkPreviews": true }),
        )])
        .await
        .unwrap();
    let assigned = phone
        .transact(vec![HistoryCommand::AssignQuickSlot {
            slot: 3,
            item_id: "remote".into(),
            replace: false,
        }])
        .await
        .unwrap();
    harness
        .capture
        .apply_remote_operations(assigned.operations)
        .await
        .unwrap();
    assert!(
        harness
            .events
            .drain()
            .contains(&DesktopEvent::QuickArmoryInvalidated)
    );
    assert_eq!(
        harness.previews.cleared(),
        1,
        "link previews are on: the cache stays"
    );
}

#[tokio::test(start_paused = true)]
async fn a_remote_ocr_opt_out_stops_the_running_recognition() {
    let harness = Harness::plain().await;
    harness
        .capture
        .capture(clip("x", ClipboardType::Image, &image_url(b"shot"), 1.0))
        .await
        .unwrap();
    harness.engine.wait_for_calls(1).await;

    let phone_dir = TempDir::new().unwrap();
    let phone = open_store_as(
        "phone",
        phone_dir.path(),
        plain_crypto(),
        Arc::new(FixedClock::new(NOW)),
        false,
    );
    let opt_out = phone
        .transact(vec![HistoryCommand::UpdateSettings(
            json!({ "ocrEnabled": false }),
        )])
        .await
        .unwrap();
    harness
        .capture
        .apply_remote_operations(opt_out.operations)
        .await
        .unwrap();
    assert!(
        !harness
            .store
            .get_shared_settings()
            .await
            .unwrap()
            .ocr_enabled
    );
    tokio::time::sleep(Duration::from_millis(1)).await;
    assert_eq!(harness.engine.cancelled(), 1);
}
