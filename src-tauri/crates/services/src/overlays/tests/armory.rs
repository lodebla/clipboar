//! `createArmoryWindowController` (armory-window.test.ts, 3 controller cases).
use super::{DISPLAY1, lease, rect};
use crate::overlays::{ArmoryWindowController, ArmoryWindowDeps};
use crate::ports::{Callback, WindowEvent, WindowHandle};
use crate::testing::{FakeSettings, FakeWindow, FakeWindowFactory, WindowKind, display, layout};
use desktop_contracts::TargetLease;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

fn armory_lease() -> TargetLease {
    TargetLease {
        id: "lease-1".into(),
        generation: 1.0,
        captured_at: 5.0,
        process_id: 7.0,
        display_id: DISPLAY1.into(),
        ..lease()
    }
}

fn setup(on_hidden: Option<Callback>) -> (ArmoryWindowController, Arc<FakeWindow>) {
    let windows = FakeWindowFactory::new();
    windows.set_layout(layout(vec![display(DISPLAY1, 0.0, 0.0, 1920.0, 1040.0)]));
    let window = FakeWindow::new();
    windows.script_window(WindowKind::Armory, &window);
    let controller = ArmoryWindowController::new(ArmoryWindowDeps {
        windows,
        settings: FakeSettings::new(),
        on_hidden,
    });
    (controller, window)
}

fn position(names: &[&str], name: &str, from: usize) -> usize {
    names
        .iter()
        .enumerate()
        .skip(from)
        .find(|(_, candidate)| **candidate == name)
        .map_or(usize::MAX, |(index, _)| index)
}

#[tokio::test(start_paused = true)]
async fn positions_before_showing_and_hides_on_blur_reporting_the_hide() {
    let hidden = Arc::new(AtomicUsize::new(0));
    let counter = hidden.clone();
    let (controller, window) = setup(Some(Arc::new(move || {
        counter.fetch_add(1, Ordering::SeqCst);
    })));
    controller.start().unwrap();

    let placement = controller.show(Some(&armory_lease())).await.unwrap();

    assert_eq!(placement.bounds, rect(560.0, 660.0, 800.0, 360.0));
    let names = window.call_names();
    assert!(position(&names, "set-bounds", 0) < position(&names, "show", 0));
    assert!(controller.is_visible());

    window.set_focused(false);
    window.emit(WindowEvent::Blur);
    assert!(!controller.is_visible());
    assert_eq!(hidden.load(Ordering::SeqCst), 1);
}

#[tokio::test(start_paused = true)]
async fn restores_a_hidden_minimized_window_only_when_ready_to_position_and_show_it() {
    let (controller, window) = setup(None);
    window.set_minimized(true);
    assert!(!window.is_visible());
    assert_eq!(window.count("restore"), 0);

    controller.show(Some(&armory_lease())).await.unwrap();

    assert_eq!(window.count("restore"), 1);
    let names = window.call_names();
    assert!(position(&names, "restore", 0) < position(&names, "set-bounds", 0));
    assert!(position(&names, "set-bounds", 0) < position(&names, "show", 0));
    assert!(window.is_visible());
    assert!(!window.is_minimized());

    controller.show(Some(&armory_lease())).await.unwrap();
    assert_eq!(window.count("restore"), 1);
}

#[tokio::test(start_paused = true)]
async fn hides_fully_transparent_and_reopens_opaque_before_showing() {
    let (controller, window) = setup(None);
    controller.show(Some(&armory_lease())).await.unwrap();

    controller.hide();
    assert_eq!(window.opacity(), 0.0);
    let names = window.call_names();
    let last_opacity = names.iter().rposition(|name| *name == "set-opacity").unwrap();
    assert!(last_opacity < position(&names, "hide", 0));

    controller.show(Some(&armory_lease())).await.unwrap();
    assert_eq!(window.opacity(), 1.0);
    let names = window.call_names();
    let last_opacity = names.iter().rposition(|name| *name == "set-opacity").unwrap();
    let last_show = names.iter().rposition(|name| *name == "show").unwrap();
    assert!(last_opacity < last_show);
}
