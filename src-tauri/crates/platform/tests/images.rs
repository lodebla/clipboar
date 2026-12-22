use base64::{Engine as _, engine::general_purpose::STANDARD};
use desktop_contracts::{
    ClipboardType, FileEntry, FilePreview, HistoryPayload, ports::ThumbnailGenerator,
};
use desktop_platform::images::{
    DESKTOP_THUMBNAIL_MAX_BYTES, DesktopThumbnailGenerator, PreviewImageFormat, decode_data_url,
    native_text, png_data_url, read_image_dimensions,
};
use image::{
    DynamicImage, GenericImageView, GrayImage, ImageFormat, Luma, Rgba, RgbaImage,
    codecs::png::{CompressionType, FilterType, PngEncoder},
};
use std::io::Cursor;

fn payload(content: String) -> HistoryPayload {
    HistoryPayload {
        id: "img-1".into(),
        clip_type: ClipboardType::Image,
        content,
        files: None,
    }
}

fn solid(width: u32, height: u32) -> DynamicImage {
    DynamicImage::ImageRgba8(RgbaImage::from_pixel(
        width,
        height,
        Rgba([37, 91, 173, 255]),
    ))
}

fn noise(width: u32, height: u32) -> DynamicImage {
    let mut state = 0x1234_5678_u32;
    DynamicImage::ImageRgba8(RgbaImage::from_fn(width, height, |_, _| {
        let mut pixel = [0; 4];
        for channel in &mut pixel {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            *channel = state as u8;
        }
        Rgba(pixel)
    }))
}

fn encoded(image: &DynamicImage, format: ImageFormat) -> Vec<u8> {
    let mut output = Cursor::new(Vec::new());
    image.write_to(&mut output, format).unwrap();
    output.into_inner()
}

fn data_url(mime: &str, bytes: &[u8]) -> String {
    format!("data:{mime};base64,{}", STANDARD.encode(bytes))
}

// TS: scales large images into the 640x480 bounds with a valid record.
#[tokio::test]
async fn scales_large_images_into_the_640x480_bounds_with_a_valid_record() {
    let thumbnail = DesktopThumbnailGenerator::new()
        .generate(&payload(png_data_url(&solid(1280, 720)).unwrap()), 7)
        .await
        .unwrap();
    assert_eq!(thumbnail.id, "img-1");
    assert_eq!((thumbnail.width, thumbnail.height), (640, 360));
    assert_eq!(thumbnail.format, "image/png");
    assert_eq!(thumbnail.media_revision, 7.0);
    assert_eq!(thumbnail.byte_length, thumbnail.data_url.len());
    assert_eq!(
        decode_data_url(&thumbnail.data_url).unwrap().dimensions(),
        (640, 360)
    );
}

// TS: never returns the original bytes for an image already inside the bounds.
#[tokio::test]
async fn never_returns_the_original_bytes_for_an_image_already_inside_the_bounds() {
    for (size, expected) in [(8, 4), (1, 2), (2, 1)] {
        let content = png_data_url(&solid(size, size)).unwrap();
        let thumbnail = DesktopThumbnailGenerator::new()
            .generate(&payload(content.clone()), 1)
            .await
            .unwrap();
        assert_ne!(thumbnail.data_url, content);
        assert_eq!((thumbnail.width, thumbnail.height), (expected, expected));
        assert!(thumbnail.width <= 320);
        assert_eq!(
            decode_data_url(&thumbnail.data_url).unwrap().dimensions(),
            (expected, expected)
        );
    }
}

// TS: shrinks until the rendition fits the byte cap.
#[tokio::test]
async fn shrinks_until_the_rendition_fits_the_byte_cap() {
    let image = noise(320, 240);
    let mut bytes = Vec::new();
    image
        .write_with_encoder(PngEncoder::new_with_quality(
            &mut bytes,
            CompressionType::Uncompressed,
            FilterType::NoFilter,
        ))
        .unwrap();
    let content = data_url("image/png", &bytes);
    assert!(png_data_url(&image).unwrap().len() > DESKTOP_THUMBNAIL_MAX_BYTES);
    let thumbnail = DesktopThumbnailGenerator::new()
        .generate(&payload(content), 1)
        .await
        .unwrap();
    assert!(thumbnail.byte_length <= DESKTOP_THUMBNAIL_MAX_BYTES);
    assert_eq!(thumbnail.byte_length, thumbnail.data_url.len());
    // The first reduction is floor(320 * .75), not a fixed half-sized fallback.
    assert_eq!((thumbnail.width, thumbnail.height), (240, 180));
    assert_eq!(
        decode_data_url(&thumbnail.data_url).unwrap().dimensions(),
        (240, 180)
    );
}

// TS: rejects an undecodable source.
#[tokio::test]
async fn rejects_an_undecodable_source() {
    let error = DesktopThumbnailGenerator::new()
        .generate(&payload("data:image/png;base64,broken".into()), 1)
        .await
        .unwrap_err();
    assert_eq!(error.code, "THUMBNAIL_SOURCE_INVALID");
}

// TS: generates an item-keyed preview from the first image file.
#[tokio::test]
async fn generates_an_item_keyed_preview_from_the_first_image_file() {
    let temp = tempfile::tempdir().unwrap();
    let first = temp.path().join("foto.png");
    let later = temp.path().join("later.png");
    let mut state = 0x9e37_79b9_u32;
    let image = DynamicImage::ImageLuma8(GrayImage::from_fn(800, 600, |_, _| {
        state ^= state << 13;
        state ^= state >> 17;
        state ^= state << 5;
        Luma([state as u8])
    }));
    std::fs::write(&first, encoded(&image, ImageFormat::Png)).unwrap();
    std::fs::write(&later, encoded(&solid(8, 8), ImageFormat::Png)).unwrap();
    let file = |path: &std::path::Path, kind: &str| FileEntry {
        path: desktop_contracts::native_string(&path.to_string_lossy()),
        name: path.file_name().unwrap().to_string_lossy().into_owned(),
        size: 10.0,
        extension: "png".into(),
        modified_at: None,
        preview: Some(FilePreview {
            kind: kind.into(),
            text: None,
        }),
    };
    let thumbnail = DesktopThumbnailGenerator::new()
        .generate(
            &HistoryPayload {
                id: "file-1".into(),
                clip_type: ClipboardType::File,
                content: "not a data URL".into(),
                files: Some(vec![
                    file(&temp.path().join("missing.txt"), "text"),
                    file(&first, "image"),
                    file(&later, "image"),
                ]),
            },
            3,
        )
        .await
        .unwrap();
    assert_eq!(thumbnail.id, "file-1");
    assert_eq!((thumbnail.width, thumbnail.height), (480, 360));
    assert_eq!(thumbnail.media_revision, 3.0);
    assert_eq!(
        decode_data_url(&thumbnail.data_url).unwrap().dimensions(),
        (480, 360)
    );
}

#[test]
fn decodes_png_jpeg_gif_webp_bmp_and_ico_as_real_images() {
    let image = solid(16, 12);
    for (format, mime) in [
        (ImageFormat::Png, "image/png"),
        (ImageFormat::Jpeg, "image/jpeg"),
        (ImageFormat::Gif, "image/gif"),
        (ImageFormat::WebP, "image/webp"),
        (ImageFormat::Bmp, "image/bmp"),
        (ImageFormat::Ico, "image/x-icon"),
    ] {
        let bytes = encoded(&image, format);
        assert_eq!(
            decode_data_url(&data_url(mime, &bytes))
                .unwrap()
                .dimensions(),
            (16, 12),
            "{format:?}"
        );
    }
}

#[test]
fn png_data_urls_round_trip_pixels_and_measure_utf8_bytes() {
    let image = noise(11, 9);
    let value = png_data_url(&image).unwrap();
    assert!(value.starts_with("data:image/png;base64,"));
    assert!(value.is_ascii());
    assert_eq!(
        decode_data_url(&value).unwrap().to_rgba8(),
        image.to_rgba8()
    );
}

#[test]
fn malformed_data_url_headers_and_payloads_fail_without_panicking() {
    for value in [
        "ééé,anything",
        "notdata:image/png;base64,AAAA",
        "data:text/plain;base64,AAAA",
        "data:image/png;base64,!",
        "data:image/svg+xml,%",
        "data:image/svg+xml,%xx",
    ] {
        assert!(decode_data_url(value).is_err(), "{value}");
    }
    let png = encoded(&solid(3, 2), ImageFormat::Png);
    let value = format!(
        "DATA:IMAGE/PNG;charset=utf-8;BASE64,{}",
        STANDARD.encode(&png).trim_end_matches('=')
    );
    assert_eq!(decode_data_url(&value).unwrap().dimensions(), (3, 2));
    let svg = "data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='3'%20height='2'%3E%3Crect%20width='3'%20height='2'%20fill='red'/%3E%3C/svg%3E";
    assert_eq!(decode_data_url(svg).unwrap().dimensions(), (3, 2));
}

#[test]
fn decodes_svg_without_loading_local_or_network_resources() {
    let temp = tempfile::tempdir().unwrap();
    let local = temp.path().join("external.svg");
    std::fs::write(&local, r##"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#ff0000"/></svg>"##).unwrap();
    let svg = format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="8" height="8"><rect width="8" height="8" fill="#0000ff"/><image xlink:href="{}" width="8" height="8"/><image xlink:href="https://127.0.0.1/external.svg" width="8" height="8"/></svg>"##,
        local.display()
    );
    let image = decode_data_url(&data_url("image/svg+xml", svg.as_bytes()))
        .unwrap()
        .to_rgba8();
    assert_eq!(image.dimensions(), (8, 8));
    assert!(image.pixels().all(|pixel| pixel.0 == [0, 0, 255, 255]));
}

#[test]
fn svg_alpha_is_straight_not_premultiplied_in_the_returned_image() {
    let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4" fill="#ff0000" fill-opacity="0.5"/></svg>"##;
    let image = decode_data_url(&data_url("image/svg+xml", svg.as_bytes()))
        .unwrap()
        .to_rgba8();
    let pixel = image.get_pixel(2, 2).0;
    assert_eq!(&pixel[..3], &[255, 0, 0]);
    assert!((127..=128).contains(&pixel[3]));
}

#[test]
fn native_text_uses_the_host_lossless_utf16_model() {
    let native = "literal \u{fdd0} and emoji 🦀";
    assert_eq!(
        native_text(&desktop_contracts::native_string(native)),
        native
    );
    let value = clipboard_manager_host::json::parse(br#""a\ud800b\udc00c""#).unwrap();
    assert_eq!(native_text(value.as_str().unwrap()), "a\u{fffd}b\u{fffd}c");
}

// Additional shared TS oracle: reads PNG, JPEG, GIF, WebP and ICO headers.
#[test]
fn reads_png_jpeg_gif_webp_and_ico_headers() {
    for (format, expected) in [
        (ImageFormat::Png, PreviewImageFormat::Png),
        (ImageFormat::Jpeg, PreviewImageFormat::Jpeg),
        (ImageFormat::Gif, PreviewImageFormat::Gif),
        (ImageFormat::WebP, PreviewImageFormat::Webp),
        (ImageFormat::Ico, PreviewImageFormat::Ico),
    ] {
        let dimensions = read_image_dimensions(&encoded(&solid(64, 48), format)).unwrap();
        assert_eq!(dimensions.format, expected);
        assert_eq!((dimensions.width, dimensions.height), (64, 48));
    }
}

// Additional shared TS oracle: rejects malformed and unsupported headers.
#[test]
fn rejects_malformed_and_unsupported_headers() {
    assert!(read_image_dimensions(&[0x89, 0x50, 0x4e]).is_none());
    assert!(read_image_dimensions(&[0, 1, 2, 3]).is_none());
    assert!(read_image_dimensions(&encoded(&solid(4, 4), ImageFormat::Bmp)).is_none());
    let mut png = encoded(&solid(4, 4), ImageFormat::Png);
    png[16..20].copy_from_slice(&0_u32.to_be_bytes());
    assert!(read_image_dimensions(&png).is_none());
}
