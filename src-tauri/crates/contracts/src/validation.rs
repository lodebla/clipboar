use crate::{ClipboardItem, ClipboardType, string_len, trim_js};
use serde_json::Value;

pub fn slice_utf16(value: &str, length: usize) -> String {
    let units = clipboard_manager_host::json::utf16(value).take(length);
    let mut result = String::new();
    for scalar in char::decode_utf16(units) { match scalar { Ok('\u{FDD0}') => result.push_str("\u{FDD0}\u{FDD0}"), Ok(c) => result.push(c), Err(e) => { use std::fmt::Write; write!(result, "\u{FDD0}{:04X}", e.unpaired_surrogate()).expect("String write"); } } }
    result
}
pub fn bounded(value: &str, max: usize, empty: bool) -> bool { string_len(value) <= max && !value.contains('\0') && (empty || !trim_js(value).is_empty()) }
pub fn normalize_snippet_tag(value: &str) -> Option<String> {
    if string_len(value) > 32 { return None; } let tag = value.to_lowercase();
    (tag.split('-').all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))).then_some(tag)
}
pub fn parse_sync_clip_item(value: &Value) -> Option<ClipboardItem> {
    let item: ClipboardItem = serde_json::from_value(value.clone()).ok()?;
    if trim_js(&item.id).is_empty() || !item.timestamp.is_finite() || item.timestamp < 0.0 || !["desktop", "extension"].contains(&item.source.as_str()) { return None; }
    if item.position_id.as_ref().is_some_and(|s| !bounded(s,512,false)) || item.ocr_text.as_ref().is_some_and(|s| item.clip_type != ClipboardType::Image || string_len(s) > 20000) || item.snippet_tag.as_ref().is_some_and(|s| !item.clip_type.snippet_capable() || normalize_snippet_tag(s).as_deref() != Some(s)) { return None; }
    if let Some(app) = &item.source_app { if !bounded(&app.name,160,false) || !bounded(&app.executable,4096,false) || app.window_title.as_ref().is_some_and(|s| !bounded(s,512,true)) { return None; } }
    if let Some(files) = &item.files {
        if item.clip_type != ClipboardType::File || files.is_empty() || files.len() > 100 { return None; }
        for f in files { if !bounded(&f.path,4096,false) || f.path.contains(['\r','\n']) || !bounded(&f.name,255,false) || !bounded(&f.extension,32,true) || !f.size.is_finite() || f.size < 0.0 || f.size > 9_007_199_254_740_991.0 || f.size.fract() != 0.0 || f.modified_at.is_some_and(|v| !v.is_finite() || v < 0.0) || f.preview.as_ref().is_some_and(|p| !["image","text","none"].contains(&p.kind.as_str()) || p.text.as_ref().is_some_and(|s| p.kind != "text" || !bounded(s,4096,true))) { return None; } }
        if item.content != files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>().join("\n") { return None; }
    } else if item.clip_type == ClipboardType::File { return None; }
    Some(item)
}
pub fn normalize_content(value: &str, clip_type: ClipboardType) -> String { if clip_type == ClipboardType::File { value.into() } else { trim_js(&value.replace("\r\n", "\n")).into() } }

/// Each context contains only QuickJS built-ins; no module loader or OS/network bindings.
/// New RegExp per item also resets g/y lastIndex, as the TS category engine does.
pub fn regex_test(pattern: &str, flags: &str, value: &str) -> Option<bool> {
    if !flags.chars().all(|c| "dgimsuy".contains(c)) { return None; }
    let runtime = rquickjs::Runtime::new().ok()?;
    runtime.set_memory_limit(16 * 1024 * 1024);
    let context = rquickjs::Context::full(&runtime).ok()?;
    let source = format!("new RegExp({},{}).test({})", json_string(pattern), json_string(flags), json_string(value));
    context.with(|ctx| ctx.eval::<bool,_>(source).ok())
}
pub fn regex_valid(pattern: &str, flags: &str) -> bool { regex_test(pattern, flags, "").is_some() }
fn json_string(value: &str) -> String { String::from_utf8(clipboard_manager_host::json::bytes(&Value::String(value.into()))).expect("JSON UTF8") }

#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn preserves_lone_surrogates_in_preview() { assert_eq!(slice_utf16("😀",1), "\u{FDD0}D83D"); }
    #[test] fn snippet_normalization() { assert_eq!(normalize_snippet_tag("Foo-1"), Some("foo-1".into())); assert_eq!(normalize_snippet_tag("a--b"),None); }
    #[test] fn javascript_regex_semantics() { assert_eq!(regex_test(r"(?<=a)(b)\1", "g", "abb"), Some(true)); assert!(!regex_valid("x", "ii")); assert!(regex_valid(r"\p{L}+", "u")); }
}
