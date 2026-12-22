//! Referenced-executable icon lookup. Icons are bounded PNGs held in memory,
//! never fields on history items; clear the cache on profile lock/runtime stop.

use async_trait::async_trait;
use desktop_contracts::{DesktopError, DesktopResult};
use futures_util::{
    FutureExt,
    future::{BoxFuture, Shared},
};
use image::DynamicImage;
use std::{
    collections::{HashSet, VecDeque},
    sync::{Arc, Mutex},
};

pub const APP_ICON_PIXELS: u32 = 32;
pub const MAX_CACHED_APP_ICONS: usize = 64;
pub const MAX_APP_ICON_DATA_URL_CHARS: usize = 64 * 1024;

/// The caller supplies the current profile/catalog authority, not a renderer's
/// list of paths. Reference membership uses the exact contracts model string.
#[async_trait]
pub trait ReferencedExecutables: Send + Sync {
    async fn referenced_executables(&self) -> DesktopResult<HashSet<String>>;
}

/// Blocking OS boundary, injectable without replacing the real image codec.
/// `executable` is a contracts model string; native implementations decode it.
pub trait AppIconLookup: Send + Sync {
    fn get_file_icon(&self, executable: &str) -> DesktopResult<Option<DynamicImage>>;
}

type PendingIcon = Shared<BoxFuture<'static, Option<Arc<str>>>>;

pub struct AppIconService {
    references: Arc<dyn ReferencedExecutables>,
    lookup: Arc<dyn AppIconLookup>,
    max_data_url_chars: usize,
    // At most 64 entries: a linear scan is small, and keeps recency and pending
    // lookup ownership in one structure instead of a second map/index.
    cache: Mutex<VecDeque<(String, PendingIcon)>>,
}

impl AppIconService {
    pub fn new(
        references: Arc<dyn ReferencedExecutables>,
        lookup: Arc<dyn AppIconLookup>,
        max_data_url_chars: usize,
    ) -> Self {
        Self {
            references,
            lookup,
            max_data_url_chars,
            cache: Mutex::new(VecDeque::new()),
        }
    }

    /// Check current references even on cache hits. Concurrent requests share
    /// pending work; unavailable/oversized/failed lookups are cached as None.
    pub async fn get_icon(&self, executable: &str) -> DesktopResult<Option<String>> {
        if !self
            .references
            .referenced_executables()
            .await?
            .contains(executable)
        {
            return Ok(None);
        }
        let pending = {
            let mut cache = self
                .cache
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let cached = cache
                .iter()
                .position(|(path, _)| path == executable)
                .and_then(|index| cache.remove(index));
            if let Some((path, pending)) = cached {
                cache.push_back((path, pending.clone()));
                pending
            } else {
                let lookup = self.lookup.clone();
                let path = executable.to_owned();
                let max_chars = self.max_data_url_chars;
                let pending = async move {
                    tokio::task::spawn_blocking(move || {
                        let image = lookup.get_file_icon(&path).ok()??;
                        if image.width() == 0 || image.height() == 0 {
                            return None;
                        }
                        let resized;
                        let image = if image.width() > APP_ICON_PIXELS
                            || image.height() > APP_ICON_PIXELS
                        {
                            resized = image.resize_exact(
                                APP_ICON_PIXELS,
                                APP_ICON_PIXELS,
                                image::imageops::FilterType::Lanczos3,
                            );
                            &resized
                        } else {
                            &image
                        };
                        let data_url = crate::images::png_data_url(image).ok()?;
                        (data_url.len() <= max_chars).then(|| Arc::<str>::from(data_url))
                    })
                    .await
                    .ok()
                    .flatten()
                }
                .boxed()
                .shared();
                cache.push_back((executable.to_owned(), pending.clone()));
                if cache.len() > MAX_CACHED_APP_ICONS {
                    cache.pop_front();
                }
                pending
            }
        };
        let icon = pending.await;
        // A native lookup can outlive a catalog mutation/profile lock. Do not
        // hand out that result on the strength of the earlier reference check.
        if icon.is_some()
            && !self
                .references
                .referenced_executables()
                .await?
                .contains(executable)
        {
            return Ok(None);
        }
        Ok(icon.map(|value| value.to_string()))
    }

    pub fn clear(&self) {
        self.cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
    }
}

fn unavailable() -> DesktopError {
    DesktopError::new("APP_ICON_UNAVAILABLE", "The executable icon is unavailable")
}

/// Retry stored Windows process paths with the same shell-compatible spellings
/// as app-icon-service.ts. Authorization/cache keys remain the original path.
pub fn get_file_icon_with_windows_path_fallback(
    executable: &str,
    mut lookup: impl FnMut(&str) -> DesktopResult<Option<DynamicImage>>,
) -> DesktopResult<Option<DynamicImage>> {
    let mut empty = false;
    let candidates = windows_shell_fallbacks(executable);
    for candidate in std::iter::once(executable).chain(candidates.iter().map(String::as_str)) {
        match lookup(candidate) {
            Ok(Some(image)) if image.width() > 0 && image.height() > 0 => return Ok(Some(image)),
            Ok(_) => empty = true,
            Err(_) => {}
        }
    }
    if empty { Ok(None) } else { Err(unavailable()) }
}

fn windows_shell_fallbacks(executable: &str) -> Vec<String> {
    let mut paths = Vec::new();
    if let Some(unc) = executable.strip_prefix(r"\\?\UNC\") {
        paths.push(format!(r"\\{unc}"));
    } else if let Some(path) = executable.strip_prefix(r"\\?\") {
        paths.push(path.to_owned());
    }
    let normalized = normalize_windows_path(executable);
    if normalized != executable && !paths.contains(&normalized) {
        paths.push(normalized);
    }
    paths
}

/// The relevant win32.normalize rules: drive/UNC roots, slash conversion,
/// dot segments and trailing separators. This must also work on Unix so the
/// fallback policy has deterministic cross-platform tests.
fn normalize_windows_path(path: &str) -> String {
    if path.is_empty() {
        return ".".into();
    }
    let path = path.replace('/', "\\");
    let bytes = path.as_bytes();
    let trailing = path.ends_with('\\');
    let mut root = String::new();
    let mut absolute = false;
    let mut start = 0;
    if bytes[0] == b'\\' {
        absolute = true;
        start = 1;
        root.push('\\');
        if bytes.get(1) == Some(&b'\\') {
            let server_start = 2;
            let server_end = path[server_start..]
                .find('\\')
                .map(|end| server_start + end);
            if let Some(server_end) = server_end.filter(|end| *end > server_start) {
                let mut share_start = server_end;
                while bytes.get(share_start) == Some(&b'\\') {
                    share_start += 1;
                }
                let share_end = path[share_start..]
                    .find('\\')
                    .map_or(path.len(), |end| share_start + end);
                if share_start < share_end {
                    root = format!(
                        "\\\\{}\\{}\\",
                        &path[server_start..server_end],
                        &path[share_start..share_end]
                    );
                    start = share_end;
                }
            }
        }
    } else if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        root.push_str(&path[..2]);
        start = 2;
        if bytes.get(2) == Some(&b'\\') {
            absolute = true;
            root.push('\\');
            start = 3;
        }
    }
    let mut parts: Vec<&str> = Vec::new();
    for part in path[start..].split('\\') {
        match part {
            "" | "." => {}
            ".." if parts.last().is_some_and(|part| *part != "..") => {
                parts.pop();
            }
            ".." if absolute => {}
            _ => parts.push(part),
        }
    }
    let mut tail = parts.join("\\");
    if tail.is_empty() && !absolute {
        tail.push('.');
    }
    if trailing && !tail.is_empty() {
        tail.push('\\');
    }
    root.push_str(&tail);
    root
}

/// Windows uses native shell extraction on an OLE STA. Other platforms have no
/// native implementation here and deliberately answer None (no child process).
pub struct SystemAppIconLookup {
    #[cfg(windows)]
    sta: crate::windows::StaThread,
}

impl SystemAppIconLookup {
    pub fn new() -> DesktopResult<Self> {
        Ok(Self {
            #[cfg(windows)]
            sta: crate::windows::StaThread::new("app-icons")?,
        })
    }
}

impl AppIconLookup for SystemAppIconLookup {
    fn get_file_icon(&self, executable: &str) -> DesktopResult<Option<DynamicImage>> {
        #[cfg(windows)]
        {
            let executable = crate::images::native_text(executable);
            // Shell must never resolve a relative path against its working
            // directory; history's source-app paths are absolute process paths.
            if !std::path::Path::new(&executable).is_absolute() || executable.contains('\0') {
                return Ok(None);
            }
            self.sta
                .call(move || get_file_icon_with_windows_path_fallback(&executable, native::lookup))
        }
        #[cfg(not(windows))]
        {
            let _ = executable;
            Ok(None)
        }
    }
}

// All handles and raw DIB memory remain on the parent's dedicated STA. Only
// owned Rust RGBA pixels cross this boundary.
#[cfg(windows)]
#[allow(unsafe_code)]
mod native {
    use super::*;
    use ::windows::{
        Win32::{
            Graphics::Gdi::{
                BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleDC, CreateDIBSection,
                DIB_RGB_COLORS, DeleteDC, DeleteObject, GdiFlush, HBITMAP, HDC, HGDIOBJ,
                SelectObject,
            },
            Storage::FileSystem::FILE_FLAGS_AND_ATTRIBUTES,
            UI::{
                Shell::{ExtractIconExW, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON, SHGetFileInfoW},
                WindowsAndMessaging::{DI_NORMAL, DestroyIcon, DrawIconEx, HICON},
            },
        },
        core::PCWSTR,
    };

    struct OwnedIcon(HICON);
    impl Drop for OwnedIcon {
        fn drop(&mut self) {
            unsafe {
                let _ = DestroyIcon(self.0);
            }
        }
    }
    struct OwnedDc(HDC);
    impl Drop for OwnedDc {
        fn drop(&mut self) {
            unsafe {
                let _ = DeleteDC(self.0);
            }
        }
    }
    struct OwnedBitmap(HBITMAP);
    impl Drop for OwnedBitmap {
        fn drop(&mut self) {
            unsafe {
                let _ = DeleteObject(HGDIOBJ(self.0.0));
            }
        }
    }

    pub(super) fn lookup(executable: &str) -> DesktopResult<Option<DynamicImage>> {
        let wide: Vec<u16> = executable
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let mut info = SHFILEINFOW::default();
        // SAFETY: the NUL-terminated path and sized output live through this
        // call. SHGFI_ICON transfers ownership of any returned HICON to us.
        unsafe {
            SHGetFileInfoW(
                PCWSTR(wide.as_ptr()),
                FILE_FLAGS_AND_ATTRIBUTES(0),
                Some(&mut info),
                std::mem::size_of::<SHFILEINFOW>() as u32,
                SHGFI_ICON | SHGFI_LARGEICON,
            );
        }
        if !info.hIcon.is_invalid() {
            let icon = OwnedIcon(info.hIcon);
            if let Ok(image) = rasterize(icon.0) {
                return Ok(Some(image));
            }
        }
        let mut large = HICON::default();
        // SAFETY: ExtractIconExW writes one owned large icon into `large`.
        unsafe {
            ExtractIconExW(PCWSTR(wide.as_ptr()), 0, Some(&mut large), None, 1);
        }
        if large.is_invalid() {
            return Ok(None);
        }
        let icon = OwnedIcon(large);
        rasterize(icon.0).map(Some)
    }

    const EDGE: i32 = APP_ICON_PIXELS as i32;
    const BYTES: usize = APP_ICON_PIXELS as usize * APP_ICON_PIXELS as usize * 4;

    struct Surface {
        dc: OwnedDc,
        _bitmap: OwnedBitmap,
        previous: HGDIOBJ,
        pixels: std::ptr::NonNull<u8>,
    }
    impl Surface {
        fn new() -> DesktopResult<Self> {
            // SAFETY: every acquired GDI object is immediately owned; no object
            // is deleted while selected into a DC. The DIB is exactly BYTES.
            unsafe {
                let dc = OwnedDc(CreateCompatibleDC(None));
                if dc.0.is_invalid() {
                    return Err(unavailable());
                }
                let header = BITMAPINFO {
                    bmiHeader: BITMAPINFOHEADER {
                        biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                        biWidth: EDGE,
                        biHeight: -EDGE,
                        biPlanes: 1,
                        biBitCount: 32,
                        biCompression: BI_RGB.0,
                        ..Default::default()
                    },
                    ..Default::default()
                };
                let mut pixels = std::ptr::null_mut();
                let bitmap = OwnedBitmap(
                    CreateDIBSection(Some(dc.0), &header, DIB_RGB_COLORS, &mut pixels, None, 0)
                        .map_err(|_| unavailable())?,
                );
                let pixels = std::ptr::NonNull::new(pixels.cast::<u8>()).ok_or_else(unavailable)?;
                let previous = SelectObject(dc.0, HGDIOBJ(bitmap.0.0));
                if previous.is_invalid() {
                    return Err(unavailable());
                }
                Ok(Self {
                    dc,
                    _bitmap: bitmap,
                    previous,
                    pixels,
                })
            }
        }

        fn draw(&mut self, icon: HICON, background: u8) -> DesktopResult<&[u8]> {
            // SAFETY: the selected, top-down, 32bpp DIB owns BYTES writable
            // bytes until Surface drops. GdiFlush completes queued drawing
            // before CPU reads/reuses that allocation.
            unsafe {
                std::slice::from_raw_parts_mut(self.pixels.as_ptr(), BYTES).fill(background);
                DrawIconEx(self.dc.0, 0, 0, icon, EDGE, EDGE, 0, None, DI_NORMAL)
                    .map_err(|_| unavailable())?;
                if !GdiFlush().as_bool() {
                    return Err(unavailable());
                }
                Ok(std::slice::from_raw_parts(self.pixels.as_ptr(), BYTES))
            }
        }
    }
    impl Drop for Surface {
        fn drop(&mut self) {
            // SAFETY: restore the borrowed original bitmap before owned DC and
            // bitmap fields are released, including on drawing failures.
            unsafe {
                SelectObject(self.dc.0, self.previous);
            }
        }
    }

    fn rasterize(icon: HICON) -> DesktopResult<DynamicImage> {
        let mut surface = Surface::new()?;
        let mut black = [0_u8; BYTES];
        black.copy_from_slice(surface.draw(icon, 0)?);
        let white = surface.draw(icon, 255)?;
        let mut rgba = Vec::with_capacity(BYTES);
        // Two backgrounds recover coverage for both modern alpha icons and
        // legacy AND-mask icons; GetDIBits' alpha is undefined for the latter.
        for (black, white) in black
            .as_chunks::<4>()
            .0
            .iter()
            .zip(white.as_chunks::<4>().0)
        {
            let transparency = (0..3)
                .map(|channel| white[channel].saturating_sub(black[channel]))
                .max()
                .unwrap_or(255);
            let alpha = 255 - transparency;
            let channel = |index: usize| {
                if alpha == 0 {
                    0
                } else {
                    ((u32::from(black[index]) * 255 + u32::from(alpha) / 2) / u32::from(alpha))
                        .min(255) as u8
                }
            };
            rgba.extend_from_slice(&[channel(2), channel(1), channel(0), alpha]);
        }
        image::RgbaImage::from_raw(APP_ICON_PIXELS, APP_ICON_PIXELS, rgba)
            .map(DynamicImage::ImageRgba8)
            .ok_or_else(unavailable)
    }
}
