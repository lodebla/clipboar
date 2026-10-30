use desktop_contracts::{FileEntry, FilePreview};
use std::io::{self, Read};
use std::path::Path;

pub const MAX_FILES: usize = 100;
pub const MAX_PATH_UNITS: usize = 4096;
pub const MAX_TEXT_FILE_BYTES: u64 = 1024 * 1024;
pub const MAX_PREVIEW_READ_BYTES: usize = 16 * 1024;
pub const MAX_PREVIEW_LINES: usize = 40;
pub const MAX_PREVIEW_UNITS: usize = 4096;

pub fn is_windows_absolute(path: &str) -> bool {
    let bytes = path.as_bytes();
    path.starts_with('\\')
        || path.starts_with('/')
        || (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'\\' | b'/'))
}

pub fn valid_path(path: &str) -> bool {
    !path.is_empty()
        && path.encode_utf16().count() <= MAX_PATH_UNITS
        && !path.contains(['\0', '\r', '\n'])
}

/// Parses the native 20-byte DROPFILES header, or the registered FileNameW value.
/// All paths are accepted or rejected together: malformed lists never leak a prefix.
pub fn parse_windows_file_drop(bytes: &[u8], file_name_w: bool) -> Vec<String> {
    let (offset, wide) = if file_name_w {
        (0, true)
    } else {
        if bytes.len() < 20 {
            return Vec::new();
        }
        let offset = u32::from_le_bytes(bytes[..4].try_into().expect("four bytes")) as usize;
        if offset < 20 || offset >= bytes.len() {
            return Vec::new();
        }
        (
            offset,
            u32::from_le_bytes(bytes[16..20].try_into().expect("four bytes")) != 0,
        )
    };
    let data = &bytes[offset..];
    if wide && !data.len().is_multiple_of(2) {
        return Vec::new();
    }
    let text = if wide {
        String::from_utf16_lossy(
            &data
                .as_chunks::<2>()
                .0
                .iter()
                .map(|part| u16::from_le_bytes(*part))
                .collect::<Vec<_>>(),
        )
    } else {
        data.iter().map(|&b| char::from(b)).collect()
    };
    let mut paths = Vec::new();
    let mut terminated = false;
    for path in text.split('\0') {
        if path.is_empty() {
            terminated = true;
            break;
        }
        if !is_windows_absolute(path) || !valid_path(path) || paths.len() == MAX_FILES {
            return Vec::new();
        }
        paths.push(path.to_owned());
    }
    if terminated && !paths.is_empty() {
        paths
    } else {
        Vec::new()
    }
}

/// Returns a lossless contracts model string, including a possible final lone
/// surrogate when JavaScript's 4096-code-unit slice splits a Unicode scalar.
pub fn extract_text_file_preview(text: &str) -> String {
    let mut lines = text
        .strip_prefix('\u{feff}')
        .unwrap_or(text)
        .split('\n')
        .peekable();
    let mut joined = String::new();
    for index in 0..MAX_PREVIEW_LINES {
        let Some(line) = lines.next() else {
            break;
        };
        if index != 0 {
            joined.push('\n');
        }
        joined.push_str(if lines.peek().is_some() {
            line.strip_suffix('\r').unwrap_or(line)
        } else {
            line
        });
    }
    desktop_contracts::validation::slice_utf16(
        &desktop_contracts::native_string(&joined),
        MAX_PREVIEW_UNITS,
    )
}

#[derive(Clone, Copy, Debug)]
pub struct FileInfo {
    pub size: u64,
    pub modified_at: f64,
    pub is_file: bool,
}

pub trait FileCapturePort: Send + Sync {
    fn stat(&self, path: &str) -> io::Result<FileInfo>;
    fn read_prefix(&self, path: &str, max_bytes: usize) -> io::Result<Vec<u8>>;
}

#[derive(Default)]
pub struct NativeFileCapture;
impl FileCapturePort for NativeFileCapture {
    fn stat(&self, path: &str) -> io::Result<FileInfo> {
        let info = std::fs::metadata(path)?;
        let modified_at = info
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0.0, |duration| duration.as_secs_f64() * 1000.0);
        Ok(FileInfo {
            size: info.len(),
            modified_at,
            is_file: info.is_file(),
        })
    }
    fn read_prefix(&self, path: &str, max_bytes: usize) -> io::Result<Vec<u8>> {
        let file = std::fs::File::open(path)?;
        let mut result = Vec::with_capacity(max_bytes);
        file.take(max_bytes as u64).read_to_end(&mut result)?;
        Ok(result)
    }
}

pub fn describe_clipboard_files(paths: &[String], port: &dyn FileCapturePort) -> Vec<FileEntry> {
    let mut files = Vec::with_capacity(paths.len().min(MAX_FILES));
    for path in paths.iter().take(MAX_FILES) {
        if !valid_path(path) {
            continue;
        }
        let Ok(info) = port.stat(path) else {
            continue;
        };
        if !info.is_file || info.size > 9_007_199_254_740_991 {
            continue;
        }
        let name = if is_windows_absolute(path) {
            path.rsplit(['\\', '/']).next().unwrap_or(path)
        } else {
            path.rsplit('/').next().unwrap_or(path)
        };
        if name.encode_utf16().count() > 255 {
            continue;
        }
        let extension = name
            .rsplit_once('.')
            .filter(|(stem, _)| !stem.is_empty())
            .map_or_else(String::new, |(_, extension)| {
                desktop_contracts::validation::slice_utf16(
                    &desktop_contracts::native_string(&extension.to_lowercase()),
                    32,
                )
            });
        let image = matches!(
            extension.as_str(),
            "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "ico"
        );
        let mut preview = FilePreview {
            kind: if image { "image" } else { "none" }.into(),
            text: None,
        };
        if is_text_extension(&extension)
            && info.size <= MAX_TEXT_FILE_BYTES
            && let Ok(bytes) =
                port.read_prefix(path, (info.size as usize).min(MAX_PREVIEW_READ_BYTES))
            && bytes.len() <= MAX_TEXT_FILE_BYTES as usize
        {
            preview = FilePreview {
                kind: "text".into(),
                text: Some(extract_text_file_preview(&String::from_utf8_lossy(&bytes))),
            };
        }
        files.push(FileEntry {
            path: desktop_contracts::native_string(path),
            name: desktop_contracts::native_string(name),
            size: info.size as f64,
            extension,
            modified_at: Some(info.modified_at.max(0.0)),
            preview: Some(preview),
        });
    }
    files
}

fn is_text_extension(extension: &str) -> bool {
    matches!(
        extension,
        "txt"
            | "md"
            | "csv"
            | "json"
            | "xml"
            | "yaml"
            | "yml"
            | "toml"
            | "ini"
            | "log"
            | "html"
            | "css"
            | "scss"
            | "js"
            | "jsx"
            | "ts"
            | "tsx"
            | "vue"
            | "py"
            | "rs"
            | "go"
            | "java"
            | "c"
            | "h"
            | "cpp"
            | "cs"
            | "sh"
            | "ps1"
            | "sql"
    )
}

pub fn are_files_available(files: &[FileEntry]) -> bool {
    !files.is_empty()
        && files.iter().all(|file| {
            Path::new(&crate::images::native_text(&file.path))
                .try_exists()
                .unwrap_or(false)
        })
}

pub fn file_clipboard_write_error() -> desktop_contracts::DesktopError {
    desktop_contracts::DesktopError::new(
        "FILE_CLIPBOARD_WRITE_FAILED",
        "The file list could not be written",
    )
}

/// Narrow native-write boundary: exact paths go directly into the linked
/// implementation, and no native error text or path can escape on failure.
pub fn write_file_list(
    paths: &[String],
    write: impl FnOnce(&[String]) -> io::Result<()>,
) -> desktop_contracts::DesktopResult<()> {
    write(paths).map_err(|_| file_clipboard_write_error())
}
