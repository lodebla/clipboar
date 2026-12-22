//! The overlay component's wiring: the "$surface dismissal focus hand-back" cases, tray-first
//! startup and Settings request memory of `app-runtime.test.ts`, and the
//! `overlay-toggle.test.ts` timing rules through the manager.
use crate::controllers::OverlayController;
use crate::dto::OverlaySurface;
use crate::ports::{WindowEvent, WindowHandle};
use crate::testing::{FakeWindow, Harness, WindowKind, diagnostic_events, settle};
use desktop_contracts::DesktopError;
use desktop_platform::paste::OverlaySource;
use std::sync::Arc;

const SURFACES: [OverlaySource; 2] = [OverlaySource::Tooltip, OverlaySource::QuickArmory];

fn kind(source: OverlaySource) -> WindowKind {
    match source {
        OverlaySource::Tooltip => WindowKind::Tooltip,
        OverlaySource::QuickArmory => WindowKind::Armory,
    }
}

/// The calls the TS test's fake window and adapter logged (the Armory's extra opacity
/// calls and the focus calls are not part of the oracle's order).
fn relevant(entries: Vec<String>) -> Vec<String> {
    entries
        .into_iter()
        .filter(|entry| {
            matches!(
                entry.as_str(),
                "minimize" | "hide" | "restore" | "set-bounds" | "show" | "reactivate"
            )
        })
        .collect()
}

fn names(expected: &[&str]) -> Vec<String> {
    expected.iter().map(|name| (*name).to_owned()).collect()
}

async fn dismiss_by_renderer(harness: &Harness, source: OverlaySource) {
    match source {
        OverlaySource::Tooltip => harness.overlays.hide_tooltip().await.unwrap(),
        OverlaySource::QuickArmory => harness.overlays.hide_armory().await.unwrap(),
    }
}

/// Starts the overlays and opens `source` (with or without a captured target).
async fn started(source: OverlaySource, has_lease: bool) -> (Harness, Arc<FakeWindow>) {
    let harness = Harness::new();
    if !has_lease {
        harness.adapter.set_lease(None);
    }
    harness.start_overlays();
    let window = harness.windows.latest(kind(source)).expect("overlay window");
    harness.overlays.open(source).await;
    assert!(window.is_visible());
    assert!(window.is_focused());
    harness.log.take();
    (harness, window)
}

#[tokio::test(start_paused = true)]
async fn returns_focus_without_a_lease_on_renderer_and_shortcut_dismissal_and_restores_only_on_explicit_reopen()
 {
    for source in SURFACES {
        for entry in ["renderer", "shortcut"] {
            let (harness, window) = started(source, false).await;
            if entry == "renderer" {
                dismiss_by_renderer(&harness, source).await;
            } else {
                harness.overlays.toggle_at(source, 1_000_000).await.unwrap();
            }

            assert_eq!(relevant(harness.log.entries()), names(&["minimize", "hide"]));
            assert!(!window.is_visible());
            assert!(window.is_minimized());
            assert!(harness.adapter.reactivations().is_empty());
            assert_eq!(window.count("restore"), 0);

            harness.overlays.open(source).await;
            assert_eq!(
                relevant(harness.log.entries()),
                names(&["minimize", "hide", "restore", "set-bounds", "show"])
            );
            assert!(window.is_visible());
            assert!(!window.is_minimized());
        }
    }
}

#[tokio::test(start_paused = true)]
async fn keeps_the_captured_target_hand_back_without_minimizing_or_restoring_the_overlay() {
    for source in SURFACES {
        let (harness, window) = started(source, true).await;

        dismiss_by_renderer(&harness, source).await;

        assert_eq!(relevant(harness.log.entries()), names(&["hide", "reactivate"]));
        assert_eq!(harness.adapter.reactivations(), vec!["0x1".to_owned()]);
        assert_eq!(window.count("minimize"), 0);
        assert_eq!(window.count("restore"), 0);
    }
}

#[tokio::test(start_paused = true)]
async fn only_hides_a_non_focused_overlay() {
    for source in SURFACES {
        for has_lease in [false, true] {
            let (harness, window) = started(source, has_lease).await;
            window.set_focused(false);

            dismiss_by_renderer(&harness, source).await;

            assert_eq!(relevant(harness.log.entries()), names(&["hide"]));
            assert!(harness.adapter.reactivations().is_empty());
            assert_eq!(window.count("minimize"), 0);
            assert_eq!(window.count("restore"), 0);
        }
    }
}

#[tokio::test(start_paused = true)]
async fn only_hides_on_blur() {
    for source in SURFACES {
        for has_lease in [false, true] {
            let (harness, window) = started(source, has_lease).await;

            window.set_focused(false);
            window.emit(WindowEvent::Blur);
            settle().await;

            assert!(!window.is_visible());
            assert_eq!(relevant(harness.log.entries()), names(&["hide"]));
            assert!(harness.adapter.reactivations().is_empty());
            assert_eq!(window.count("minimize"), 0);
            assert_eq!(window.count("restore"), 0);
        }
    }
}

#[tokio::test(start_paused = true)]
async fn starts_tray_first_with_only_hidden_windows_and_a_prepared_settings_window() {
    let harness = Harness::new();

    harness.start_overlays();

    for kind in [WindowKind::Tooltip, WindowKind::Armory, WindowKind::Settings] {
        assert_eq!(harness.windows.attempts(kind), 1, "{kind:?}");
        let window = harness.windows.latest(kind).expect("window");
        assert_eq!(window.count("show"), 0, "{kind:?}");
        assert!(!window.is_visible(), "{kind:?}");
    }
    assert_eq!(harness.shell.focus_listener_count(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_settings_request_before_start_is_remembered_and_a_second_launch_focuses_the_same_window()
 {
    let harness = Harness::new();

    harness.overlays.request_settings();
    assert_eq!(harness.windows.attempts(WindowKind::Settings), 0);
    harness.overlays.start().unwrap();
    assert_eq!(harness.windows.attempts(WindowKind::Settings), 1);
    let settings = harness.windows.latest(WindowKind::Settings).expect("settings window");
    settings.emit(WindowEvent::ReadyToShow);
    assert_eq!(settings.count("show"), 1);
    assert_eq!(settings.count("focus"), 1);

    // A second launch focuses the same window instead of opening another.
    harness.overlays.request_settings();
    assert_eq!(settings.count("focus"), 2);
    assert_eq!(harness.windows.attempts(WindowKind::Settings), 1);
}

#[tokio::test(start_paused = true)]
async fn the_shortcut_toggle_opens_a_hidden_overlay_and_dismisses_a_visible_one() {
    for source in SURFACES {
        let harness = Harness::new();
        harness.start_overlays();
        let window = harness.windows.latest(kind(source)).expect("overlay window");

        harness.overlays.toggle_at(source, 1_000).await.unwrap();
        assert!(window.is_visible());

        harness.overlays.toggle_at(source, 5_000).await.unwrap();
        assert!(!window.is_visible());
    }
}

#[tokio::test(start_paused = true)]
async fn a_second_press_within_500_ms_of_an_opening_press_cancels_the_open() {
    let harness = Harness::new();
    harness.start_overlays();
    let window = harness.windows.latest(WindowKind::Tooltip).expect("tooltip window");

    let (first, second) = tokio::join!(
        harness.overlays.toggle_at(OverlaySource::Tooltip, 1_000),
        harness.overlays.toggle_at(OverlaySource::Tooltip, 1_400),
    );
    first.unwrap();
    second.unwrap();

    assert!(!window.is_visible());
}

#[tokio::test(start_paused = true)]
async fn a_second_press_after_500_ms_is_ignored() {
    let harness = Harness::new();
    harness.start_overlays();
    let window = harness.windows.latest(WindowKind::Tooltip).expect("tooltip window");

    let (first, second) = tokio::join!(
        harness.overlays.toggle_at(OverlaySource::Tooltip, 1_000),
        harness.overlays.toggle_at(OverlaySource::Tooltip, 1_600),
    );
    first.unwrap();
    second.unwrap();

    assert!(window.is_visible());
}

#[tokio::test(start_paused = true)]
async fn opening_and_dismissing_announce_the_overlay_state_with_a_bounded_target_label() {
    let harness = Harness::new();
    harness.start_overlays();

    harness.overlays.open(OverlaySource::Tooltip).await;
    settle().await;
    let state = harness.overlays.overlay_state(OverlaySurface::Tooltip);
    assert!(state.visible);
    let target = state.target.expect("captured target summary");
    assert_eq!(target.label, "notepad.exe");
    assert_eq!(target.adapter, "window-keystroke");
    assert!(harness.events.overlay_states().last().expect("announced").visible);

    harness.overlays.hide_tooltip().await.unwrap();
    settle().await;
    assert!(!harness.events.overlay_states().last().expect("announced").visible);
}

#[tokio::test(start_paused = true)]
async fn opening_the_armory_closes_the_tooltip() {
    let harness = Harness::new();
    harness.start_overlays();
    let tooltip = harness.windows.latest(WindowKind::Tooltip).expect("tooltip window");
    let armory = harness.windows.latest(WindowKind::Armory).expect("armory window");

    harness.overlays.open(OverlaySource::Tooltip).await;
    harness.overlays.open(OverlaySource::QuickArmory).await;

    assert!(!tooltip.is_visible());
    assert!(armory.is_visible());
}

#[tokio::test(start_paused = true)]
async fn an_overlay_that_fails_to_open_is_a_diagnostic_not_an_error() {
    let harness = Harness::new();
    harness.start_overlays();
    let tooltip = harness.windows.latest(WindowKind::Tooltip).expect("tooltip window");
    tooltip.set_destroyed(true);
    harness.windows.script_failure(
        WindowKind::Tooltip,
        DesktopError::new("WINDOW_CREATE_FAILED", "boom"),
    );

    harness.overlays.open(OverlaySource::Tooltip).await;

    let events = diagnostic_events(&harness.hub).await;
    assert!(events.iter().any(|event| event["code"] == "OVERLAY_TOOLTIP_OPEN_FAILED"));
}

#[tokio::test(start_paused = true)]
async fn stop_destroys_every_window_and_later_opens_show_nothing() {
    let harness = Harness::new();
    harness.start_overlays();

    harness.overlays.stop();
    harness.overlays.open(OverlaySource::Tooltip).await;

    for kind in [WindowKind::Tooltip, WindowKind::Armory, WindowKind::Settings] {
        let window = harness.windows.latest(kind).expect("window");
        assert_eq!(window.count("destroy"), 1, "{kind:?}");
        assert_eq!(window.count("show"), 0, "{kind:?}");
    }
}
