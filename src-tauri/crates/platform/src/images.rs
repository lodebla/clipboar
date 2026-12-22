//! Raster codecs shared by clipboard, drag and derived desktop thumbnails.

use async_trait::async_trait;
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use desktop_contracts::{
    ClipboardType, DesktopError, DesktopResult, HistoryPayload, HistoryThumbnail,
    ports::ThumbnailGenerator,
};
use image::{
    DynamicImage, ImageDecoder, ImageFormat, ImageReader,
    codecs::png::{CompressionType, FilterType as PngFilterType, PngEncoder},
    imageops::FilterType,
};
use std::io::{Cursor, Read};

pub const DESKTOP_THUMBNAIL_MAX_WIDTH: u32 = 640;
pub const DESKTOP_THUMBNAIL_MAX_HEIGHT: u32 = 480;
/// Includes the PNG data URL prefix and base64, not just the encoded PNG bytes.
pub const DESKTOP_THUMBNAIL_MAX_BYTES: usize = 256 * 1024;
const SHRINK_FACTOR: f64 = 0.75;
const MAX_SOURCE_BYTES: usize = 64 * 1024 * 1024;
const MAX_SOURCE_DIMENSION: u32 = 32_768;
const MAX_DECODE_BYTES: u64 = 512 * 1024 * 1024;

/// Convert a contracts model string at the native text/path boundary. Lone
/// UTF-16 units become replacement characters; the host's marker never leaks.
pub fn native_text(model: &str) -> String {
    clipboard_manager_host::json::utf8_lossy(model)
}

fn invalid_image() -> DesktopError {
    DesktopError::new(
        "IMAGE_INVALID",
        "Image source is invalid or exceeds decoding limits",
    )
}

/// Decode the first frame of a supported raster, or rasterize a resource-free
/// SVG. MIME aliases do not choose a raster decoder: the encoded bytes do.
pub fn decode_data_url(value: &str) -> DesktopResult<DynamicImage> {
    let (header, data) = value.split_once(',').ok_or_else(invalid_image)?;
    if !header
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("data:"))
    {
        return Err(invalid_image());
    }
    let mut parameters = header[5..].split(';');
    let mime = parameters.next().ok_or_else(invalid_image)?;
    if !mime
        .get(..6)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("image/"))
    {
        return Err(invalid_image());
    }
    let base64 = parameters.any(|parameter| parameter.eq_ignore_ascii_case("base64"));
    let bytes = if base64 {
        if data.len() > MAX_SOURCE_BYTES.div_ceil(3) * 4 + 1024 {
            return Err(invalid_image());
        }
        let compact;
        let data = if data.bytes().any(|byte| byte.is_ascii_whitespace()) {
            compact = data
                .bytes()
                .filter(|byte| !byte.is_ascii_whitespace())
                .collect::<Vec<_>>();
            compact.as_slice()
        } else {
            data.as_bytes()
        };
        STANDARD
            .decode(data)
            .or_else(|_| STANDARD_NO_PAD.decode(data))
            .map_err(|_| invalid_image())?
    } else {
        decode_percent_bytes(data)?
    };
    decode_image_bytes(&bytes, mime.eq_ignore_ascii_case("image/svg+xml"))
}

fn decode_percent_bytes(value: &str) -> DesktopResult<Vec<u8>> {
    if value.len() > MAX_SOURCE_BYTES.saturating_mul(3) {
        return Err(invalid_image());
    }
    let mut result = Vec::with_capacity(value.len().min(MAX_SOURCE_BYTES));
    let mut input = value.as_bytes().iter().copied();
    while let Some(byte) = input.next() {
        let byte = if byte == b'%' {
            let hi = input
                .next()
                .and_then(|byte| (byte as char).to_digit(16))
                .ok_or_else(invalid_image)?;
            let lo = input
                .next()
                .and_then(|byte| (byte as char).to_digit(16))
                .ok_or_else(invalid_image)?;
            ((hi << 4) | lo) as u8
        } else {
            byte
        };
        if result.len() == MAX_SOURCE_BYTES {
            return Err(invalid_image());
        }
        result.push(byte);
    }
    Ok(result)
}

fn decode_image_bytes(bytes: &[u8], svg_hint: bool) -> DesktopResult<DynamicImage> {
    if bytes.is_empty() || bytes.len() > MAX_SOURCE_BYTES {
        return Err(invalid_image());
    }
    if let Ok(format) = image::guess_format(bytes) {
        if !matches!(
            format,
            ImageFormat::Png
                | ImageFormat::Jpeg
                | ImageFormat::Gif
                | ImageFormat::WebP
                | ImageFormat::Bmp
                | ImageFormat::Ico
        ) {
            return Err(invalid_image());
        }
        let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
        let mut limits = image::Limits::default();
        limits.max_image_width = Some(MAX_SOURCE_DIMENSION);
        limits.max_image_height = Some(MAX_SOURCE_DIMENSION);
        limits.max_alloc = Some(MAX_DECODE_BYTES);
        reader.limits(limits);
        let decoder = reader.into_decoder().map_err(|_| invalid_image())?;
        if decoder.total_bytes() > MAX_DECODE_BYTES {
            return Err(invalid_image());
        }
        return DynamicImage::from_decoder(decoder).map_err(|_| invalid_image());
    }
    let text = std::str::from_utf8(bytes).map_err(|_| invalid_image())?;
    if !svg_hint
        && !text
            .trim_start_matches(['\u{feff}', ' ', '\t', '\r', '\n'])
            .starts_with('<')
    {
        return Err(invalid_image());
    }
    let options = resvg::usvg::Options {
        // usvg's default string resolver opens arbitrary local paths. A
        // clipboard image must not gain filesystem/network authority. Embedded
        // resources are also omitted, including recursively embedded SVGs.
        image_href_resolver: resvg::usvg::ImageHrefResolver {
            resolve_data: Box::new(|_, _, _| None),
            resolve_string: Box::new(|_, _| None),
        },
        ..Default::default()
    };
    let tree = resvg::usvg::Tree::from_str(text, &options).map_err(|_| invalid_image())?;
    let size = tree.size();
    let width = size.width().ceil() as u32;
    let height = size.height().ceil() as u32;
    if width == 0
        || height == 0
        || width > MAX_SOURCE_DIMENSION
        || height > MAX_SOURCE_DIMENSION
        || u64::from(width) * u64::from(height) * 4 > MAX_DECODE_BYTES
    {
        return Err(invalid_image());
    }
    let mut pixmap = resvg::tiny_skia::Pixmap::new(width, height).ok_or_else(invalid_image)?;
    resvg::render(
        &tree,
        resvg::tiny_skia::Transform::identity(),
        &mut pixmap.as_mut(),
    );
    let mut rgba = pixmap.take();
    // Reuse the pixmap allocation, converting premultiplied SVG output to the
    // straight alpha representation used by image/clipboard PNGs.
    for pixel in rgba.as_chunks_mut::<4>().0 {
        let alpha = u32::from(pixel[3]);
        if alpha != 0 && alpha != 255 {
            for channel in &mut pixel[..3] {
                *channel = ((u32::from(*channel) * 255 + alpha / 2) / alpha).min(255) as u8;
            }
        }
    }
    image::RgbaImage::from_raw(width, height, rgba)
        .map(DynamicImage::ImageRgba8)
        .ok_or_else(invalid_image)
}

/// Always produce freshly encoded PNG bytes (no metadata or source-byte reuse).
pub fn png_data_url(image: &DynamicImage) -> DesktopResult<String> {
    if image.width() == 0 || image.height() == 0 {
        return Err(invalid_image());
    }
    let mut bytes = Vec::new();
    image
        .write_with_encoder(PngEncoder::new_with_quality(
            &mut bytes,
            CompressionType::Default,
            PngFilterType::Adaptive,
        ))
        .map_err(|error| DesktopError::new("IMAGE_ENCODING_FAILED", error.to_string()))?;
    let mut result = String::with_capacity(22 + bytes.len().div_ceil(3) * 4);
    result.push_str("data:image/png;base64,");
    STANDARD.encode_string(bytes, &mut result);
    Ok(result)
}

#[derive(Clone, Copy, Debug, Default)]
pub struct DesktopThumbnailGenerator;

impl DesktopThumbnailGenerator {
    pub const fn new() -> Self {
        Self
    }
}

#[async_trait]
impl ThumbnailGenerator for DesktopThumbnailGenerator {
    async fn generate(
        &self,
        payload: &HistoryPayload,
        media_revision: u64,
    ) -> DesktopResult<HistoryThumbnail> {
        let file = if payload.clip_type == ClipboardType::File {
            payload
                .files
                .as_ref()
                .and_then(|files| {
                    files.iter().find(|file| {
                        file.preview
                            .as_ref()
                            .is_some_and(|preview| preview.kind == "image")
                    })
                })
                .map(|file| native_text(&file.path))
        } else {
            None
        };
        let id = payload.id.clone();
        let content = payload.content.clone();
        tokio::task::spawn_blocking(move || generate_thumbnail(id, content, file, media_revision))
            .await
            .map_err(|error| DesktopError::new("THUMBNAIL_SOURCE_INVALID", error.to_string()))?
    }
}

fn generate_thumbnail(
    id: String,
    content: String,
    file: Option<String>,
    media_revision: u64,
) -> DesktopResult<HistoryThumbnail> {
    let source = (|| {
        if let Some(path) = file {
            let input = std::fs::File::open(&path)?;
            if !input.metadata()?.is_file() {
                return Err(invalid_image());
            }
            let mut bytes = Vec::new();
            input
                .take(MAX_SOURCE_BYTES as u64 + 1)
                .read_to_end(&mut bytes)?;
            decode_image_bytes(&bytes, false)
        } else {
            decode_data_url(&content)
        }
    })()
    .map_err(|_| {
        DesktopError::new(
            "THUMBNAIL_SOURCE_INVALID",
            "Thumbnail source cannot be decoded",
        )
    })?;
    let scale = 1.0_f64
        .min(f64::from(DESKTOP_THUMBNAIL_MAX_WIDTH) / f64::from(source.width()))
        .min(f64::from(DESKTOP_THUMBNAIL_MAX_HEIGHT) / f64::from(source.height()));
    let mut width = (f64::from(source.width()) * scale).round().max(1.0) as u32;
    let mut height = (f64::from(source.height()) * scale).round().max(1.0) as u32;
    loop {
        // Every pass resamples the original, avoiding cumulative degradation.
        // The same-sized case can borrow it: PNG encoding is always fresh.
        let resized;
        let rendition = if (width, height) == (source.width(), source.height()) {
            &source
        } else {
            resized = source.resize_exact(width, height, FilterType::Lanczos3);
            &resized
        };
        let data_url = png_data_url(rendition)?;
        if data_url == content {
            if width == 1 && height == 1 {
                width = 2;
                height = 2;
            } else {
                width = (width / 2).max(1);
                height = (height / 2).max(1);
            }
            continue;
        }
        let byte_length = data_url.len(); // PNG data URLs contain only ASCII.
        if byte_length <= DESKTOP_THUMBNAIL_MAX_BYTES {
            return Ok(HistoryThumbnail {
                id,
                data_url,
                width,
                height,
                format: "image/png".into(),
                byte_length,
                media_revision: media_revision as f64,
            });
        }
        if width == 1 && height == 1 {
            return Err(DesktopError::new(
                "THUMBNAIL_TOO_LARGE",
                "Thumbnail exceeds the PNG data URL byte limit",
            ));
        }
        width = (f64::from(width) * SHRINK_FACTOR).floor().max(1.0) as u32;
        height = (f64::from(height) * SHRINK_FACTOR).floor().max(1.0) as u32;
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PreviewImageFormat {
    Png,
    Jpeg,
    Gif,
    Webp,
    Ico,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ImageDimensions {
    pub format: PreviewImageFormat,
    pub width: u32,
    pub height: u32,
}

/// Header-only parity with shared/image-dimensions.ts. This deliberately does
/// not claim full decodability; callers apply their own source-pixel limits.
pub fn read_image_dimensions(bytes: &[u8]) -> Option<ImageDimensions> {
    let (format, width, height) = if bytes.len() >= 24
        && bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        && bytes.get(12..16) == Some(b"IHDR")
    {
        (PreviewImageFormat::Png, be32(bytes, 16)?, be32(bytes, 20)?)
    } else if bytes.len() >= 4 && bytes.starts_with(b"\xff\xd8") {
        let (width, height) = jpeg_dimensions(bytes)?;
        (PreviewImageFormat::Jpeg, width, height)
    } else if bytes.len() >= 10 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        (PreviewImageFormat::Gif, le16(bytes, 6)?, le16(bytes, 8)?)
    } else if bytes.len() >= 16 && bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        let (width, height) = webp_dimensions(bytes)?;
        (PreviewImageFormat::Webp, width, height)
    } else if bytes.len() >= 6 && bytes.starts_with(&[0, 0, 1, 0]) {
        let count = le16(bytes, 4)? as usize;
        if count == 0 || 6 + count * 16 > bytes.len() {
            return None;
        }
        let mut width = 0;
        let mut height = 0;
        for index in 0..count {
            let offset = 6 + index * 16;
            width = width.max(if bytes[offset] == 0 {
                256
            } else {
                u32::from(bytes[offset])
            });
            height = height.max(if bytes[offset + 1] == 0 {
                256
            } else {
                u32::from(bytes[offset + 1])
            });
        }
        (PreviewImageFormat::Ico, width, height)
    } else {
        return None;
    };
    (width > 0 && height > 0).then_some(ImageDimensions {
        format,
        width,
        height,
    })
}

fn be32(bytes: &[u8], offset: usize) -> Option<u32> {
    Some(u32::from_be_bytes(
        bytes.get(offset..offset + 4)?.try_into().ok()?,
    ))
}
fn le16(bytes: &[u8], offset: usize) -> Option<u32> {
    Some(u32::from(u16::from_le_bytes(
        bytes.get(offset..offset + 2)?.try_into().ok()?,
    )))
}
fn le24(bytes: &[u8], offset: usize) -> Option<u32> {
    Some(
        u32::from(*bytes.get(offset)?)
            | (u32::from(*bytes.get(offset + 1)?) << 8)
            | (u32::from(*bytes.get(offset + 2)?) << 16),
    )
}

fn jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let mut cursor = 2;
    while cursor < bytes.len() {
        while cursor < bytes.len() && bytes[cursor] != 0xff {
            cursor += 1;
        }
        while cursor < bytes.len() && bytes[cursor] == 0xff {
            cursor += 1;
        }
        let marker = *bytes.get(cursor)?;
        cursor += 1;
        if marker == 0 {
            continue;
        }
        if marker == 0xd9 || marker == 0xda {
            return None;
        }
        if marker == 0xd8 || marker == 1 || (0xd0..=0xd7).contains(&marker) {
            continue;
        }
        let segment = bytes.get(cursor..cursor + 2)?;
        let length = u16::from_be_bytes([segment[0], segment[1]]) as usize;
        if length < 2 || cursor + length > bytes.len() {
            return None;
        }
        if matches!(marker, 0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf) {
            if length < 7 {
                return None;
            }
            let height = u32::from(u16::from_be_bytes([bytes[cursor + 3], bytes[cursor + 4]]));
            let width = u32::from(u16::from_be_bytes([bytes[cursor + 5], bytes[cursor + 6]]));
            return Some((width, height));
        }
        cursor += length;
    }
    None
}

fn webp_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    match bytes.get(12..16)? {
        b"VP8X" if bytes.len() >= 30 => Some((1 + le24(bytes, 24)?, 1 + le24(bytes, 27)?)),
        b"VP8L" if bytes.len() >= 25 && bytes[20] == 0x2f => {
            let b1 = u32::from(bytes[21]);
            let b2 = u32::from(bytes[22]);
            let b3 = u32::from(bytes[23]);
            let b4 = u32::from(bytes[24]);
            Some((
                1 + b1 + ((b2 & 0x3f) << 8),
                1 + (b2 >> 6) + (b3 << 2) + ((b4 & 0x0f) << 10),
            ))
        }
        b"VP8 " if bytes.len() >= 30 && bytes.get(23..26) == Some(&[0x9d, 0x01, 0x2a]) => {
            Some((le16(bytes, 26)? & 0x3fff, le16(bytes, 28)? & 0x3fff))
        }
        _ => None,
    }
}
