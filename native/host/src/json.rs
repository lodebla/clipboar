//! JSON.stringify compatibility matters for mailbox quotas and CHUNK boundaries.
//! Rust strings cannot contain unpaired UTF-16 surrogates, but JavaScript IDs can.
//! Internally, U+FDD0 followed by four hex digits encodes one unpaired unit; an
//! actual U+FDD0 is doubled. This encoding never crosses a wire/disk boundary.
use serde_json::Value;
const MARKER: char = '\u{FDD0}';
// Bound every materialized Value: normalization, serialization, and Value::drop
// recurse even though serde_stacker makes deserialization itself stack-safe.
const MAX_NESTING_DEPTH: usize = 512;

#[derive(Debug, PartialEq, Eq)]
pub enum ParseError {
    MalformedJson,
    NestingTooDeep,
}

fn exceeds_nesting_limit(bytes: &[u8]) -> bool {
    let mut depth = 0_usize;
    let mut string = false;
    let mut escaped = false;
    for byte in bytes {
        if string {
            if escaped {
                escaped = false;
            } else if *byte == b'\\' {
                escaped = true;
            } else if *byte == b'"' {
                string = false;
            }
        } else {
            match byte {
                b'"' => string = true,
                b'[' | b'{' => {
                    depth += 1;
                    if depth > MAX_NESTING_DEPTH {
                        return true;
                    }
                }
                b']' | b'}' => depth = depth.saturating_sub(1),
                _ => {}
            }
        }
    }
    false
}

/// ECMAScript trim differs from Rust's Unicode White_Space (notably FEFF and 0085).
pub fn nonempty(value: &str) -> bool {
    utf16(value).any(|unit| !matches!(unit, 0x0009..=0x000D | 0x0020 | 0x00A0 | 0x1680 | 0x2000..=0x200A | 0x2028 | 0x2029 | 0x202F | 0x205F | 0x3000 | 0xFEFF))
}

fn index(key: &str) -> Option<u32> {
    if key.is_empty()
        || (key.len() > 1 && key.starts_with('0'))
        || !key.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let n = key.parse::<u32>().ok()?;
    (n != u32::MAX).then_some(n)
}

pub struct Utf16<'a> {
    chars: std::str::Chars<'a>,
    pending: Option<u16>,
}
impl Iterator for Utf16<'_> {
    type Item = u16;
    fn next(&mut self) -> Option<u16> {
        if let Some(unit) = self.pending.take() {
            return Some(unit);
        }
        let character = self.chars.next()?;
        if character == MARKER {
            let next = self.chars.next()?;
            if next == MARKER {
                return Some(0xFDD0);
            }
            let mut unit = next.to_digit(16)? as u16;
            for _ in 0..3 {
                unit = (unit << 4) | self.chars.next()?.to_digit(16)? as u16;
            }
            return Some(unit);
        }
        let code = character as u32;
        if code <= 0xFFFF {
            return Some(code as u16);
        }
        let code = code - 0x10000;
        self.pending = Some(0xDC00 | (code as u16 & 0x3FF));
        Some(0xD800 | (code >> 10) as u16)
    }
}
pub fn utf16(value: &str) -> Utf16<'_> {
    Utf16 {
        chars: value.chars(),
        pending: None,
    }
}
pub fn utf8_lossy(value: &str) -> String {
    char::decode_utf16(utf16(value))
        .map(|v| v.unwrap_or(char::REPLACEMENT_CHARACTER))
        .collect()
}
pub fn feed_utf8(value: &str, mut consume: impl FnMut(&[u8])) {
    for character in char::decode_utf16(utf16(value)) {
        let mut buffer = [0; 4];
        consume(
            character
                .unwrap_or(char::REPLACEMENT_CHARACTER)
                .encode_utf8(&mut buffer)
                .as_bytes(),
        );
    }
}
/// Appends a quoted string using this module's lossless UTF-16 convention.
pub fn append_string(value: &str, out: &mut Vec<u8>) {
    out.push(b'"');
    let mut units = utf16(value).peekable();
    while let Some(unit) = units.next() {
        match unit {
            0x22 => out.extend_from_slice(b"\\\""),
            0x5C => out.extend_from_slice(b"\\\\"),
            0x08 => out.extend_from_slice(b"\\b"),
            0x0C => out.extend_from_slice(b"\\f"),
            0x0A => out.extend_from_slice(b"\\n"),
            0x0D => out.extend_from_slice(b"\\r"),
            0x09 => out.extend_from_slice(b"\\t"),
            0xD800..=0xDBFF if units.peek().is_some_and(|u| (0xDC00..=0xDFFF).contains(u)) => {
                let low = units.next().expect("paired unit");
                let code = 0x10000 + ((u32::from(unit) - 0xD800) << 10) + (u32::from(low) - 0xDC00);
                let mut buf = [0; 4];
                out.extend_from_slice(
                    char::from_u32(code)
                        .expect("surrogate pair")
                        .encode_utf8(&mut buf)
                        .as_bytes(),
                );
            }
            0..=0x1F | 0xD800..=0xDFFF => {
                out.extend_from_slice(b"\\u");
                for shift in [12, 8, 4, 0] {
                    out.push(b"0123456789abcdef"[((unit >> shift) & 15) as usize]);
                }
            }
            _ => {
                let mut buf = [0; 4];
                out.extend_from_slice(
                    char::from_u32(u32::from(unit))
                        .expect("UTF-16 scalar")
                        .encode_utf8(&mut buf)
                        .as_bytes(),
                );
            }
        }
    }
    out.push(b'"');
}
pub fn append(value: &Value, out: &mut Vec<u8>) {
    match value {
        Value::Null => out.extend_from_slice(b"null"),
        Value::Bool(v) => out.extend_from_slice(if *v { b"true" } else { b"false" }),
        Value::Number(n) => {
            let mut buffer = ryu_js::Buffer::new();
            out.extend_from_slice(buffer.format(n.as_f64().unwrap_or(f64::NAN)).as_bytes());
        }
        Value::String(s) => append_string(s, out),
        Value::Array(values) => {
            out.push(b'[');
            for (i, v) in values.iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                append(v, out);
            }
            out.push(b']');
        }
        Value::Object(map) => {
            out.push(b'{');
            let mut first = true;
            let mut entry = |key: &str, value: &Value| {
                if !first {
                    out.push(b',');
                }
                first = false;
                append_string(key, out);
                out.push(b':');
                append(value, out);
            };
            if map.keys().any(|k| index(k).is_some()) {
                let mut numeric: Vec<_> = map
                    .iter()
                    .filter_map(|(k, v)| index(k).map(|n| (n, k, v)))
                    .collect();
                numeric.sort_unstable_by_key(|(n, _, _)| *n);
                for (_, k, v) in numeric {
                    entry(k, v);
                }
                for (k, v) in map {
                    if index(k).is_none() {
                        entry(k, v);
                    }
                }
            } else {
                for (k, v) in map {
                    entry(k, v);
                }
            }
            out.push(b'}');
        }
    }
}
pub fn bytes(value: &Value) -> Vec<u8> {
    let mut result = Vec::new();
    append(value, &mut result);
    result
}

/// `JSON.stringify(value, null, 2)`, sharing compact escaping, numbers and key order.
/// Deliberately omits the final newline; each durable format owns its terminator.
pub fn pretty_bytes(value: &Value) -> Vec<u8> {
    fn indent(out: &mut Vec<u8>, depth: usize) {
        out.extend(std::iter::repeat_n(b' ', depth * 2));
    }
    fn write(value: &Value, out: &mut Vec<u8>, depth: usize) {
        match value {
            Value::Array(values) if !values.is_empty() => {
                out.extend_from_slice(b"[\n");
                for (i, value) in values.iter().enumerate() {
                    if i != 0 {
                        out.extend_from_slice(b",\n");
                    }
                    indent(out, depth + 1);
                    write(value, out, depth + 1);
                }
                out.push(b'\n');
                indent(out, depth);
                out.push(b']');
            }
            Value::Object(map) if !map.is_empty() => {
                out.extend_from_slice(b"{\n");
                let mut first = true;
                let mut entry = |key: &str, value: &Value| {
                    if !first {
                        out.extend_from_slice(b",\n");
                    }
                    first = false;
                    indent(out, depth + 1);
                    append_string(key, out);
                    out.extend_from_slice(b": ");
                    write(value, out, depth + 1);
                };
                if map.keys().any(|key| index(key).is_some()) {
                    let mut numeric: Vec<_> = map
                        .iter()
                        .filter_map(|(key, value)| index(key).map(|n| (n, key, value)))
                        .collect();
                    numeric.sort_unstable_by_key(|(n, _, _)| *n);
                    for (_, key, value) in numeric {
                        entry(key, value);
                    }
                    for (key, value) in map {
                        if index(key).is_none() {
                            entry(key, value);
                        }
                    }
                } else {
                    for (key, value) in map {
                        entry(key, value);
                    }
                }
                out.push(b'\n');
                indent(out, depth);
                out.push(b'}');
            }
            _ => append(value, out),
        }
    }
    let mut result = Vec::new();
    write(value, &mut result, 0);
    result
}
fn normalize_numbers(value: &mut Value) {
    match value {
        Value::Number(n) => {
            if let Some(v) = n.as_f64()
                && v.fract() == 0.0
                && v.abs() <= 9_007_199_254_740_991.0
            {
                *value = if v >= 0.0 {
                    Value::from(v as u64)
                } else {
                    Value::from(v as i64)
                };
            }
        }
        Value::Array(a) => {
            for v in a {
                normalize_numbers(v)
            }
        }
        Value::Object(m) => {
            for (_, v) in m {
                normalize_numbers(v)
            }
        }
        _ => {}
    }
}
fn hex_unit(bytes: &[u8]) -> Option<u16> {
    if bytes.len() < 6 || &bytes[..2] != b"\\u" {
        return None;
    }
    let mut n = 0;
    for byte in &bytes[2..6] {
        n = (n << 4) | char::from(*byte).to_digit(16)? as u16;
    }
    Some(n)
}
fn protect_surrogates(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    let mut string = false;
    while i < bytes.len() {
        if bytes[i] == b'"' {
            string = !string;
            out.push(bytes[i]);
            i += 1;
            continue;
        }
        if string && bytes[i] == b'\\' {
            if let Some(unit) = hex_unit(&bytes[i..]) {
                if unit == 0xFDD0 {
                    out.extend_from_slice(b"\\ufdd0\\ufdd0");
                    i += 6;
                    continue;
                }
                if (0xD800..=0xDBFF).contains(&unit)
                    && hex_unit(&bytes[i + 6..]).is_some_and(|u| (0xDC00..=0xDFFF).contains(&u))
                {
                    out.extend_from_slice(&bytes[i..i + 12]);
                    i += 12;
                    continue;
                }
                if (0xD800..=0xDFFF).contains(&unit) {
                    out.extend_from_slice(b"\\ufdd0");
                    out.extend_from_slice(&bytes[i + 2..i + 6]);
                    i += 6;
                    continue;
                }
                out.extend_from_slice(&bytes[i..i + 6]);
                i += 6;
                continue;
            }
            out.push(bytes[i]);
            i += 1;
            if i < bytes.len() {
                out.push(bytes[i]);
                i += 1;
            }
            continue;
        }
        if string && bytes[i..].starts_with(b"\xEF\xB7\x90") {
            out.extend_from_slice(b"\xEF\xB7\x90\xEF\xB7\x90");
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    out
}
fn decode(bytes: &[u8]) -> serde_json::Result<Value> {
    use serde::Deserialize;
    // Support ordinary JSON beyond serde's default 128-level recursion limit.
    let mut decoder = serde_json::Deserializer::from_slice(bytes);
    decoder.disable_recursion_limit();
    let value = Value::deserialize(serde_stacker::Deserializer::new(&mut decoder))?;
    decoder.end()?;
    Ok(value)
}
pub fn parse(bytes: &[u8]) -> Result<Value, ParseError> {
    if exceeds_nesting_limit(bytes) {
        // IgnoredAny validates using serde_json's iterative skip parser without
        // constructing a deep Value. Keep malformed JSON distinct from valid
        // JSON that is rejected at the message-validation boundary.
        let text = std::str::from_utf8(bytes).map_err(|_| ParseError::MalformedJson)?;
        serde_json::from_str::<serde::de::IgnoredAny>(text)
            .map_err(|_| ParseError::MalformedJson)?;
        return Err(ParseError::NestingTooDeep);
    }
    let protect =
        bytes.windows(2).any(|b| b == b"\\u") || bytes.windows(3).any(|b| b == b"\xEF\xB7\x90");
    let mut value = if protect {
        decode(&protect_surrogates(bytes)).map_err(|_| ParseError::MalformedJson)?
    } else {
        decode(bytes).map_err(|_| ParseError::MalformedJson)?
    };
    normalize_numbers(&mut value);
    Ok(value)
}
pub fn parse_frame(bytes: &[u8]) -> Result<Value, ParseError> {
    parse(bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes))
}
