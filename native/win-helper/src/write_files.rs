use std::io::{self, Read};

/// Encode the 20-byte DROPFILES header followed by a UTF-16 MULTI_SZ. No paths
/// are normalized: spaces and Unicode are part of the original clipboard value.
pub fn encode_dropfiles(paths: &[String]) -> io::Result<Vec<u8>> {
    let mut units = if paths.is_empty() { 2usize } else { 1usize };
    for path in paths {
        if path.contains('\0') {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "NUL in file path"));
        }
        units = units.checked_add(path.encode_utf16().count())
            .and_then(|units| units.checked_add(1))
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "File list exceeds limit"))?;
    }
    let size = units.checked_mul(2).and_then(|size| size.checked_add(20))
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "File list exceeds limit"))?;
    let mut block = Vec::with_capacity(size);
    block.extend_from_slice(&20u32.to_le_bytes()); // pFiles
    block.extend_from_slice(&[0; 12]); // pt.x, pt.y, fNC
    block.extend_from_slice(&1u32.to_le_bytes()); // fWide
    for path in paths {
        for unit in path.encode_utf16().chain(std::iter::once(0)) {
            block.extend_from_slice(&unit.to_le_bytes());
        }
    }
    block.extend_from_slice(&0u16.to_le_bytes());
    if paths.is_empty() {
        block.extend_from_slice(&0u16.to_le_bytes());
    }
    Ok(block)
}

pub fn read_paths<R: Read>(reader: &mut R) -> io::Result<Vec<String>> {
    let input = crate::dpapi_io::read_input(reader)?;
    serde_json::from_slice(&input)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "Invalid file list"))
}

#[cfg(windows)]
pub fn write_file_list(paths: &[String]) -> io::Result<()> {
    use std::ptr::copy_nonoverlapping;
    use windows::core::w;
    use windows::Win32::Foundation::{HANDLE, HGLOBAL, HWND};
    use windows::Win32::System::DataExchange::{EmptyClipboard, SetClipboardData};
    use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DestroyWindow, WINDOW_EX_STYLE, WINDOW_STYLE, HWND_MESSAGE,
    };

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GlobalFree(hmem: HGLOBAL) -> HGLOBAL;
    }

    struct Owner(HWND);
    impl Drop for Owner {
        fn drop(&mut self) {
            unsafe { let _ = DestroyWindow(self.0); }
        }
    }
    struct Allocation(Option<HGLOBAL>);
    impl Drop for Allocation {
        fn drop(&mut self) {
            if let Some(handle) = self.0.take() {
                unsafe { let _ = GlobalFree(handle); }
            }
        }
    }

    let block = encode_dropfiles(paths)?;
    // EmptyClipboard with a null HWND makes SetClipboardData fail. This hidden
    // message-only owner gives the one-shot write a valid ownership lifetime.
    let owner = Owner(unsafe {
        CreateWindowExW(WINDOW_EX_STYLE::default(), w!("STATIC"), w!(""), WINDOW_STYLE::default(),
            0, 0, 0, 0, Some(HWND_MESSAGE), None, None, None)
    }.map_err(io::Error::from)?);
    let memory = unsafe { GlobalAlloc(GMEM_MOVEABLE, block.len()) }.map_err(io::Error::from)?;
    let mut allocation = Allocation(Some(memory));
    let locked = unsafe { GlobalLock(memory) };
    if locked.is_null() {
        return Err(io::Error::last_os_error());
    }
    unsafe {
        copy_nonoverlapping(block.as_ptr(), locked.cast::<u8>(), block.len());
        let _ = GlobalUnlock(memory);
    }
    let _clipboard = crate::win32::open_clipboard(Some(owner.0))?;
    unsafe { EmptyClipboard() }.map_err(io::Error::from)?;
    unsafe { SetClipboardData(crate::win32::CF_HDROP_FORMAT, Some(HANDLE(memory.0))) }
        .map_err(io::Error::from)?;
    allocation.0 = None; // Ownership transfers to the system only on success.
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn wide_dropfiles_preserves_unicode_spaces_and_exact_double_nul() {
        let encoded = encode_dropfiles(&["C:\\a b\\😀.txt".into(), "D:\\日本語".into()]).unwrap();
        assert_eq!(&encoded[..20], &[20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0]);
        let units: Vec<u16> = encoded[20..].as_chunks::<2>().0.iter()
            .map(|pair| u16::from_le_bytes(*pair)).collect();
        assert_eq!(units, vec![67, 58, 92, 97, 32, 98, 92, 0xD83D, 0xDE00, 46, 116, 120, 116, 0,
            68, 58, 92, 0x65E5, 0x672C, 0x8A9E, 0, 0]);
    }

    #[test]
    fn empty_dropfiles_still_contains_two_wide_terminators_and_rejects_embedded_nul() {
        assert_eq!(&encode_dropfiles(&[]).unwrap()[20..], &[0, 0, 0, 0]);
        assert!(encode_dropfiles(&["C:\\safe\0evil".into()]).is_err());
    }

    #[test]
    fn file_input_is_one_bounded_json_array_not_multiple_commands() {
        assert_eq!(read_paths(&mut Cursor::new(r#"[" C:\\日本語\\a b "]"#)).unwrap(), vec![" C:\\日本語\\a b "]);
        for bytes in [b"[1]".as_slice(), b"{}", b"[\"path\"]\n[]"] {
            assert!(read_paths(&mut Cursor::new(bytes)).is_err());
        }
        let mut exact = b"[]".to_vec();
        exact.resize(crate::protocol::MAX_INPUT_LINE_BYTES, b' ');
        assert!(read_paths(&mut Cursor::new(&exact)).unwrap().is_empty());
        exact.push(b' ');
        assert!(read_paths(&mut Cursor::new(exact)).is_err());
    }
}
