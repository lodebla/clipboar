//! Private, fsync-before-rename publication shared by profile, endpoint and settings files.
use desktop_contracts::{DesktopError, DesktopResult};
use serde_json::Value;
use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::Path,
};

fn unsupported_directory_sync(error: &io::Error) -> bool {
    #[cfg(unix)]
    {
        error.raw_os_error().is_some_and(|code| {
            [libc::EINVAL, libc::ENOTSUP, libc::EOPNOTSUPP, libc::EPERM].contains(&code)
        })
    }
    #[cfg(windows)]
    {
        matches!(error.raw_os_error(), Some(1 | 5 | 50 | 87))
    }
}

pub fn sync_parent_directory(directory: &Path) -> DesktopResult<()> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0200_0000); // FILE_FLAG_BACKUP_SEMANTICS permits directory handles.
    }
    match options.open(directory).and_then(|file| file.sync_all()) {
        Err(error) if unsupported_directory_sync(&error) => Ok(()),
        result => result.map_err(Into::into),
    }
}

/// Publish every newly created directory link, not just the final directory.
pub fn ensure_durable_directory(directory: &Path) -> DesktopResult<()> {
    if directory.as_os_str().is_empty() {
        return Ok(());
    }
    match fs::metadata(directory) {
        Ok(metadata) if metadata.is_dir() => return Ok(()),
        Ok(_) => return Err(DesktopError::new("IO", "Directory path is not a directory")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    if let Some(parent) = directory.parent().filter(|p| !p.as_os_str().is_empty()) {
        ensure_durable_directory(parent)?;
    }
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    match builder.create(directory) {
        Ok(()) => sync_parent_directory(
            directory
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or_else(|| Path::new(".")),
        ),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists && directory.is_dir() => Ok(()),
        Err(error) => Err(error.into()),
    }
}

/// Sibling temp files are exclusive and private. std::fs::rename uses MoveFileExW
/// with REPLACE_EXISTING on Windows; no unlink window is introduced on that target.
pub fn write_atomic_file(destination: &Path, bytes: &[u8]) -> DesktopResult<()> {
    let parent = destination
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    ensure_durable_directory(parent)?;
    let name = destination
        .file_name()
        .ok_or_else(|| DesktopError::invalid("Missing atomic file name"))?;
    let mut temporary_name = name.to_os_string();
    temporary_name.push(format!(".{}.tmp", uuid::Uuid::new_v4()));
    let temporary = parent.join(temporary_name);
    let mut published = false;
    let result = (|| {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, destination)?;
        published = true;
        sync_parent_directory(parent)
    })();
    if !published {
        let _ = fs::remove_file(&temporary);
    }
    result
}

pub fn write_atomic_json(destination: &Path, value: &Value) -> DesktopResult<()> {
    let mut bytes = clipboard_manager_host::json::bytes(value);
    bytes.push(b'\n');
    write_atomic_file(destination, &bytes)
}

pub(crate) fn read_json(path: &Path) -> DesktopResult<Value> {
    parse_json(&fs::read(path)?)
}
pub(crate) fn parse_json(bytes: &[u8]) -> DesktopResult<Value> {
    clipboard_manager_host::json::parse(bytes)
        .map_err(|error| DesktopError::new("INVALID_JSON", format!("{error:?}")))
}
/// Parse JSON held inside a model string, not a raw UTF-8 file. Preserve raw
/// lone surrogates accepted inside JS JSON strings without repairing invalid escapes.
pub(crate) fn parse_json_text(text: &str) -> DesktopResult<Value> {
    if !text.contains('\u{FDD0}') {
        return parse_json(text.as_bytes());
    }
    let mut bytes = Vec::with_capacity(text.len());
    let mut quoted = false;
    let mut escaped = false;
    for scalar in char::decode_utf16(clipboard_manager_host::json::utf16(text)) {
        match scalar {
            Ok(character) => {
                if escaped {
                    escaped = false;
                } else if character == '"' {
                    quoted = !quoted;
                } else if quoted && character == '\\' {
                    escaped = true;
                }
                let mut buffer = [0; 4];
                bytes.extend_from_slice(character.encode_utf8(&mut buffer).as_bytes());
            }
            Err(error) => {
                if !quoted || escaped {
                    return Err(DesktopError::new("INVALID_JSON", "Invalid JSON text"));
                }
                bytes.extend_from_slice(b"\\u");
                for shift in [12, 8, 4, 0] {
                    bytes.push(
                        b"0123456789abcdef"[((error.unpaired_surrogate() >> shift) & 15) as usize],
                    );
                }
            }
        }
    }
    parse_json(&bytes)
}
pub(crate) fn read_optional_json(path: &Path) -> DesktopResult<Option<Value>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(
            parse_json(&bytes).unwrap_or_else(|_| serde_json::json!({"invalid":true})),
        )),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}
pub(crate) fn read_optional_bytes(path: &Path) -> DesktopResult<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}
pub(crate) fn remove_file(path: &Path) -> DesktopResult<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}
pub(crate) fn pretty_json(value: &Value) -> Vec<u8> {
    let mut bytes = clipboard_manager_host::json::pretty_bytes(value);
    bytes.push(b'\n');
    bytes
}
pub(crate) fn list(path: &Path, directories: bool) -> DesktopResult<Vec<String>> {
    let entries = match fs::read_dir(path) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };
    let mut names = Vec::new();
    for entry in entries {
        let entry = entry?;
        let kind = entry.file_type()?;
        if (directories && kind.is_dir()) || (!directories && kind.is_file()) {
            names.push(
                entry
                    .file_name()
                    .into_string()
                    .map_err(|_| DesktopError::invalid("Non-Unicode repository path"))?,
            );
        }
    }
    Ok(names)
}
