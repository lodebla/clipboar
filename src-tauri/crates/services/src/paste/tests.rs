//! Ports `tests/unit/shared/quick-paste.test.ts` and covers the paste glue: the diagnostics
//! recording controller, quick paste and the direct-paste probe.
use super::*;
use crate::controllers::PasteController;
use crate::deps::DirectPasteProbe;
use crate::testing::{Harness, diagnostic_events, settle};
use desktop_contracts::{CopyItemsRequest, PasteExecuteRequest, QuickSlot};

fn history() -> Vec<QuickPasteCandidate> {
    [("pinned", 1.0), ("newest", 3.0), ("second", 2.0)]
        .into_iter()
        .map(|(id, timestamp)| QuickPasteCandidate {
            id: id.to_owned(),
            timestamp,
        })
        .collect()
}

fn resolved(slots: &[QuickSlot], index: u8) -> Option<String> {
    resolve_quick_paste_item(&history(), slots, index).map(|item| item.id.clone())
}

fn slot(slot: u8, item_id: &str) -> QuickSlot {
    QuickSlot {
        slot,
        item_id: item_id.to_owned(),
    }
}

#[test]
fn uses_capture_recency_independent_of_pinned_display_ordering() {
    assert_eq!(resolved(&[], 1).as_deref(), Some("newest"));
    assert_eq!(resolved(&[], 2).as_deref(), Some("second"));
    assert_eq!(resolved(&[], 3).as_deref(), Some("pinned"));
    assert_eq!(history()[0].id, "pinned");
}

#[test]
fn uses_assignments_exclusively_leaving_empty_and_stale_slots_empty() {
    let slots = [slot(2, "pinned")];
    assert_eq!(resolved(&slots, 2).as_deref(), Some("pinned"));
    assert_eq!(resolved(&slots, 1), None);
    assert_eq!(resolved(&[slot(1, "gone")], 1), None);
}

// TS also probes the non-integer index 1.5; a `u8` index cannot express it.
#[test]
fn returns_nothing_for_short_history_or_invalid_indexes() {
    for index in [0, 4, 9, 10] {
        assert_eq!(resolved(&[], index), None, "index {index}");
    }
}

#[test]
fn timestamp_ties_keep_the_supplied_order() {
    let tied = vec![
        QuickPasteCandidate {
            id: "first".into(),
            timestamp: 5.0,
        },
        QuickPasteCandidate {
            id: "second".into(),
            timestamp: 5.0,
        },
    ];
    assert_eq!(resolve_quick_paste_item(&tied, &[], 1).unwrap().id, "first");
    assert_eq!(resolve_quick_paste_item(&tied, &[], 2).unwrap().id, "second");
}

#[tokio::test(start_paused = true)]
async fn quick_paste_pastes_the_selected_item_and_selects_nothing_for_an_empty_slot() {
    let harness = Harness::new();
    harness.start_overlays();
    harness.history.add_text("older", "older text", 10.0);
    harness.history.add_text("newest", "newest text", 30.0);

    let pasted = harness.paste.quick_paste(1).await.unwrap().expect("a result");
    assert_eq!(pasted.status, "confirmed");
    assert_eq!(harness.clipboard.written_contents(), vec!["newest text".to_owned()]);
    assert_eq!(harness.adapter.injections(), vec!["0x1".to_owned()]);

    assert!(harness.paste.quick_paste(3).await.unwrap().is_none());
}

#[tokio::test(start_paused = true)]
async fn quick_paste_honours_quick_slot_assignments() {
    let harness = Harness::new();
    harness.start_overlays();
    harness.history.add_text("a", "text a", 10.0);
    harness.history.add_text("b", "text b", 20.0);
    harness.history.set_slots(vec![slot(1, "a")]);

    harness.paste.quick_paste(1).await.unwrap();
    assert_eq!(harness.clipboard.written_contents(), vec!["text a".to_owned()]);
    assert!(harness.paste.quick_paste(2).await.unwrap().is_none());
}

#[tokio::test(start_paused = true)]
async fn the_controller_records_every_outcome_as_a_redacted_diagnostic() {
    let harness = Harness::new();
    harness.start_overlays();
    harness.history.add_text("clip", "secret clipboard text", 10.0);
    harness.overlays.open(desktop_platform::paste::OverlaySource::Tooltip).await;
    let controller = harness.paste.controller();

    let pasted = controller
        .paste(PasteExecuteRequest {
            item_id: "clip".into(),
            source: "tooltip".into(),
        })
        .await
        .unwrap();
    let copied = controller
        .copy(PasteExecuteRequest {
            item_id: "clip".into(),
            source: "tooltip".into(),
        })
        .await
        .unwrap();
    let bulk = controller
        .copy_items(CopyItemsRequest {
            item_ids: vec!["clip".into()],
            source: "tooltip".into(),
            separator: None,
        })
        .await
        .unwrap();
    settle().await;

    assert_eq!(pasted.status, "confirmed");
    assert!(copied.copied && !copied.injected);
    assert!(bulk.copied);
    let events = diagnostic_events(&harness.hub).await;
    let codes: Vec<&str> = events
        .iter()
        .filter_map(|event| event["code"].as_str())
        .collect();
    assert!(codes.contains(&"paste"));
    assert!(codes.contains(&"copy"));
    assert!(codes.contains(&"copy-items"));
    assert!(!serde_json::to_string(&events).unwrap().contains("secret clipboard text"));
}

#[tokio::test(start_paused = true)]
async fn the_controller_rejects_an_unknown_source() {
    let harness = Harness::new();
    let error = harness
        .paste
        .controller()
        .paste(PasteExecuteRequest {
            item_id: "clip".into(),
            source: "settings".into(),
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, "INVALID_PASTE_SOURCE");
}

#[tokio::test(start_paused = true)]
async fn a_locked_profile_surfaces_as_a_permission_denied_paste_not_an_error() {
    let harness = Harness::new();
    harness.start_overlays();
    harness.history.add_text("clip", "text", 10.0);
    harness.history.set_locked(true);
    harness.overlays.open(desktop_platform::paste::OverlaySource::Tooltip).await;

    let result = harness
        .paste
        .controller()
        .paste(PasteExecuteRequest {
            item_id: "clip".into(),
            source: "tooltip".into(),
        })
        .await
        .unwrap();

    assert_eq!(result.status, "permission-denied");
    assert!(harness.clipboard.written_contents().is_empty());
}

#[tokio::test(start_paused = true)]
async fn the_direct_paste_probe_reports_the_installed_adapter_kind() {
    let harness = Harness::new();
    assert!(harness.paste.direct_paste_available().await);
}

#[tokio::test(start_paused = true)]
async fn paste_settings_come_from_the_surface_settings() {
    use desktop_platform::paste::PasteRepository;
    let harness = Harness::new();
    harness.settings.edit(|s| {
        s.paste_delay_ms = 250.0;
        s.auto_paste_enabled = false;
        s.armory_retain_confirmed_item_in_clipboard = false;
    });
    let repository = StorePasteRepository::new(
        harness.settings.clone(),
        harness.history.clone(),
    );

    let settings = repository.settings().await.unwrap();

    assert_eq!(settings.delay_ms, 250);
    assert!(!settings.auto_paste);
    assert!(!settings.retain_armory_item);
}
