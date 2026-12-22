use std::ffi::c_void;
use std::io;
use std::mem::size_of;
use std::path::Path;
use std::slice;
use std::thread;
use std::time::{Duration, Instant};
use windows::core::{w, PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, FILETIME, HANDLE, HWND};
use windows::Win32::Storage::FileSystem::{GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW};
use windows::Win32::System::DataExchange::{CloseClipboard, OpenClipboard};
use windows::Win32::System::Threading::{
    GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION,
};

pub const CF_HDROP_FORMAT: u32 = 15;

pub struct OwnedHandle(HANDLE);

impl OwnedHandle {
    pub fn new(handle: HANDLE) -> Self { Self(handle) }
    pub fn raw(&self) -> HANDLE { self.0 }
}

// Process handles are kernel objects, not thread-affine. Only this owner closes
// the handle, after the watchdog has finished waiting on it.
unsafe impl Send for OwnedHandle {}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        unsafe { let _ = CloseHandle(self.0); }
    }
}

pub struct ClipboardGuard;
impl Drop for ClipboardGuard {
    fn drop(&mut self) {
        unsafe { let _ = CloseClipboard(); }
    }
}

pub fn open_clipboard(owner: Option<HWND>) -> io::Result<ClipboardGuard> {
    let started = Instant::now();
    loop {
        match unsafe { OpenClipboard(owner) } {
            Ok(()) => return Ok(ClipboardGuard),
            Err(error) if started.elapsed() >= Duration::from_millis(50) => return Err(error.into()),
            Err(_) => thread::sleep(Duration::from_millis(5)),
        }
    }
}

pub fn process_image_path(process_id: u32) -> Option<String> {
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, process_id) }
        .ok().map(OwnedHandle::new)?;
    let mut path = [0u16; 32_768];
    let mut length = path.len() as u32;
    unsafe { QueryFullProcessImageNameW(process.raw(), PROCESS_NAME_WIN32, PWSTR(path.as_mut_ptr()), &mut length) }.ok()?;
    Some(String::from_utf16_lossy(&path[..length as usize]))
}

pub fn executable_name(path: &str) -> String {
    let mut name = Path::new(path).file_name().unwrap_or_default().to_string_lossy().into_owned();
    if !name.as_bytes().get(name.len().saturating_sub(4)..)
        .is_some_and(|suffix| suffix.eq_ignore_ascii_case(b".exe")) {
        name.push_str(".exe");
    }
    name
}

pub fn executable_stem(path: &str) -> String {
    Path::new(path).file_stem().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default()
}

pub fn file_version_name(path: &str) -> Option<String> {
    const MAX_VERSION_INFO_BYTES: u32 = 1024 * 1024;
    let wide_path: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
    let mut ignored = 0;
    let info_size = unsafe { GetFileVersionInfoSizeW(PCWSTR(wide_path.as_ptr()), Some(&mut ignored)) };
    if info_size == 0 || info_size > MAX_VERSION_INFO_BYTES { return None; }
    // Keep the storage aligned for the WORD pairs and WCHAR strings returned by
    // VerQueryValueW; byte-vector alignment is not part of Vec<u8>'s contract.
    let mut info = vec![0u32; (info_size as usize).div_ceil(size_of::<u32>())];
    unsafe { GetFileVersionInfoW(PCWSTR(wide_path.as_ptr()), None, info_size, info.as_mut_ptr().cast::<c_void>()) }.ok()?;
    let mut translations = std::ptr::null_mut::<c_void>();
    let mut translation_bytes = 0;
    let translated = unsafe {
        VerQueryValueW(info.as_ptr().cast(), w!("\\VarFileInfo\\Translation"), &mut translations, &mut translation_bytes).as_bool()
    };
    let fallback = [0x0409u16, 0x04B0];
    let units = if translated && !translations.is_null() && translation_bytes >= 4 {
        unsafe { slice::from_raw_parts(translations.cast::<u16>(), translation_bytes as usize / 2) }
    } else { &fallback };
    for field in ["FileDescription", "ProductName"] {
        for pair in units.as_chunks::<2>().0 {
            let query: Vec<u16> = format!("\\StringFileInfo\\{:04X}{:04X}\\{field}", pair[0], pair[1])
                .encode_utf16().chain(std::iter::once(0)).collect();
            let mut value = std::ptr::null_mut::<c_void>();
            let mut length = 0;
            let found = unsafe {
                VerQueryValueW(info.as_ptr().cast(), PCWSTR(query.as_ptr()), &mut value, &mut length).as_bool()
            };
            if !found || value.is_null() || length == 0 { continue; }
            let units = unsafe { slice::from_raw_parts(value.cast::<u16>(), length as usize) };
            let name = String::from_utf16_lossy(units).trim_matches('\0').trim().to_owned();
            if !name.is_empty() { return Some(name); }
        }
    }
    None
}

pub fn process_creation_time(process: HANDLE) -> Option<u64> {
    let mut creation = FILETIME::default();
    let mut exit = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    unsafe { GetProcessTimes(process, &mut creation, &mut exit, &mut kernel, &mut user) }.ok()?;
    Some((u64::from(creation.dwHighDateTime) << 32) | u64::from(creation.dwLowDateTime))
}
