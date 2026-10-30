use super::{is_safe_image_dimensions, limits};
use crate::images::{PreviewImageFormat, read_image_dimensions};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use desktop_contracts::{DesktopError, DesktopResult};
use image::{
    DynamicImage, ImageDecoder, ImageFormat, ImageReader,
    codecs::{
        jpeg::JpegEncoder,
        png::{CompressionType, FilterType as PngFilterType, PngEncoder},
    },
    imageops::FilterType,
};
use std::io::Cursor;

/// Encoded output includes the data-URL prefix and padded standard base64.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RenditionBounds {
    pub width: u32,
    pub height: u32,
    pub data_url_chars: usize,
}

pub trait PreviewImageRenderer: Send + Sync {
    /// CPU-bound: the service invokes this on Tokio's blocking pool, only after
    /// checking the response type, byte cap and PNG/JPEG source dimensions.
    fn render(&self, bytes: &[u8], bounds: RenditionBounds) -> DesktopResult<Option<String>>;
}

#[derive(Clone, Copy, Debug, Default)]
pub struct RasterImageRenderer;

impl PreviewImageRenderer for RasterImageRenderer {
    fn render(&self, bytes: &[u8], bounds: RenditionBounds) -> DesktopResult<Option<String>> {
        if bounds.width == 0 || bounds.height == 0 {
            return Ok(None);
        }
        let Some(dimensions) = read_image_dimensions(bytes) else {
            return Ok(None);
        };
        if !is_safe_image_dimensions(dimensions.width, dimensions.height) {
            return Ok(None);
        }
        let format = match dimensions.format {
            PreviewImageFormat::Png => ImageFormat::Png,
            PreviewImageFormat::Jpeg => ImageFormat::Jpeg,
            _ => return Ok(None),
        };
        let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
        let mut decode_limits = image::Limits::default();
        decode_limits.max_image_width = Some(limits::SOURCE_IMAGE_DIMENSION);
        decode_limits.max_image_height = Some(limits::SOURCE_IMAGE_DIMENSION);
        decode_limits.max_alloc = Some(256 * 1024 * 1024);
        reader.limits(decode_limits);
        let decoder = reader.into_decoder().map_err(|_| invalid_image())?;
        if decoder.total_bytes() > 256 * 1024 * 1024 {
            return Ok(None);
        }
        let source = DynamicImage::from_decoder(decoder).map_err(|_| invalid_image())?;
        if !is_safe_image_dimensions(source.width(), source.height()) {
            return Ok(None);
        }
        let scale = 1.0_f64
            .min(f64::from(bounds.width) / f64::from(source.width()))
            .min(f64::from(bounds.height) / f64::from(source.height()));
        let mut width = (f64::from(source.width()) * scale).floor().max(1.0) as u32;
        let mut height = (f64::from(source.height()) * scale).floor().max(1.0) as u32;
        loop {
            let resized;
            let rendition = if (source.width(), source.height()) == (width, height) {
                &source
            } else {
                resized = source.resize_exact(width, height, FilterType::Lanczos3);
                &resized
            };
            // Borrow RGB sources; otherwise convert just once per rendition.
            let converted;
            let rgb = if let Some(rgb) = rendition.as_rgb8() {
                rgb
            } else {
                converted = rendition.to_rgb8();
                &converted
            };
            for quality in [80, 65, 50, 35] {
                let mut encoded = Vec::new();
                if JpegEncoder::new_with_quality(&mut encoded, quality)
                    .encode(rgb.as_raw(), width, height, image::ExtendedColorType::Rgb8)
                    .is_ok()
                    && let Some(data_url) = data_url("image/jpeg", &encoded, bounds.data_url_chars)
                {
                    return Ok(Some(data_url));
                }
            }
            let mut encoded = Vec::new();
            if rendition
                .write_with_encoder(PngEncoder::new_with_quality(
                    &mut encoded,
                    CompressionType::Default,
                    PngFilterType::Adaptive,
                ))
                .is_ok()
                && let Some(data_url) = data_url("image/png", &encoded, bounds.data_url_chars)
            {
                return Ok(Some(data_url));
            }
            if width == 1 && height == 1 {
                return Ok(None);
            }
            width = (f64::from(width) * 0.75).floor().max(1.0) as u32;
            height = (f64::from(height) * 0.75).floor().max(1.0) as u32;
        }
    }
}

fn data_url(mime: &str, encoded: &[u8], max_chars: usize) -> Option<String> {
    let length = 5 + mime.len() + 8 + encoded.len().div_ceil(3) * 4;
    if length > max_chars {
        return None;
    }
    let mut data_url = String::with_capacity(length);
    data_url.push_str("data:");
    data_url.push_str(mime);
    data_url.push_str(";base64,");
    STANDARD.encode_string(encoded, &mut data_url);
    Some(data_url)
}

fn invalid_image() -> DesktopError {
    DesktopError::new(
        "LINK_PREVIEW_IMAGE_INVALID",
        "Link preview image cannot be decoded",
    )
}
