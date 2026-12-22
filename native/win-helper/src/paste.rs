use std::io::Write;
use std::mem::size_of;
use std::thread;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{HWND, POINT};
use windows::Win32::Graphics::Gdi::{
    ClientToScreen, GetMonitorInfoW, MonitorFromWindow, MONITORINFOEXW, MONITOR_DEFAULTTONEAREST,
};
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::UI::HiDpi::{
    SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBD_EVENT_FLAGS, KEYBDINPUT,
    KEYEVENTF_KEYUP, VIRTUAL_KEY, VK_CONTROL, VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT, VK_V,
};
use windows::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, GetForegroundWindow, GetGUIThreadInfo, GetWindowThreadProcessId, IsWindow,
    SetForegroundWindow, GUITHREADINFO,
};
use crate::activation::{ActivationWait, Foreground, Outcome};
use crate::protocol::{format_window_id, CaptureTarget, DesktopRect, PasteOperation, PasteRequest, PasteResponse};
use crate::win32;

struct DpiContextGuard(DPI_AWARENESS_CONTEXT);
impl DpiContextGuard {
    fn enter() -> Option<Self> {
        let previous = unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        (!previous.0.is_null()).then_some(Self(previous))
    }
}
impl Drop for DpiContextGuard {
    fn drop(&mut self) { unsafe { let _ = SetThreadDpiAwarenessContext(self.0); } }
}

pub fn handle_request(request: PasteRequest) -> PasteResponse {
    let PasteRequest { id, op, handle, process_id } = request;
    match op {
        PasteOperation::Capture => match capture().and_then(|target| serde_json::to_value(target).ok()) {
            Some(target) => PasteResponse::success(id, target),
            None => PasteResponse::invalid(id),
        },
        PasteOperation::Validate => PasteResponse::success(id, serde_json::Value::Bool(
            handle.zip(process_id).is_some_and(|(handle, pid)| validate(handle, pid)))),
        PasteOperation::Reactivate => PasteResponse::success(id, serde_json::Value::Bool(
            handle.zip(process_id).is_some_and(|(handle, pid)| reactivate(handle, pid)))),
        PasteOperation::Paste => PasteResponse::success(id, serde_json::Value::from(
            handle.zip(process_id).map_or("failed", |(handle, pid)| paste(handle, pid)))),
    }
}

pub fn capture() -> Option<CaptureTarget> {
    let window = unsafe { GetForegroundWindow() };
    if window.0.is_null() { return None; }
    let mut process_id = 0;
    let thread_id = unsafe { GetWindowThreadProcessId(window, Some(&mut process_id)) };
    if process_id == 0 || thread_id == 0 { return None; }
    let executable_name = win32::executable_name(&win32::process_image_path(process_id)?);
    let _dpi = DpiContextGuard::enter()?;
    let monitor = unsafe { MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST) };
    if monitor.is_invalid() { return None; }
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
    if !unsafe { GetMonitorInfoW(monitor, &mut info.monitorInfo) }.as_bool() { return None; }
    let end = info.szDevice.iter().position(|&unit| unit == 0).unwrap_or(info.szDevice.len());
    let bounds = info.monitorInfo.rcMonitor;
    Some(CaptureTarget {
        window_id: format_window_id(window.0 as usize as u64), process_id, executable_name,
        display_id: String::from_utf16_lossy(&info.szDevice[..end]),
        display_bounds: DesktopRect { x: bounds.left, y: bounds.top,
            width: bounds.right.saturating_sub(bounds.left), height: bounds.bottom.saturating_sub(bounds.top) },
        caret_bounds: caret_bounds(thread_id),
    })
}

fn caret_bounds(thread_id: u32) -> Option<DesktopRect> {
    let mut info = GUITHREADINFO { cbSize: size_of::<GUITHREADINFO>() as u32, ..Default::default() };
    unsafe { GetGUIThreadInfo(thread_id, &mut info) }.ok()?;
    if info.hwndCaret.0.is_null() { return None; }
    let mut origin = POINT { x: info.rcCaret.left, y: info.rcCaret.top };
    if !unsafe { ClientToScreen(info.hwndCaret, &mut origin) }.as_bool() { return None; }
    Some(DesktopRect { x: origin.x, y: origin.y,
        width: info.rcCaret.right.saturating_sub(info.rcCaret.left).max(1),
        height: info.rcCaret.bottom.saturating_sub(info.rcCaret.top).max(1) })
}

fn hwnd(handle: u64) -> HWND { HWND(handle as usize as *mut _) }
fn target_process_id(window: HWND) -> Option<u32> {
    if !unsafe { IsWindow(Some(window)) }.as_bool() { return None; }
    let mut process_id = 0;
    unsafe { GetWindowThreadProcessId(window, Some(&mut process_id)) };
    (process_id != 0).then_some(process_id)
}

pub fn validate(handle: u64, expected_process_id: u32) -> bool {
    target_process_id(hwnd(handle)) == Some(expected_process_id)
}

pub fn reactivate(handle: u64, expected_process_id: u32) -> bool {
    let window = hwnd(handle);
    target_process_id(window) == Some(expected_process_id) && set_target_foreground(window)
}

/// Polls `GetForegroundWindow` until `wait` ends the wait for `window` to become the foreground.
fn foreground_becomes(window: HWND, reactivation: Instant, wait: &mut ActivationWait) -> Outcome {
    let requested = Instant::now();
    loop {
        let foreground = unsafe { GetForegroundWindow() };
        let state = if foreground == window {
            Foreground::Target
        } else if foreground.0.is_null() {
            Foreground::Pending
        } else {
            Foreground::Other
        };
        if let Some(outcome) = wait.sample(state, requested.elapsed(), reactivation.elapsed()) {
            return outcome;
        }
        thread::sleep(Duration::from_millis(10));
    }
}

fn set_target_foreground(window: HWND) -> bool {
    if unsafe { GetForegroundWindow() } == window { return true; }
    let reactivation = Instant::now();
    let mut first = ActivationWait::default();
    let mut fallback = ActivationWait::default();
    let _ = unsafe { SetForegroundWindow(window) };
    let activated = match foreground_becomes(window, reactivation, &mut first) {
        Outcome::Activated => true,
        Outcome::Refused => false,
        Outcome::Fallback => fallback_activation(window, reactivation, &mut fallback),
    };
    // A target that kept the foreground null past the settle time was too busy to take its
    // activation: rare, slow, worth a line in the app's log. Best effort: a closed stderr must not
    // panic the target worker.
    if first.extended() || fallback.extended() {
        let outcome = if activated { "activated" } else { "refused" };
        let null_for = first.null_for().max(fallback.null_for()).as_millis();
        let _ = writeln!(std::io::stderr(), "PASTE_TARGET_ACTIVATION_PENDING:{outcome}:{null_for}");
    }
    activated
}

/// Another window kept the foreground through the settle time: activate `window` once more with
/// this thread's input attached to that window's thread.
fn fallback_activation(window: HWND, reactivation: Instant, wait: &mut ActivationWait) -> bool {
    let foreground = unsafe { GetForegroundWindow() };
    if foreground.0.is_null() { return false; }
    let foreground_thread = unsafe { GetWindowThreadProcessId(foreground, None) };
    let current_thread = unsafe { GetCurrentThreadId() };
    if foreground_thread == 0 || foreground_thread == current_thread { return false; }
    if !unsafe { AttachThreadInput(current_thread, foreground_thread, true) }.as_bool() { return false; }
    struct InputAttachment { current: u32, foreground: u32 }
    impl Drop for InputAttachment {
        fn drop(&mut self) { unsafe { let _ = AttachThreadInput(self.current, self.foreground, false); } }
    }
    let attachment = InputAttachment { current: current_thread, foreground: foreground_thread };
    let _ = unsafe { BringWindowToTop(window) };
    let _ = unsafe { SetForegroundWindow(window) };
    drop(attachment);
    foreground_becomes(window, reactivation, wait) == Outcome::Activated
}

fn modifiers_released() -> bool {
    let started = Instant::now();
    loop {
        let held = [VK_SHIFT, VK_CONTROL, VK_MENU, VK_LWIN, VK_RWIN].iter()
            .any(|key| (unsafe { GetAsyncKeyState(key.0 as i32) } as u16 & 0x8000) != 0);
        if !held { return true; }
        if started.elapsed() >= Duration::from_millis(600) { return false; }
        thread::sleep(Duration::from_millis(15));
    }
}

fn keyboard_input(key: VIRTUAL_KEY, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT {
        wVk: key, wScan: 0, dwFlags: flags, time: 0, dwExtraInfo: 0,
    } } }
}

pub fn paste(handle: u64, expected_process_id: u32) -> &'static str {
    let window = hwnd(handle);
    if !modifiers_released() || unsafe { GetForegroundWindow() } != window
        || target_process_id(window) != Some(expected_process_id) { return "failed"; }
    let input = [keyboard_input(VK_CONTROL, KEYBD_EVENT_FLAGS::default()),
        keyboard_input(VK_V, KEYBD_EVENT_FLAGS::default()), keyboard_input(VK_V, KEYEVENTF_KEYUP),
        keyboard_input(VK_CONTROL, KEYEVENTF_KEYUP)];
    // Injection cannot confirm the target consumed it, including UIPI refusal.
    let _ = unsafe { SendInput(&input, size_of::<INPUT>() as i32) };
    "unverified"
}
