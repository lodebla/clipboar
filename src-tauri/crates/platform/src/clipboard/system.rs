use super::{ClipboardObservation, ClipboardObserver, files};
use desktop_contracts::ports::ClipboardPort;
use desktop_contracts::{
    ClipboardItem, ClipboardSnapshot, ClipboardType, DesktopError, DesktopResult, FileEntry,
};

fn clipboard_error() -> DesktopError {
    DesktopError::new("CLIPBOARD_UNAVAILABLE", "The clipboard is unavailable")
}

pub fn clipboard_item(
    kind: ClipboardType,
    content: String,
    files: Option<Vec<FileEntry>>,
) -> ClipboardItem {
    ClipboardItem {
        id: String::new(),
        position_id: None,
        timestamp: 0.0,
        clip_type: kind,
        content,
        language: None,
        is_pinned: false,
        source: "desktop".into(),
        searchable_text: None,
        ocr_text: None,
        files,
        source_app: None,
        snippet_tag: None,
        custom_category: None,
        exclusive_category: None,
        source_context: None,
    }
}

fn items_from_observation(value: ClipboardObservation) -> Vec<ClipboardItem> {
    let has_image = value.image.as_ref().is_some_and(|value| !value.is_empty());
    if !value.paths.is_empty() {
        let described = files::describe_clipboard_files(&value.paths, &files::NativeFileCapture);
        let mut item = ClipboardItem::from_native(clipboard_item(
            ClipboardType::File,
            value.paths.join("\n"),
            None,
        ));
        item.files = Some(described);
        return vec![item];
    }
    let mut items = Vec::with_capacity(2);
    if let Some(content) = value.image.filter(|image| !image.is_empty()) {
        items.push(ClipboardItem::from_native(clipboard_item(
            ClipboardType::Image,
            content,
            None,
        )));
    }
    if let Some(content) = value.text.filter(|text| !has_image || !text.is_empty()) {
        items.push(ClipboardItem::from_native(clipboard_item(
            ClipboardType::Text,
            content,
            None,
        )));
    }
    items
}

fn snapshot_from_observation(value: ClipboardObservation) -> DesktopResult<ClipboardSnapshot> {
    if value.stale || (value.paths.is_empty() && (value.text.is_none() || value.image.is_none())) {
        return Err(clipboard_error());
    }
    Ok(ClipboardSnapshot {
        items: items_from_observation(value),
    })
}

#[cfg(target_os = "linux")]
pub struct SystemClipboard {
    clipboard: std::sync::Mutex<arboard::Clipboard>,
}
#[cfg(target_os = "linux")]
impl SystemClipboard {
    pub fn new() -> DesktopResult<Self> {
        arboard::Clipboard::new()
            .map(|clipboard| Self {
                clipboard: std::sync::Mutex::new(clipboard),
            })
            .map_err(|_| clipboard_error())
    }
    pub fn supports_native_files(&self) -> bool {
        false
    }
    pub fn snapshot_is_complete(&self, snapshot: &ClipboardSnapshot) -> bool {
        snapshot.items.len() == 1 && snapshot.items[0].clip_type != ClipboardType::File
    }
}
#[cfg(target_os = "linux")]
impl ClipboardObserver for SystemClipboard {
    fn observe(&self) -> DesktopResult<ClipboardObservation> {
        let mut clipboard = self.clipboard.lock().map_err(|_| clipboard_error())?;
        let text = match clipboard.get_text() {
            Ok(text) => Some(text),
            Err(arboard::Error::ContentNotAvailable) => Some(String::new()),
            Err(_) => None,
        };
        let image = match clipboard.get_image() {
            Ok(image) => {
                let width = u32::try_from(image.width).map_err(|_| clipboard_error())?;
                let height = u32::try_from(image.height).map_err(|_| clipboard_error())?;
                image::RgbaImage::from_raw(width, height, image.bytes.into_owned()).and_then(
                    |image| {
                        crate::images::png_data_url(&image::DynamicImage::ImageRgba8(image)).ok()
                    },
                )
            }
            Err(arboard::Error::ContentNotAvailable) => Some(String::new()),
            Err(_) => None,
        };
        Ok(ClipboardObservation {
            text,
            image,
            source: Ok(super::source::CaptureSource::NoOwner),
            ..Default::default()
        })
    }
}
#[cfg(target_os = "linux")]
impl ClipboardPort for SystemClipboard {
    fn read_snapshot(&self) -> DesktopResult<ClipboardSnapshot> {
        snapshot_from_observation(self.observe()?)
    }
    fn write_items(&self, items: &[ClipboardItem]) -> DesktopResult<()> {
        let item = items.first().ok_or_else(clipboard_error)?;
        let mut clipboard = self.clipboard.lock().map_err(|_| clipboard_error())?;
        if item.clip_type == ClipboardType::Image {
            let image = crate::images::decode_data_url(&item.content)?.to_rgba8();
            clipboard
                .set_image(arboard::ImageData {
                    width: image.width() as usize,
                    height: image.height() as usize,
                    bytes: std::borrow::Cow::Owned(image.into_raw()),
                })
                .map_err(|_| clipboard_error())
        } else {
            clipboard
                .set_text(crate::images::native_text(&item.content))
                .map_err(|_| clipboard_error())
        }
    }
    fn file_availability(&self, files: &[FileEntry]) -> DesktopResult<bool> {
        Ok(files::are_files_available(files))
    }
}

#[cfg(windows)]
pub struct SystemClipboard {
    sta: crate::windows::StaThread,
    metadata: Option<crate::windows::StaThread>,
}
#[cfg(windows)]
impl SystemClipboard {
    pub fn new() -> DesktopResult<Self> {
        Ok(Self {
            sta: crate::windows::StaThread::new("clipboard")?,
            metadata: crate::windows::StaThread::new("clipboard-metadata").ok(),
        })
    }
    pub fn supports_native_files(&self) -> bool {
        true
    }
    pub fn snapshot_is_complete(&self, snapshot: &ClipboardSnapshot) -> bool {
        if snapshot.items.len() != 1 || snapshot.items[0].clip_type == ClipboardType::File {
            return false;
        }
        let image = snapshot.items[0].clip_type == ClipboardType::Image;
        self.sta
            .call(move || {
                let _clipboard =
                    clipboard_win::Clipboard::new_attempts(10).map_err(|_| clipboard_error())?;
                let png = clipboard_win::register_format("PNG").map(std::num::NonZeroU32::get);
                Ok(clipboard_win::EnumFormats::new().all(|format| {
                    if image {
                        matches!(format, 2 | 8 | 17) || Some(format) == png
                    } else {
                        matches!(format, 1 | 7 | 13 | 16)
                    }
                }))
            })
            .unwrap_or(false)
    }
    pub fn stage_physical_item(&self, item: &ClipboardItem) -> DesktopResult<ClipboardItem> {
        let mut staged = item.clone();
        if item.clip_type == ClipboardType::Image {
            let bmp = bitmap_bytes(&item.content)?;
            staged.content = self.sta.call(move || {
                use clipboard_win::{Getter, Setter, formats};
                let _clipboard =
                    clipboard_win::Clipboard::new_attempts(10).map_err(|_| clipboard_error())?;
                formats::Bitmap
                    .write_clipboard(&bmp)
                    .map_err(|_| clipboard_error())?;
                // Read while the same clipboard lock still excludes writers:
                // this fingerprints the GDI-converted physical raster, not
                // the PNG/JPEG source representation or a later external copy.
                let mut actual = Vec::new();
                formats::Bitmap
                    .read_clipboard(&mut actual)
                    .map_err(|_| clipboard_error())?;
                let image = image::load_from_memory(&actual).map_err(|_| clipboard_error())?;
                crate::images::png_data_url(&image)
            })?;
        } else {
            self.write_items(std::slice::from_ref(item))?;
            staged.content = if item.clip_type == ClipboardType::File {
                item.files
                    .as_deref()
                    .unwrap_or_default()
                    .iter()
                    .map(|file| file.path.as_str())
                    .collect::<Vec<_>>()
                    .join("\n")
            } else {
                desktop_contracts::native_string(&crate::images::native_text(&item.content))
            };
        }
        Ok(staged)
    }
}

/// Validates one helper-library snapshot before retaining any content or source.
/// Process launch/protocol cases from Electron are intentionally obsolete: no
/// renderer bytes or clipboard values are ever passed as command arguments.
pub fn parse_native_snapshot(value: &serde_json::Value) -> DesktopResult<ClipboardObservation> {
    if value == "stale" {
        return Ok(ClipboardObservation {
            stale: true,
            ..Default::default()
        });
    }
    let sequence = value
        .get("sequence")
        .and_then(serde_json::Value::as_u64)
        .and_then(|n| u32::try_from(n).ok())
        .ok_or_else(clipboard_error)?;
    let paths = value
        .get("paths")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(clipboard_error)?;
    if paths.len() > files::MAX_FILES {
        return Err(clipboard_error());
    }
    let mut parsed = Vec::with_capacity(paths.len());
    for path in paths {
        let path = path
            .as_str()
            .filter(|path| files::valid_path(path) && files::is_windows_absolute(path))
            .ok_or_else(clipboard_error)?;
        parsed.push(path.to_owned());
    }
    Ok(ClipboardObservation {
        source: super::source::parse_source(
            value.get("source").unwrap_or(&serde_json::Value::Null),
        ),
        sequence: Some(sequence),
        paths: parsed,
        ..Default::default()
    })
}

#[cfg(windows)]
impl ClipboardObserver for SystemClipboard {
    fn observe(&self) -> DesktopResult<ClipboardObservation> {
        // A slow owner/provenance lookup must not block physical text/image
        // reads. Keep the bounded metadata work on its own apartment.
        let native = self
            .metadata
            .as_ref()
            .ok_or_else(clipboard_error)
            .and_then(|worker| {
                worker.call_timeout(std::time::Duration::from_millis(1200), || {
                    parse_native_snapshot(&clipboard_manager_host_helper::clipboard::snapshot(
                        std::process::id(),
                    ))
                })
            });
        let mut observation = native.unwrap_or_else(|error| ClipboardObservation {
            source: Err(if error.code == "NATIVE_ADAPTER_TIMEOUT" {
                super::source::SourceOutcome::Timeout
            } else {
                super::source::SourceOutcome::Failed
            }),
            ..Default::default()
        });
        if observation.stale {
            return Ok(observation);
        }
        self.sta.call(move || {
            use clipboard_manager_host_helper::clipboard;
            use clipboard_win::{formats, get_clipboard, is_format_avail};
            if observation.paths.is_empty()
                && let Some(format) = clipboard_win::register_format("FileNameW")
                    .map(std::num::NonZeroU32::get)
                    .filter(|format| is_format_avail(*format))
                && let Ok(bytes) = get_clipboard::<Vec<u8>, _>(formats::RawData(format))
            {
                observation.paths = files::parse_windows_file_drop(&bytes, true);
            }
            if !observation.paths.is_empty() {
                observation.stale = observation
                    .sequence
                    .is_some_and(|sequence| sequence != clipboard::sequence());
                return Ok(observation);
            }
            observation.text = if is_format_avail(13) {
                get_clipboard(formats::Unicode).ok()
            } else {
                Some(String::new())
            };
            let image_bytes = if is_format_avail(2) || is_format_avail(8) || is_format_avail(17) {
                Some(get_clipboard::<Vec<u8>, _>(formats::Bitmap).ok())
            } else {
                clipboard_win::register_format("PNG")
                    .map(std::num::NonZeroU32::get)
                    .filter(|format| is_format_avail(*format))
                    .map(|png| get_clipboard::<Vec<u8>, _>(formats::RawData(png)).ok())
            };
            observation.image = match image_bytes {
                Some(bytes) => bytes
                    .and_then(|bytes| image::load_from_memory(&bytes).ok())
                    .and_then(|image| crate::images::png_data_url(&image).ok()),
                None => Some(String::new()),
            };
            observation.stale = observation
                .sequence
                .is_some_and(|sequence| sequence != clipboard::sequence());
            Ok(observation)
        })
    }
    fn sequence(&self) -> DesktopResult<Option<u32>> {
        self.sta
            .call_timeout(std::time::Duration::from_millis(1200), || {
                Ok(Some(clipboard_manager_host_helper::clipboard::sequence()))
            })
    }
}
#[cfg(windows)]
impl ClipboardPort for SystemClipboard {
    fn read_snapshot(&self) -> DesktopResult<ClipboardSnapshot> {
        snapshot_from_observation(self.observe()?)
    }
    fn write_items(&self, items: &[ClipboardItem]) -> DesktopResult<()> {
        let item = items.first().ok_or_else(clipboard_error)?;
        let kind = item.clip_type;
        let content = crate::images::native_text(&item.content);
        let paths = item.files.as_ref().map(|files| {
            files
                .iter()
                .map(|file| crate::images::native_text(&file.path))
                .collect::<Vec<_>>()
        });
        self.sta
            .call(move || {
                use clipboard_win::{formats, set_clipboard};
                match kind {
                    ClipboardType::File => files::write_file_list(
                        &paths.unwrap_or_default(),
                        clipboard_manager_host_helper::write_files::write_file_list,
                    ),
                    ClipboardType::Image => set_clipboard(formats::Bitmap, bitmap_bytes(&content)?)
                        .map_err(|_| clipboard_error()),
                    _ => set_clipboard(formats::Unicode, &content).map_err(|_| clipboard_error()),
                }
            })
            .map_err(|error| {
                if kind == ClipboardType::File {
                    files::file_clipboard_write_error()
                } else {
                    error
                }
            })
    }
    fn file_availability(&self, files: &[FileEntry]) -> DesktopResult<bool> {
        Ok(files::are_files_available(files))
    }
}

/// A BMP file of the image's RGB pixels for `CF_BITMAP`. clipboard-win's writer copies only a
/// 40-byte BITMAPINFOHEADER, so the 108-byte BITMAPV4 header (and its bitfield masks) that the
/// `image` encoder writes for RGBA pixels made every image with an alpha channel fail to stage.
/// `CF_BITMAP` carries no alpha anyway.
#[cfg(windows)]
fn bitmap_bytes(content: &str) -> DesktopResult<Vec<u8>> {
    let image = image::DynamicImage::ImageRgb8(crate::images::decode_data_url(content)?.to_rgb8());
    let mut bmp = std::io::Cursor::new(Vec::new());
    image
        .write_to(&mut bmp, image::ImageFormat::Bmp)
        .map_err(|_| clipboard_error())?;
    Ok(bmp.into_inner())
}

#[cfg(not(windows))]
impl SystemClipboard {
    pub fn stage_physical_item(&self, item: &ClipboardItem) -> DesktopResult<ClipboardItem> {
        let mut staged = item.clone();
        if item.clip_type == ClipboardType::Image {
            let image = crate::images::decode_data_url(&item.content)?.to_rgba8();
            staged.content = crate::images::png_data_url(&image::DynamicImage::ImageRgba8(image))?;
        } else {
            staged.content =
                desktop_contracts::native_string(&crate::images::native_text(&item.content));
        }
        self.write_items(std::slice::from_ref(&staged))?;
        Ok(staged)
    }
}

#[cfg(not(any(windows, target_os = "linux")))]
pub struct SystemClipboard;
#[cfg(not(any(windows, target_os = "linux")))]
impl SystemClipboard {
    pub fn new() -> DesktopResult<Self> {
        Err(clipboard_error())
    }
    pub fn supports_native_files(&self) -> bool {
        false
    }
    pub fn snapshot_is_complete(&self, _: &ClipboardSnapshot) -> bool {
        false
    }
}
#[cfg(not(any(windows, target_os = "linux")))]
impl ClipboardPort for SystemClipboard {
    fn read_snapshot(&self) -> DesktopResult<ClipboardSnapshot> {
        Err(clipboard_error())
    }
    fn write_items(&self, _: &[ClipboardItem]) -> DesktopResult<()> {
        Err(clipboard_error())
    }
    fn file_availability(&self, files: &[FileEntry]) -> DesktopResult<bool> {
        Ok(files::are_files_available(files))
    }
}
#[cfg(not(any(windows, target_os = "linux")))]
impl ClipboardObserver for SystemClipboard {
    fn observe(&self) -> DesktopResult<ClipboardObservation> {
        Err(clipboard_error())
    }
}
