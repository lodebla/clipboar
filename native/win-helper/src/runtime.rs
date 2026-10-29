use std::io::{self, BufReader};
use std::mem::size_of;
use windows::Win32::System::Console::{GetStdHandle, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::Ole::{OleInitialize, OleUninitialize};
use windows::Win32::System::Threading::{
    ExitProcess, GetCurrentProcess, GetCurrentProcessId, OpenProcess, WaitForSingleObject, INFINITE,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
};

use crate::mode::Mode;
use crate::protocol::{self, read_bounded_line, write_json_line, InputLine, PasteRequestLine, PasteResponse};
use crate::{clipboard, dpapi_io, paste, win32, write_files};

/// Run on the calling STA thread. The executable installs a quiet panic hook;
/// linked-library callers retain ownership of their own panic policy.
pub fn run(mode: Mode) -> io::Result<()> {
    for stream in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE] {
        if unsafe { GetStdHandle(stream) }.map_err(io::Error::from)?.is_invalid() {
            return Err(io::Error::new(io::ErrorKind::BrokenPipe, "Missing standard stream"));
        }
    }
    unsafe { OleInitialize(None) }.map_err(io::Error::from)?;
    struct OleGuard;
    impl Drop for OleGuard {
        fn drop(&mut self) { unsafe { OleUninitialize(); } }
    }
    let _ole = OleGuard;
    watch_parent(match mode { Mode::Clipboard { owner_pid } => Some(owner_pid), _ => None })?;
    match mode {
        Mode::Paste => serve_paste(),
        Mode::Clipboard { owner_pid } => serve_clipboard(owner_pid),
        Mode::WriteFiles => write_files::read_paths(&mut io::stdin()).and_then(|paths| write_files::write_file_list(&paths)),
        Mode::Dpapi(operation) => dpapi_io::run(operation, &mut io::stdin().lock(), &mut io::stdout().lock()),
    }
}

fn serve_paste() -> io::Result<()> {
    let mut input = BufReader::new(io::stdin().lock());
    let mut output = io::stdout().lock();
    let mut line = Vec::with_capacity(1024);
    let mut encoded = Vec::with_capacity(1024);
    let _ = paste::capture(); // Warm the same capture path before advertising ready.
    write_json_line(&mut output, &mut encoded, &serde_json::json!({ "event": "ready", "version": 1 }))?;
    loop {
        let response = match read_bounded_line(&mut input, &mut line)? {
            InputLine::Eof => return Ok(()),
            InputLine::TooLong => continue,
            InputLine::Line => match protocol::parse_paste_line(&line) {
                PasteRequestLine::Ignore => continue,
                PasteRequestLine::Invalid { id } => PasteResponse::invalid(id),
                PasteRequestLine::Valid(request) => paste::handle_request(request),
            },
        };
        write_json_line(&mut output, &mut encoded, &response)?;
    }
}

fn serve_clipboard(owner_pid: u32) -> io::Result<()> {
    let mut input = BufReader::new(io::stdin().lock());
    let mut output = io::stdout().lock();
    let mut line = Vec::with_capacity(1024);
    let mut encoded = Vec::with_capacity(1024);
    let _ = clipboard::sequence();
    write_json_line(&mut output, &mut encoded, &serde_json::json!({ "event": "ready", "version": 1 }))?;
    loop {
        match read_bounded_line(&mut input, &mut line)? {
            InputLine::Eof => return Ok(()),
            InputLine::TooLong => continue,
            InputLine::Line => {}
        }
        let response = match line.as_slice() {
            b"sequence" => serde_json::Value::from(clipboard::sequence()),
            b"snapshot" => clipboard::snapshot(owner_pid),
            _ => serde_json::Value::Null,
        };
        write_json_line(&mut output, &mut encoded, &response)?;
    }
}

fn watch_parent(expected: Option<u32>) -> io::Result<()> {
    let current_pid = unsafe { GetCurrentProcessId() };
    let snapshot = win32::OwnedHandle::new(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }.map_err(io::Error::from)?);
    let mut entry = PROCESSENTRY32W { dwSize: size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
    let mut parent_pid = None;
    if unsafe { Process32FirstW(snapshot.raw(), &mut entry) }.is_ok() {
        loop {
            if entry.th32ProcessID == current_pid {
                parent_pid = (entry.th32ParentProcessID != 0).then_some(entry.th32ParentProcessID);
                break;
            }
            if unsafe { Process32NextW(snapshot.raw(), &mut entry) }.is_err() { break; }
        }
    }
    let parent_pid = parent_pid.filter(|pid| expected.is_none_or(|expected| expected == *pid))
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "Parent unavailable"))?;
    let parent = win32::OwnedHandle::new(unsafe {
        OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE, false, parent_pid)
    }.map_err(io::Error::from)?);
    let parent_created = win32::process_creation_time(parent.raw());
    let helper_created = win32::process_creation_time(unsafe { GetCurrentProcess() });
    if !parent_created.zip(helper_created).is_some_and(|(parent, helper)| parent <= helper) {
        return Err(io::Error::new(io::ErrorKind::NotFound, "Parent unavailable"));
    }
    std::thread::Builder::new().spawn(move || {
        let _ = unsafe { WaitForSingleObject(parent.raw(), INFINITE) };
        // A signaled parent or a failed wait must not leave a stdin-blocked orphan.
        unsafe { ExitProcess(0); }
    })?;
    Ok(())
}
