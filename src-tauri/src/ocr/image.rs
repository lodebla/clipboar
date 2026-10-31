//! Image admission and the one script Rust sends to the OCR page.
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;

/// Largest image the broker hands to the page: the same bound the platform adapters apply to any
/// image they decode. The page receives it as a base64 data URL (about 4/3 of this).
pub const MAX_IMAGE_BYTES: usize = 64 * 1024 * 1024;

/// Name of the frozen global the worker page installs (`src/ocr-runtime/protocol.ts`).
pub const RUNTIME_GLOBAL: &str = "__ocrRuntime";

/// Raster formats the worker page decodes, detected from magic bytes only.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ImageFormat {
    Png,
    Jpeg,
    Webp,
    Gif,
    Bmp,
}

impl ImageFormat {
    /// Returns the format of `bytes`, or `None` when the signature is unknown, the image is empty
    /// or larger than [`MAX_IMAGE_BYTES`].
    pub fn detect(bytes: &[u8]) -> Option<Self> {
        if !accepts_len(bytes.len()) {
            return None;
        }
        match bytes {
            [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, ..] => Some(Self::Png),
            [0xFF, 0xD8, 0xFF, ..] => Some(Self::Jpeg),
            [b'G', b'I', b'F', b'8', b'7' | b'9', b'a', ..] => Some(Self::Gif),
            [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some(Self::Webp),
            [b'B', b'M', ..] if has_bmp_info_header(bytes) => Some(Self::Bmp),
            _ => None,
        }
    }

    /// The `image/*` type used in the data URL.
    pub fn mime(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
            Self::Webp => "image/webp",
            Self::Gif => "image/gif",
            Self::Bmp => "image/bmp",
        }
    }
}

/// Whether an image of `len` bytes is within the broker's bounds.
fn accepts_len(len: usize) -> bool {
    (1..=MAX_IMAGE_BYTES).contains(&len)
}

/// `BM` alone is two ASCII letters; a real bitmap also has one of the known DIB header sizes right
/// after its 14-byte file header (OS/2 core, `BITMAPINFOHEADER`, its short variants, V4, V5).
fn has_bmp_info_header(bytes: &[u8]) -> bool {
    bytes
        .get(14..18)
        .and_then(|size| <[u8; 4]>::try_from(size).ok())
        .is_some_and(|size| matches!(u32::from_le_bytes(size), 12 | 40 | 52 | 56 | 64 | 108 | 124))
}

/// The fixed call that starts a job: `window.__ocrRuntime.submit("<job id>","data:image/…;base64,…")`.
/// Both arguments are string literals; the job id is JSON-escaped and the data URL contains only
/// the base64 alphabet, so no image byte can leave the literal.
pub fn submit_script(job_id: &str, format: ImageFormat, bytes: &[u8]) -> String {
    let mut script = String::with_capacity(bytes.len().div_ceil(3) * 4 + job_id.len() + 96);
    script.push_str("window.");
    script.push_str(RUNTIME_GLOBAL);
    script.push_str(".submit(");
    push_json_string(&mut script, job_id);
    script.push_str(",\"data:");
    script.push_str(format.mime());
    script.push_str(";base64,");
    STANDARD.encode_string(bytes, &mut script);
    script.push_str("\")");
    script
}

/// Appends `value` as a JSON string literal (also a valid JavaScript string literal).
fn push_json_string(out: &mut String, value: &str) {
    out.push('"');
    for c in value.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            c if c < ' ' => out.push_str(&format!("\\u{:04x}", u32::from(c))),
            c => out.push(c),
        }
    }
    out.push('"');
}

#[cfg(test)]
mod tests {
    use super::*;

    fn with_tail(head: &[u8]) -> Vec<u8> {
        let mut bytes = head.to_vec();
        bytes.resize(64, 0);
        bytes
    }

    #[test]
    fn detects_each_format_by_magic_bytes() {
        let png = with_tail(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
        let jpeg = with_tail(&[0xFF, 0xD8, 0xFF, 0xE0]);
        let gif87 = with_tail(b"GIF87a");
        let gif89 = with_tail(b"GIF89a");
        let webp = with_tail(b"RIFF\x24\x00\x00\x00WEBPVP8 ");
        let mut bmp = with_tail(b"BM");
        bmp[14] = 40;

        assert_eq!(ImageFormat::detect(&png), Some(ImageFormat::Png));
        assert_eq!(ImageFormat::detect(&jpeg), Some(ImageFormat::Jpeg));
        assert_eq!(ImageFormat::detect(&gif87), Some(ImageFormat::Gif));
        assert_eq!(ImageFormat::detect(&gif89), Some(ImageFormat::Gif));
        assert_eq!(ImageFormat::detect(&webp), Some(ImageFormat::Webp));
        assert_eq!(ImageFormat::detect(&bmp), Some(ImageFormat::Bmp));
    }

    #[test]
    fn maps_formats_to_image_mime_types() {
        let mimes: Vec<_> = [
            ImageFormat::Png,
            ImageFormat::Jpeg,
            ImageFormat::Webp,
            ImageFormat::Gif,
            ImageFormat::Bmp,
        ]
        .map(ImageFormat::mime)
        .into();
        assert_eq!(mimes, ["image/png", "image/jpeg", "image/webp", "image/gif", "image/bmp"]);
    }

    #[test]
    fn rejects_unknown_signatures_and_truncated_headers() {
        assert_eq!(ImageFormat::detect(&[]), None);
        assert_eq!(ImageFormat::detect(b"plain text, not an image"), None);
        assert_eq!(ImageFormat::detect(b"<svg xmlns='http://www.w3.org/2000/svg'/>"), None);
        assert_eq!(ImageFormat::detect(b"II*\x00\x08\x00\x00\x00"), None, "TIFF is not supported");
        assert_eq!(ImageFormat::detect(&[0x89, b'P', b'N', b'G']), None, "PNG signature is 8 bytes");
        assert_eq!(ImageFormat::detect(&[0xFF, 0xD8]), None);
        assert_eq!(ImageFormat::detect(b"GIF90a"), None);
        assert_eq!(ImageFormat::detect(b"RIFF\x00\x00\x00\x00WAVEfmt "), None, "RIFF container is not WebP");
        assert_eq!(ImageFormat::detect(b"RIFF\x00\x00\x00\x00WEB"), None);
    }

    #[test]
    fn bmp_needs_a_known_info_header_after_the_signature() {
        // Text that merely starts with "BM" is not a bitmap.
        assert_eq!(ImageFormat::detect(&with_tail(b"BM25 stocks rose")), None);
        assert_eq!(ImageFormat::detect(b"BM"), None);
        for size in [12u32, 40, 52, 56, 64, 108, 124] {
            let mut bmp = with_tail(b"BM");
            bmp[14..18].copy_from_slice(&size.to_le_bytes());
            assert_eq!(ImageFormat::detect(&bmp), Some(ImageFormat::Bmp), "DIB header size {size}");
        }
        let mut odd = with_tail(b"BM");
        odd[14..18].copy_from_slice(&41u32.to_le_bytes());
        assert_eq!(ImageFormat::detect(&odd), None);
    }

    #[test]
    fn enforces_the_size_bound() {
        assert!(!accepts_len(0));
        assert!(accepts_len(1));
        assert!(accepts_len(MAX_IMAGE_BYTES));
        assert!(!accepts_len(MAX_IMAGE_BYTES + 1));
    }

    #[test]
    fn script_is_the_fixed_submit_call_with_literal_arguments() {
        let png = with_tail(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
        let script = submit_script("ocr-7", ImageFormat::Png, &png);
        let payload = STANDARD.encode(&png);
        assert_eq!(
            script,
            format!("window.__ocrRuntime.submit(\"ocr-7\",\"data:image/png;base64,{payload}\")")
        );
    }

    #[test]
    fn script_escapes_the_job_id_as_a_string_literal() {
        let script = submit_script("a\"b\\c\n\u{2028}\u{1}", ImageFormat::Gif, b"GIF89a");
        assert!(
            script.starts_with("window.__ocrRuntime.submit(\"a\\\"b\\\\c\\u000a\\u2028\\u0001\","),
            "{script}"
        );
        assert!(script.ends_with(",\"data:image/gif;base64,R0lGODlh\")"), "{script}");
    }

    #[test]
    fn script_keeps_arbitrary_bytes_inside_the_base64_alphabet() {
        let bytes: Vec<u8> = (0..=255).collect();
        let script = submit_script("ocr-1", ImageFormat::Jpeg, &bytes);
        let payload = script
            .strip_prefix("window.__ocrRuntime.submit(\"ocr-1\",\"data:image/jpeg;base64,")
            .and_then(|rest| rest.strip_suffix("\")"))
            .expect("fixed envelope");
        assert!(payload.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=')));
        assert_eq!(STANDARD.decode(payload).expect("base64"), bytes);
    }
}
