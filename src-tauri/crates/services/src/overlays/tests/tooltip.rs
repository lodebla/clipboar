//! `createTooltipWindowController` (tooltip-window.test.ts, 15 cases, in file order).
use super::{DISPLAY1, DISPLAY2, lease, rect};
use crate::overlays::{TooltipWindowController, TooltipWindowDeps};
use crate::ports::{DisplayLayout, WindowEvent, WindowHandle};
use crate::testing::{
    FakeSettings, FakeWindow, FakeWindowFactory, WindowKind, display, layout, settle,
    two_display_layout,
};
use desktop_contracts::{DesktopRectangle, DesktopSurfaceSettings, TargetLease};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::runtime::Handle;

struct Fixture {
    windows: Arc<FakeWindowFactory>,
    window: Arc<FakeWindow>,
    settings: Arc<FakeSettings>,
    controller: TooltipWindowController,
}

fn controller(
    windows: &Arc<FakeWindowFactory>,
    settings: &Arc<FakeSettings>,
) -> TooltipWindowController {
    TooltipWindowController::new(TooltipWindowDeps {
        windows: windows.clone(),
        settings: settings.clone(),
        runtime: Handle::current(),
        on_hidden: None,
        bounds_save_delay: Duration::ZERO,
    })
}

fn fixture_with(
    change: impl FnOnce(&mut DesktopSurfaceSettings),
    displays: DisplayLayout,
) -> Fixture {
    let windows = FakeWindowFactory::new();
    windows.set_layout(displays);
    let window = FakeWindow::new();
    windows.script_window(WindowKind::Tooltip, &window);
    let settings = FakeSettings::new();
    settings.edit(change);
    let controller = controller(&windows, &settings);
    Fixture {
        windows,
        window,
        settings,
        controller,
    }
}

fn fixture() -> Fixture {
    fixture_with(|_| {}, two_display_layout())
}

fn saved(fixture: &Fixture, display: &str) -> Option<DesktopRectangle> {
    fixture
        .settings
        .current()
        .tooltip_bounds_by_display
        .get(display)
        .cloned()
}

fn position(names: &[&str], name: &str) -> usize {
    names
        .iter()
        .position(|candidate| *candidate == name)
        .unwrap_or(usize::MAX)
}

#[tokio::test(start_paused = true)]
async fn creates_one_hidden_window_and_positions_it_before_showing() {
    let f = fixture();
    f.controller.start().unwrap();
    f.controller.start().unwrap();
    assert_eq!(f.windows.attempts(WindowKind::Tooltip), 1);
    assert!(!f.window.is_visible());

    f.controller.show(Some(lease())).await.unwrap();
    assert_eq!(f.window.applied_bounds(), vec![rect(1200.0, 260.0, 720.0, 560.0)]);
    let names = f.window.call_names();
    assert!(position(&names, "set-bounds") < position(&names, "show"));
    assert!(f.window.is_visible());
    assert!(f.window.is_focused());

    f.controller.show(Some(lease())).await.unwrap();
    assert_eq!(f.windows.attempts(WindowKind::Tooltip), 1);
}

#[tokio::test(start_paused = true)]
async fn restores_a_hidden_minimized_window_only_when_ready_to_position_and_show_it() {
    let windows = FakeWindowFactory::new();
    let window = FakeWindow::new();
    window.set_minimized(true);
    windows.script_window(WindowKind::Tooltip, &window);
    let minimized_when_displays_read = Arc::new(Mutex::new(Vec::new()));
    {
        let window = window.clone();
        let seen = minimized_when_displays_read.clone();
        windows.set_displays_hook(move |_| {
            seen.lock().unwrap().push(window.is_minimized());
            two_display_layout()
        });
    }
    let controller = controller(&windows, &FakeSettings::new());
    assert!(!window.is_visible());
    assert!(window.is_minimized());
    assert_eq!(window.count("restore"), 0);

    controller.show(Some(lease())).await.unwrap();

    assert_eq!(window.count("restore"), 1);
    let names = window.call_names();
    assert!(position(&names, "restore") < position(&names, "set-bounds"));
    assert!(position(&names, "set-bounds") < position(&names, "show"));
    assert!(window.is_visible());
    assert!(!window.is_minimized());
    assert_eq!(*minimized_when_displays_read.lock().unwrap(), vec![false]);

    controller.show(Some(lease())).await.unwrap();
    assert_eq!(window.count("restore"), 1);
}

#[tokio::test(start_paused = true)]
async fn keeps_the_drag_source_visible_through_an_external_blur() {
    let f = fixture();
    f.windows.set_drag_active(true);
    f.controller.start().unwrap();
    f.controller.show(Some(lease())).await.unwrap();

    f.window.set_focused(false);
    f.window.emit(WindowEvent::Blur);
    settle().await;

    assert!(f.window.is_visible());
}

#[tokio::test(start_paused = true)]
async fn hides_on_blur_when_unpinned_and_stays_open_when_pinned() {
    let f = fixture();
    f.controller.start().unwrap();
    f.controller.show(Some(lease())).await.unwrap();

    f.settings.edit(|s| s.tooltip_pinned = true);
    f.window.set_focused(false);
    f.window.emit(WindowEvent::Blur);
    settle().await;
    assert!(f.window.is_visible());

    f.settings.edit(|s| s.tooltip_pinned = false);
    f.window.emit(WindowEvent::Blur);
    settle().await;
    assert!(!f.window.is_visible());
}

#[tokio::test(start_paused = true)]
async fn does_not_hide_on_a_stale_blur_once_focus_has_returned() {
    let f = fixture();
    f.controller.start().unwrap();
    f.controller.show(Some(lease())).await.unwrap();

    f.window.emit(WindowEvent::Blur);
    f.window.set_focused(true);
    settle().await;

    assert!(f.window.is_visible());
}

#[tokio::test(start_paused = true)]
async fn stores_user_move_resize_bounds_for_the_display_it_was_opened_on() {
    let f = fixture();
    f.controller.start().unwrap();
    f.controller.show(Some(lease())).await.unwrap();

    f.window.set_user_bounds(rect(50.0, 60.0, 800.0, 600.0));
    f.window.emit(WindowEvent::Resized);
    f.window.emit(WindowEvent::Moved);
    settle().await;

    assert_eq!(f.settings.patches().len(), 1);
    assert_eq!(saved(&f, DISPLAY2), Some(rect(50.0, 60.0, 800.0, 600.0)));
}

#[tokio::test(start_paused = true)]
async fn does_not_persist_the_bounds_it_applied_itself() {
    let f = fixture();
    f.controller.start().unwrap();
    f.controller.show(Some(lease())).await.unwrap();

    f.window.emit(WindowEvent::Moved);
    settle().await;

    assert!(f.settings.patches().is_empty());
}

#[tokio::test(start_paused = true)]
async fn files_a_move_onto_another_monitor_under_the_destination_display() {
    let f = fixture();
    f.controller.start().unwrap();
    f.controller.show(Some(lease())).await.unwrap();

    f.window.set_user_bounds(rect(-1500.0, 100.0, 700.0, 500.0));
    f.window.emit(WindowEvent::Moved);
    settle().await;

    assert_eq!(saved(&f, DISPLAY1), Some(rect(-1500.0, 100.0, 700.0, 500.0)));
}

#[tokio::test(start_paused = true)]
async fn saves_a_pending_move_before_repositioning_for_the_next_opening() {
    let f = fixture();
    f.controller.start().unwrap();
    f.controller.show(Some(lease())).await.unwrap();

    f.window.set_user_bounds(rect(10.0, 20.0, 800.0, 600.0));
    f.window.emit(WindowEvent::Resized);
    // Reopen before the debounce elapsed: the move must not be lost or refiled.
    let elsewhere = TargetLease {
        display_id: DISPLAY1.into(),
        ..lease()
    };
    f.controller.show(Some(elsewhere)).await.unwrap();
    settle().await;

    assert_eq!(f.settings.patches().len(), 1);
    assert_eq!(saved(&f, DISPLAY2), Some(rect(10.0, 20.0, 800.0, 600.0)));
}

#[tokio::test(start_paused = true)]
async fn centers_the_preview_on_the_current_display_and_restores_exact_prior_bounds() {
    let f = fixture();
    f.controller.start().unwrap();
    f.controller.show(Some(lease())).await.unwrap();
    let original = rect(180.0, 120.0, 800.0, 600.0);
    f.window.set_user_bounds(original.clone());

    f.controller.set_preview_open(true).unwrap();
    assert_eq!(f.window.bounds(), rect(1080.0, 160.0, 960.0, 760.0));
    f.controller.set_preview_open(false).unwrap();

    assert_eq!(f.window.bounds(), original);
    assert!(f.settings.patches().is_empty());
}

#[tokio::test(start_paused = true)]
async fn clamps_preview_dimensions_to_the_work_area_percentages() {
    let compact = layout(vec![display(DISPLAY2, 100.0, -200.0, 1000.0, 700.0)]);
    let f = fixture_with(|_| {}, compact);
    f.controller.start().unwrap();
    f.controller.show(Some(lease())).await.unwrap();

    f.controller.set_preview_open(true).unwrap();

    assert_eq!(f.window.bounds(), rect(140.0, -151.0, 920.0, 602.0));
}

#[tokio::test(start_paused = true)]
async fn does_not_shrink_a_window_already_larger_than_the_preview_target() {
    let f = fixture();
    f.controller.start().unwrap();
    f.controller.show(Some(lease())).await.unwrap();
    let original = rect(900.0, 130.0, 1100.0, 820.0);
    f.window.set_user_bounds(original.clone());

    f.controller.set_preview_open(true).unwrap();

    assert_eq!(f.window.bounds(), rect(1010.0, 130.0, 1100.0, 820.0));
    f.controller.set_preview_open(false).unwrap();
    assert_eq!(f.window.bounds(), original);
}

#[tokio::test(start_paused = true)]
async fn ignores_resize_generated_blur_but_still_hides_on_an_external_blur() {
    let f = fixture();
    f.controller.start().unwrap();
    f.controller.show(Some(lease())).await.unwrap();
    f.window.on_set_bounds(|window| {
        window.set_focused(false);
        window.emit(WindowEvent::Blur);
    });

    f.controller.set_preview_open(true).unwrap();
    settle().await;
    assert!(f.window.is_visible());
    assert!(f.window.is_focused());

    f.window.set_focused(false);
    f.window.emit(WindowEvent::Blur);
    settle().await;
    assert!(!f.window.is_visible());
}

#[tokio::test(start_paused = true)]
async fn does_not_persist_temporary_preview_window_geometry() {
    let f = fixture();
    f.controller.start().unwrap();
    f.controller.show(Some(lease())).await.unwrap();
    let original = f.window.bounds();

    f.controller.set_preview_open(true).unwrap();
    f.window.set_user_bounds(rect(1070.0, 150.0, 980.0, 770.0));
    f.window.emit(WindowEvent::Resized);
    f.window.emit(WindowEvent::Moved);
    settle().await;

    assert!(f.settings.patches().is_empty());
    f.controller.set_preview_open(false).unwrap();
    assert_eq!(f.window.bounds(), original);
    assert!(f.settings.patches().is_empty());
}

#[tokio::test(start_paused = true)]
async fn recreates_the_window_if_it_was_destroyed_and_disposes_it_on_stop() {
    let f = fixture();
    let second = FakeWindow::new();
    f.windows.script_window(WindowKind::Tooltip, &second);
    f.controller.start().unwrap();
    f.window.set_destroyed(true);

    f.controller.show(Some(lease())).await.unwrap();
    assert_eq!(f.windows.attempts(WindowKind::Tooltip), 2);

    f.controller.dispose();
    assert_eq!(second.count("destroy"), 1);
    assert_eq!(f.window.count("destroy"), 0);
}
