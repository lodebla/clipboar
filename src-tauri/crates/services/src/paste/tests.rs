//! Ports `tests/unit/shared/quick-paste.test.ts` and covers the paste glue: the diagnostics
//! recording controller, quick paste, the direct-paste probe and the notice of a failed paste.
use super::*;
use crate::controllers::PasteController;
use crate::deps::DirectPasteProbe;
use crate::testing::{Harness, diagnostic_events, settle};
use desktop_contracts::{CopyItemsRequest, PasteExecuteRequest, PasteResult, QuickSlot};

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
        harness.hub.clone(),
    );

    let settings = repository.settings().await.unwrap();

    assert_eq!(settings.delay_ms, 250);
    assert!(!settings.auto_paste);
    assert!(!settings.retain_armory_item);
}

fn paste_request(item_id: &str, source: &str) -> PasteExecuteRequest {
    PasteExecuteRequest {
        item_id: item_id.into(),
        source: source.into(),
    }
}

/// The `PASTE_NOTICE` diagnostic, recorded once the notification raised off the paste reply
/// has run on the blocking pool; `None` if none appears within `attempts` short real waits.
async fn notice_event(harness: &Harness, attempts: u32) -> Option<serde_json::Value> {
    for _ in 0..attempts {
        let events = diagnostic_events(&harness.hub).await;
        if let Some(event) = events.into_iter().find(|event| event["code"] == "PASTE_NOTICE") {
            return Some(event);
        }
        tokio::task::yield_now().await;
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    None
}

#[tokio::test(start_paused = true)]
async fn a_target_closed_before_the_paste_is_notified_with_the_clip_left_on_the_clipboard() {
    let harness = Harness::new();
    harness.start_overlays();
    harness.history.add_text("clip", "stale text", 10.0);
    harness.overlays.open(desktop_platform::paste::OverlaySource::Tooltip).await;
    harness.adapter.set_valid(false);

    let result = harness.paste.controller().paste(paste_request("clip", "tooltip")).await.unwrap();

    assert_eq!(result.status, "target-stale");
    assert!(result.copied && !result.injected);
    assert_eq!(harness.clipboard.written_contents(), vec!["stale text".to_owned()]);
    assert!(harness.adapter.injections().is_empty());
    let notice = notice_event(&harness, 1_000).await.expect("a notice diagnostic");
    assert_eq!(
        harness.shell.notices(),
        vec!["La destinazione non è più disponibile: la clip è negli appunti, incolla con Ctrl+V.".to_owned()]
    );
    assert_eq!(notice["surface"].as_str(), Some("tooltip"));
    assert_eq!(notice["ok"].as_bool(), Some(true));
    assert_eq!(notice["diagnosticCode"].as_str(), Some("target.stale"));
}

#[tokio::test(start_paused = true)]
async fn a_refused_reactivation_from_quick_armory_is_notified() {
    let harness = Harness::new();
    harness.start_overlays();
    harness.history.add_text("clip", "armory text", 10.0);
    harness.overlays.open(desktop_platform::paste::OverlaySource::QuickArmory).await;
    harness.adapter.set_reactivation_succeeds(false);

    let result = harness.paste.controller().paste(paste_request("clip", "quick-armory")).await.unwrap();

    assert_eq!(result.status, "permission-denied");
    assert_eq!(result.diagnostic_code.as_deref(), Some("target.reactivation-failed"));
    assert!(harness.adapter.injections().is_empty());
    assert!(notice_event(&harness, 1_000).await.is_some());
    assert_eq!(
        harness.shell.notices(),
        vec!["Incolla non consentito: la clip è negli appunti, incolla con Ctrl+V.".to_owned()]
    );
}

#[tokio::test(start_paused = true)]
async fn a_successful_paste_is_not_notified() {
    let harness = Harness::new();
    harness.start_overlays();
    harness.history.add_text("clip", "text", 10.0);
    harness.overlays.open(desktop_platform::paste::OverlaySource::Tooltip).await;

    let pasted = harness.paste.controller().paste(paste_request("clip", "tooltip")).await.unwrap();

    assert_eq!(pasted.status, "confirmed");
    assert!(notice_event(&harness, 25).await.is_none());
    assert!(harness.shell.notices().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_refusal_the_open_tooltip_shows_itself_is_not_notified() {
    let harness = Harness::new();
    harness.start_overlays();
    harness.history.add_text("clip", "text", 10.0);
    harness.history.set_locked(true);
    harness.overlays.open(desktop_platform::paste::OverlaySource::Tooltip).await;

    // Refused before the Tooltip hides: the Tooltip, still on screen, shows the message.
    let locked = harness.paste.controller().paste(paste_request("clip", "tooltip")).await.unwrap();

    assert_eq!(locked.status, "permission-denied");
    assert!(notice_event(&harness, 25).await.is_none());
    assert!(harness.shell.notices().is_empty());
}

#[test]
fn only_a_paste_that_did_not_go_through_has_a_notice() {
    let outcome = |status: &str, copied: bool, diagnostic: Option<&str>| PasteResult {
        status: status.into(),
        copied,
        injected: matches!(status, "confirmed" | "injected-unverified"),
        adapter: "window-keystroke".into(),
        diagnostic_code: diagnostic.map(str::to_owned),
    };
    assert_eq!(paste_notice(&outcome("confirmed", true, None)), None);
    assert_eq!(paste_notice(&outcome("injected-unverified", true, None)), None);
    assert_eq!(paste_notice(&outcome("unsupported", false, Some("paste.busy"))), None);
    assert_eq!(
        paste_notice(&outcome("copied-only", true, Some("paste.injection-failed"))),
        Some("Copiato negli appunti: premi Ctrl+V nella destinazione.")
    );
    assert_eq!(
        paste_notice(&outcome("permission-denied", false, Some("payload.unavailable"))),
        Some("Clip non disponibile: sblocca il profilo e riprova.")
    );
    assert_eq!(
        paste_notice(&outcome("permission-denied", false, Some("clipboard.stage-failed"))),
        Some("Appunti in uso da un'altra app: riprova.")
    );
    assert_eq!(
        paste_notice(&outcome("permission-denied", false, Some("clipboard.snapshot-failed"))),
        Some("Appunti in uso da un'altra app: riprova.")
    );
    assert_eq!(
        paste_notice(&outcome("unsupported", false, Some("payload.missing"))),
        Some("Impossibile incollare questa clip.")
    );
}

fn ranked_ids(harness: &Harness, surface: crate::dto::OverlaySurface) -> Vec<String> {
    harness.overlays.overlay_state(surface).target.unwrap().suggested_ids
}

#[tokio::test(start_paused = true)]
async fn paste_ranking_learns_from_injected_choices_and_publishes_both_overlay_paths() {
    use crate::{deps::SettingsView, dto::OverlaySurface};
    use desktop_contracts::{Channel, DesktopEvent, ipc::parse_event};
    use desktop_platform::paste::{InjectionResult, OverlaySource};
    use serde_json::json;

    let harness = Harness::new();
    harness.start_overlays();
    let _settings = harness.overlays.track_suggestions(harness.settings.as_ref());
    harness
        .settings
        .update_desktop(json!({"contextualRanking": true}))
        .await
        .unwrap();
    harness.history.add_text("clip", "synthetic", 10.0);
    harness.overlays.open(OverlaySource::Tooltip).await;
    let controller = harness.paste.controller();
    let request = || paste_request("clip", "tooltip");
    assert!(controller.copy(request()).await.unwrap().copied);
    harness.adapter.set_injection(InjectionResult::Failed);
    assert!(!controller.paste(request()).await.unwrap().injected);
    harness.adapter.set_injection(InjectionResult::Unverified);
    harness.adapter.set_valid(false);
    assert_eq!(
        controller.paste(request()).await.unwrap().status,
        "target-stale"
    );
    harness.adapter.set_valid(true);
    assert!(
        controller
            .paste_items(CopyItemsRequest {
                item_ids: vec!["clip".into()],
                source: "tooltip".into(),
                separator: None,
            })
            .await
            .unwrap()
            .injected
    );
    assert!(
        harness
            .paste
            .quick_paste(1)
            .await
            .unwrap()
            .unwrap()
            .injected
    );
    harness.overlays.open(OverlaySource::Tooltip).await;
    assert!(ranked_ids(&harness, OverlaySurface::Tooltip).is_empty());
    assert!(controller.paste(request()).await.unwrap().injected);
    assert!(
        !harness
            .overlays
            .overlay_state(OverlaySurface::Tooltip)
            .visible
    );
    assert!(ranked_ids(&harness, OverlaySurface::Tooltip).is_empty());

    harness.overlays.open(OverlaySource::QuickArmory).await;
    let state = harness.overlays.overlay_state(OverlaySurface::QuickArmory);
    let response = Channel::OverlayGetState
        .parse_response(Some(&json!(state)))
        .unwrap()
        .unwrap();
    assert_eq!(response["target"]["suggestedIds"], json!(["clip"]));
    let event = harness
        .events
        .events()
        .into_iter()
        .rev()
        .find(|event| matches!(event, DesktopEvent::OverlayStateChanged { state } if state.visible))
        .unwrap();
    let event = parse_event("overlay-state:changed", &json!(event)).unwrap();
    assert_eq!(event["state"]["target"]["suggestedIds"], json!(["clip"]));

    for patch in [json!({"watcherPaused": true}), json!({"autoPasteEnabled": false})] {
        harness.settings.update_desktop(patch).await.unwrap();
        assert!(ranked_ids(&harness, OverlaySurface::QuickArmory).is_empty());
        assert!(matches!(
            harness.events.events().last(),
            Some(DesktopEvent::OverlayStateChanged { state })
                if state.visible && state.target.as_ref().unwrap().suggested_ids.is_empty()
        ));
        harness
            .settings
            .update_desktop(json!({"watcherPaused": false, "autoPasteEnabled": true}))
            .await
            .unwrap();
        assert_eq!(ranked_ids(&harness, OverlaySurface::QuickArmory), ["clip"]);
    }
    for enabled in [false, true] {
        harness
            .settings
            .update_desktop(json!({"contextualRanking": enabled}))
            .await
            .unwrap();
        assert!(ranked_ids(&harness, OverlaySurface::QuickArmory).is_empty());
    }
    for _ in 0..2 {
        harness.paste.quick_paste(1).await.unwrap().unwrap();
    }
    harness.overlays.open(OverlaySource::QuickArmory).await;
    assert_eq!(ranked_ids(&harness, OverlaySurface::QuickArmory), ["clip"]);
    harness
        .settings
        .update_desktop(json!({"ignoredApps": [r"C:\Apps\NOTEPAD.EXE"]}))
        .await
        .unwrap();
    assert!(ranked_ids(&harness, OverlaySurface::QuickArmory).is_empty());
}

#[tokio::test(start_paused = true)]
async fn paste_ranking_is_ready_when_armory_reopens_during_clipboard_restore() {
    use desktop_platform::paste::OverlaySource;
    use tokio::time::{Duration, advance};

    let harness = Harness::new();
    harness.start_overlays();
    harness.settings.edit(|settings| {
        settings.contextual_ranking = true;
        settings.armory_retain_confirmed_item_in_clipboard = false;
        settings.paste_delay_ms = 10.0;
    });
    harness.hub.ranking.configure(&harness.settings.current());
    harness.history.add_text("usual", "usual text", 10.0);
    harness.history.add_text("latest", "latest text", 20.0);
    let runtime = harness.paste.runtime().clone();
    let source = OverlaySource::QuickArmory;
    harness.overlays.open(source).await;
    assert!(runtime.copy("latest", source).await.copied);
    assert!(runtime.paste("usual", source).await.injected);
    harness.overlays.open(source).await;
    let second = tokio::spawn(async move { runtime.paste("usual", source).await });
    settle().await;
    advance(Duration::from_millis(20)).await;
    settle().await;
    assert_eq!(harness.adapter.injections(), ["0x1", "0x1"]);
    assert!(!second.is_finished());

    harness.overlays.open(source).await;
    let opening = harness.events.overlay_states().pop().unwrap();
    assert!(opening.visible);
    assert_eq!(opening.surface, "quick-armory");
    assert_eq!(opening.target.unwrap().suggested_ids, ["usual"]);
    assert!(second.await.unwrap().injected);
    assert_eq!(harness.clipboard.written_contents().last().unwrap(), "latest text");
}

#[tokio::test(start_paused = true)]
async fn paste_ranking_uses_the_captured_target_and_drops_in_flight_learning_on_lock() {
    use crate::{dto::OverlaySurface, testing::scripted_lease};
    use desktop_platform::paste::OverlaySource;

    let harness = Harness::new();
    harness.start_overlays();
    harness
        .settings
        .edit(|settings| settings.contextual_ranking = true);
    harness.hub.ranking.configure(&harness.settings.current());
    harness.history.add_text("clip", "synthetic", 10.0);
    harness.overlays.open(OverlaySource::Tooltip).await;

    let other = desktop_contracts::TargetLease {
        executable_name: Some("different.exe".into()),
        window_id: "0x2".into(),
        ..scripted_lease()
    };
    harness.adapter.set_lease(Some(other));
    let runtime = harness.paste.runtime().clone();
    assert!(runtime.paste("clip", OverlaySource::Tooltip).await.injected);
    assert!(runtime.paste("clip", OverlaySource::Tooltip).await.injected);
    harness.overlays.open(OverlaySource::Tooltip).await;
    assert!(ranked_ids(&harness, OverlaySurface::Tooltip).is_empty());
    harness.adapter.set_lease(Some(scripted_lease()));
    harness.overlays.open(OverlaySource::Tooltip).await;
    assert_eq!(ranked_ids(&harness, OverlaySurface::Tooltip), ["clip"]);

    let pending = tokio::spawn(async move { runtime.paste("clip", OverlaySource::Tooltip).await });
    settle().await;
    assert_eq!(harness.adapter.injections(), ["0x1", "0x1"]);
    assert!(!pending.is_finished());
    harness.hub.lock_state_changed(true);
    harness.hub.lock_state_changed(false);
    assert!(pending.await.unwrap().injected);

    assert!(
        harness
            .paste
            .quick_paste(1)
            .await
            .unwrap()
            .unwrap()
            .injected
    );
    harness.overlays.open(OverlaySource::Tooltip).await;
    assert!(ranked_ids(&harness, OverlaySurface::Tooltip).is_empty());
}
