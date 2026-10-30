use base64::{Engine, engine::general_purpose::STANDARD};
pub use desktop_contracts::link_preview::LinkPreview;
use desktop_contracts::{
    link_preview::{parse_previewable_url, privacy_safe_preview_url},
    string_len,
};
use serde_json::Value;
fn raster(value: &Value, max_bytes: usize, max_width: u32, max_height: u32) -> Option<String> {
    let value = value.as_str()?;
    if value.len() > max_bytes {
        return None;
    }
    let (format, data) = value.strip_prefix("data:image/")?.split_once(";base64,")?;
    if !["png", "jpeg"].contains(&format) || data.is_empty() || data.len() % 4 != 0 {
        return None;
    }
    let bytes = STANDARD.decode(data).ok()?;
    if STANDARD.encode(&bytes) != data {
        return None;
    }
    let (actual, width, height) = dimensions(&bytes)?;
    if actual != format || width == 0 || height == 0 || width > max_width || height > max_height {
        return None;
    }
    Some(value.into())
}
fn dimensions(bytes: &[u8]) -> Option<(&'static str, u32, u32)> {
    if bytes.len() >= 24 && bytes.starts_with(b"\x89PNG\r\n\x1a\n") && &bytes[12..16] == b"IHDR" {
        return Some((
            "png",
            u32::from_be_bytes(bytes[16..20].try_into().ok()?),
            u32::from_be_bytes(bytes[20..24].try_into().ok()?),
        ));
    }
    if bytes.len() < 4 || !bytes.starts_with(&[0xff, 0xd8]) {
        return None;
    }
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
        if matches!(marker, 0xd9 | 0xda) {
            return None;
        }
        if matches!(marker, 0xd8 | 0x01 | 0xd0..=0xd7) {
            continue;
        }
        let length = usize::from(u16::from_be_bytes(
            bytes.get(cursor..cursor + 2)?.try_into().ok()?,
        ));
        if length < 2 || cursor + length > bytes.len() {
            return None;
        }
        if matches!(marker,0xc0..=0xc3|0xc5..=0xc7|0xc9..=0xcb|0xcd..=0xcf) {
            if length < 7 {
                return None;
            }
            return Some((
                "jpeg",
                u32::from(u16::from_be_bytes(
                    bytes[cursor + 5..cursor + 7].try_into().ok()?,
                )),
                u32::from(u16::from_be_bytes(
                    bytes[cursor + 3..cursor + 5].try_into().ok()?,
                )),
            ));
        }
        cursor += length;
    }
    None
}
pub fn parse_saved_link_preview(value: &Value, clip_url: Option<&str>) -> Option<LinkPreview> {
    let map = value.as_object()?;
    if map
        .keys()
        .any(|k| !["url", "title", "siteName", "image", "icon"].contains(&k.as_str()))
    {
        return None;
    }
    let text = map.get("url")?.as_str()?;
    if text.is_empty() || string_len(text) > 4096 {
        return None;
    }
    let url = parse_previewable_url(text)?;
    if url.as_str() != text || privacy_safe_preview_url(&url).as_str() != text {
        return None;
    }
    if let Some(clip) = clip_url
        && privacy_safe_preview_url(&parse_previewable_url(clip)?).as_str() != text
    {
        return None;
    }
    let optional = |field: &str, max: usize| -> Option<Option<String>> {
        match map.get(field) {
            None => Some(None),
            Some(value) => {
                let value = value.as_str()?;
                (!value.is_empty() && string_len(value) <= max).then(|| Some(value.into()))
            }
        }
    };
    let title = optional("title", 300)?;
    let site_name = optional("siteName", 120)?;
    let image = match map.get("image") {
        Some(value) => Some(raster(value, 64 * 1024, 640, 360)?),
        None => None,
    };
    let icon = match map.get("icon") {
        Some(value) => Some(raster(value, 8 * 1024, 64, 64)?),
        None => None,
    };
    if title.is_none() && site_name.is_none() && image.is_none() && icon.is_none() {
        return None;
    }
    Some(LinkPreview {
        url: text.into(),
        title,
        site_name,
        image,
        icon,
    })
}
