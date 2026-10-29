use windows::Win32::Foundation::HWND;
use windows::Win32::System::DataExchange::{
    GetClipboardData, GetClipboardOwner, GetClipboardSequenceNumber, IsClipboardFormatAvailable,
};
use windows::Win32::UI::Shell::{DragQueryFileW, HDROP};
use windows::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible,
};

use crate::win32;

pub fn sequence() -> u32 { unsafe { GetClipboardSequenceNumber() } }

pub fn snapshot(owner_pid: u32) -> serde_json::Value {
    let before = sequence();
    let source = source_app(owner_pid);
    let paths = match read_file_drop() {
        Some(paths) => paths,
        None => return serde_json::Value::Null,
    };
    if before != sequence() { return serde_json::Value::String("stale".into()); }
    serde_json::json!({ "sequence": before, "source": source, "paths": paths })
}

fn source_app(owner_pid: u32) -> Option<serde_json::Value> {
    if let Ok(owner) = unsafe { GetClipboardOwner() } {
        // Invisible clipboard service windows are not user-facing provenance.
        if unsafe { IsWindowVisible(owner) }.as_bool() {
            if let Some(source) = source_for_window(owner, owner_pid) { return Some(source); }
        }
    }
    let foreground = unsafe { GetForegroundWindow() };
    if foreground.0.is_null() { return None; }
    source_for_window(foreground, owner_pid)
}

fn source_for_window(window: HWND, owner_pid: u32) -> Option<serde_json::Value> {
    let mut process_id = 0;
    unsafe { GetWindowThreadProcessId(window, Some(&mut process_id)) };
    if process_id == 0 { return None; }
    if process_id == owner_pid { return Some(serde_json::json!({ "ownProcess": true })); }
    let executable = win32::process_image_path(process_id)?;
    let mut name = win32::file_version_name(&executable)
        .unwrap_or_else(|| win32::executable_stem(&executable));
    if name.trim().is_empty() { return None; }
    crate::protocol::truncate_utf16(&mut name, 160);
    let mut title = [0u16; 513];
    let title_length = unsafe { GetWindowTextW(window, &mut title) }.clamp(0, 512) as usize;
    let mut window_title = String::from_utf16_lossy(&title[..title_length]);
    crate::protocol::truncate_utf16(&mut window_title, 512);
    Some(serde_json::json!({ "name": name, "executable": executable, "windowTitle": window_title }))
}

fn read_file_drop() -> Option<Vec<String>> {
    let _clipboard = win32::open_clipboard(None).ok()?;
    if unsafe { IsClipboardFormatAvailable(win32::CF_HDROP_FORMAT) }.is_err() { return Some(Vec::new()); }
    let drop = HDROP(unsafe { GetClipboardData(win32::CF_HDROP_FORMAT) }.ok()?.0);
    let count = unsafe { DragQueryFileW(drop, u32::MAX, None) };
    if count > 100 { return Some(Vec::new()); }
    let mut paths = Vec::with_capacity(count as usize);
    let mut path = Vec::new();
    for index in 0..count {
        let length = unsafe { DragQueryFileW(drop, index, None) } as usize;
        // One path larger than the entire response budget cannot be returned.
        if length == 0 || length > crate::protocol::MAX_OUTPUT_LINE_BYTES { return None; }
        path.resize(length.checked_add(1)?, 0u16);
        let written = unsafe { DragQueryFileW(drop, index, Some(&mut path)) } as usize;
        if written == 0 || written >= path.len() { return None; }
        paths.push(String::from_utf16_lossy(&path[..written]));
    }
    Some(paths)
}
