//! `createSettingsWindowController` (settings-window.test.ts, 11 cases, in file order) and
//! the focus notifications the shortcuts component relies on.
use crate::overlays::{
    SettingsFocus, SettingsWindowController, SettingsWindowDeps,
};
use crate::ports::WindowEvent;
use crate::testing::{FakeWindow, FakeWindowFactory, WindowKind, settle};
use desktop_contracts::DesktopError;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::runtime::Handle;

fn controller(
    windows: &Arc<FakeWindowFactory>,
    on_focus: Option<crate::overlays::FocusListener>,
) -> SettingsWindowController {
    SettingsWindowController::new(SettingsWindowDeps {
        windows: windows.clone(),
        runtime: Handle::current(),
        on_focus,
    })
}

/// Lets freshly spawned timers register at the current instant, advances the paused
/// clock by `milliseconds`, then lets every timer that came due run.
async fn elapse(milliseconds: u64) {
    settle().await;
    tokio::time::advance(Duration::from_millis(milliseconds)).await;
    settle().await;
}

fn scripted(windows: &Arc<FakeWindowFactory>, count: usize) -> Vec<Arc<FakeWindow>> {
    (0..count)
        .map(|_| {
            let window = FakeWindow::new();
            windows.script_window(WindowKind::Settings, &window);
            window
        })
        .collect()
}

fn failure() -> DesktopError {
    DesktopError::new("WINDOW_CREATE_FAILED", "temporary window creation failure")
}

#[tokio::test(start_paused = true)]
async fn prepares_hidden_without_opening_and_reuses_the_prepared_renderer() {
    let windows = FakeWindowFactory::new();
    let prepared = scripted(&windows, 1).remove(0);
    let controller = controller(&windows, None);

    controller.prepare();

    assert_eq!(windows.attempts(WindowKind::Settings), 1);
    assert_eq!(prepared.count("show"), 0);
    assert_eq!(prepared.count("focus"), 0);
    assert!(!controller.is_open());

    // Renderer readiness may arrive before or after the user opens Settings.
    prepared.emit(WindowEvent::ReadyToShow);
    controller.open();

    assert_eq!(windows.attempts(WindowKind::Settings), 1);
    assert_eq!(prepared.count("show"), 1);
    assert_eq!(prepared.count("focus"), 1);
    assert!(controller.is_open());
}

#[tokio::test(start_paused = true)]
async fn waits_for_a_prepared_renderer_before_showing_a_requested_window() {
    let windows = FakeWindowFactory::new();
    let prepared = scripted(&windows, 1).remove(0);
    let controller = controller(&windows, None);

    controller.prepare();
    controller.open();

    assert_eq!(prepared.count("show"), 0);
    assert_eq!(prepared.count("focus"), 0);
    assert!(controller.is_open());

    prepared.emit(WindowEvent::ReadyToShow);

    assert_eq!(prepared.count("show"), 1);
    assert_eq!(prepared.count("focus"), 1);
}

#[tokio::test(start_paused = true)]
async fn destroys_a_renderer_that_never_becomes_ready_and_retries_on_a_later_open() {
    let windows = FakeWindowFactory::new();
    let mut created = scripted(&windows, 2);
    let (second, first) = (created.remove(1), created.remove(0));
    let controller = controller(&windows, None);

    controller.prepare();
    controller.open();
    elapse(14_999).await;
    assert_eq!(first.count("destroy"), 0);
    assert!(controller.is_open());

    elapse(1).await;
    assert_eq!(first.count("destroy"), 1);
    assert!(!controller.is_open());
    assert_eq!(windows.attempts(WindowKind::Settings), 1);

    controller.open();
    assert_eq!(windows.attempts(WindowKind::Settings), 2);
    assert_eq!(second.count("show"), 0);
    second.emit(WindowEvent::ReadyToShow);
    assert_eq!(second.count("show"), 1);
    assert_eq!(second.count("focus"), 1);
}

#[tokio::test(start_paused = true)]
async fn ignores_readiness_and_close_callbacks_after_a_renderer_readiness_timeout() {
    let windows = FakeWindowFactory::new();
    let first = scripted(&windows, 1).remove(0);
    let controller = controller(&windows, None);

    controller.prepare();
    controller.open();
    elapse(15_000).await;
    first.emit(WindowEvent::ReadyToShow);
    first.close();

    assert_eq!(first.count("show"), 0);
    assert_eq!(first.count("focus"), 0);
    assert!(!controller.is_open());
    elapse(300).await;
    assert_eq!(windows.attempts(WindowKind::Settings), 1);
}

#[tokio::test(start_paused = true)]
async fn cancels_the_readiness_watchdog_when_disposed() {
    let windows = FakeWindowFactory::new();
    let first = scripted(&windows, 1).remove(0);
    let controller = controller(&windows, None);

    controller.prepare();
    controller.dispose();
    elapse(15_000).await;

    assert_eq!(first.count("destroy"), 1);
    assert_eq!(windows.attempts(WindowKind::Settings), 1);
}

#[tokio::test(start_paused = true)]
async fn restores_and_focuses_an_already_open_window() {
    let windows = FakeWindowFactory::new();
    let opened = scripted(&windows, 1).remove(0);
    opened.set_minimized(true);
    let controller = controller(&windows, None);

    controller.open();
    opened.emit(WindowEvent::ReadyToShow);
    assert_eq!(opened.count("restore"), 1);
    opened.set_minimized(true);
    controller.open();

    assert_eq!(opened.count("restore"), 2);
    assert_eq!(opened.count("focus"), 2);
}

#[tokio::test(start_paused = true)]
async fn destroys_a_closed_renderer_and_prepares_a_fresh_one_after_idle() {
    let windows = FakeWindowFactory::new();
    let mut created = scripted(&windows, 2);
    let (second, first) = (created.remove(1), created.remove(0));
    let controller = controller(&windows, None);

    controller.prepare();
    first.close();

    assert!(!controller.is_open());
    assert_eq!(windows.attempts(WindowKind::Settings), 1);
    assert!(crate::ports::WindowHandle::is_destroyed(first.as_ref()));

    elapse(299).await;
    assert_eq!(windows.attempts(WindowKind::Settings), 1);
    elapse(1).await;

    assert_eq!(windows.attempts(WindowKind::Settings), 2);
    assert!(!controller.is_open());
    assert_eq!(second.count("show"), 0);
    assert_eq!(second.count("focus"), 0);
}

#[tokio::test(start_paused = true)]
async fn does_not_recreate_after_dispose_cancels_idle_preparation() {
    let windows = FakeWindowFactory::new();
    let first = scripted(&windows, 1).remove(0);
    let controller = controller(&windows, None);

    controller.prepare();
    first.close();
    controller.dispose();
    elapse(60_000).await;

    assert_eq!(windows.attempts(WindowKind::Settings), 1);
    assert!(!controller.is_open());
}

#[tokio::test(start_paused = true)]
async fn keeps_failed_warm_up_retryable_without_throwing_from_its_timer() {
    let windows = FakeWindowFactory::new();
    let first = FakeWindow::new();
    let recovered = FakeWindow::new();
    windows.script_window(WindowKind::Settings, &first);
    windows.script_failure(WindowKind::Settings, failure());
    windows.script_window(WindowKind::Settings, &recovered);
    let controller = controller(&windows, None);

    controller.prepare();
    first.close();
    elapse(300).await;

    assert!(!controller.is_open());
    assert_eq!(windows.attempts(WindowKind::Settings), 2);

    controller.open();
    recovered.emit(WindowEvent::ReadyToShow);

    assert_eq!(windows.attempts(WindowKind::Settings), 3);
    assert_eq!(recovered.count("show"), 1);
    assert_eq!(recovered.count("focus"), 1);
}

#[tokio::test(start_paused = true)]
async fn does_not_let_an_initial_warm_up_failure_abort_startup_and_retries_on_open() {
    let windows = FakeWindowFactory::new();
    let recovered = FakeWindow::new();
    windows.script_failure(WindowKind::Settings, failure());
    windows.script_window(WindowKind::Settings, &recovered);
    let controller = controller(&windows, None);

    controller.prepare();
    assert!(!controller.is_open());

    controller.open();
    recovered.emit(WindowEvent::ReadyToShow);

    assert_eq!(windows.attempts(WindowKind::Settings), 2);
    assert_eq!(recovered.count("show"), 1);
    assert_eq!(recovered.count("focus"), 1);
}

#[tokio::test(start_paused = true)]
async fn ignores_readiness_from_a_renderer_closed_while_preparation_was_in_flight() {
    let windows = FakeWindowFactory::new();
    let mut created = scripted(&windows, 2);
    let (second, first) = (created.remove(1), created.remove(0));
    let controller = controller(&windows, None);

    controller.prepare();
    first.close();
    first.emit(WindowEvent::ReadyToShow);

    assert_eq!(first.count("show"), 0);
    assert_eq!(first.count("focus"), 0);
    assert!(!controller.is_open());

    elapse(300).await;
    assert_eq!(windows.attempts(WindowKind::Settings), 2);
    assert_eq!(second.count("show"), 0);
}

// --- focus notifications (app-runtime.test.ts: Settings focus suspends the shortcuts) ---

fn recording_listener() -> (crate::overlays::FocusListener, Arc<Mutex<Vec<SettingsFocus>>>) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    (
        Arc::new(move |focus| sink.lock().unwrap().push(focus)),
        seen,
    )
}

#[tokio::test(start_paused = true)]
async fn reports_gained_on_check_focus_lost_on_blur_and_lost_on_close() {
    let windows = FakeWindowFactory::new();
    let window = scripted(&windows, 1).remove(0);
    let (listener, seen) = recording_listener();
    let controller = controller(&windows, Some(listener));
    controller.prepare();

    controller.check_focus();
    assert!(seen.lock().unwrap().is_empty());

    window.set_focused(true);
    controller.check_focus();
    assert_eq!(*seen.lock().unwrap(), vec![SettingsFocus::Gained]);

    window.emit(WindowEvent::Blur);
    assert_eq!(*seen.lock().unwrap(), vec![SettingsFocus::Gained]);
    window.set_focused(false);
    window.emit(WindowEvent::Blur);
    assert_eq!(
        *seen.lock().unwrap(),
        vec![SettingsFocus::Gained, SettingsFocus::Lost]
    );

    window.close();
    assert_eq!(seen.lock().unwrap().len(), 3);
}

#[tokio::test(start_paused = true)]
async fn disposing_the_controller_never_reports_a_focus_change() {
    let windows = FakeWindowFactory::new();
    let window = scripted(&windows, 1).remove(0);
    let (listener, seen) = recording_listener();
    let controller = controller(&windows, Some(listener));
    controller.prepare();
    window.set_focused(true);

    controller.dispose();
    settle().await;

    assert!(seen.lock().unwrap().is_empty());
    controller.check_focus();
    assert!(seen.lock().unwrap().is_empty());
}
