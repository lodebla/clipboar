use crate::{ClipboardItem, ClipboardType, string_len, trim_js};
use serde::Deserialize;
use serde_json::Value;

pub fn slice_utf16(value: &str, length: usize) -> String {
    if value.is_ascii() {
        return value[..value.len().min(length)].to_owned();
    }
    let units = clipboard_manager_host::json::utf16(value).take(length);
    let mut result = String::with_capacity(value.len().min(length.saturating_mul(3)));
    for scalar in char::decode_utf16(units) {
        match scalar {
            Ok('\u{FDD0}') => result.push_str("\u{FDD0}\u{FDD0}"),
            Ok(c) => result.push(c),
            Err(e) => {
                use std::fmt::Write;
                write!(result, "\u{FDD0}{:04x}", e.unpaired_surrogate()).expect("String write");
            }
        }
    }
    result
}
pub fn bounded(value: &str, max: usize, empty: bool) -> bool {
    string_len(value) <= max && !value.contains('\0') && (empty || !trim_js(value).is_empty())
}
pub fn normalize_snippet_tag(value: &str) -> Option<String> {
    if string_len(value) > 32 {
        return None;
    }
    let tag = value.to_lowercase();
    (tag.split('-').all(|p| {
        !p.is_empty()
            && p.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    }))
    .then_some(tag)
}
fn exact_fields(value: &Value, required: &[&str], optional: &[&str]) -> bool {
    value.as_object().is_some_and(|map| {
        required.iter().all(|key| map.contains_key(*key))
            && map
                .keys()
                .all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str()))
    })
}
pub fn valid_source_app(value: &Value) -> bool {
    exact_fields(value, &["name", "executable"], &["windowTitle"])
        && value["name"]
            .as_str()
            .is_some_and(|s| bounded(s, 160, false))
        && value["executable"]
            .as_str()
            .is_some_and(|s| bounded(s, 4096, false))
        && value
            .get("windowTitle")
            .is_none_or(|v| v.as_str().is_some_and(|s| bounded(s, 512, true)))
}
pub fn valid_file_entries(value: &Value) -> bool {
    value.as_array().is_some_and(|files| {
        !files.is_empty()
            && files.len() <= 100
            && files.iter().all(|file| {
                exact_fields(
                    file,
                    &["path", "name", "size", "extension"],
                    &["modifiedAt", "preview"],
                ) && file["path"]
                    .as_str()
                    .is_some_and(|s| bounded(s, 4096, false) && !s.contains(['\r', '\n']))
                    && file["name"]
                        .as_str()
                        .is_some_and(|s| bounded(s, 255, false))
                    && file["size"].as_f64().is_some_and(|n| {
                        n.is_finite()
                            && (0.0..=9_007_199_254_740_991.0).contains(&n)
                            && n.fract() == 0.0
                    })
                    && file["extension"]
                        .as_str()
                        .is_some_and(|s| bounded(s, 32, true))
                    && file
                        .get("modifiedAt")
                        .is_none_or(|v| v.as_f64().is_some_and(|n| n.is_finite() && n >= 0.0))
                    && file.get("preview").is_none_or(|p| {
                        exact_fields(p, &["kind"], &["text"])
                            && p["kind"]
                                .as_str()
                                .is_some_and(|s| ["image", "text", "none"].contains(&s))
                            && p.get("text").is_none_or(|v| {
                                p["kind"] == "text"
                                    && v.as_str().is_some_and(|s| bounded(s, 4096, true))
                            })
                    })
            })
    })
}
pub fn valid_clip_features(
    value: &Value,
    require_file_entries: bool,
    content: Option<&str>,
) -> bool {
    value
        .get("positionId")
        .is_none_or(|v| v.as_str().is_some_and(|s| bounded(s, 512, false)))
        && value.get("ocrText").is_none_or(|v| {
            value["type"] == "image" && v.as_str().is_some_and(|s| string_len(s) <= 20000)
        })
        && value.get("sourceApp").is_none_or(valid_source_app)
        && value.get("snippetTag").is_none_or(|v| {
            value["type"] != "image"
                && value["type"] != "file"
                && v.as_str().is_some_and(is_stored_snippet_tag)
        })
        && value
            .get("files")
            .is_none_or(|v| value["type"] == "file" && valid_file_entries(v))
        && (value["type"] != "file"
            || ((!require_file_entries || value.get("files").is_some())
                && content.is_none_or(|text| {
                    value["files"].as_array().is_some_and(|files| {
                        text.split('\n')
                            .eq(files.iter().map(|f| f["path"].as_str().unwrap_or("")))
                    })
                })))
}
pub fn is_stored_snippet_tag(value: &str) -> bool {
    value.len() <= 32
        && value.split('-').all(|p| {
            !p.is_empty()
                && p.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
}
pub fn parse_sync_clip_item(value: &Value) -> Option<ClipboardItem> {
    if !valid_clip_features(value, true, value["content"].as_str())
        || value.get("language").is_some_and(|v| !v.is_string())
    {
        return None;
    }
    let item = ClipboardItem::deserialize(value).ok()?;
    if trim_js(&item.id).is_empty()
        || !item.timestamp.is_finite()
        || item.timestamp < 0.0
        || !["desktop", "extension"].contains(&item.source.as_str())
    {
        return None;
    }
    Some(item)
}
pub fn normalize_content(value: &str, clip_type: ClipboardType) -> String {
    if clip_type == ClipboardType::File {
        value.into()
    } else {
        trim_js(value).replace("\r\n", "\n")
    }
}

/// Each context contains only QuickJS built-ins; no module loader or OS/network bindings.
/// New RegExp per item also resets g/y lastIndex, as the TS category engine does.
pub fn regex_test(pattern: &str, flags: &str, value: &str) -> Option<bool> {
    if !flags.chars().all(|c| "dgimsuy".contains(c)) {
        return None;
    }
    thread_local! {
        static CONTEXT: Option<rquickjs::Context> = {
            rquickjs::Runtime::new().ok().and_then(|runtime| {
                rquickjs::Context::full(&runtime).ok()
            })
        };
    }
    let mut source = Vec::with_capacity(pattern.len() + flags.len() + value.len() + 24);
    source.extend_from_slice(b"new RegExp(");
    clipboard_manager_host::json::append_string(pattern, &mut source);
    source.push(b',');
    clipboard_manager_host::json::append_string(flags, &mut source);
    source.extend_from_slice(b").test(");
    clipboard_manager_host::json::append_string(value, &mut source);
    source.push(b')');
    CONTEXT.with(|context| {
        context
            .as_ref()?
            .with(|ctx| ctx.eval::<bool, _>(source).ok())
    })
}
pub fn regex_valid(pattern: &str, flags: &str) -> bool {
    regex_test(pattern, flags, "").is_some()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preserves_lone_surrogates_in_preview() {
        assert_eq!(
            clipboard_manager_host::json::bytes(&Value::String(slice_utf16("😀", 1))),
            br#""\ud83d""#
        );
    }
    #[test]
    fn snippet_normalization() {
        assert_eq!(normalize_snippet_tag("Foo-1"), Some("foo-1".into()));
        assert_eq!(normalize_snippet_tag("a--b"), None);
    }
    #[test]
    fn javascript_regex_semantics() {
        assert_eq!(regex_test(r"(?<=a)(b)\1", "g", "abb"), Some(true));
        assert!(!regex_valid("x", "ii"));
        assert!(regex_valid(r"\p{L}+", "u"));
    }
    #[test]
    fn javascript_regex_accepts_large_valid_import_text() {
        let mut text = "x".repeat(17 * 1024 * 1024);
        text.push_str("needle");
        assert_eq!(regex_test("needle$", "", &text), Some(true));
    }
}
